import { bumpMeta } from "./context.js";
import { assertFeature } from "./plans.js";

export class CurrencyError extends Error {}

const ISO = /^[A-Z]{3}$/;

export async function getSetting(ctx, key, fallback) {
  const row = await ctx.db.get("SELECT value FROM org_settings WHERE org_id = ? AND key = ?", ctx.orgId, key);
  return row ? JSON.parse(row.value) : fallback;
}

export async function setSetting(ctx, key, value) {
  await ctx.db.run(`INSERT INTO org_settings (org_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT (org_id, key) DO UPDATE SET value = excluded.value`, ctx.orgId, key, JSON.stringify(value));
}

export const getSettings = (ctx) => ctx.meta.currency;
export const listCurrencies = (ctx) => ctx.meta.currencies;
export const activeCodes = (ctx) => ctx.meta.currencies.filter((c) => c.active).map((c) => c.isoCode);

export async function saveCurrencies(ctx, { multiCurrency, corporate, currencies = [] }) {
  if (!Array.isArray(currencies) || currencies.length > 200) throw new CurrencyError("Send up to 200 currencies.");
  if (multiCurrency) assertFeature(ctx, "multiCurrency");
  for (const c of currencies) {
    if (!ISO.test(c.isoCode ?? "")) throw new CurrencyError(`${c.isoCode} is not a three-letter currency code.`);
    if (!(Number(c.rate) > 0)) throw new CurrencyError(`Enter a conversion rate above 0 for ${c.isoCode}.`);
  }
  const corp = currencies.find((c) => c.isoCode === corporate);
  if (multiCurrency && (!corp || !corp.active)) throw new CurrencyError("The corporate currency must be active.");
  const base = corp ? Number(corp.rate) : 1;
  await ctx.db.tx(async () => {
    for (const c of currencies) {
      await ctx.db.run(`INSERT INTO currencies (org_id, iso_code, name, rate, active) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (org_id, iso_code) DO UPDATE SET name = excluded.name, rate = excluded.rate, active = excluded.active`,
      ctx.orgId, c.isoCode, String(c.name || c.isoCode).slice(0, 80), c.isoCode === corporate ? 1 : Number(c.rate) / base, c.active ? 1 : 0);
    }
    await setSetting(ctx, "currency", { multiCurrency: Boolean(multiCurrency), corporate: corporate || "USD" });
    await bumpMeta(ctx);
  });
  return { ...getSettings(ctx), currencies: listCurrencies(ctx) };
}

const round = (n) => Math.round(n * 100) / 100;

export function convert(ctx, amount, from, to) {
  if (amount === null || amount === undefined || amount === "") return null;
  const settings = ctx.meta.currency;
  const source = from || settings.corporate;
  const target = to || settings.corporate;
  if (!settings.multiCurrency || source === target) return Number(amount);
  const r = new Map(ctx.meta.currencies.map((c) => [c.isoCode, c.rate]));
  if (!r.has(source) || !r.has(target)) return Number(amount);
  return round((Number(amount) / r.get(source)) * r.get(target));
}

export const toCorporate = (ctx, amount, from) => convert(ctx, amount, from, ctx.meta.currency.corporate);
