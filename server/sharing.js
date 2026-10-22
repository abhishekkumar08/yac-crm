import { isAdmin } from "./metadata.js";

export function subordinateUserIds(db, user) {
  const rows = db.prepare(`
    WITH RECURSIVE below(id) AS (
      SELECT id FROM roles WHERE parent_id = ?
      UNION SELECT r.id FROM roles r JOIN below b ON r.parent_id = b.id
    )
    SELECT id FROM users WHERE role_id IN (SELECT id FROM below) AND id != ?`).all(user.roleId ?? null, user.id);
  return [user.id, ...rows.map((r) => r.id)];
}

const sharingOf = (db, object) => db.prepare("SELECT sharing FROM objects WHERE name = ?").get(object)?.sharing;

export function visibilityClause(db, user, object, alias = "r") {
  if (isAdmin(user) || sharingOf(db, object) !== "private") return { sql: "", params: [] };
  const ids = subordinateUserIds(db, user);
  return { sql: `${alias}.owner_id IN (${ids.map(() => "?").join(", ")})`, params: ids };
}

export function canRead(db, user, record) {
  if (isAdmin(user) || sharingOf(db, record.object) !== "private") return true;
  return subordinateUserIds(db, user).includes(record.ownerId);
}

export function canEdit(db, user, record) {
  if (isAdmin(user) || sharingOf(db, record.object) === "public_rw") return true;
  return subordinateUserIds(db, user).includes(record.ownerId);
}
