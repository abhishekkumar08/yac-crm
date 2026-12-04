import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { dialectHelpers, normParam } from "./sql.js";

// ponytail: node:sqlite is synchronous and runs on the event loop; fine for small self-hosted installs, use Postgres beyond ~50 users.
export function openSqlite(file = ":memory:") {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 3000;");
  const als = new AsyncLocalStorage();
  let lock = null;
  let depth = 0;

  const mine = () => lock && als.getStore() === lock;
  const wait = async () => {
    while (lock && !mine()) await lock.done;
  };
  const params = (p) => p.map(normParam);

  const store = {
    ...dialectHelpers("sqlite"),
    kind: "sqlite",
    file,
    raw: db,
    async all(sql, ...p) {
      await wait();
      return db.prepare(sql).all(...params(p));
    },
    async get(sql, ...p) {
      await wait();
      return db.prepare(sql).get(...params(p)) ?? undefined;
    },
    async run(sql, ...p) {
      await wait();
      const r = db.prepare(sql).run(...params(p));
      return { changes: Number(r.changes) };
    },
    async exec(sql) {
      await wait();
      db.exec(sql);
    },
    async tx(fn) {
      if (mine()) {
        const name = `sp${++depth}`;
        db.exec(`SAVEPOINT ${name}`);
        try {
          const out = await fn();
          db.exec(`RELEASE ${name}`);
          return out;
        } catch (err) {
          db.exec(`ROLLBACK TO ${name}`);
          db.exec(`RELEASE ${name}`);
          throw err;
        } finally {
          depth--;
        }
      }
      await wait();
      let release;
      const owner = { done: new Promise((r) => { release = r; }) };
      lock = owner;
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = await als.run(owner, fn);
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      } finally {
        lock = null;
        release();
      }
    },
    async ping() {
      db.prepare("SELECT 1").get();
      return true;
    },
    async close() {
      await wait();
      db.close();
    },
  };
  return store;
}
