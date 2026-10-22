import { BRAND } from "@/brand.js";

const money = new Intl.NumberFormat(BRAND.LOCALE, { style: "currency", currency: BRAND.CURRENCY, maximumFractionDigits: 2 });
const moneyShort = new Intl.NumberFormat(BRAND.LOCALE, { style: "currency", currency: BRAND.CURRENCY, notation: "compact", maximumFractionDigits: 1 });
const number = new Intl.NumberFormat(BRAND.LOCALE, { maximumFractionDigits: 2 });
const dateFmt = new Intl.DateTimeFormat(BRAND.LOCALE, { year: "numeric", month: "short", day: "numeric" });
const dateTimeFmt = new Intl.DateTimeFormat(BRAND.LOCALE, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const timeFmt = new Intl.DateTimeFormat(BRAND.LOCALE, { hour: "numeric", minute: "2-digit" });

export const formatMoney = (v) => money.format(Number(v ?? 0));
export const formatMoneyShort = (v) => moneyShort.format(Number(v ?? 0));
export const formatNumber = (v) => number.format(Number(v ?? 0));
export const formatDate = (s) => (s ? dateFmt.format(new Date(`${String(s).slice(0, 10)}T00:00:00`)) : "");
export const formatDateTime = (s) => (s ? dateTimeFmt.format(new Date(s)) : "");
export const formatTime = (s) => (s ? timeFmt.format(new Date(s)) : "");

export function displayType(field) {
  return field.type === "formula" || field.type === "rollup" ? field.returnType || "number" : field.type;
}

export function formatPlain(field, value, names = {}) {
  if (value === null || value === undefined || value === "") return "";
  switch (displayType(field)) {
    case "currency": return formatMoney(value);
    case "percent": return `${formatNumber(value)}%`;
    case "number": return formatNumber(value);
    case "date": return formatDate(value);
    case "datetime": return formatDateTime(value);
    case "checkbox": return value ? "Yes" : "No";
    case "multipicklist": return Array.isArray(value) ? value.join("; ") : String(value);
    case "lookup": return names[field.name] ?? value;
    default: return String(value);
  }
}

export const pad = (n) => String(n).padStart(2, "0");
export const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function fieldValueOf(record, field) {
  const system = { owner: "ownerId", created_by: "createdBy", updated_by: "updatedBy", created_at: "createdAt", updated_at: "updatedAt" };
  return field.system ? record[system[field.name]] : record[field.name];
}
