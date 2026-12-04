import { newId, now, marks } from "./db.js";
import { getObject } from "./metadata.js";
import { canRead, isAdmin, userCanRead } from "./sharing.js";
import { getRecord, resolveNames } from "./records.js";
import { notify } from "./notifications.js";
import { assertWritable } from "./plans.js";

export class FeedError extends Error {}

const MAX_BODY = 10000;
const PAGE = 50;
const MENTION = /@\[([^\]]+)\]\(([^)\s]{1,40})\)/g;
const TRACKED = {
  opportunity: ["stage", "amount", "close_date"],
  case: ["status", "priority"],
  lead: ["status"],
};

const cleanBody = (body) => {
  const text = String(body ?? "").trim();
  if (!text) throw new FeedError("Write something first.");
  if (text.length > MAX_BODY) throw new FeedError(`Posts can be up to ${MAX_BODY} characters.`);
  return text;
};

const linkFor = (object, id) => `/r/${object}/${id}`;
const userName = async (ctx, id) => (await ctx.db.get("SELECT name FROM users WHERE org_id = ? AND id = ?", ctx.orgId, id))?.name ?? "";

async function follow(ctx, userId, recordId) {
  await ctx.db.run("INSERT INTO follows (org_id, user_id, record_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", ctx.orgId, userId, recordId);
}

async function mentionedUsers(ctx, text, record) {
  const ids = [...new Set([...text.matchAll(MENTION)].map((m) => m[2]))];
  const out = [];
  for (const id of ids) if (await userCanRead(ctx, id, record)) out.push(id);
  return out;
}

async function recordMentions(ctx, itemId, text, record) {
  for (const userId of await mentionedUsers(ctx, text, record)) {
    await ctx.db.run("INSERT INTO feed_mentions (org_id, item_id, user_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", ctx.orgId, itemId, userId);
    if (userId !== ctx.user.id) {
      await notify(ctx, userId, { type: "mention", title: `${await userName(ctx, ctx.user.id)} mentioned you on ${record.name ?? ""}`,
        body: text.replace(MENTION, "@$1").slice(0, 200), link: linkFor(record.object, record.id) });
    }
  }
}

export async function post(ctx, object, recordId, body) {
  assertWritable(ctx);
  const record = await getRecord(ctx, object, recordId);
  const text = cleanBody(body);
  return ctx.db.tx(async () => {
    const id = newId("0D5");
    await ctx.db.run(`INSERT INTO feed_items (org_id, id, record_id, object, type, body, created_by, created_at)
      VALUES (?, ?, ?, ?, 'post', ?, ?, ?)`, ctx.orgId, id, recordId, object, text, ctx.user.id, now());
    await follow(ctx, ctx.user.id, recordId);
    await recordMentions(ctx, id, text, record);
    return itemById(ctx, id);
  });
}

async function liveItem(ctx, itemId) {
  const row = await ctx.db.get("SELECT * FROM feed_items WHERE org_id = ? AND id = ? AND deleted_at IS NULL", ctx.orgId, itemId);
  if (!row) throw new FeedError("That post was not found.");
  return row;
}

export async function comment(ctx, itemId, body) {
  assertWritable(ctx);
  const item = await liveItem(ctx, itemId);
  const record = await getRecord(ctx, item.object, item.record_id);
  const text = cleanBody(body);
  return ctx.db.tx(async () => {
    await ctx.db.run("INSERT INTO feed_comments (org_id, id, item_id, body, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ctx.orgId, newId("0D7"), itemId, text, ctx.user.id, now());
    await recordMentions(ctx, itemId, text, record);
    if (item.created_by !== ctx.user.id && await userCanRead(ctx, item.created_by, record)) {
      await notify(ctx, item.created_by, { type: "comment", title: `${await userName(ctx, ctx.user.id)} commented on your post`,
        body: text.replace(MENTION, "@$1").slice(0, 200), link: linkFor(item.object, item.record_id) });
    }
    return itemById(ctx, itemId);
  });
}

export async function toggleLike(ctx, itemId) {
  const item = await liveItem(ctx, itemId);
  await getRecord(ctx, item.object, item.record_id);
  const had = await ctx.db.get("SELECT 1 AS x FROM feed_likes WHERE org_id = ? AND item_id = ? AND user_id = ?", ctx.orgId, itemId, ctx.user.id);
  if (had) await ctx.db.run("DELETE FROM feed_likes WHERE org_id = ? AND item_id = ? AND user_id = ?", ctx.orgId, itemId, ctx.user.id);
  else await ctx.db.run("INSERT INTO feed_likes (org_id, item_id, user_id) VALUES (?, ?, ?)", ctx.orgId, itemId, ctx.user.id);
  return { liked: !had };
}

export async function deleteItem(ctx, itemId) {
  const item = await liveItem(ctx, itemId);
  if (item.created_by !== ctx.user.id && !isAdmin(ctx.user)) throw new FeedError("Only the author or an admin can delete this post.");
  await ctx.db.run("UPDATE feed_items SET deleted_at = ? WHERE org_id = ? AND id = ?", now(), ctx.orgId, itemId);
}

async function decorate(ctx, rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [comments, likeRows, mineRows] = await Promise.all([
    ctx.db.all(`SELECT * FROM feed_comments WHERE org_id = ? AND deleted_at IS NULL AND item_id IN (${marks(ids)})
      ORDER BY created_at, id`, ctx.orgId, ...ids),
    ctx.db.all(`SELECT item_id, count(*) AS n FROM feed_likes WHERE org_id = ? AND item_id IN (${marks(ids)}) GROUP BY item_id`, ctx.orgId, ...ids),
    ctx.db.all(`SELECT item_id FROM feed_likes WHERE org_id = ? AND user_id = ? AND item_id IN (${marks(ids)})`, ctx.orgId, ctx.user.id, ...ids),
  ]);
  const likes = new Map(likeRows.map((r) => [r.item_id, Number(r.n)]));
  const mine = new Set(mineRows.map((r) => r.item_id));
  const names = await resolveNames(ctx, [...rows.map((r) => r.created_by), ...rows.map((r) => r.record_id), ...comments.map((c) => c.created_by)]);
  return rows.map((r) => ({
    id: r.id, type: r.type, body: r.body, changes: r.changes ? JSON.parse(r.changes) : null, object: r.object,
    recordId: r.record_id, recordName: names.get(r.record_id) ?? null, authorId: r.created_by,
    authorName: names.get(r.created_by) ?? null, createdAt: r.created_at, likes: likes.get(r.id) ?? 0, likedByMe: mine.has(r.id),
    comments: comments.filter((c) => c.item_id === r.id).map((c) => ({ id: c.id, body: c.body, authorId: c.created_by,
      authorName: names.get(c.created_by) ?? null, createdAt: c.created_at })),
  }));
}

async function itemById(ctx, id) {
  return (await decorate(ctx, [await ctx.db.get("SELECT * FROM feed_items WHERE org_id = ? AND id = ?", ctx.orgId, id)]))[0];
}

export async function recordFeed(ctx, object, recordId) {
  await getRecord(ctx, object, recordId);
  const rows = await ctx.db.all(`SELECT * FROM feed_items WHERE org_id = ? AND record_id = ? AND deleted_at IS NULL
    ORDER BY created_at DESC, id DESC LIMIT ?`, ctx.orgId, recordId, PAGE);
  return decorate(ctx, rows);
}

const SCOPES = {
  following: ["(f.record_id IN (SELECT record_id FROM follows WHERE org_id = ? AND user_id = ?) OR f.created_by = ?)", (ctx) => [ctx.orgId, ctx.user.id, ctx.user.id]],
  mentions: ["f.id IN (SELECT item_id FROM feed_mentions WHERE org_id = ? AND user_id = ?)", (ctx) => [ctx.orgId, ctx.user.id]],
  all: ["1 = 1", () => []],
};

export async function feed(ctx, scope = "following") {
  const [where, params] = SCOPES[scope] ?? SCOPES.following;
  const rows = await ctx.db.all(`SELECT f.*, r.owner_id, r.data FROM feed_items f JOIN records r ON r.id = f.record_id
    WHERE f.org_id = ? AND f.deleted_at IS NULL AND r.deleted_at IS NULL AND ${where}
    ORDER BY f.created_at DESC, f.id DESC LIMIT ?`, ctx.orgId, ...params(ctx), PAGE * 4);
  const visible = rows.filter((r) => canRead(ctx, { object: r.object, ownerId: r.owner_id, ...JSON.parse(r.data) }));
  return decorate(ctx, visible.slice(0, PAGE));
}

export async function toggleFollow(ctx, object, recordId) {
  await getRecord(ctx, object, recordId);
  if (await isFollowing(ctx, recordId)) {
    await ctx.db.run("DELETE FROM follows WHERE org_id = ? AND user_id = ? AND record_id = ?", ctx.orgId, ctx.user.id, recordId);
    return false;
  }
  await follow(ctx, ctx.user.id, recordId);
  return true;
}

export const isFollowing = async (ctx, recordId) => Boolean(await ctx.db.get(
  "SELECT 1 AS x FROM follows WHERE org_id = ? AND user_id = ? AND record_id = ?", ctx.orgId, ctx.user.id, recordId));

export async function afterRecordSave(ctx, meta, before, after) {
  if (!before) {
    await follow(ctx, ctx.user.id, after.id);
    return;
  }
  const byName = new Map(getObject(ctx, meta.name).fields.map((f) => [f.name, f]));
  const changes = [];
  for (const name of TRACKED[meta.name] ?? []) {
    if (JSON.stringify(before[name] ?? null) !== JSON.stringify(after[name] ?? null)) {
      changes.push({ field: name, label: byName.get(name)?.label ?? name, from: before[name] ?? null, to: after[name] ?? null });
    }
  }
  if (before.ownerId !== after.ownerId) {
    const names = await resolveNames(ctx, [before.ownerId, after.ownerId]);
    changes.push({ field: "owner", label: "Owner", from: names.get(before.ownerId) ?? null, to: names.get(after.ownerId) ?? null });
    if (after.ownerId !== ctx.user.id) {
      await notify(ctx, after.ownerId, { type: "owner", title: `${await userName(ctx, ctx.user.id)} assigned you ${after.name ?? meta.label}`,
        link: linkFor(meta.name, after.id) });
    }
  }
  if (!changes.length) return;
  await ctx.db.run(`INSERT INTO feed_items (org_id, id, record_id, object, type, changes, created_by, created_at)
    VALUES (?, ?, ?, ?, 'tracked', ?, ?, ?)`, ctx.orgId, newId("0D5"), after.id, meta.name, JSON.stringify(changes), ctx.user.id, now());
}
