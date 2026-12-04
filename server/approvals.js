import { newId, now, marks } from "./db.js";
import { check } from "./expr.js";
import { getObject } from "./metadata.js";
import { getRecord, updateRecord, resolveNames, cachedCompile, ForbiddenError } from "./records.js";
import { canEdit, isAdmin } from "./sharing.js";
import { notify } from "./notifications.js";
import { assertFeature, assertWritable } from "./plans.js";

export class ApprovalError extends Error {}

const parse = (v) => JSON.parse(v ?? "[]");
const processFromRow = (r) => ({ id: r.id, object: r.object, name: r.name, criteria: r.criteria, approverType: r.approver_type,
  approverId: r.approver_id, lockRecord: Boolean(r.lock_record), approveActions: parse(r.approve_actions),
  rejectActions: parse(r.reject_actions), active: Boolean(r.active), sort: r.sort });
const requestFromRow = (r) => ({ id: r.id, processId: r.process_id, object: r.object, recordId: r.record_id, status: r.status,
  submittedBy: r.submitted_by, approverId: r.approver_id, submittedAt: r.submitted_at, decidedAt: r.decided_at });

function checkExpr(fields, src) {
  const result = check(src, fields.map((f) => f.name));
  if (!result.ok) throw new ApprovalError(result.error);
}

function validateActions(fields, actions = []) {
  if (!Array.isArray(actions)) throw new ApprovalError("Field updates must be a list.");
  for (const a of actions) {
    const target = fields.find((f) => f.name === a.field);
    if (!target || target.readonly || target.system) throw new ApprovalError(`${a.field} cannot be set by an approval.`);
    checkExpr(fields, a.value);
  }
}

export async function listProcesses(ctx, object) {
  const rows = object
    ? await ctx.db.all("SELECT * FROM approval_processes WHERE org_id = ? AND object = ? ORDER BY sort, name", ctx.orgId, object)
    : await ctx.db.all("SELECT * FROM approval_processes WHERE org_id = ? ORDER BY object, sort, name", ctx.orgId);
  return rows.map(processFromRow);
}

const processRow = (ctx, id) => ctx.db.get("SELECT * FROM approval_processes WHERE org_id = ? AND id = ?", ctx.orgId, id);

export async function saveProcess(ctx, def, { skipPlan = false } = {}) {
  if (!skipPlan) assertFeature(ctx, "approvals");
  const { fields } = getObject(ctx, def.object);
  if (!String(def.name ?? "").trim()) throw new ApprovalError("Enter a process name.");
  checkExpr(fields, def.criteria || "TRUE");
  if (!["manager", "user"].includes(def.approverType)) throw new ApprovalError("Choose who approves.");
  if (def.approverType === "user"
    && !(await ctx.db.get("SELECT 1 AS x FROM users WHERE org_id = ? AND id = ? AND active = 1", ctx.orgId, String(def.approverId ?? "")))) {
    throw new ApprovalError("Choose the approver.");
  }
  validateActions(fields, def.approveActions);
  validateActions(fields, def.rejectActions);
  const values = [def.object, def.name.trim(), def.criteria || "TRUE", def.approverType, def.approverType === "user" ? def.approverId : null,
    def.lockRecord === false ? 0 : 1, JSON.stringify(def.approveActions ?? []), JSON.stringify(def.rejectActions ?? []),
    def.active === false ? 0 : 1, Number(def.sort ?? 0)];
  if (def.id) {
    if (!(await processRow(ctx, def.id))) throw new ApprovalError("Approval process not found.");
    await ctx.db.run(`UPDATE approval_processes SET object = ?, name = ?, criteria = ?, approver_type = ?, approver_id = ?,
      lock_record = ?, approve_actions = ?, reject_actions = ?, active = ?, sort = ? WHERE org_id = ? AND id = ?`, ...values, ctx.orgId, def.id);
    return processFromRow(await processRow(ctx, def.id));
  }
  const id = newId("04a");
  await ctx.db.run(`INSERT INTO approval_processes (object, name, criteria, approver_type, approver_id, lock_record, approve_actions,
    reject_actions, active, sort, org_id, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...values, ctx.orgId, id);
  return processFromRow(await processRow(ctx, id));
}

export async function deleteProcess(ctx, id) {
  if (!(await processRow(ctx, id))) throw new ApprovalError("Approval process not found.");
  if (await ctx.db.get("SELECT 1 AS x FROM approval_requests WHERE org_id = ? AND process_id = ? AND status = 'pending'", ctx.orgId, id)) {
    throw new ApprovalError("Some records are still waiting on this process.");
  }
  await ctx.db.run("DELETE FROM approval_processes WHERE org_id = ? AND id = ?", ctx.orgId, id);
}

async function managerOf(ctx, userId) {
  return (await ctx.db.get(`SELECT u.id FROM users me JOIN roles r ON r.id = me.role_id JOIN users u ON u.role_id = r.parent_id
    WHERE me.org_id = ? AND me.id = ? AND u.org_id = me.org_id AND u.active = 1 ORDER BY u.name LIMIT 1`, ctx.orgId, userId))?.id ?? null;
}

const pendingRow = (ctx, recordId) => ctx.db.get("SELECT * FROM approval_requests WHERE org_id = ? AND record_id = ? AND status = 'pending'",
  ctx.orgId, recordId);
const userName = async (ctx, id) => (await ctx.db.get("SELECT name FROM users WHERE org_id = ? AND id = ?", ctx.orgId, id))?.name ?? "";
const linkFor = (object, id) => `/r/${object}/${id}`;

async function addHistory(ctx, requestId, action, actorId, comment) {
  await ctx.db.run("INSERT INTO approval_history (org_id, request_id, action, actor_id, comment, at) VALUES (?, ?, ?, ?, ?, ?)",
    ctx.orgId, requestId, action, actorId, comment ? String(comment).slice(0, 2000) : null, now());
}

const requestById = async (ctx, id) => requestFromRow(await ctx.db.get("SELECT * FROM approval_requests WHERE org_id = ? AND id = ?", ctx.orgId, id));

export async function submit(ctx, object, recordId, comment) {
  assertWritable(ctx);
  const record = await getRecord(ctx, object, recordId);
  if (!canEdit(ctx, record)) throw new ForbiddenError("You can't submit a record you can't edit.");
  if (await pendingRow(ctx, recordId)) throw new ApprovalError("This record is already waiting for approval.");
  const process = (await listProcesses(ctx, object)).find((p) => p.active && cachedCompile(p.criteria)(record, { today: ctx.today }));
  if (!process) throw new ApprovalError("No approval process applies to this record.");
  const approverId = process.approverType === "user" ? process.approverId : await managerOf(ctx, ctx.user.id);
  if (!approverId) throw new ApprovalError("There's no manager to approve this. Ask an admin to set your role.");
  return ctx.db.tx(async () => {
    const id = newId("04i");
    await ctx.db.run(`INSERT INTO approval_requests (org_id, id, process_id, object, record_id, status, submitted_by, approver_id, submitted_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`, ctx.orgId, id, process.id, object, recordId, ctx.user.id, approverId, now());
    await addHistory(ctx, id, "submitted", ctx.user.id, comment);
    await notify(ctx, approverId, { type: "approval", title: `${await userName(ctx, ctx.user.id)} requested approval for ${record.name ?? ""}`,
      body: comment || null, link: linkFor(object, recordId) });
    return requestById(ctx, id);
  });
}

async function pendingRequest(ctx, requestId) {
  const row = await ctx.db.get("SELECT * FROM approval_requests WHERE org_id = ? AND id = ? AND status = 'pending'", ctx.orgId, requestId);
  if (!row) throw new ApprovalError("That approval request is no longer pending.");
  return row;
}

export async function decide(ctx, requestId, decision, comment) {
  assertWritable(ctx);
  if (!["approve", "reject"].includes(decision)) throw new ApprovalError("Choose approve or reject.");
  const row = await pendingRequest(ctx, requestId);
  if (row.approver_id !== ctx.user.id && !isAdmin(ctx.user)) throw new ApprovalError("Only the approver can decide on this request.");
  const process = processFromRow(await processRow(ctx, row.process_id));
  const status = decision === "approve" ? "approved" : "rejected";
  return ctx.db.tx(async () => {
    await ctx.db.run("UPDATE approval_requests SET status = ?, decided_at = ? WHERE org_id = ? AND id = ?", status, now(), ctx.orgId, requestId);
    await addHistory(ctx, requestId, status, ctx.user.id, comment);
    const record = await getRecord({ ...ctx, user: { ...ctx.user, profile: "admin" } }, row.object, row.record_id);
    const patch = Object.fromEntries((decision === "approve" ? process.approveActions : process.rejectActions)
      .map((a) => [a.field, cachedCompile(a.value)(record, { today: ctx.today })]));
    if (Object.keys(patch).length) await updateRecord(ctx, row.object, row.record_id, patch, { system: true });
    await notify(ctx, row.submitted_by, { type: "approval", title: `${record.name ?? ""} was ${status}`, body: comment || null,
      link: linkFor(row.object, row.record_id) });
    return requestById(ctx, requestId);
  });
}

export async function recall(ctx, requestId, comment) {
  const row = await pendingRequest(ctx, requestId);
  if (row.submitted_by !== ctx.user.id && !isAdmin(ctx.user)) throw new ApprovalError("Only the submitter or an admin can recall this request.");
  await ctx.db.run("UPDATE approval_requests SET status = 'recalled', decided_at = ? WHERE org_id = ? AND id = ?", now(), ctx.orgId, requestId);
  await addHistory(ctx, requestId, "recalled", ctx.user.id, comment);
}

export async function pendingFor(ctx) {
  const rows = await ctx.db.all(`SELECT q.*, r.name AS record_name FROM approval_requests q JOIN records r ON r.id = q.record_id
    WHERE q.org_id = ? AND q.status = 'pending' AND q.approver_id = ? AND r.deleted_at IS NULL ORDER BY q.submitted_at`, ctx.orgId, ctx.user.id);
  const names = await resolveNames(ctx, rows.map((r) => r.submitted_by));
  return rows.map((r) => ({ ...requestFromRow(r), recordName: r.record_name, submittedByName: names.get(r.submitted_by) ?? null }));
}

export async function historyFor(ctx, object, recordId) {
  await getRecord(ctx, object, recordId);
  const requests = await ctx.db.all("SELECT * FROM approval_requests WHERE org_id = ? AND record_id = ? ORDER BY submitted_at DESC, id DESC",
    ctx.orgId, recordId);
  const ids = requests.map((r) => r.id);
  const steps = ids.length ? await ctx.db.all(`SELECT * FROM approval_history WHERE org_id = ? AND request_id IN (${marks(ids)}) ORDER BY id`,
    ctx.orgId, ...ids) : [];
  const names = await resolveNames(ctx, [...requests.map((r) => r.approver_id), ...steps.map((s) => s.actor_id)]);
  return requests.map((r) => ({
    ...requestFromRow(r), approverName: names.get(r.approver_id) ?? null,
    steps: steps.filter((s) => s.request_id === r.id).map((s) => ({ action: s.action, actorId: s.actor_id,
      actorName: names.get(s.actor_id) ?? null, comment: s.comment, at: s.at })),
  }));
}

export async function clearPending(ctx, recordId) {
  const row = await pendingRow(ctx, recordId);
  if (!row) return;
  await ctx.db.run("UPDATE approval_requests SET status = 'recalled', decided_at = ? WHERE org_id = ? AND id = ?", now(), ctx.orgId, row.id);
  await addHistory(ctx, row.id, "recalled", ctx.user.id, "Record deleted");
}

export async function assertUnlocked(ctx, recordId) {
  const row = await pendingRow(ctx, recordId);
  if (!row || isAdmin(ctx.user) || row.approver_id === ctx.user.id) return;
  const lock = (await ctx.db.get("SELECT lock_record FROM approval_processes WHERE org_id = ? AND id = ?", ctx.orgId, row.process_id))?.lock_record;
  if (lock) throw new ForbiddenError("This record is locked while it waits for approval.");
}
