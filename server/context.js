import { parse } from "./db.js";

export class NotFoundError extends Error {}
export class ForbiddenError extends Error {}

const cache = new Map();

const bool = (v) => Boolean(v);
const COMPUTED = new Set(["formula", "rollup", "autonumber"]);

export function fieldFromRow(r) {
  return {
    object: r.object, name: r.name, label: r.label, type: r.type, required: bool(r.required),
    unique: bool(r.is_unique), picklist: parse(r.picklist), referenceTo: r.reference_to, cascade: bool(r.cascade),
    formula: r.formula, rollup: parse(r.rollup), autonumber: parse(r.autonumber), defaultValue: r.default_value,
    searchable: bool(r.searchable), custom: bool(r.custom), readonly: bool(r.readonly) || COMPUTED.has(r.type),
    returnType: r.return_type, help: r.help, sort: r.sort,
  };
}

export function objectFromRow(r) {
  return {
    name: r.name, label: r.label, plural: r.plural, prefix: r.prefix, custom: bool(r.custom),
    nameField: r.name_field, sharing: r.sharing, pathField: r.path_field, icon: r.icon, description: r.description,
    sort: r.sort,
  };
}

export async function loadMeta(db, orgId, version) {
  const [objects, fields, layouts, settings, currencies] = await Promise.all([
    db.all("SELECT * FROM objects WHERE org_id = ? ORDER BY custom, sort, label", orgId),
    db.all("SELECT * FROM fields WHERE org_id = ? ORDER BY object, sort", orgId),
    db.all("SELECT * FROM layouts WHERE org_id = ?", orgId),
    db.get("SELECT value FROM org_settings WHERE org_id = ? AND key = 'currency'", orgId),
    db.all("SELECT * FROM currencies WHERE org_id = ? ORDER BY iso_code", orgId),
  ]);
  const meta = {
    version,
    objects: objects.map(objectFromRow),
    fields: new Map(),
    layouts: new Map(layouts.map((l) => [l.object, {
      sections: parse(l.sections, []), related: parse(l.related, []), highlights: parse(l.highlights, []),
    }])),
    currency: { multiCurrency: false, corporate: "USD", ...parse(settings?.value, {}) },
    currencies: currencies.map((c) => ({ isoCode: c.iso_code, name: c.name, rate: Number(c.rate), active: bool(c.active) })),
    built: new Map(),
  };
  meta.byName = new Map(meta.objects.map((o) => [o.name, o]));
  meta.byPrefix = new Map(meta.objects.map((o) => [o.prefix, o.name]));
  for (const f of fields) {
    if (!meta.fields.has(f.object)) meta.fields.set(f.object, []);
    meta.fields.get(f.object).push(fieldFromRow(f));
  }
  return meta;
}

export async function metaFor(db, org) {
  const hit = cache.get(org.id);
  if (hit && hit.version === org.meta_version) return hit;
  const meta = await loadMeta(db, org.id, org.meta_version);
  cache.set(org.id, meta);
  return meta;
}

export async function subordinateUserIds(db, orgId, user) {
  const rows = await db.all(`
    WITH RECURSIVE below(id) AS (
      SELECT id FROM roles WHERE org_id = ? AND parent_id = ?
      UNION SELECT r.id FROM roles r JOIN below b ON r.parent_id = b.id WHERE r.org_id = ?
    )
    SELECT id FROM users WHERE org_id = ? AND role_id IN (SELECT id FROM below) AND id != ?`,
  orgId, user.roleId ?? null, orgId, orgId, user.id);
  return [user.id, ...rows.map((r) => r.id)];
}

export const isAdminProfile = (profile) => profile === "owner" || profile === "admin";

export async function loadOrg(db, id) {
  return (await db.get("SELECT * FROM orgs WHERE id = ?", id)) ?? null;
}

export function userFromRow(r) {
  return r ? { id: r.id, name: r.name, email: r.email, roleId: r.role_id, profile: r.profile, orgId: r.org_id } : null;
}

export async function makeCtx(db, orgOrId, user, extra = {}) {
  const org = typeof orgOrId === "string" ? await loadOrg(db, orgOrId) : orgOrId;
  if (!org) throw new NotFoundError("Organization not found.");
  const ctx = { db, org, orgId: org.id, user, meta: await metaFor(db, org), ...extra };
  ctx.chain = user && !isAdminProfile(user.profile) ? await subordinateUserIds(db, org.id, user) : null;
  return ctx;
}

export async function bumpMeta(ctx) {
  await ctx.db.run("UPDATE orgs SET meta_version = meta_version + 1 WHERE id = ?", ctx.orgId);
  const row = await ctx.db.get("SELECT meta_version FROM orgs WHERE id = ?", ctx.orgId);
  ctx.org = { ...ctx.org, meta_version: row.meta_version };
  ctx.meta = await loadMeta(ctx.db, ctx.orgId, row.meta_version);
  cache.set(ctx.orgId, ctx.meta);
}

export function forgetOrg(orgId) {
  cache.delete(orgId);
}

export function asUser(ctx, user) {
  return { ...ctx, user, chain: null };
}

export async function ctxForUserId(ctx, userId) {
  const row = await ctx.db.get("SELECT * FROM users WHERE org_id = ? AND id = ? AND active = 1", ctx.orgId, userId);
  if (!row) return null;
  const user = userFromRow(row);
  return { ...ctx, user, chain: isAdminProfile(user.profile) ? null : await subordinateUserIds(ctx.db, ctx.orgId, user) };
}
