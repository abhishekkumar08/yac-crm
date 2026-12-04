import { newId, json, parse } from "./db.js";
import { check } from "./expr.js";
import { FIELD_TYPES, NUMERIC_TYPES } from "../shared/field-types.js";
import { STANDARD_OBJECTS, APPS } from "./standard-objects.js";
import { bumpMeta, isAdminProfile } from "./context.js";
import { assertFeature, assertLimit } from "./plans.js";

export { APPS };

export class MetadataError extends Error {}

export const SYSTEM_FIELDS = [
  { name: "owner", label: "Owner", type: "lookup", referenceTo: "user", column: "owner_id", key: "ownerId" },
  { name: "created_by", label: "Created By", type: "lookup", referenceTo: "user", column: "created_by", key: "createdBy" },
  { name: "created_at", label: "Created Date", type: "datetime", column: "created_at", key: "createdAt" },
  { name: "updated_by", label: "Last Modified By", type: "lookup", referenceTo: "user", column: "updated_by", key: "updatedBy" },
  { name: "updated_at", label: "Last Modified Date", type: "datetime", column: "updated_at", key: "updatedAt" },
].map((f) => ({ ...f, system: true, readonly: true, required: false, custom: false }));

const RESERVED = new Set(["id", "object", "data", "owner_id", "deleted_at", "deleted_by", "record_type", "org_id",
  ...SYSTEM_FIELDS.map((f) => f.name)]);
export const FILTER_OPS = ["eq", "ne", "contains", "starts", "gt", "gte", "lt", "lte", "in", "blank", "notblank"];
const SHARING = ["public_rw", "public_ro", "private"];
const ROLLUP_FNS = ["count", "sum", "min", "max", "avg"];
const TRIGGERS = ["create", "update", "create_or_update"];
export const CURRENCY_FIELD = "currency_iso_code";

const slug = (label) => {
  const s = String(label ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  if (!s) throw new MetadataError("Enter a label.");
  return /^[0-9]/.test(s) ? `x_${s}` : s;
};

async function insertField(db, orgId, object, def, sort) {
  await db.run(`INSERT INTO fields (org_id, object, name, label, type, required, is_unique, picklist, reference_to, cascade,
      formula, rollup, autonumber, default_value, searchable, custom, readonly, return_type, help, sort)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  orgId, object, def.name, def.label, def.type, def.required ? 1 : 0, def.unique ? 1 : 0, json(def.picklist),
  def.referenceTo ?? null, def.cascade ? 1 : 0, def.formula ?? null, json(def.rollup), json(def.autonumber ? { format: def.autonumber.format } : null),
  def.defaultValue ?? null, def.searchable ? 1 : 0, def.custom ? 1 : 0, def.readonly ? 1 : 0,
  def.returnType ?? null, def.help ?? null, sort);
  if (def.type === "autonumber") {
    await db.run(`INSERT INTO counters (org_id, object, field, next) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      orgId, object, def.name, Number(def.autonumber?.next ?? 1));
  }
}

async function insertView(db, orgId, object, view, ownerId = null) {
  const id = newId("00B");
  const pos = (await db.get("SELECT coalesce(max(position), 0) + 1 AS n FROM list_views WHERE org_id = ? AND object = ?", orgId, object)).n;
  await db.run(`INSERT INTO list_views (org_id, id, object, name, owner_id, shared, scope, filters, columns, sort, kanban_field, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, orgId, id, object, view.name, ownerId, view.shared === false ? 0 : 1,
  view.scope ?? "all", json(view.filters ?? []), json(view.columns ?? []), json(view.sort ?? null), view.kanbanField ?? null, pos);
  return id;
}

async function insertRule(db, orgId, object, rule) {
  const id = newId("03d");
  await db.run(`INSERT INTO validation_rules (org_id, id, object, name, condition, message, field, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, orgId, id, object, rule.name, rule.condition, rule.message, rule.field ?? null,
  rule.active === false ? 0 : 1);
  return id;
}

async function insertStandardObject(db, orgId, o, sort) {
  await db.run(`INSERT INTO objects (org_id, name, label, plural, prefix, custom, name_field, path_field, icon, sort)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`, orgId, o.name, o.label, o.plural, o.prefix, o.nameField ?? "name",
  o.pathField ?? null, o.icon ?? null, sort);
  for (const [j, fd] of o.fields.entries()) await insertField(db, orgId, o.name, fd, j);
  await db.run("INSERT INTO layouts (org_id, object, sections, related, highlights) VALUES (?, ?, ?, ?, ?)",
    orgId, o.name, json(o.layout.sections), json(o.layout.related), json(o.layout.highlights));
  for (const v of o.views) await insertView(db, orgId, o.name, v);
  for (const r of o.rules ?? []) await insertRule(db, orgId, o.name, r);
}

async function addMissingField(db, orgId, o, fd) {
  const sort = (await db.get("SELECT coalesce(max(sort), 0) + 1 AS n FROM fields WHERE org_id = ? AND object = ?", orgId, o.name)).n;
  await insertField(db, orgId, o.name, fd, sort);
  const layout = await db.get("SELECT sections FROM layouts WHERE org_id = ? AND object = ?", orgId, o.name);
  const sections = parse(layout?.sections, []);
  if (sections.some((sec) => sec.fields.includes(fd.name))) return;
  const home = o.layout.sections.find((sec) => sec.fields.includes(fd.name))?.label;
  const target = sections.find((sec) => sec.label === home) ?? sections[0];
  if (!target) return;
  target.fields.push(fd.name);
  await db.run("UPDATE layouts SET sections = ? WHERE org_id = ? AND object = ?", json(sections), orgId, o.name);
}

export async function syncStandardMetadata(db, orgId) {
  return db.tx(async () => {
    const existing = new Set((await db.all("SELECT name FROM objects WHERE org_id = ?", orgId)).map((r) => r.name));
    const fieldRows = await db.all("SELECT object, name FROM fields WHERE org_id = ?", orgId);
    const added = new Set();
    let changed = false;
    for (const [i, o] of STANDARD_OBJECTS.entries()) {
      if (!existing.has(o.name)) {
        await insertStandardObject(db, orgId, o, i);
        added.add(o.name);
        changed = true;
        continue;
      }
      const have = new Set(fieldRows.filter((f) => f.object === o.name).map((f) => f.name));
      for (const fd of o.fields) {
        if (!have.has(fd.name)) {
          await addMissingField(db, orgId, o, fd);
          changed = true;
        }
      }
    }
    if (added.size) {
      for (const o of STANDARD_OBJECTS) {
        if (added.has(o.name)) continue;
        const wanted = o.layout.related.filter((r) => added.has(r.object));
        if (!wanted.length) continue;
        const related = parse((await db.get("SELECT related FROM layouts WHERE org_id = ? AND object = ?", orgId, o.name))?.related, []);
        await db.run("UPDATE layouts SET related = ? WHERE org_id = ? AND object = ?", json([...related, ...wanted]), orgId, o.name);
      }
    }
    if (changed) await db.run("UPDATE orgs SET meta_version = meta_version + 1 WHERE id = ?", orgId);
    return changed;
  });
}

export function listObjects(ctx) {
  return ctx.meta.objects;
}

export function objectExists(ctx, name) {
  return ctx.meta.byName.has(name);
}

export function getFields(ctx, object) {
  return ctx.meta.fields.get(object) ?? [];
}

function currencyFieldFor(ctx, object) {
  return { object, name: CURRENCY_FIELD, label: "Record Currency", type: "picklist",
    picklist: ctx.meta.currencies.filter((c) => c.active).map((c) => c.isoCode),
    required: false, unique: false, readonly: false, custom: false, searchable: false, referenceTo: null, sort: 9999 };
}

export function getObject(ctx, name) {
  const built = ctx.meta.built.get(name);
  if (built) return built;
  const obj = ctx.meta.byName.get(name);
  if (!obj) throw new MetadataError(`Unknown object ${name}`);
  const layout = ctx.meta.layouts.get(name) ?? { sections: [], related: [], highlights: [] };
  let sections = layout.sections;
  const currencyField = ctx.meta.currency.multiCurrency ? [currencyFieldFor(ctx, name)] : [];
  if (currencyField.length && sections.length && !sections.some((s) => s.fields.includes(CURRENCY_FIELD))) {
    sections = [{ ...sections[0], fields: [...sections[0].fields, CURRENCY_FIELD] }, ...sections.slice(1)];
  }
  const out = {
    ...obj,
    fields: [...getFields(ctx, name), ...currencyField, ...SYSTEM_FIELDS.map((f) => ({ ...f, object: name }))],
    layout: { sections, related: layout.related, highlights: layout.highlights },
  };
  ctx.meta.built.set(name, out);
  return out;
}

export function objectForId(ctx, id) {
  return ctx.meta.byPrefix.get(String(id ?? "").slice(0, 3)) ?? null;
}

const fieldNamesOf = (ctx, object) => getObject(ctx, object).fields.map((f) => f.name);

function requireField(ctx, object, name) {
  if (!fieldNamesOf(ctx, object).includes(name)) throw new MetadataError(`Unknown field ${name} on ${object}`);
}

function checkExpr(ctx, object, src) {
  const result = check(src, fieldNamesOf(ctx, object));
  if (!result.ok) throw new MetadataError(result.error);
}

function nextPrefix(ctx) {
  const used = new Set(ctx.meta.objects.map((o) => o.prefix));
  for (let n = 0; n < 36 * 36; n++) {
    const p = `a${n.toString(36).padStart(2, "0")}`;
    if (!used.has(p)) return p;
  }
  throw new MetadataError("No object prefixes left.");
}

export async function createObject(ctx, { label, plural, description, nameType = "text", nameFormat, nameLabel, sharing }) {
  if (!plural) throw new MetadataError("Enter a plural label.");
  const name = `${slug(label)}__c`;
  if (objectExists(ctx, name)) throw new MetadataError(`Object ${name} already exists.`);
  if (sharing && !SHARING.includes(sharing)) throw new MetadataError("Unknown sharing setting.");
  await assertLimit(ctx, "customObjects");
  const { db, orgId } = ctx;
  await db.tx(async () => {
    const sort = (await db.get("SELECT coalesce(max(sort), 0) + 1 AS n FROM objects WHERE org_id = ?", orgId)).n;
    await db.run(`INSERT INTO objects (org_id, name, label, plural, prefix, custom, name_field, sharing, icon, description, sort)
      VALUES (?, ?, ?, ?, ?, 1, 'name', ?, 'shapes', ?, ?)`, orgId, name, String(label).slice(0, 80), String(plural).slice(0, 80),
    nextPrefix(ctx), sharing ?? "public_rw", description ?? null, sort);
    const nameField = nameType === "autonumber"
      ? { name: "name", label: nameLabel ?? `${label} Number`, type: "autonumber",
        autonumber: { format: nameFormat || "{0000}", next: 1 }, searchable: true }
      : { name: "name", label: nameLabel ?? `${label} Name`, type: "text", required: true, searchable: true };
    if (nameField.type === "autonumber" && !/\{0+\}/.test(nameField.autonumber.format)) {
      throw new MetadataError("Autonumber format needs a {0000} part.");
    }
    await insertField(db, orgId, name, nameField, 0);
    await db.run("INSERT INTO layouts (org_id, object, sections, related, highlights) VALUES (?, ?, ?, '[]', '[]')",
      orgId, name, json([{ label: "Information", fields: ["name"] }]));
    await insertView(db, orgId, name, { name: `All ${plural}`, columns: ["name", "owner", "updated_at"] });
    await bumpMeta(ctx);
  });
  return getObject(ctx, name);
}

export async function updateObject(ctx, name, patch) {
  getObject(ctx, name);
  if (patch.sharing !== undefined && !SHARING.includes(patch.sharing)) throw new MetadataError("Unknown sharing setting.");
  if (patch.pathField) requireField(ctx, name, patch.pathField);
  const cols = { label: "label", plural: "plural", description: "description", sharing: "sharing", pathField: "path_field", icon: "icon" };
  await ctx.db.tx(async () => {
    for (const [key, col] of Object.entries(cols)) {
      if (patch[key] !== undefined) await ctx.db.run(`UPDATE objects SET ${col} = ? WHERE org_id = ? AND name = ?`, patch[key], ctx.orgId, name);
    }
    await bumpMeta(ctx);
  });
  return getObject(ctx, name);
}

function validateFieldDef(ctx, object, def) {
  if (!FIELD_TYPES.includes(def.type)) throw new MetadataError(`Unknown field type ${def.type}`);
  if (!String(def.label ?? "").trim() || String(def.label).length > 80) throw new MetadataError("Enter a label of up to 80 characters.");
  if (["picklist", "multipicklist"].includes(def.type)) {
    const values = (def.picklist ?? []).map((v) => String(v).trim()).filter(Boolean);
    if (!values.length) throw new MetadataError("A picklist needs at least one value.");
    if (new Set(values).size !== values.length) throw new MetadataError("Picklist values must be unique.");
    if (values.length > 500) throw new MetadataError("A picklist can have up to 500 values.");
    def.picklist = values;
  }
  if (def.type === "lookup") {
    const targets = String(def.referenceTo ?? "").split(",").filter(Boolean);
    if (!targets.length) throw new MetadataError("Choose the object this field looks up.");
    for (const t of targets) if (t !== "*" && !objectExists(ctx, t)) throw new MetadataError(`Unknown object ${t}`);
  }
  if (def.type === "formula") {
    if (!def.formula) throw new MetadataError("Enter a formula.");
    checkExpr(ctx, object, def.formula);
    if (!["text", "number", "currency", "percent", "date", "checkbox"].includes(def.returnType)) {
      throw new MetadataError("Choose what the formula returns.");
    }
  }
  if (def.type === "rollup") validateRollup(ctx, object, def);
  if (def.type === "autonumber") {
    const format = def.autonumber?.format ?? "{0000}";
    if (!/\{0+\}/.test(format)) throw new MetadataError("Autonumber format needs a {0000} part.");
    def.autonumber = { format, next: Number(def.autonumber?.next ?? 1) };
  }
}

function validateRollup(ctx, object, def) {
  const r = def.rollup ?? {};
  if (!objectExists(ctx, r.child)) throw new MetadataError(`Unknown object ${r.child}`);
  const via = getFields(ctx, r.child).find((x) => x.name === r.via);
  if (!via || via.type !== "lookup" || !via.referenceTo.split(",").includes(object)) {
    throw new MetadataError(`${r.child}.${r.via} does not look up ${object}`);
  }
  if (!ROLLUP_FNS.includes(r.fn)) throw new MetadataError(`Unknown roll-up function ${r.fn}`);
  if (r.fn !== "count") {
    const target = getFields(ctx, r.child).find((x) => x.name === r.field);
    const type = target && (target.type === "formula" ? target.returnType : target.type);
    if (!target || !(NUMERIC_TYPES.has(type) || (["min", "max"].includes(r.fn) && type === "date"))) {
      throw new MetadataError("Choose a number, currency or percent field to summarize.");
    }
  }
  if (r.filter) checkExpr(ctx, r.child, r.filter);
  def.rollup = { child: r.child, via: r.via, fn: r.fn, field: r.fn === "count" ? null : r.field, filter: r.filter || null };
  def.returnType = def.returnType ?? (r.fn === "count" ? "number" : getFields(ctx, r.child)
    .find((x) => x.name === r.field)?.type === "currency" ? "currency" : "number");
}

export async function createField(ctx, object, input) {
  getObject(ctx, object);
  const name = input.name ?? `${slug(input.label)}__c`;
  if (RESERVED.has(name)) throw new MetadataError(`${name} is a reserved name.`);
  if (!input.label) throw new MetadataError("Enter a label.");
  if (fieldNamesOf(ctx, object).includes(name)) throw new MetadataError(`Field ${name} already exists.`);
  const def = { ...input, name, custom: true };
  validateFieldDef(ctx, object, def);
  const { db, orgId } = ctx;
  await db.tx(async () => {
    const sort = (await db.get("SELECT coalesce(max(sort), 0) + 1 AS n FROM fields WHERE org_id = ? AND object = ?", orgId, object)).n;
    await insertField(db, orgId, object, def, sort);
    const sections = getObject(ctx, object).layout.sections.map((s) => ({ ...s, fields: [...s.fields] }))
      .map((s) => ({ ...s, fields: s.fields.filter((f) => f !== CURRENCY_FIELD) }));
    if (sections.length) sections[0].fields.push(name);
    else sections.push({ label: "Information", fields: [name] });
    await db.run("UPDATE layouts SET sections = ? WHERE org_id = ? AND object = ?", json(sections), orgId, object);
    await bumpMeta(ctx);
  });
  return getObject(ctx, object).fields.find((x) => x.name === name);
}

export async function updateField(ctx, object, name, patch) {
  const field = getFields(ctx, object).find((x) => x.name === name);
  if (!field) throw new MetadataError(`Unknown field ${name} on ${object}`);
  if (patch.type !== undefined && patch.type !== field.type) throw new MetadataError("You cannot change a field's type.");
  const next = { ...field, ...patch };
  validateFieldDef(ctx, object, next);
  await ctx.db.tx(async () => {
    await ctx.db.run(`UPDATE fields SET label = ?, required = ?, is_unique = ?, picklist = ?, formula = ?, rollup = ?,
        autonumber = ?, default_value = ?, searchable = ?, help = ?, return_type = ?, reference_to = ?
      WHERE org_id = ? AND object = ? AND name = ?`, next.label, next.required ? 1 : 0, next.unique ? 1 : 0, json(next.picklist),
    next.formula ?? null, json(next.rollup), json(next.autonumber ? { format: next.autonumber.format } : null),
    next.defaultValue ?? null, next.searchable ? 1 : 0, next.help ?? null, next.returnType ?? null, next.referenceTo ?? null,
    ctx.orgId, object, name);
    await bumpMeta(ctx);
  });
  return getFields(ctx, object).find((x) => x.name === name);
}

export async function deleteField(ctx, object, name) {
  const field = getFields(ctx, object).find((x) => x.name === name);
  if (!field) throw new MetadataError(`Unknown field ${name} on ${object}`);
  if (!field.custom) throw new MetadataError("You cannot delete a standard field.");
  const { db, orgId } = ctx;
  await db.tx(async () => {
    await db.run("DELETE FROM fields WHERE org_id = ? AND object = ? AND name = ?", orgId, object, name);
    const layout = getObject(ctx, object).layout;
    const sections = layout.sections.map((s) => ({ ...s, fields: s.fields.filter((x) => x !== name && x !== CURRENCY_FIELD) }));
    const highlights = layout.highlights.filter((x) => x !== name);
    await db.run("UPDATE layouts SET sections = ?, highlights = ? WHERE org_id = ? AND object = ?",
      json(sections), json(highlights), orgId, object);
    for (const v of await db.all("SELECT * FROM list_views WHERE org_id = ? AND object = ?", orgId, object)) {
      const columns = parse(v.columns, []).filter((c) => c !== name);
      const filters = parse(v.filters, []).filter((x) => x.field !== name);
      const sort = parse(v.sort)?.field === name ? null : parse(v.sort);
      await db.run("UPDATE list_views SET columns = ?, filters = ?, sort = ? WHERE id = ?", json(columns), json(filters), json(sort), v.id);
    }
    await bumpMeta(ctx);
  });
}

export async function saveLayout(ctx, object, { sections = [], related = [], highlights = [] }) {
  const names = fieldNamesOf(ctx, object);
  for (const s of sections) {
    if (!s.label) throw new MetadataError("Every section needs a label.");
    for (const fname of s.fields ?? []) if (!names.includes(fname)) throw new MetadataError(`Unknown field ${fname}`);
  }
  for (const fname of highlights) if (!names.includes(fname)) throw new MetadataError(`Unknown field ${fname}`);
  for (const r of related) {
    if (!objectExists(ctx, r.object)) throw new MetadataError(`Unknown object ${r.object}`);
    requireField(ctx, r.object, r.field);
    for (const c of r.columns ?? []) requireField(ctx, r.object, c);
  }
  await ctx.db.tx(async () => {
    await ctx.db.run("UPDATE layouts SET sections = ?, related = ?, highlights = ? WHERE org_id = ? AND object = ?",
      json(sections.map((s) => ({ label: String(s.label).slice(0, 80), fields: (s.fields ?? []).filter((f) => f !== CURRENCY_FIELD) }))),
      json(related), json(highlights), ctx.orgId, object);
    await bumpMeta(ctx);
  });
  return getObject(ctx, object).layout;
}

function viewFromRow(r) {
  return {
    id: r.id, object: r.object, name: r.name, ownerId: r.owner_id, shared: Boolean(r.shared), scope: r.scope,
    filters: parse(r.filters, []), columns: parse(r.columns, []), sort: parse(r.sort), kanbanField: r.kanban_field,
  };
}

function validateView(ctx, object, view) {
  if (!view.name || String(view.name).length > 80) throw new MetadataError("Enter a view name of up to 80 characters.");
  if (view.scope && !["all", "mine"].includes(view.scope)) throw new MetadataError("Unknown scope.");
  for (const flt of view.filters ?? []) {
    requireField(ctx, object, flt.field);
    if (!FILTER_OPS.includes(flt.op)) throw new MetadataError(`Unknown filter operator ${flt.op}`);
  }
  for (const c of view.columns ?? []) requireField(ctx, object, c);
  if (view.sort?.field) requireField(ctx, object, view.sort.field);
  if (view.kanbanField) requireField(ctx, object, view.kanbanField);
}

export async function listViews(ctx, object) {
  return (await ctx.db.all(`SELECT * FROM list_views WHERE org_id = ? AND object = ? AND (shared = 1 OR owner_id = ?)
    ORDER BY position, id`, ctx.orgId, object, ctx.user.id)).map(viewFromRow);
}

export async function getListView(ctx, id) {
  const row = await ctx.db.get("SELECT * FROM list_views WHERE org_id = ? AND id = ?", ctx.orgId, id);
  if (!row || (!row.shared && row.owner_id !== ctx.user.id && !isAdmin(ctx.user))) throw new MetadataError("List view not found.");
  return viewFromRow(row);
}

export const isAdmin = (user) => isAdminProfile(user?.profile);
export const canManage = (user, ownerId) => isAdmin(user) || (Boolean(ownerId) && ownerId === user.id);

export async function createListView(ctx, view) {
  getObject(ctx, view.object);
  validateView(ctx, view.object, view);
  const id = await insertView(ctx.db, ctx.orgId, view.object, view, ctx.user.id);
  return getListView(ctx, id);
}

export async function updateListView(ctx, id, patch) {
  const view = await getListView(ctx, id);
  if (!canManage(ctx.user, view.ownerId)) throw new MetadataError("You are not allowed to change this view.");
  const next = { ...view, ...patch };
  validateView(ctx, view.object, next);
  await ctx.db.run(`UPDATE list_views SET name = ?, shared = ?, scope = ?, filters = ?, columns = ?, sort = ?, kanban_field = ?
    WHERE org_id = ? AND id = ?`, next.name, next.shared ? 1 : 0, next.scope, json(next.filters), json(next.columns),
  json(next.sort), next.kanbanField ?? null, ctx.orgId, id);
  return getListView(ctx, id);
}

export async function deleteListView(ctx, id) {
  const view = await getListView(ctx, id);
  if (!canManage(ctx.user, view.ownerId)) throw new MetadataError("You are not allowed to delete this view.");
  await ctx.db.run("DELETE FROM list_views WHERE org_id = ? AND id = ?", ctx.orgId, id);
}

const ruleFromRow = (r) => ({ id: r.id, object: r.object, name: r.name, condition: r.condition, message: r.message,
  field: r.field, active: Boolean(r.active) });

export async function listValidationRules(ctx, object, { activeOnly = false } = {}) {
  getObject(ctx, object);
  return (await ctx.db.all(`SELECT * FROM validation_rules WHERE org_id = ? AND object = ? ${activeOnly ? "AND active = 1" : ""}
    ORDER BY name`, ctx.orgId, object)).map(ruleFromRow);
}

function validateRule(ctx, rule) {
  getObject(ctx, rule.object);
  if (!rule.name) throw new MetadataError("Enter a rule name.");
  if (!rule.message) throw new MetadataError("Enter an error message.");
  checkExpr(ctx, rule.object, rule.condition);
  if (rule.field) requireField(ctx, rule.object, rule.field);
}

const ruleRow = async (ctx, id) => ctx.db.get("SELECT * FROM validation_rules WHERE org_id = ? AND id = ?", ctx.orgId, id);

export async function createValidationRule(ctx, rule) {
  validateRule(ctx, rule);
  const id = await insertRule(ctx.db, ctx.orgId, rule.object, rule);
  return ruleFromRow(await ruleRow(ctx, id));
}

export async function updateValidationRule(ctx, id, patch) {
  const row = await ruleRow(ctx, id);
  if (!row) throw new MetadataError("Validation rule not found.");
  const next = { ...ruleFromRow(row), ...patch, object: row.object };
  validateRule(ctx, next);
  await ctx.db.run("UPDATE validation_rules SET name = ?, condition = ?, message = ?, field = ?, active = ? WHERE org_id = ? AND id = ?",
    next.name, next.condition, next.message, next.field ?? null, next.active ? 1 : 0, ctx.orgId, id);
  return ruleFromRow(await ruleRow(ctx, id));
}

export async function deleteValidationRule(ctx, id) {
  if (!(await ruleRow(ctx, id))) throw new MetadataError("Validation rule not found.");
  await ctx.db.run("DELETE FROM validation_rules WHERE org_id = ? AND id = ?", ctx.orgId, id);
}

const automationFromRow = (r) => ({ id: r.id, object: r.object, name: r.name, trigger: r.trigger,
  criteria: r.criteria, actions: parse(r.actions, []), active: Boolean(r.active) });

function validateAutomation(ctx, a) {
  getObject(ctx, a.object);
  if (!a.name) throw new MetadataError("Enter a rule name.");
  if (!TRIGGERS.includes(a.trigger)) throw new MetadataError("Choose when the rule runs.");
  checkExpr(ctx, a.object, a.criteria || "TRUE");
  if (!a.actions?.length) throw new MetadataError("Add at least one action.");
  const fields = getObject(ctx, a.object).fields;
  for (const act of a.actions) {
    if (act.type === "set_field") {
      const target = fields.find((x) => x.name === act.field);
      if (!target || target.readonly) throw new MetadataError(`${act.field} cannot be set by automation.`);
      checkExpr(ctx, a.object, act.value);
    } else if (act.type === "create_task") {
      if (!act.subject) throw new MetadataError("A task action needs a subject.");
    } else {
      throw new MetadataError(`Unknown action ${act.type}`);
    }
  }
}

export async function listAutomations(ctx, object) {
  const rows = object
    ? await ctx.db.all("SELECT * FROM automations WHERE org_id = ? AND object = ? ORDER BY name", ctx.orgId, object)
    : await ctx.db.all("SELECT * FROM automations WHERE org_id = ? ORDER BY object, name", ctx.orgId);
  return rows.map(automationFromRow);
}

const automationRow = (ctx, id) => ctx.db.get("SELECT * FROM automations WHERE org_id = ? AND id = ?", ctx.orgId, id);

export async function createAutomation(ctx, a, { skipPlan = false } = {}) {
  if (!skipPlan) assertFeature(ctx, "automation");
  validateAutomation(ctx, a);
  const id = newId("301");
  await ctx.db.run("INSERT INTO automations (org_id, id, object, name, trigger, criteria, actions, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ctx.orgId, id, a.object, a.name, a.trigger, a.criteria || "TRUE", json(a.actions), a.active === false ? 0 : 1);
  return automationFromRow(await automationRow(ctx, id));
}

export async function updateAutomation(ctx, id, patch) {
  assertFeature(ctx, "automation");
  const row = await automationRow(ctx, id);
  if (!row) throw new MetadataError("Automation rule not found.");
  const next = { ...automationFromRow(row), ...patch, object: row.object };
  validateAutomation(ctx, next);
  await ctx.db.run("UPDATE automations SET name = ?, trigger = ?, criteria = ?, actions = ?, active = ? WHERE org_id = ? AND id = ?",
    next.name, next.trigger, next.criteria || "TRUE", json(next.actions), next.active ? 1 : 0, ctx.orgId, id);
  return automationFromRow(await automationRow(ctx, id));
}

export async function deleteAutomation(ctx, id) {
  if (!(await automationRow(ctx, id))) throw new MetadataError("Automation rule not found.");
  await ctx.db.run("DELETE FROM automations WHERE org_id = ? AND id = ?", ctx.orgId, id);
}
