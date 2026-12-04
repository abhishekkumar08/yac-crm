const GB = 1024 ** 3;

export const FEATURES = {
  automation: "Automation rules",
  approvals: "Approval processes",
  multiCurrency: "Multiple currencies",
  sso: "Single sign-on (OIDC/SAML)",
  removePoweredBy: "Hide \"Powered by YAC\"",
  auditExport: "Audit log export",
  customDomain: "Custom domain",
};

// Prices are proposals for the owner (see docs/PRICING.md); amounts here only drive the mock billing provider.
export const PLANS = [
  { id: "trial", name: "Free trial", public: false, priceMonthly: { INR: 0, USD: 0 },
    limits: { seats: 5, records: 5000, storageBytes: 1 * GB, customObjects: 5 },
    features: ["automation", "approvals", "multiCurrency"] },
  { id: "starter", name: "Starter", public: true, priceMonthly: { INR: 49900, USD: 900 },
    limits: { seats: 10, records: 25000, storageBytes: 5 * GB, customObjects: 5 },
    features: [] },
  { id: "growth", name: "Growth", public: true, priceMonthly: { INR: 129900, USD: 2400 },
    limits: { seats: 50, records: 250000, storageBytes: 50 * GB, customObjects: 25 },
    features: ["automation", "approvals", "multiCurrency", "removePoweredBy"] },
  { id: "enterprise", name: "Enterprise", public: true, priceMonthly: { INR: 249900, USD: 4500 },
    limits: { seats: null, records: null, storageBytes: 500 * GB, customObjects: null },
    features: ["automation", "approvals", "multiCurrency", "removePoweredBy", "sso", "auditExport", "customDomain"] },
];

export const planById = (id) => PLANS.find((p) => p.id === id) ?? PLANS[0];

export class PlanError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

const LIMIT_TEXT = {
  seats: "Your plan's user seats are all in use.",
  records: "Your plan's record limit is reached.",
  storageBytes: "Your plan's file storage is full.",
  customObjects: "Your plan's custom object limit is reached.",
};

export function assertWritable(ctx) {
  const ent = ctx.entitlement;
  if (ent?.readOnly) throw new PlanError(ent.readOnlyReason, { code: "READ_ONLY", reason: ent.readOnlyCode });
}

export function hasFeature(ctx, feature) {
  return Boolean(ctx.entitlement?.features?.includes(feature));
}

export function assertFeature(ctx, feature) {
  if (!ctx.entitlement) return;
  if (!hasFeature(ctx, feature)) {
    throw new PlanError(`${FEATURES[feature] ?? feature} is not included in your plan. Upgrade to use it.`,
      { code: "FEATURE_LOCKED", feature });
  }
}

const usageCache = new Map();
const USAGE_TTL_MS = 30000;

export async function usage(ctx, { fresh = false } = {}) {
  const hit = usageCache.get(ctx.orgId);
  if (!fresh && hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.value;
  const [seats, invites, records, storage] = await Promise.all([
    ctx.db.get("SELECT count(*) AS n FROM users WHERE org_id = ? AND active = 1 AND deleted_at IS NULL", ctx.orgId),
    ctx.db.get("SELECT count(*) AS n FROM invites WHERE org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
      ctx.orgId, new Date().toISOString()),
    ctx.db.get("SELECT count(*) AS n FROM records WHERE org_id = ? AND deleted_at IS NULL", ctx.orgId),
    ctx.db.get("SELECT coalesce(sum(size), 0) AS n FROM files WHERE org_id = ? AND deleted_at IS NULL", ctx.orgId),
  ]);
  const value = {
    seats: Number(seats.n) + Number(invites.n), records: Number(records.n), storageBytes: Number(storage.n),
    customObjects: ctx.meta.objects.filter((o) => o.custom).length,
  };
  usageCache.set(ctx.orgId, { at: Date.now(), value });
  return value;
}

export function bumpUsage(orgId, key, by) {
  const hit = usageCache.get(orgId);
  if (hit) hit.value[key] += by;
}

export function forgetUsage(orgId) {
  usageCache.delete(orgId);
}

export async function assertLimit(ctx, key, adding = 1) {
  const limit = ctx.entitlement?.limits?.[key];
  if (limit === null || limit === undefined) return;
  const used = await usage(ctx, { fresh: key === "seats" || key === "customObjects" });
  if (used[key] + adding > limit) {
    throw new PlanError(LIMIT_TEXT[key], { code: "PLAN_LIMIT", limit: key, used: used[key], max: limit });
  }
}

export function publicCatalogue() {
  return PLANS.map((p) => ({ id: p.id, name: p.name, public: p.public, priceMonthly: p.priceMonthly, limits: p.limits,
    features: p.features }));
}
