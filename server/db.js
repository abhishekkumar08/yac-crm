import { randomBytes } from "node:crypto";

export const now = () => new Date().toISOString();
export const newId = (prefix = "") => prefix + randomBytes(8).toString("hex").slice(0, 15 - prefix.length);
export const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
export const parse = (v, fallback = null) => {
  if (v === null || v === undefined || v === "") return fallback;
  return typeof v === "string" ? JSON.parse(v) : v;
};
export const marks = (list) => list.map(() => "?").join(", ") || "NULL";
