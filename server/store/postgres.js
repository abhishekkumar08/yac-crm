import { AsyncLocalStorage } from "node:async_hooks";
import { dialectHelpers, normParam, toPgPlaceholders } from "./sql.js";

const INT8 = 20;
const NUMERIC = 1700;
const JSONB = 3802;
const JSON_OID = 114;

const statementCache = new Map();
function translate(sql) {
  let out = statementCache.get(sql);
  if (!out) {
    out = toPgPlaceholders(sql);
    if (statementCache.size > 5000) statementCache.clear();
    statementCache.set(sql, out);
  }
  return out;
}

function wrap(kind, query, { begin, close, ping }) {
  const als = new AsyncLocalStorage();
  const exec = (sql, p) => {
    const client = als.getStore()?.client;
    return query(client, translate(sql), p.map(normParam));
  };
  return {
    ...dialectHelpers("pg"),
    kind,
    async all(sql, ...p) {
      return (await exec(sql, p)).rows;
    },
    async get(sql, ...p) {
      return (await exec(sql, p)).rows[0];
    },
    async run(sql, ...p) {
      const r = await exec(sql, p);
      return { changes: r.rowCount ?? r.affectedRows ?? 0 };
    },
    async exec(sql) {
      const client = als.getStore()?.client;
      await query(client, sql, null);
    },
    async tx(fn) {
      const cur = als.getStore();
      if (cur) {
        const name = `sp${++cur.depth}`;
        await query(cur.client, `SAVEPOINT ${name}`, null);
        try {
          const out = await fn();
          await query(cur.client, `RELEASE SAVEPOINT ${name}`, null);
          return out;
        } catch (err) {
          await query(cur.client, `ROLLBACK TO SAVEPOINT ${name}`, null);
          throw err;
        } finally {
          cur.depth--;
        }
      }
      return begin(async (client) => als.run({ client, depth: 0 }, fn));
    },
    ping,
    close,
  };
}

export async function openPostgres(url) {
  const pg = (await import("pg")).default;
  const types = { getTypeParser: (oid, format) => {
    if (oid === INT8 || oid === NUMERIC) return (v) => (v === null ? null : Number(v));
    if (oid === JSONB || oid === JSON_OID) return (v) => v;
    return pg.types.getTypeParser(oid, format);
  } };
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.DATABASE_POOL_MAX ?? 10), types });
  const query = (client, sql, params) => (client ?? pool).query(params ? { text: sql, values: params } : sql);
  return wrap("postgres", query, {
    begin: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(client);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    ping: async () => { await pool.query("SELECT 1"); return true; },
    close: () => pool.end(),
  });
}

export async function openPglite(dataDir) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite(dataDir || undefined, { parsers: {
    [INT8]: (v) => (v === null ? null : Number(v)), [NUMERIC]: (v) => (v === null ? null : Number(v)),
    [JSONB]: (v) => v, [JSON_OID]: (v) => v,
  } });
  await db.waitReady;
  let chain = Promise.resolve();
  const serial = (fn) => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
  const query = (client, sql, params) => {
    const run = (target) => (params ? target.query(sql, params) : target.exec(sql));
    return client ? run(client) : serial(() => run(db));
  };
  return wrap("pglite", query, {
    begin: (fn) => serial(() => db.transaction((tx) => fn(tx))),
    ping: async () => { await serial(() => db.query("SELECT 1")); return true; },
    close: () => db.close(),
  });
}
