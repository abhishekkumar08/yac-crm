import { ddl } from "../store/index.js";
import * as initial from "./001-initial.js";
import { importLegacy, isLegacySqlite } from "./legacy-import.js";
import { log } from "../ops/log.js";

const MIGRATIONS = [initial];

async function applied(db) {
  await db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  return new Set((await db.all("SELECT version FROM schema_migrations")).map((r) => r.version));
}

function statements(dialect, sql) {
  return ddl(dialect, sql).split(";").map((s) => s.trim()).filter(Boolean);
}

export async function migrate(db, { backupDir } = {}) {
  if (await isLegacySqlite(db)) {
    await importLegacy(db, { backupDir });
    return { legacy: true };
  }
  const done = await applied(db);
  const ran = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    await db.tx(async () => {
      for (const stmt of statements(db.dialect, m.TABLES)) await db.exec(stmt);
      await db.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", m.name, new Date().toISOString());
    });
    ran.push(m.name);
    log.info("migration applied", { migration: m.name });
  }
  return { ran };
}

export async function createSchemaOnly(db) {
  for (const stmt of statements(db.dialect, initial.TABLES)) await db.exec(stmt);
}

export async function pendingMigrations(db) {
  const done = await applied(db);
  return MIGRATIONS.filter((m) => !done.has(m.name)).map((m) => m.name);
}
