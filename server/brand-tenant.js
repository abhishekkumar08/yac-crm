import { parse } from "./db.js";
import { hasFeature } from "./plans.js";

export class BrandError extends Error {}

const HEX = /^#[0-9a-fA-F]{6}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TEXT_MAX = 80;

export function brandOf(org) {
  const b = parse(org?.brand, {});
  const displayName = b.displayName || org?.name || "";
  return {
    displayName,
    accent: b.accent ?? null,
    logoLight: b.logoLight ?? null,
    logoDark: b.logoDark ?? null,
    favicon: b.favicon ?? null,
    emailSenderName: b.emailSenderName || displayName,
    supportEmail: b.supportEmail ?? null,
    supportUrl: b.supportUrl ?? null,
    customDomain: b.customDomain ?? null,
    poweredBy: b.poweredBy !== false,
  };
}

export function publicBrand(org) {
  const b = brandOf(org);
  const logo = (variant, id) => (id ? `/api/public/orgs/${org.slug}/logo/${variant}?v=${id}` : null);
  return { ...b, logoLight: logo("light", b.logoLight), logoDark: logo("dark", b.logoDark), favicon: logo("favicon", b.favicon),
    customDomain: undefined };
}

export function validateBrand(ctx, input) {
  const current = brandOf(ctx.org);
  const next = { ...parse(ctx.org.brand, {}) };
  const text = (key) => {
    if (input[key] === undefined) return;
    const v = String(input[key] ?? "").trim();
    if (v.length > TEXT_MAX) throw new BrandError(`Keep ${key} under ${TEXT_MAX} characters.`);
    next[key] = v || null;
  };
  text("displayName");
  text("emailSenderName");
  if (input.accent !== undefined) {
    if (input.accent && !HEX.test(input.accent)) throw new BrandError("Use a colour like #1d4ed8.");
    next.accent = input.accent ? input.accent.toLowerCase() : null;
  }
  if (input.supportEmail !== undefined) {
    if (input.supportEmail && !EMAIL.test(input.supportEmail)) throw new BrandError("Enter a valid support email.");
    next.supportEmail = input.supportEmail || null;
  }
  if (input.supportUrl !== undefined) {
    if (input.supportUrl && !/^https:\/\/[^\s]+$/.test(input.supportUrl)) throw new BrandError("The support link must start with https://.");
    next.supportUrl = input.supportUrl || null;
  }
  if (input.customDomain !== undefined) {
    const d = String(input.customDomain ?? "").trim().toLowerCase();
    if (d && !DOMAIN.test(d)) throw new BrandError("Enter a domain like crm.example.com.");
    if (d && !hasFeature(ctx, "customDomain")) throw new BrandError("Custom domains need the Enterprise plan.");
    next.customDomain = d || null;
  }
  if (input.poweredBy !== undefined) {
    if (input.poweredBy === false && current.poweredBy && !hasFeature(ctx, "removePoweredBy")) {
      throw new BrandError("Hiding \"Powered by YAC\" needs the Growth plan or higher.");
    }
    next.poweredBy = Boolean(input.poweredBy);
  }
  return next;
}
