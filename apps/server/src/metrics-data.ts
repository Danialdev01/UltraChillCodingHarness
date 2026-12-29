import { sql, type SQL } from "drizzle-orm";
import { getTableConfig, PgTable, type PgColumn } from "drizzle-orm/pg-core";
import { schema, type Database } from "@ucch/db";
import { maskSecrets } from "./log-redact.js";

/**
 * The production database as the live-metrics URL shows it
 * (metrics-url-routes.ts): every table, read-only, without its credentials.
 *
 * There is no free SQL here on purpose. A column that holds a credential can
 * be left out of a query this module builds, but not reliably out of one
 * somebody else wrote. Filters, grouping and sums cover what debugging needs.
 *
 * Three layers keep credentials in: columns that hold one are not part of a
 * table here at all (not listed, filtered, sorted or grouped by); JSON keys
 * that name one are replaced; and all text goes through `maskSecrets`.
 */

/** Columns that hold a credential, its hash, or a code that stands for one. */
const HIDDEN_COLUMN = /(_encrypted|password_hash|token_hash|_code_hash|approval_code|session_id)$/;
/** ...except the ones the pattern catches that are not: a CLI's own conversation id. */
const SHOWN_ANYWAY = new Set(["threads.provider_session_id"]);
/** `sessions.id` is the hash of the cookie. */
const HIDDEN_EXACT = new Set(["webhooks.url", "sessions.id"]);
/** Binary and search-index columns: large, and unreadable. */
const HIDDEN_TYPES = new Set(["bytea", "tsvector"]);

/** A JSON key that names a credential. `tokens`, `inputTokens` and the like are counts, and stay. */
const SECRET_KEY_NAME =
  /(encrypted|secret|passw(or)?d|passphrase|api_?key|private_?key|authorization|cookie|credentials?$|token$|token_?hash)/i;

const MAX_ROWS = 500;
const MAX_BODY_CHARS = 2_000_000;
const DEFAULT_TEXT = 2_000;
const FULL_TEXT = 200_000;
export const QUERY_TIMEOUT_MS = 5_000;

export interface DataColumn {
  name: string;
  type: string;
}
interface TableInfo {
  name: string;
  table: PgTable;
  columns: Map<string, { column: PgColumn; type: string }>;
  hidden: string[];
}

function describeTables(): Map<string, TableInfo> {
  const tables = new Map<string, TableInfo>();
  for (const value of Object.values(schema)) {
    if (!(value instanceof PgTable)) continue;
    const { name, columns } = getTableConfig(value);
    const info: TableInfo = { name, table: value, columns: new Map(), hidden: [] };
    for (const column of columns) {
      const type = column.getSQLType();
      const id = `${name}.${column.name}`;
      const hidden = HIDDEN_EXACT.has(id) || HIDDEN_TYPES.has(type) || (HIDDEN_COLUMN.test(column.name) && !SHOWN_ANYWAY.has(id));
      if (hidden) info.hidden.push(column.name);
      else info.columns.set(column.name, { column, type });
    }
    tables.set(name, info);
  }
  return tables;
}

const TABLES = describeTables();

/** A question that cannot be answered as asked; its message is for the asker. */
export class MetricsQueryError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Runs one query in a read-only transaction with a time limit, on postgres.js or PGlite. */
export async function readOnly<T>(db: Database, query: SQL, timeoutMs = QUERY_TIMEOUT_MS): Promise<T[]> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${Math.floor(timeoutMs)}`));
      const result = (await tx.execute(query)) as unknown;
      return (Array.isArray(result) ? [...result] : (result as { rows: unknown[] }).rows) as T[];
    },
    { accessMode: "read only" },
  );
}

/** A value with its credentials replaced and its long text cut. Masked before it is cut, so no half of a key survives. */
export function cleanValue(value: unknown, maxText = DEFAULT_TEXT): unknown {
  if (typeof value === "string") {
    const masked = maskSecrets(value.length > FULL_TEXT ? value.slice(0, FULL_TEXT) : value);
    return masked.length > maxText ? `${masked.slice(0, maxText)}… [${value.length} characters]` : masked;
  }
  if (Array.isArray(value)) return value.map((item) => cleanValue(item, maxText));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SECRET_KEY_NAME.test(key) && inner !== null && typeof inner !== "boolean" && typeof inner !== "number" ? "<redacted>" : cleanValue(inner, maxText);
    }
    return out;
  }
  return value;
}

/** Every table: its columns, what is held back, and about how many rows it has. */
export async function listTables(db: Database) {
  const counts = await readOnly<{ name: string; rows: string | number; bytes: string | number }>(
    db,
    sql`select c.relname as name, c.reltuples::bigint as rows, pg_total_relation_size(c.oid) as bytes
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'`,
  );
  const byName = new Map(counts.map((row) => [row.name, row]));
  return [...TABLES.values()]
    .map((info) => {
      const count = byName.get(info.name);
      const rows = Number(count?.rows ?? -1);
      return {
        table: info.name,
        // -1: Postgres has not analysed the table yet.
        approxRows: rows < 0 ? null : rows,
        bytes: count ? Number(count.bytes) : null,
        columns: Object.fromEntries([...info.columns].map(([name, { type }]) => [name, type])),
        ...(info.hidden.length ? { withheld: info.hidden } : {}),
      };
    })
    .sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
}

type Query = Record<string, string | string[] | undefined>;
const all = (value: string | string[] | undefined): string[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]).filter(Boolean);
const list = (value: string | string[] | undefined): string[] => all(value).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);

export function boundedInt(value: string | string[] | undefined, fallback: number, max: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new MetricsQueryError(`${name} must be a whole number`);
  return Math.min(n, max);
}

/** `column`, or `column>key>key` into JSON (read as text). */
function reference(info: TableInfo, name: string): { expr: SQL; type: string } {
  const [head, ...path] = name.split(">");
  const found = info.columns.get(head!);
  if (!found) {
    if (info.hidden.includes(head!)) throw new MetricsQueryError(`${info.name}.${head} is withheld`);
    throw new MetricsQueryError(`${info.name} has no column "${head}". It has: ${[...info.columns.keys()].join(", ")}`);
  }
  const column = sql.identifier(head!);
  if (path.length === 0) return { expr: sql`t.${column}`, type: found.type };
  if (found.type !== "jsonb") throw new MetricsQueryError(`${head} is ${found.type}, not JSON`);
  if (path.some((key) => SECRET_KEY_NAME.test(key))) throw new MetricsQueryError(`${name} is withheld`);
  const keys = sql.join(
    path.map((key) => sql`${key}::text`),
    sql`, `,
  );
  return { expr: sql`jsonb_extract_path_text(t.${column}, ${keys})`, type: "text" };
}

const COMPARE: Record<string, SQL> = { eq: sql`=`, ne: sql`<>`, gt: sql`>`, gte: sql`>=`, lt: sql`<`, lte: sql`<=` };
const OPERATORS = "eq, ne, gt, gte, lt, lte, in, contains, null, notnull";

/** `column.op.value`: the value is everything after the operator, dots included. */
function condition(info: TableInfo, text: string): SQL {
  const match = /^([^.]+)\.([a-z]+)(?:\.([\s\S]*))?$/.exec(text);
  if (!match) throw new MetricsQueryError(`where must be column.op.value, with op one of ${OPERATORS}`);
  const [, name, op, value] = match;
  const { expr, type } = reference(info, name!);
  if (op === "null") return sql`${expr} is null`;
  if (op === "notnull") return sql`${expr} is not null`;
  if (value === undefined) throw new MetricsQueryError(`${name}.${op} needs a value`);
  // The raw JSON holds what the answer redacts, so it is searched by key only.
  if (type === "jsonb") throw new MetricsQueryError(`${name} is JSON: name a key in it, as ${name}>key.${op}.value`);
  // Through text, so every driver sends the parameter the same way and Postgres does the reading.
  const typed = (v: string) => sql`cast(${v}::text as ${sql.raw(type.replace("bigserial", "bigint"))})`;
  if (op === "contains") return sql`strpos(lower(${expr}::text), lower(${value}::text)) > 0`;
  if (op === "in") return sql`${expr} in (${sql.join(value.split(",").map(typed), sql`, `)})`;
  const compare = Object.hasOwn(COMPARE, op!) ? COMPARE[op!] : undefined;
  if (!compare) throw new MetricsQueryError(`unknown operator "${op}": use one of ${OPERATORS}`);
  return sql`${expr} ${compare} ${typed(value)}`;
}

const NUMERIC = /^(integer|bigint|smallint|bigserial|serial|real|double precision|numeric)/;

interface Built {
  query: SQL;
  limit: number;
  offset: number;
}

function build(info: TableInfo, query: Query): Built {
  const limit = Math.max(1, boundedInt(query.limit, 50, MAX_ROWS, "limit"));
  const offset = boundedInt(query.offset, 0, 1_000_000, "offset");
  const conditions = all(query.where).map((text) => condition(info, text));
  const where = conditions.length ? sql`where ${sql.join(conditions, sql` and `)}` : sql``;
  const from = sql`from ${info.table} as t ${where}`;
  // One more than asked for, to know whether there is a next page.
  const page = sql`limit ${sql.raw(String(limit + 1))} offset ${sql.raw(String(offset))}`;

  const groups = list(query.group);
  const measures = (["sum", "avg", "min", "max"] as const).flatMap((fn) => list(query[fn]).map((name) => ({ fn, name })));
  const order = list(query.order).map((text) => {
    const match = /^(.+?)(?:\.(asc|desc))?$/.exec(text)!;
    return { name: match[1]!, direction: match[2] === "asc" ? sql`asc` : sql`desc` };
  });

  if (groups.length || measures.length || query.count !== undefined) {
    const selected: SQL[] = [];
    const labels = new Set<string>(["count"]);
    groups.forEach((text) => {
      const bucket = /^(.+):(minute|hour|day|week|month)$/.exec(text);
      const { expr, type } = reference(info, bucket ? bucket[1]! : text);
      if (bucket && !/^(timestamp|date)/.test(type)) throw new MetricsQueryError(`${bucket[1]} is not a time`);
      if (type === "jsonb") throw new MetricsQueryError(`${text} is JSON: group by a key in it, as ${text}>key`);
      labels.add(text);
      selected.push(sql`${bucket ? sql`date_trunc(${sql.raw(`'${bucket[2]}'`)}, ${expr})` : expr} as ${sql.identifier(text)}`);
    });
    for (const { fn, name } of measures) {
      const { expr, type } = reference(info, name);
      const number = NUMERIC.test(type) ? expr : name.includes(">") ? sql`cast(${expr} as double precision)` : null;
      if (!number && !((fn === "min" || fn === "max") && /^(timestamp|date)/.test(type))) throw new MetricsQueryError(`cannot ${fn} ${name}: it is ${type}`);
      labels.add(`${fn}_${name}`);
      selected.push(sql`${sql.raw(fn)}(${number ?? expr}) as ${sql.identifier(`${fn}_${name}`)}`);
    }
    for (const { name } of order) {
      if (!labels.has(name)) throw new MetricsQueryError(`grouped rows can be ordered by ${[...labels].join(", ")}`);
    }
    // By position: a parameter in a grouped expression is a new parameter each time it is written.
    const by = groups.length ? sql`group by ${sql.raw(groups.map((_, i) => i + 1).join(", "))}` : sql``;
    const sorted = sql.join(
      (order.length ? order : [{ name: "count", direction: sql`desc` }]).map((o) => sql`r.${sql.identifier(o.name)} ${o.direction} nulls last`),
      sql`, `,
    );
    const inner = sql`select ${sql.join([...selected, sql`count(*)::int as count`], sql`, `)} ${from} ${by}`;
    return { query: sql`select to_jsonb(r) as row from (${inner}) r order by ${sorted} ${page}`, limit, offset };
  }

  const wanted = list(query.select);
  const columns = wanted.length ? wanted : [...info.columns.keys()];
  const selected = columns.map((name) => sql`${reference(info, name).expr} as ${sql.identifier(name)}`);
  if (order.length === 0) {
    // Newest first, by whatever the table calls that.
    const newest = ["created_at", "taken_at", "updated_at", "synced_at", "day"].find((name) => info.columns.has(name));
    if (newest) order.push({ name: newest, direction: sql`desc` });
  }
  const sorted = order.length
    ? sql`order by ${sql.join(
        order.map((o) => sql`${reference(info, o.name).expr} ${o.direction} nulls last`),
        sql`, `,
      )}`
    : sql``;
  return {
    query: sql`select to_jsonb(r) as row from (select ${sql.join(selected, sql`, `)} ${from} ${sorted} ${page}) r`,
    limit,
    offset,
  };
}

/** Rows of one table, or groups of them. Throws `MetricsQueryError` for a question it cannot answer. */
export async function readTable(db: Database, name: string, query: Query) {
  const info = TABLES.get(name);
  if (!info) throw new MetricsQueryError(`no table "${name}". GET /metric/data lists them`, 404);
  const { query: built, limit, offset } = build(info, query);
  let found: { row: unknown }[];
  try {
    found = await readOnly<{ row: unknown }>(db, built);
  } catch (error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code === "57014") throw new MetricsQueryError(`the query took over ${QUERY_TIMEOUT_MS / 1000}s: narrow it with where`, 504);
    // Class 22 is a value of the wrong kind, 42 a comparison Postgres does not have.
    if (/^(22|42)/.test(code)) throw new MetricsQueryError(maskSecrets((error as Error).message));
    throw error;
  }
  const maxText = query.full === undefined ? DEFAULT_TEXT : FULL_TEXT;
  const rows: unknown[] = [];
  let size = 0;
  for (const { row } of found.slice(0, limit)) {
    const clean = cleanValue(typeof row === "string" ? JSON.parse(row) : row, maxText);
    size += JSON.stringify(clean).length;
    if (rows.length > 0 && size > MAX_BODY_CHARS) break;
    rows.push(clean);
  }
  const more = found.length > rows.length;
  return { table: name, rows, nextOffset: more ? offset + rows.length : null };
}
