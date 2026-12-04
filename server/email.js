import nodemailer from "nodemailer";
import { newId, now } from "./db.js";
import { getObject } from "./metadata.js";
import { getRecord, createRecord, liveRecord } from "./records.js";
import { getSetting, setSetting } from "./currency.js";
import { canRead, isAdmin } from "./sharing.js";
import { ymd } from "../shared/dates.js";
import { encryptSecret, decryptSecret } from "./secrets.js";
import { assertWritable } from "./plans.js";
import { brandOf } from "./brand-tenant.js";

export class EmailError extends Error {}

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const MERGE = /\{!(\w+)\.(\w+)\}/g;
const MAX_RECIPIENTS = 50;
const PEOPLE = new Set(["contact", "lead"]);
const OFF = { enabled: false, host: "", port: 587, secure: false, user: "", from: "" };

let transportFactory = null;
export const setTransportFactory = (fn) => { transportFactory = fn; };

const norm = (s) => String(s).toLowerCase().replace(/_/g, "");

function addresses(value) {
  const list = (Array.isArray(value) ? value : String(value ?? "").split(/[,;]/)).map((s) => String(s).trim()).filter(Boolean);
  const bad = list.find((a) => !EMAIL_RE.test(a) || a.length > 254);
  if (bad) throw new EmailError(`${bad} is not a valid email address.`);
  if (list.length > MAX_RECIPIENTS) throw new EmailError(`Send to at most ${MAX_RECIPIENTS} addresses.`);
  return list;
}

async function mergeContext(ctx, object, recordId) {
  const record = await getRecord(ctx, object, recordId);
  const out = { [norm(getObject(ctx, object).label)]: record, [norm(object)]: record };
  const readable = async (id) => {
    const rec = id ? await liveRecord(ctx, id) : null;
    return rec && canRead(ctx, rec) ? rec : null;
  };
  const add = async (key, id) => {
    if (out[key]) return;
    const rec = await readable(id);
    if (rec) out[key] = rec;
  };
  await add("account", object === "account" ? null : record.account);
  const personId = record.contact ?? (PEOPLE.has(object) ? null : record.who);
  if (personId) {
    const person = await readable(personId);
    if (person) out[person.object] = person;
  }
  if (!out.account && out.contact?.account) await add("account", out.contact.account);
  const sender = (await ctx.db.get("SELECT name, email FROM users WHERE org_id = ? AND id = ?", ctx.orgId, ctx.user.id)) ?? {};
  out.user = { name: sender.name, email: sender.email, first_name: String(sender.name ?? "").split(" ")[0] };
  out.organization = { name: brandOf(ctx.org).displayName };
  return { record, out };
}

function fieldOf(rec, field) {
  const want = norm(field);
  const key = Object.keys(rec).find((k) => !k.startsWith("$") && norm(k) === want);
  const value = key === undefined ? null : rec[key];
  return value === null || value === undefined ? "" : Array.isArray(value) ? value.join("; ") : String(value);
}

function merge(out, text) {
  return String(text ?? "").replace(MERGE, (_, obj, field) => (out[norm(obj)] ? fieldOf(out[norm(obj)], field) : ""));
}

export async function renderMerge(ctx, text, object, recordId) {
  const { out } = await mergeContext(ctx, object, recordId);
  return merge(out, text);
}

export async function emailDefaults(ctx, object, recordId) {
  const { out } = await mergeContext(ctx, object, recordId);
  const email = out.contact?.email ?? out.lead?.email ?? null;
  return { to: email ? [email] : [] };
}

export async function getDeliverability(ctx) {
  const stored = await getSetting(ctx, "smtp", OFF);
  const { password, ...rest } = { ...OFF, ...stored };
  return { ...rest, passwordSet: Boolean(password) || Boolean(process.env.CRM_SMTP_PASSWORD) };
}

async function smtpPassword(ctx) {
  const stored = await getSetting(ctx, "smtp", OFF);
  return decryptSecret(stored.password) ?? process.env.CRM_SMTP_PASSWORD ?? null;
}

export async function saveDeliverability(ctx, { enabled, host, port, secure, user, from, password }) {
  if (enabled && !String(host ?? "").trim()) throw new EmailError("Enter the SMTP host.");
  const portNumber = Number(port);
  if (enabled && !(Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536)) throw new EmailError("Enter a valid SMTP port.");
  if (from && !EMAIL_RE.test(from)) throw new EmailError("Enter a valid From address.");
  const current = await getSetting(ctx, "smtp", OFF);
  await setSetting(ctx, "smtp", { enabled: Boolean(enabled), host: String(host ?? "").trim().slice(0, 255), port: portNumber || 587,
    secure: Boolean(secure), user: String(user ?? "").trim().slice(0, 255), from: String(from ?? "").trim(),
    password: password === undefined ? current.password ?? null : encryptSecret(password) });
  return getDeliverability(ctx);
}

function makeTransport(settings, pass) {
  if (transportFactory) return transportFactory(settings);
  return nodemailer.createTransport({ host: settings.host, port: settings.port, secure: settings.secure,
    auth: settings.user ? { user: settings.user, pass } : undefined });
}

async function deliver(ctx, settings, mail) {
  if (!settings.enabled) return { status: "Sent", transport: "outbox", error: null };
  const pass = await smtpPassword(ctx);
  if (!pass && settings.user) {
    return { status: "Failed", transport: "smtp", error: "The SMTP password is not set. Add it in Deliverability." };
  }
  try {
    await makeTransport(settings, pass).sendMail(mail);
    return { status: "Sent", transport: "smtp", error: null };
  } catch (err) {
    return { status: "Failed", transport: "smtp", error: String(err.message ?? err).slice(0, 500) };
  }
}

const messageFromRow = (r) => ({ id: r.id, recordId: r.record_id, object: r.object, from: r.from_address,
  to: JSON.parse(r.to_addresses), cc: JSON.parse(r.cc_addresses ?? "[]"), bcc: JSON.parse(r.bcc_addresses ?? "[]"),
  subject: r.subject, body: r.body, status: r.status, transport: r.transport, error: r.error, sentBy: r.sent_by,
  sentByName: r.sent_by_name ?? null, sentAt: r.sent_at, recordName: r.record_name ?? null });

export async function sendEmail(ctx, { object, recordId, to, cc, bcc, subject, body }) {
  assertWritable(ctx);
  const toList = addresses(to);
  if (!toList.length) throw new EmailError("Add at least one recipient.");
  const ccList = addresses(cc);
  const bccList = addresses(bcc);
  if (!String(subject ?? "").trim()) throw new EmailError("Enter a subject.");
  if (String(body ?? "").length > 100000) throw new EmailError("The email body is too long.");
  const { record, out } = await mergeContext(ctx, object, recordId);
  const finalSubject = merge(out, subject).slice(0, 500);
  const finalBody = merge(out, body);
  const settings = await getDeliverability(ctx);
  const sender = (await ctx.db.get("SELECT email FROM users WHERE org_id = ? AND id = ?", ctx.orgId, ctx.user.id))?.email;
  const address = settings.from || sender;
  const senderName = brandOf(ctx.org).emailSenderName;
  const from = senderName ? `"${senderName.replace(/["\\\r\n]/g, "")}" <${address}>` : address;
  const result = await deliver(ctx, settings, { from, to: toList.join(", "), cc: ccList.join(", ") || undefined,
    bcc: bccList.join(", ") || undefined, subject: finalSubject, text: finalBody });
  const id = newId("02s");
  await ctx.db.run(`INSERT INTO email_messages (org_id, id, record_id, object, from_address, to_addresses, cc_addresses, bcc_addresses,
    subject, body, status, transport, error, sent_by, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ctx.orgId, id, recordId, object, address, JSON.stringify(toList), JSON.stringify(ccList), JSON.stringify(bccList), finalSubject,
  finalBody, result.status, result.transport, result.error, ctx.user.id, now());
  if (result.status === "Sent") {
    const contact = record.contact ? await liveRecord(ctx, record.contact) : null;
    const link = PEOPLE.has(object) ? { who: recordId } : { what: recordId, ...(contact ? { who: contact.id } : {}) };
    await createRecord(ctx, "task", { subject: `Email: ${finalSubject}`.slice(0, 255), type: "Email", status: "Completed",
      due_date: ymd(new Date()), description: finalBody.slice(0, 32000), ...link }, { system: true, skipAutomation: true });
  }
  return messageFromRow(await ctx.db.get("SELECT * FROM email_messages WHERE org_id = ? AND id = ?", ctx.orgId, id));
}

export async function listOutbox(ctx) {
  const admin = isAdmin(ctx.user);
  const rows = await ctx.db.all(`SELECT m.*, u.name AS sent_by_name, r.name AS record_name FROM email_messages m
    LEFT JOIN users u ON u.id = m.sent_by LEFT JOIN records r ON r.id = m.record_id
    WHERE m.org_id = ? ${admin ? "" : "AND m.sent_by = ?"} ORDER BY m.sent_at DESC, m.id DESC LIMIT 200`,
  ctx.orgId, ...(admin ? [] : [ctx.user.id]));
  return rows.map(messageFromRow);
}

const templateFromRow = (r) => ({ id: r.id, name: r.name, object: r.object, subject: r.subject, body: r.body, updatedAt: r.updated_at });
const templateRow = (ctx, id) => ctx.db.get("SELECT * FROM email_templates WHERE org_id = ? AND id = ?", ctx.orgId, id);

export async function listTemplates(ctx, object) {
  const rows = object
    ? await ctx.db.all("SELECT * FROM email_templates WHERE org_id = ? AND (object IS NULL OR object = ?) ORDER BY name", ctx.orgId, object)
    : await ctx.db.all("SELECT * FROM email_templates WHERE org_id = ? ORDER BY name", ctx.orgId);
  return rows.map(templateFromRow);
}

export async function saveTemplate(ctx, { id, name, object, subject, body }) {
  if (!String(name ?? "").trim()) throw new EmailError("Enter a template name.");
  if (!String(subject ?? "").trim()) throw new EmailError("Enter a subject.");
  if (object) getObject(ctx, object);
  const values = [String(name).trim().slice(0, 120), object || null, String(subject).slice(0, 500), String(body ?? "").slice(0, 100000), now()];
  if (id) {
    if (!(await templateRow(ctx, id))) throw new EmailError("Template not found.");
    await ctx.db.run("UPDATE email_templates SET name = ?, object = ?, subject = ?, body = ?, updated_at = ? WHERE org_id = ? AND id = ?",
      ...values, ctx.orgId, id);
    return templateFromRow(await templateRow(ctx, id));
  }
  const newTemplateId = newId("00X");
  await ctx.db.run("INSERT INTO email_templates (name, object, subject, body, updated_at, org_id, id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ...values, ctx.orgId, newTemplateId, ctx.user.id);
  return templateFromRow(await templateRow(ctx, newTemplateId));
}

export async function deleteTemplate(ctx, id) {
  if (!(await templateRow(ctx, id))) throw new EmailError("Template not found.");
  await ctx.db.run("DELETE FROM email_templates WHERE org_id = ? AND id = ?", ctx.orgId, id);
}
