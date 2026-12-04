import { join, dirname, basename } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createSchemaOnly } from "./index.js";
import { log } from "../ops/log.js";

const LEGACY = {
  roles: ["id", "name", "parent_id"],
  users: ["id", "name", "email", "password_hash", "role_id", "profile", "active", "created_at", "default_currency"],
  objects: ["name", "label", "plural", "prefix", "custom", "name_field", "sharing", "path_field", "icon", "description", "sort"],
  fields: ["object", "name", "label", "type", "required", "is_unique", "picklist", "reference_to", "cascade", "formula",
    "rollup", "autonumber", "default_value", "searchable", "custom", "readonly", "return_type", "help", "sort"],
  layouts: ["object", "sections", "related", "highlights"],
  list_views: ["id", "object", "name", "owner_id", "shared", "scope", "filters", "columns", "sort", "kanban_field"],
  records: ["id", "object", "name", "owner_id", "data", "created_at", "created_by", "updated_at", "updated_by",
    "deleted_at", "deleted_by", "deleted_parent"],
  field_history: ["id", "record_id", "object", "field", "old_value", "new_value", "user_id", "at"],
  validation_rules: ["id", "object", "name", "condition", "message", "field", "active"],
  automations: ["id", "object", "name", "trigger", "criteria", "actions", "active"],
  reports: ["id", "name", "description", "owner_id", "def", "created_at", "updated_at"],
  dashboards: ["id", "name", "description", "owner_id", "components", "created_at", "updated_at"],
  recent_items: ["user_id", "record_id", "at"],
  org_settings: ["key", "value"],
  currencies: ["iso_code", "name", "rate", "active"],
  files: ["id", "record_id", "object", "name", "type", "size", "owner_id", "created_at", "deleted_at"],
  feed_items: ["id", "record_id", "object", "type", "body", "changes", "created_by", "created_at", "deleted_at"],
  feed_comments: ["id", "item_id", "body", "created_by", "created_at", "deleted_at"],
  feed_likes: ["item_id", "user_id"],
  feed_mentions: ["item_id", "user_id"],
  follows: ["user_id", "record_id"],
  notifications: ["id", "user_id", "type", "title", "body", "link", "created_at", "read_at"],
  approval_processes: ["id", "object", "name", "criteria", "approver_type", "approver_id", "lock_record",
    "approve_actions", "reject_actions", "active", "sort"],
  approval_requests: ["id", "process_id", "object", "record_id", "status", "submitted_by", "approver_id",
    "submitted_at", "decided_at"],
  approval_history: ["id", "request_id", "action", "actor_id", "comment", "at"],
  email_templates: ["id", "name", "object", "subject", "body", "created_by", "updated_at"],
  email_messages: ["id", "record_id", "object", "from_address", "to_addresses", "cc_addresses", "bcc_addresses",
    "subject", "body", "status", "transport", "error", "sent_by", "sent_at"],
};

const COPY_AS = {
  users: { email: "lower(email)" },
  list_views: {},
};

export async function isLegacySqlite(db) {
  if (db.dialect !== "sqlite") return false;
  const hasRecords = await db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'records'");
  if (!hasRecords) return false;
  const hasOrg = await db.get("SELECT 1 AS x FROM pragma_table_info('records') WHERE name = 'org_id'");
  return !hasOrg;
}

async function tableExists(db, name) {
  return Boolean(await db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name));
}

async function columnsOf(db, table) {
  return new Set((await db.all(`SELECT name FROM pragma_table_info('${table}')`)).map((r) => r.name));
}

export function backupPath(file, dir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = dir ?? dirname(file);
  mkdirSync(target, { recursive: true });
  return join(target, `${basename(file)}.pre-org-${stamp}.bak`);
}

export async function importLegacy(db, { backupDir, orgName = "My company", orgSlug = "default" } = {}) {
  let backup = null;
  if (db.file && db.file !== ":memory:" && existsSync(db.file)) {
    backup = backupPath(db.file, backupDir);
    await db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    log.info("legacy database backed up before moving it into an org", { backup: basename(backup) });
  }
  const orgId = `org${randomBytes(6).toString("hex")}`;
  const counts = {};
  await db.tx(async () => {
    const present = [];
    for (const table of Object.keys(LEGACY)) {
      if (await tableExists(db, table)) {
        await db.exec(`ALTER TABLE ${table} RENAME TO legacy_${table}`);
        present.push(table);
      }
    }
    for (const t of ["sessions"]) if (await tableExists(db, t)) await db.exec(`ALTER TABLE ${t} RENAME TO legacy_${t}`);
    for (const idx of await db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")) {
      await db.exec(`DROP INDEX IF EXISTS "${idx.name}"`);
    }
    await createSchemaOnly(db);
    await db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    await db.run("INSERT INTO schema_migrations (version, applied_at) VALUES ('001-initial', ?)", new Date().toISOString());
    const now = new Date().toISOString();
    await db.run(`INSERT INTO orgs (id, slug, name, status, plan_id, created_at) VALUES (?, ?, ?, 'active', 'trial', ?)`,
      orgId, orgSlug, orgName, now);

    for (const table of present) {
      const have = await columnsOf(db, `legacy_${table}`);
      const cols = LEGACY[table].filter((c) => have.has(c));
      const select = cols.map((c) => COPY_AS[table]?.[c] ?? c);
      const extra = table === "list_views" ? [", position", ", rowid"] : ["", ""];
      await db.run(`INSERT INTO ${table} (org_id, ${cols.join(", ")}${extra[0]})
        SELECT ?, ${select.join(", ")}${extra[1]} FROM legacy_${table}`, orgId);
      const before = (await db.get(`SELECT count(*) AS n FROM legacy_${table}`)).n;
      const after = (await db.get(`SELECT count(*) AS n FROM ${table} WHERE org_id = ?`, orgId)).n;
      if (before !== after) throw new Error(`Legacy import lost rows in ${table}: ${before} -> ${after}`);
      counts[table] = after;
    }

    for (const f of await db.all("SELECT object, name, autonumber FROM fields WHERE org_id = ? AND autonumber IS NOT NULL", orgId)) {
      const next = Number(JSON.parse(f.autonumber)?.next ?? 1);
      await db.run("INSERT INTO counters (org_id, object, field, next) VALUES (?, ?, ?, ?)", orgId, f.object, f.name, next);
    }
    const owner = await db.get(`SELECT id FROM users WHERE org_id = ? AND profile = 'admin' AND active = 1
      ORDER BY created_at, id LIMIT 1`, orgId);
    if (owner) await db.run("UPDATE users SET profile = 'owner' WHERE id = ?", owner.id);
    await db.run("UPDATE files SET kind = 'record' WHERE org_id = ?", orgId);

    for (const table of [...present, "sessions"]) {
      if (await tableExists(db, `legacy_${table}`)) await db.exec(`DROP TABLE legacy_${table}`);
    }
  });
  log.info("legacy data moved into the default org", { org: orgSlug, tables: Object.keys(counts).length,
    records: counts.records ?? 0 });
  return { orgId, backup, counts };
}
