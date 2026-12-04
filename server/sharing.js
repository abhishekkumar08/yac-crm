import { isAdminProfile, ctxForUserId } from "./context.js";

export const isAdmin = (user) => isAdminProfile(user?.profile);

const sharingOf = (ctx, object) => ctx.meta.byName.get(object)?.sharing;
const hasPrivateFlag = (ctx, object) => (ctx.meta.fields.get(object) ?? []).some((f) => f.name === "is_private");

function chainOf(ctx) {
  if (!ctx.chain) throw new Error("Sharing context missing for a non-admin user.");
  return ctx.chain;
}

export function visibilityClause(ctx, object, alias = "r") {
  if (isAdmin(ctx.user)) return { sql: "", params: [] };
  const privateObject = sharingOf(ctx, object) === "private";
  if (!privateObject && !hasPrivateFlag(ctx, object)) return { sql: "", params: [] };
  const ids = chainOf(ctx);
  const inChain = `${alias}.owner_id IN (${ids.map(() => "?").join(", ")})`;
  if (privateObject) return { sql: inChain, params: ids };
  return { sql: `(coalesce(${ctx.db.bool(`${alias}.data`, "is_private")}, 0) = 0 OR ${inChain})`, params: ids };
}

export function canRead(ctx, record) {
  if (isAdmin(ctx.user)) return true;
  if (!record.is_private && sharingOf(ctx, record.object) !== "private") return true;
  return chainOf(ctx).includes(record.ownerId);
}

export function canEdit(ctx, record) {
  if (isAdmin(ctx.user)) return true;
  if (ctx.user.profile === "readonly") return false;
  if (!record.is_private && sharingOf(ctx, record.object) === "public_rw") return true;
  return chainOf(ctx).includes(record.ownerId);
}

export async function userCanRead(ctx, userId, record) {
  const other = await ctxForUserId(ctx, userId);
  return Boolean(other) && canRead(other, record);
}
