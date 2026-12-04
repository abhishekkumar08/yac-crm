import { openSqlite } from "./sqlite.js";
import { openPostgres, openPglite } from "./postgres.js";

export { ddl } from "./sql.js";

export async function openStore(url) {
  const target = String(url ?? ":memory:");
  if (/^postgres(ql)?:\/\//.test(target)) return openPostgres(target);
  if (target.startsWith("pglite:")) return openPglite(target.slice("pglite:".length) || undefined);
  return openSqlite(target.replace(/^sqlite:/, ""));
}

export function storeUrlFromEnv(defaultFile) {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  return process.env.CRM_DB ?? defaultFile;
}
