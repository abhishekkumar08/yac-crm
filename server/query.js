import { getObject, FILTER_OPS } from "./metadata.js";
import { visibilityClause } from "./sharing.js";
import { displayType, NUMERIC_TYPES } from "../shared/field-types.js";
import { ymd, addDays } from "../shared/dates.js";

export class QueryError extends Error {}

const monthRange = (y, m) => ({ from: ymd(new Date(y, m, 1)), to: ymd(new Date(y, m + 1, 0)) });

export function resolveDateLiteral(value, today = new Date()) {
  const v = String(value ?? "").trim().toUpperCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return { from: v, to: v };
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const y = t.getFullYear(), m = t.getMonth();
  const day = (n) => { const d = ymd(addDays(t, n)); return { from: d, to: d }; };
  const week = (n) => {
    const monday = addDays(t, -((t.getDay() + 6) % 7) + 7 * n);
    return { from: ymd(monday), to: ymd(addDays(monday, 6)) };
  };
  const quarter = (n) => {
    const q = Math.floor(m / 3) + n;
    return { from: ymd(new Date(y, q * 3, 1)), to: ymd(new Date(y, q * 3 + 3, 0)) };
  };
  const year = (n) => ({ from: `${y + n}-01-01`, to: `${y + n}-12-31` });
  const nDays = v.match(/^(LAST|NEXT)_N_DAYS:(\d+)$/);
  if (nDays) {
    const n = Number(nDays[2]);
    return nDays[1] === "LAST" ? { from: ymd(addDays(t, -n)), to: ymd(t) } : { from: ymd(t), to: ymd(addDays(t, n)) };
  }
  const table = {
    TODAY: () => day(0), YESTERDAY: () => day(-1), TOMORROW: () => day(1),
    THIS_WEEK: () => week(0), LAST_WEEK: () => week(-1), NEXT_WEEK: () => week(1),
    THIS_MONTH: () => monthRange(y, m), LAST_MONTH: () => monthRange(y, m - 1), NEXT_MONTH: () => monthRange(y, m + 1),
    THIS_QUARTER: () => quarter(0), LAST_QUARTER: () => quarter(-1), NEXT_QUARTER: () => quarter(1),
    THIS_YEAR: () => year(0), LAST_YEAR: () => year(-1), NEXT_YEAR: () => year(1),
  };
  return table[v]?.() ?? null;
}

function typedExpr(ctx, field, alias = "r") {
  const type = displayType(field);
  if (field.system) {
    const col = `${alias}.${field.column}`;
    return { text: col, value: type === "datetime" ? `substr(${col}, 1, 10)` : col, numeric: false, type };
  }
  const db = ctx.db;
  const text = db.field(`${alias}.data`, field.name);
  if (NUMERIC_TYPES.has(type)) return { text, value: db.num(`${alias}.data`, field.name), numeric: true, type };
  if (type === "checkbox") return { text, value: db.bool(`${alias}.data`, field.name), numeric: true, type };
  if (type === "datetime") return { text, value: `substr(${text}, 1, 10)`, numeric: false, type };
  return { text, value: text, numeric: false, type };
}

const likeTerm = (s) => String(s).toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
const LIKE = "ESCAPE '\\'";

function compileFilter(ctx, field, { op, value }, today) {
  if (!FILTER_OPS.includes(op)) throw new QueryError(`Unknown filter operator ${op}`);
  const { text, value: e, numeric, type } = typedExpr(ctx, field);
  const isDate = type === "date" || type === "datetime";
  const out = (sql, params = []) => ({ sql, params });

  if (op === "blank") return out(`(${text} IS NULL OR ${text} = '')`);
  if (op === "notblank") return out(`(${text} IS NOT NULL AND ${text} != '')`);
  if (op === "in") {
    const list = Array.isArray(value) ? value : String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!list.length) return out("1 = 0");
    if (list.length > 500) throw new QueryError("Use at most 500 values in one filter.");
    return out(`lower(${text}) IN (${list.map(() => "?").join(", ")})`, list.map((v) => String(v).toLowerCase()));
  }
  if (op === "contains") return out(`lower(${text}) LIKE ? ${LIKE}`, [`%${likeTerm(value ?? "")}%`]);
  if (op === "starts") return out(`lower(${text}) LIKE ? ${LIKE}`, [`${likeTerm(value ?? "")}%`]);

  if (isDate) {
    const range = resolveDateLiteral(value, today);
    if (!range) throw new QueryError(`Unknown date value ${value}`);
    switch (op) {
      case "eq": return out(`(${e} >= ? AND ${e} <= ?)`, [range.from, range.to]);
      case "ne": return out(`(${e} IS NULL OR ${e} < ? OR ${e} > ?)`, [range.from, range.to]);
      case "lt": return out(`${e} < ?`, [range.from]);
      case "lte": return out(`${e} <= ?`, [range.to]);
      case "gt": return out(`${e} > ?`, [range.to]);
      default: return out(`${e} >= ?`, [range.from]);
    }
  }

  let v = value;
  if (type === "checkbox") v = value === true || value === "true" || value === 1 || value === "1" ? 1 : 0;
  else if (numeric) {
    v = Number(value);
    if (!Number.isFinite(v)) throw new QueryError(`${field.label} needs a number.`);
  } else {
    v = String(value ?? "").toLowerCase();
  }
  const cmp = (sqlOp) => (numeric ? `${e} ${sqlOp} ?` : `lower(${e}) ${sqlOp} ?`);
  switch (op) {
    case "eq": return type === "checkbox" && v === 0 ? out(`coalesce(${e}, 0) = 0`) : out(cmp("="), [v]);
    case "ne": return out(`(${text} IS NULL OR ${cmp("!=")})`, [v]);
    case "gt": return out(cmp(">"), [v]);
    case "gte": return out(cmp(">="), [v]);
    case "lt": return out(cmp("<"), [v]);
    default: return out(cmp("<="), [v]);
  }
}

export const MAX_PAGE = 2000;

export function buildQuery(ctx, {
  object, filters = [], scope = "all", search, sort, limit = 50, offset = 0, includeDeleted = false, ids, today,
}) {
  const meta = getObject(ctx, object);
  const byName = new Map(meta.fields.map((f) => [f.name, f]));
  const field = (name) => {
    const f = byName.get(name);
    if (!f) throw new QueryError(`Unknown field ${name} on ${object}`);
    return f;
  };
  if (!Array.isArray(filters)) throw new QueryError("Filters must be a list.");
  if (filters.length > 50) throw new QueryError("Use at most 50 filters.");
  const where = ["r.org_id = ?", "r.object = ?"];
  const params = [ctx.orgId, object];
  const add = ({ sql, params: p }) => { if (sql) { where.push(sql); params.push(...p); } };

  if (!includeDeleted) where.push("r.deleted_at IS NULL");
  add(visibilityClause(ctx, object));
  if (scope === "mine") add({ sql: "r.owner_id = ?", params: [ctx.user.id] });
  if (ids) add({ sql: `r.id IN (${ids.map(() => "?").join(", ") || "NULL"})`, params: ids });
  for (const flt of filters) add(compileFilter(ctx, field(flt.field), flt, today));
  if (search && String(search).trim()) {
    const term = `%${likeTerm(String(search).trim().slice(0, 200))}%`;
    const searchable = meta.fields.filter((f) => f.searchable && !f.system);
    const parts = [`lower(r.name) LIKE ? ${LIKE}`];
    const sp = [term];
    for (const f of searchable) {
      parts.push(`lower(${ctx.db.field("r.data", f.name)}) LIKE ? ${LIKE}`);
      sp.push(term);
    }
    add({ sql: `(${parts.join(" OR ")})`, params: sp });
  }

  let orderSql = "r.updated_at DESC, r.id";
  if (sort?.field) {
    const dir = String(sort.dir ?? "asc").toLowerCase();
    if (!["asc", "desc"].includes(dir)) throw new QueryError(`Unknown sort direction ${sort.dir}`);
    const { value: expr } = typedExpr(ctx, field(sort.field));
    orderSql = `(${expr}) IS NULL, ${expr} ${dir.toUpperCase()}, r.id`;
  }

  const whereSql = where.join(" AND ");
  const lim = limit === null ? null : Math.min(Math.max(Number(limit) || 50, 1), MAX_PAGE);
  return {
    sql: `SELECT r.* FROM records r WHERE ${whereSql} ORDER BY ${orderSql} ${ctx.db.limit(lim, Math.max(Number(offset) || 0, 0))}`,
    params,
    countSql: `SELECT count(*) AS n FROM records r WHERE ${whereSql}`,
    countParams: params,
  };
}
