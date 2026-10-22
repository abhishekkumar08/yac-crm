import { BRAND } from "@/brand.js";
import { COPY } from "@/copy.js";
import { displayType } from "@shared/field-types.js";

export { pad, ymd } from "@shared/dates.js";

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

export { displayType };

export function formatPlain(field, value, names = {}) {
  if (value === null || value === undefined || value === "") return "";
  switch (displayType(field)) {
    case "currency": return formatMoney(value);
    case "percent": return `${formatNumber(value)}%`;
    case "number": return formatNumber(value);
    case "date": return formatDate(value);
    case "datetime": return formatDateTime(value);
    case "checkbox": return value ? COPY.COMMON.YES : COPY.COMMON.NO;
    case "multipicklist": return Array.isArray(value) ? value.join("; ") : String(value);
    case "lookup": return names[field.name] ?? value;
    default: return String(value);
  }
}

export const fieldValueOf = (record, field) => record[field.key ?? field.name];
