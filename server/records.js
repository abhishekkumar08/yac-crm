import { newId, now, marks } from "./db.js";
import { compile } from "./expr.js";
import { getObject, objectForId, listAutomations, listValidationRules, SYSTEM_FIELDS, CURRENCY_FIELD } from "./metadata.js";
import { convert } from "./currency.js";
import { displayType, coerce, formatAutonumber, COMPUTED_TYPES } from "../shared/field-types.js";
import { canRead, canEdit, isAdmin } from "./sharing.js";
import { buildQuery } from "./query.js";
import { OPPORTUNITY_STAGES } from "./standard-objects.js";
import { runAutomations } from "./automation.js";
import { afterRecordSave } from "./feed.js";
import { assertUnlocked, clearPending } from "./approvals.js";
import { NotFoundError, ForbiddenError } from "./context.js";
import { assertLimit, assertWritable, bumpUsage } from "./plans.js";

export { NotFoundError, ForbiddenError };

export class ValidationError extends Error {
  constructor(errors) {
    super(Object.values(errors)[0] ?? "This record could not be saved.");
    this.errors = errors;
  }
}

const SYSTEM_KEYS = new Set(["id", "object", "ownerId", "createdAt", "createdBy", "updatedAt", "updatedBy", "deletedAt"]);
const USER_FIELDS = Object.fromEntries(SYSTEM_FIELDS.filter((f) => f.type === "lookup").map((f) => [f.name, f.key]));
const CHUNK = 500;
const MAX_TEXT_JSON = 200000;

const DERIVED_ROLLUPS = [
  { parent: "opportunity", field: "amount", rollup: { child: "opportunity_line_item", via: "opportunity", fn: "sum",
    field: "total_price", filter: null }, onlyWithChildren: true },
];

const blank = (v) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const asText = (v) => (v === undefined || v === null ? null : typeof v === "object" ? JSON.stringify(v) : String(v));

const compiled = new Map();
export function cachedCompile(src) {
  if (!compiled.has(src)) {
    if (compiled.size > 5000) compiled.clear();
    compiled.set(src, compile(src));
  }
  return compiled.get(src);
}
function safeEval(src, record, ctx) {
  try {
    return cachedCompile(src)(record, ctx);
  } catch {
    return null;
  }
}

export function toRecord(row) {
  return {
    ...JSON.parse(row.data), id: row.id, object: row.object, name: row.name, ownerId: row.owner_id,
    createdAt: row.created_at, createdBy: row.created_by, updatedAt: row.updated_at, updatedBy: row.updated_by,
    deletedAt: row.deleted_at,
  };
}

const liveRow = (ctx, id) => ctx.db.get("SELECT * FROM records WHERE org_id = ? AND id = ? AND deleted_at IS NULL", ctx.orgId, id);

export async function liveRecord(ctx, id) {
  const row = id ? await liveRow(ctx, id) : null;
  return row ? toRecord(row) : null;
}

function computeFormulas(meta, rec, today) {
  for (const f of meta.fields) {
    if (f.type === "formula") rec[f.name] = safeEval(f.formula, rec, { today }) ?? null;
  }
  return rec;
}

export async function resolveNames(ctx, ids) {
  const names = new Map();
  const wanted = [...new Set([...ids].filter(Boolean).map(String))];
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const chunk = wanted.slice(i, i + CHUNK);
    const [recs, users] = await Promise.all([
      ctx.db.all(`SELECT id, name FROM records WHERE org_id = ? AND id IN (${marks(chunk)})`, ctx.orgId, ...chunk),
      ctx.db.all(`SELECT id, name FROM users WHERE org_id = ? AND id IN (${marks(chunk)})`, ctx.orgId, ...chunk),
    ]);
    for (const r of recs) names.set(r.id, r.name);
    for (const u of users) names.set(u.id, u.name);
  }
  return names;
}

export async function decorate(ctx, meta, records) {
  const lookups = meta.fields.filter((f) => f.type === "lookup" && !f.system);
  const ids = new Set();
  for (const rec of records) {
    for (const f of meta.fields) if (!f.system && rec[f.name] === undefined) rec[f.name] = null;
    computeFormulas(meta, rec, ctx.today);
    for (const f of lookups) if (rec[f.name]) ids.add(rec[f.name]);
    for (const key of Object.values(USER_FIELDS)) if (rec[key]) ids.add(rec[key]);
  }
  const names = await resolveNames(ctx, ids);
  for (const rec of records) {
    rec.$names = {};
    for (const f of lookups) if (rec[f.name]) rec.$names[f.name] = names.get(rec[f.name]) ?? null;
    for (const [field, key] of Object.entries(USER_FIELDS)) if (rec[key]) rec.$names[field] = names.get(rec[key]) ?? null;
  }
  return records;
}

async function readDecorated(ctx, meta, id) {
  const row = await ctx.db.get("SELECT * FROM records WHERE org_id = ? AND id = ?", ctx.orgId, id);
  return (await decorate(ctx, meta, [toRecord(row)]))[0];
}

async function lookupTargetOk(ctx, field, value) {
  const target = objectForId(ctx, value);
  const allowed = String(field.referenceTo).split(",");
  if (!target || !(allowed.includes("*") || allowed.includes(target))) return false;
  return Boolean(await liveRow(ctx, value));
}

async function displayName(ctx, meta, rec) {
  const byName = new Map(meta.fields.map((f) => [f.name, f]));
  for (const part of meta.nameField.split(",")) {
    const f = byName.get(part);
    const v = rec[part];
    if (blank(v)) continue;
    if (f?.type === "lookup") {
      const n = (await resolveNames(ctx, [v])).get(v);
      if (n) return n;
    } else {
      return String(v).slice(0, 255);
    }
  }
  return null;
}

const CURRENCY_PARENT = { opportunity_line_item: "opportunity", quote: "opportunity", quote_line_item: "quote" };
const CURRENCY_CHILDREN = { opportunity: ["opportunity_line_item", "opportunity"], quote: ["quote_line_item", "quote"] };

async function applyCurrency(ctx, object, rec, before) {
  const settings = ctx.meta.currency;
  if (!settings.multiCurrency) return;
  const children = CURRENCY_CHILDREN[object];
  if (before && children && before[CURRENCY_FIELD] && rec[CURRENCY_FIELD] !== before[CURRENCY_FIELD]
    && await ctx.db.get(`SELECT 1 AS x FROM records WHERE org_id = ? AND object = ? AND deleted_at IS NULL
      AND ${ctx.db.field("data", children[1])} = ? LIMIT 1`, ctx.orgId, children[0], before.id)) {
    throw new ValidationError({ [CURRENCY_FIELD]: "Remove the products before changing the currency." });
  }
  const parentField = CURRENCY_PARENT[object];
  const parent = parentField && rec[parentField] ? await liveRow(ctx, rec[parentField]) : null;
  if (parent) rec[CURRENCY_FIELD] = JSON.parse(parent.data)[CURRENCY_FIELD] ?? rec[CURRENCY_FIELD];
  if (!before && !rec[CURRENCY_FIELD]) {
    const user = await ctx.db.get("SELECT default_currency FROM users WHERE org_id = ? AND id = ?", ctx.orgId, ctx.user.id);
    rec[CURRENCY_FIELD] = user?.default_currency || settings.corporate;
  }
}

function applyObjectRules(object, rec, before, input) {
  if (object === "opportunity" && (!before || before.stage !== rec.stage)) {
    const stage = OPPORTUNITY_STAGES.find((s) => s.value === rec.stage);
    if (stage) {
      if (!("probability" in input)) rec.probability = stage.probability;
      if (!("forecast_category" in input)) rec.forecast_category = stage.forecast;
      rec.is_closed = Boolean(stage.closed);
      rec.is_won = Boolean(stage.won);
    }
  }
  if (object === "case") {
    if (!before) rec.is_closed_on_create = rec.status === "Closed";
    if (rec.status === "Closed" && !rec.closed_date) rec.closed_date = now();
    if (rec.status !== "Closed") rec.closed_date = null;
  }
}

async function nextAutonumber(ctx, object, field) {
  const { db, orgId } = ctx;
  await db.run(`INSERT INTO counters (org_id, object, field, next) VALUES (?, ?, ?, 1) ON CONFLICT DO NOTHING`, orgId, object, field);
  await db.run("UPDATE counters SET next = next + 1 WHERE org_id = ? AND object = ? AND field = ?", orgId, object, field);
  const row = await db.get("SELECT next FROM counters WHERE org_id = ? AND object = ? AND field = ?", orgId, object, field);
  return Number(row.next) - 1;
}

async function prepare(ctx, meta, before, input, { system = false } = {}) {
  const { db } = ctx;
  const errors = {};
  const isNew = !before;
  const fields = meta.fields.filter((f) => !f.system);
  const byName = new Map(fields.map((f) => [f.name, f]));
  const rec = isNew ? { object: meta.name } : { ...before };
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new ValidationError({ _record: "Send the fields as an object." });

  rec.ownerId = isNew ? ctx.user.id : before.ownerId;
  if (input.ownerId !== undefined && input.ownerId !== rec.ownerId) {
    const owner = await db.get("SELECT id FROM users WHERE org_id = ? AND id = ? AND active = 1", ctx.orgId, String(input.ownerId ?? ""));
    if (owner) rec.ownerId = owner.id;
    else errors.owner = "Choose an active user.";
  }

  for (const [key, raw] of Object.entries(input)) {
    if (key.startsWith("$") || SYSTEM_KEYS.has(key)) continue;
    const f = byName.get(key);
    if (!f) { errors._record = `Unknown field ${key}`; continue; }
    if (f.readonly && !system) {
      if (!isNew && same(before[key], raw)) continue;
      errors[key] = `${f.label} is read-only.`;
      continue;
    }
    const c = COMPUTED_TYPES.has(f.type) ? { value: raw } : coerce(f, raw);
    if (c.error) errors[key] = c.error;
    else rec[key] = c.value;
  }

  if (isNew) {
    for (const f of fields) {
      if (rec[f.name] !== undefined || COMPUTED_TYPES.has(f.type)) continue;
      if (f.defaultValue !== null && f.defaultValue !== undefined) {
        const c = coerce(f, f.defaultValue);
        if (!c.error) rec[f.name] = c.value;
      } else if (f.type === "checkbox") {
        rec[f.name] = false;
      }
    }
  }

  for (const f of fields) {
    const v = rec[f.name];
    if (f.type === "lookup" && !blank(v) && !errors[f.name] && (isNew || v !== before[f.name])) {
      if (!(await lookupTargetOk(ctx, f, v))) errors[f.name] = `Choose a valid ${f.label}.`;
    }
  }

  applyObjectRules(meta.name, rec, before, input);
  await applyCurrency(ctx, meta.name, rec, before);

  for (const f of fields) {
    if (f.required && !f.readonly && blank(rec[f.name]) && !errors[f.name]) errors[f.name] = "Complete this field.";
    if (f.unique && !blank(rec[f.name]) && !errors[f.name]) {
      const dup = await db.get(`SELECT 1 AS x FROM records WHERE org_id = ? AND object = ? AND deleted_at IS NULL AND id != ?
        AND lower(${db.field("data", f.name)}) = ?`, ctx.orgId, meta.name, rec.id ?? "", String(rec[f.name]).toLowerCase());
      if (dup) errors[f.name] = "Another record already uses this value.";
    }
  }
  if (Object.keys(errors).length) throw new ValidationError(errors);

  if (isNew) {
    for (const f of fields.filter((x) => x.type === "autonumber")) {
      rec[f.name] = formatAutonumber(f.autonumber?.format ?? "{0000}", await nextAutonumber(ctx, meta.name, f.name));
    }
  }

  computeFormulas(meta, rec, ctx.today);
  rec.name = await displayName(ctx, meta, rec);

  if (!system) {
    for (const rule of await listValidationRules(ctx, meta.name, { activeOnly: true })) {
      if (safeEval(rule.condition, rec, { prior: before, isNew, today: ctx.today })) {
        errors[rule.field ?? "_record"] ??= rule.message;
      }
    }
    if (Object.keys(errors).length) throw new ValidationError(errors);
  }

  const data = {};
  for (const f of fields) if (rec[f.name] !== undefined) data[f.name] = rec[f.name];
  if (rec[CURRENCY_FIELD] !== undefined && data[CURRENCY_FIELD] === undefined) data[CURRENCY_FIELD] = rec[CURRENCY_FIELD];
  if (JSON.stringify(data).length > MAX_TEXT_JSON) throw new ValidationError({ _record: "This record is too large to save." });
  return { rec, data };
}

async function writeHistory(ctx, meta, before, rec) {
  const insert = (field, oldV, newV) => ctx.db.run(`INSERT INTO field_history (org_id, record_id, object, field, old_value, new_value, user_id, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ctx.orgId, rec.id, meta.name, field, oldV, newV, ctx.user.id, at);
  const at = now();
  if (!before) {
    await insert("created", null, null);
    return;
  }
  if (before.ownerId !== rec.ownerId) await insert("owner", before.ownerId, rec.ownerId);
  for (const f of meta.fields) {
    if (f.system || f.type === "formula" || f.type === "rollup") continue;
    if (!same(before[f.name], rec[f.name])) await insert(f.name, asText(before[f.name]), asText(rec[f.name]));
  }
}

function rollupsForChild(ctx, child) {
  const out = [];
  for (const [parent, fields] of ctx.meta.fields) {
    for (const f of fields) if (f.type === "rollup" && f.rollup?.child === child) out.push({ parent, field: f.name, rollup: f.rollup });
  }
  return [...out, ...DERIVED_ROLLUPS.filter((d) => d.rollup.child === child)];
}

async function aggregate(ctx, { rollup, onlyWithChildren }, parent) {
  const rows = await ctx.db.all(`SELECT * FROM records WHERE org_id = ? AND object = ? AND deleted_at IS NULL
    AND ${ctx.db.field("data", rollup.via)} = ?`, ctx.orgId, rollup.child, parent.id);
  const children = rows.map(toRecord).filter((c) => !rollup.filter || safeEval(rollup.filter, c, { today: ctx.today }));
  if (onlyWithChildren && rows.length === 0) return undefined;
  if (rollup.fn === "count") return children.length;
  const childField = getObject(ctx, rollup.child).fields.find((f) => f.name === rollup.field);
  const money = childField && displayType(childField) === "currency";
  const values = children.map((c) => (money ? convert(ctx, c[rollup.field], c[CURRENCY_FIELD], parent[CURRENCY_FIELD]) : c[rollup.field]))
    .filter((v) => v !== null && v !== undefined);
  if (rollup.fn === "sum") return values.reduce((s, v) => s + Number(v), 0);
  if (!values.length) return null;
  if (rollup.fn === "avg") return values.reduce((s, v) => s + Number(v), 0) / values.length;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return rollup.fn === "min" ? sorted[0] : sorted[sorted.length - 1];
}

async function refreshParents(ctx, child, before, after) {
  for (const def of rollupsForChild(ctx, child)) {
    const parentIds = new Set([before?.[def.rollup.via], after?.[def.rollup.via]].filter(Boolean));
    for (const parentId of parentIds) {
      const parentRow = await liveRow(ctx, parentId);
      if (!parentRow || parentRow.object !== def.parent) continue;
      const parent = toRecord(parentRow);
      const value = await aggregate(ctx, def, parent);
      if (value === undefined || same(parent[def.field], value)) continue;
      await updateRecord(ctx, def.parent, parentId, { [def.field]: value }, { system: true, skipAutomation: true, skipFeed: true });
    }
  }
}

async function afterSave(ctx, meta, before, rec, opts) {
  await writeHistory(ctx, meta, before, rec);
  if (!opts.skipFeed) await afterRecordSave(ctx, meta, before, rec);
  await refreshParents(ctx, meta.name, before, rec);
  if (!opts.skipAutomation && (await listAutomations(ctx, meta.name)).some((r) => r.active)) {
    await runAutomations(ctx, meta.name, before, await readDecorated(ctx, meta, rec.id));
  }
}

export async function createRecord(ctx, object, values = {}, opts = {}) {
  const meta = getObject(ctx, object);
  if (!opts.system) {
    assertWritable(ctx);
    if (ctx.user.profile === "readonly") throw new ForbiddenError("Your profile is read-only.");
    await assertLimit(ctx, "records");
  }
  const out = await ctx.db.tx(async () => {
    const { rec, data } = await prepare(ctx, meta, null, values, opts);
    rec.id = newId(meta.prefix);
    const at = now();
    await ctx.db.run(`INSERT INTO records (org_id, id, object, name, owner_id, data, created_at, created_by, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ctx.orgId, rec.id, object, rec.name, rec.ownerId, JSON.stringify(data), at,
    ctx.user.id, at, ctx.user.id);
    await afterSave(ctx, meta, null, rec, opts);
    return readDecorated(ctx, meta, rec.id);
  });
  bumpUsage(ctx.orgId, "records", 1);
  return out;
}

export async function updateRecord(ctx, object, id, patch = {}, opts = {}) {
  const meta = getObject(ctx, object);
  if (!opts.system) assertWritable(ctx);
  return ctx.db.tx(async () => {
    const row = await liveRow(ctx, id);
    if (!row || row.object !== object) throw new NotFoundError("Record not found.");
    const before = toRecord(row);
    if (!opts.system && !canEdit(ctx, before)) throw new ForbiddenError("You can't edit this record.");
    if (!opts.system) await assertUnlocked(ctx, id);
    const { rec, data } = await prepare(ctx, meta, before, patch, opts);
    const changed = rec.ownerId !== before.ownerId || rec.name !== before.name
      || meta.fields.some((f) => !f.system && !same(before[f.name], rec[f.name]));
    if (!changed) return readDecorated(ctx, meta, id);
    await ctx.db.run("UPDATE records SET name = ?, owner_id = ?, data = ?, updated_at = ?, updated_by = ? WHERE org_id = ? AND id = ?",
      rec.name, rec.ownerId, JSON.stringify(data), now(), ctx.user.id, ctx.orgId, id);
    await afterSave(ctx, meta, before, rec, opts);
    return readDecorated(ctx, meta, id);
  });
}

export async function getRecord(ctx, object, id) {
  const meta = getObject(ctx, object);
  const row = await liveRow(ctx, id);
  if (!row || row.object !== object) throw new NotFoundError("Record not found.");
  const rec = toRecord(row);
  if (!canRead(ctx, rec)) throw new ForbiddenError("You don't have access to this record.");
  return (await decorate(ctx, meta, [rec]))[0];
}

export async function listRecords(ctx, object, opts = {}) {
  const meta = getObject(ctx, object);
  const q = buildQuery(ctx, { object, today: ctx.today, ...opts });
  const [rows, count] = await Promise.all([ctx.db.all(q.sql, ...q.params), ctx.db.get(q.countSql, ...q.countParams)]);
  return { records: await decorate(ctx, meta, rows.map(toRecord)), total: Number(count.n) };
}

function cascadeTargets(ctx, object) {
  const out = [];
  for (const [child, fields] of ctx.meta.fields) {
    for (const f of fields) {
      if (f.type === "lookup" && f.cascade && String(f.referenceTo).split(",").includes(object)) out.push({ object: child, name: f.name });
    }
  }
  return out;
}

async function softDelete(ctx, row, at, parentId, removed) {
  await ctx.db.run("UPDATE records SET deleted_at = ?, deleted_by = ?, deleted_parent = ? WHERE org_id = ? AND id = ?",
    at, ctx.user.id, parentId, ctx.orgId, row.id);
  removed.push(toRecord(row));
  await clearPending(ctx, row.id);
  for (const t of cascadeTargets(ctx, row.object)) {
    const kids = await ctx.db.all(`SELECT * FROM records WHERE org_id = ? AND object = ? AND deleted_at IS NULL
      AND ${ctx.db.field("data", t.name)} = ?`, ctx.orgId, t.object, row.id);
    for (const kid of kids) {
      await assertUnlocked(ctx, kid.id);
      await softDelete(ctx, kid, at, row.id, removed);
    }
  }
}

export async function deleteRecord(ctx, object, id) {
  assertWritable(ctx);
  await ctx.db.tx(async () => {
    const row = await liveRow(ctx, id);
    if (!row || row.object !== object) throw new NotFoundError("Record not found.");
    if (!canEdit(ctx, toRecord(row))) throw new ForbiddenError("You can't delete this record.");
    await assertUnlocked(ctx, id);
    const removed = [];
    await softDelete(ctx, row, now(), null, removed);
    for (const rec of removed) await refreshParents(ctx, rec.object, rec, null);
    bumpUsage(ctx.orgId, "records", -removed.length);
  });
}

async function undelete(ctx, row, restored) {
  await ctx.db.run("UPDATE records SET deleted_at = NULL, deleted_by = NULL, deleted_parent = NULL WHERE org_id = ? AND id = ?",
    ctx.orgId, row.id);
  restored.push(toRecord({ ...row, deleted_at: null }));
  for (const kid of await ctx.db.all("SELECT * FROM records WHERE org_id = ? AND deleted_parent = ?", ctx.orgId, row.id)) {
    await undelete(ctx, kid, restored);
  }
}

export async function restoreRecord(ctx, id) {
  assertWritable(ctx);
  return ctx.db.tx(async () => {
    const row = await ctx.db.get(`SELECT * FROM records WHERE org_id = ? AND id = ? AND deleted_at IS NOT NULL
      AND deleted_parent IS NULL`, ctx.orgId, id);
    if (!row) throw new NotFoundError("That record isn't in the recycle bin.");
    if (!canEdit(ctx, toRecord(row))) throw new ForbiddenError("You can't restore this record.");
    const restored = [];
    await undelete(ctx, row, restored);
    for (const rec of restored) await refreshParents(ctx, rec.object, null, rec);
    bumpUsage(ctx.orgId, "records", restored.length);
    return getRecord(ctx, row.object, id);
  });
}

export async function recycleBin(ctx) {
  const admin = isAdmin(ctx.user);
  const rows = await ctx.db.all(`SELECT r.id, r.object, r.name, r.deleted_at, r.deleted_by, u.name AS deleted_by_name
    FROM records r LEFT JOIN users u ON u.id = r.deleted_by
    WHERE r.org_id = ? AND r.deleted_at IS NOT NULL AND r.deleted_parent IS NULL ${admin ? "" : "AND r.deleted_by = ?"}
    ORDER BY r.deleted_at DESC LIMIT 500`, ctx.orgId, ...(admin ? [] : [ctx.user.id]));
  return rows.map((r) => ({ id: r.id, object: r.object, objectLabel: ctx.meta.byName.get(r.object)?.label ?? r.object,
    name: r.name, deletedAt: r.deleted_at, deletedBy: r.deleted_by, deletedByName: r.deleted_by_name }));
}

export async function relatedLists(ctx, object, id) {
  const meta = getObject(ctx, object);
  await getRecord(ctx, object, id);
  const out = [];
  for (const r of meta.layout.related) {
    if (!ctx.meta.byName.has(r.object)) continue;
    const page = await listRecords(ctx, r.object, { filters: [{ field: r.field, op: "eq", value: id }], limit: 6,
      sort: { field: "updated_at", dir: "desc" } });
    out.push({ ...r, label: r.label ?? getObject(ctx, r.object).plural, ...page });
  }
  return out;
}

const ACTIVITY_LINKS = { task: ["what", "who"], event: ["what", "who"], note: ["what"] };

export async function timeline(ctx, id) {
  const objects = Object.keys(ACTIVITY_LINKS);
  const linked = await ctx.db.all(`SELECT id, object FROM records WHERE org_id = ? AND deleted_at IS NULL
    AND object IN (${marks(objects)}) AND (${ctx.db.field("data", "what")} = ? OR ${ctx.db.field("data", "who")} = ?)`,
  ctx.orgId, ...objects, id, id);
  const seen = new Map();
  for (const object of objects) {
    const ids = linked.filter((r) => r.object === object).map((r) => r.id);
    if (!ids.length) continue;
    for (const rec of (await listRecords(ctx, object, { ids, limit: null })).records) seen.set(rec.id, rec);
  }
  const when = (r) => (r.object === "event" ? r.start : r.object === "task" ? r.due_date ?? r.createdAt : r.createdAt) ?? "";
  return [...seen.values()].sort((a, b) => (when(b) > when(a) ? 1 : when(b) < when(a) ? -1 : 0));
}

export async function fieldHistory(ctx, id) {
  const row = await ctx.db.get("SELECT * FROM records WHERE org_id = ? AND id = ?", ctx.orgId, id);
  if (!row) throw new NotFoundError("Record not found.");
  if (!canRead(ctx, toRecord(row))) throw new ForbiddenError("You don't have access to this record.");
  const meta = getObject(ctx, row.object);
  const byName = new Map(meta.fields.map((f) => [f.name, f]));
  const rows = await ctx.db.all(`SELECT h.*, u.name AS user_name FROM field_history h LEFT JOIN users u ON u.id = h.user_id
    WHERE h.org_id = ? AND h.record_id = ? ORDER BY h.id DESC LIMIT 500`, ctx.orgId, id);
  const lookupIds = rows.filter((h) => h.field === "owner" || byName.get(h.field)?.type === "lookup").flatMap((h) => [h.old_value, h.new_value]);
  const names = await resolveNames(ctx, lookupIds);
  return rows.map((h) => ({
    id: Number(h.id), field: h.field, fieldLabel: h.field === "created" ? "Created" : byName.get(h.field)?.label ?? h.field,
    oldValue: h.old_value, newValue: h.new_value, oldName: names.get(h.old_value) ?? null,
    newName: names.get(h.new_value) ?? null, userId: h.user_id, userName: h.user_name, at: h.at,
  }));
}
