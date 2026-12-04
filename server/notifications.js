import { newId, now, marks } from "./db.js";

const LIMIT = 30;

export async function notify(ctx, userId, { type, title, body = null, link = null }) {
  if (!userId) return;
  await ctx.db.run("INSERT INTO notifications (org_id, id, user_id, type, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ctx.orgId, newId("0Ml"), userId, type, String(title).slice(0, 300), body, link, now());
}

export async function listNotifications(ctx) {
  const items = (await ctx.db.all(`SELECT * FROM notifications WHERE org_id = ? AND user_id = ?
    ORDER BY created_at DESC, id DESC LIMIT ?`, ctx.orgId, ctx.user.id, LIMIT))
    .map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, link: n.link, createdAt: n.created_at, read: Boolean(n.read_at) }));
  const unread = (await ctx.db.get("SELECT count(*) AS n FROM notifications WHERE org_id = ? AND user_id = ? AND read_at IS NULL",
    ctx.orgId, ctx.user.id)).n;
  return { items, unread: Number(unread) };
}

export async function markRead(ctx, ids) {
  if (Array.isArray(ids) && ids.length) {
    const list = ids.slice(0, 500).map(String);
    await ctx.db.run(`UPDATE notifications SET read_at = ? WHERE org_id = ? AND user_id = ? AND read_at IS NULL AND id IN (${marks(list)})`,
      now(), ctx.orgId, ctx.user.id, ...list);
  } else {
    await ctx.db.run("UPDATE notifications SET read_at = ? WHERE org_id = ? AND user_id = ? AND read_at IS NULL", now(), ctx.orgId, ctx.user.id);
  }
}
