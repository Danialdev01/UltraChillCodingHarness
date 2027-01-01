import {
  INSERT_FUNCTIONS,
  NULLARY_FUNCTIONS,
  type BatchConflict,
  type Cell,
  type ColumnInfo,
  type ColumnTotal,
  type DbSearchQuery,
  type GridQuery,
  type ReplaceBody,
  type RowBatchBody,
  type RowGroups,
  type RowPage,
  type RowScope,
  type RowsInsertBody,
  type TableDetail,
  type TableSearchHit,
} from "@ucch/protocol";
import { DbQueryError, guardedColumns, requireColumns, requireKey, toDbError } from "./adapter.js";
import { orderSql, searchSql, whereSql } from "./filter-sql.js";
import { serializeCell } from "./serialize.js";
import { ident, literal, requireDb, same, tableName, text, type DbSession } from "./session.js";

/** Above this a plain count is the engine's own estimate: counting would read the whole table. */
const COUNT_LIMIT = 500_000;
const GROUPS_MAX = 200;

async function estimate(s: DbSession, table: string): Promise<number | null> {
  const rows = await s.rows(
    s.engine === "mysql"
      ? `SELECT TABLE_ROWS AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${literal(s.engine, requireDb(s))} AND TABLE_NAME = ${literal(s.engine, table)}`
      : `select greatest(c.reltuples, 0)::bigint as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = ${literal(s.engine, table)}`,
  );
  const n = rows[0]?.n;
  return n === null || n === undefined ? null : Number(n);
}

async function count(s: DbSession, table: string, where: string): Promise<{ total: number; exact: boolean }> {
  if (!where) {
    const guess = await estimate(s, table);
    if (guess !== null && guess > COUNT_LIMIT) return { total: guess, exact: false };
  }
  const rows = await s.rows(`SELECT COUNT(*) AS n FROM ${tableName(s, table)}${where}`);
  return { total: Number(rows[0]?.n ?? 0), exact: true };
}

export async function browseRows(s: DbSession, table: string, query: GridQuery): Promise<RowPage> {
  const detail = await s.describe(table);
  const where = whereSql(s.engine, detail, query);
  const sql = `SELECT * FROM ${tableName(s, table)}${where}${orderSql(s.engine, detail, query.sorts)} LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`;
  const started = performance.now();
  const rows = await s.values(sql);
  const durationMs = Math.round(performance.now() - started);
  return {
    columns: detail.columns,
    primaryKey: detail.primaryKey,
    readOnly: detail.tableType === "view" || detail.primaryKey.length === 0,
    rows: rows.map((row) => row.map(serializeCell)),
    ...(await count(s, table, where)),
    page: query.page,
    pageSize: query.pageSize,
    sql,
    durationMs,
  };
}

export async function countRows(s: DbSession, table: string, scope: RowScope): Promise<{ total: number; exact: boolean }> {
  return count(s, table, whereSql(s.engine, await s.describe(table), scope));
}

export async function groupRows(s: DbSession, table: string, column: string, scope: RowScope): Promise<RowGroups> {
  const detail = await s.describe(table);
  requireColumns(detail, [column], "group");
  const info = detail.columns.find((c) => c.name === column)!;
  // PostgreSQL's json has no equality, so it is grouped as the text it is.
  const name = s.engine === "postgresql" && info.dataType === "json" ? `${ident(s, column)}::text` : ident(s, column);
  const rows = await s.values(
    `SELECT ${name}, COUNT(*) AS n FROM ${tableName(s, table)}${whereSql(s.engine, detail, scope)} GROUP BY 1 ORDER BY n DESC, 1 LIMIT ${GROUPS_MAX + 1}`,
  );
  return {
    groups: rows.slice(0, GROUPS_MAX).map((row) => ({ value: serializeCell(row[0]), count: Number(row[1]) })),
    truncated: rows.length > GROUPS_MAX,
  };
}

const NUMERIC_ONLY = new Set(["sum", "avg"]);

export async function totalRows(s: DbSession, table: string, totals: ColumnTotal[], scope: RowScope): Promise<Cell[]> {
  const detail = await s.describe(table);
  requireColumns(detail, totals.map((t) => t.column), "total");
  const exprs = totals.map((total) => {
    const column = detail.columns.find((c) => c.name === total.column)!;
    const name = ident(s, total.column);
    if (NUMERIC_ONLY.has(total.fn) && column.kind !== "number") throw new DbQueryError(`${total.column}: only numbers can be added up`);
    if (total.fn === "count") return `COUNT(${name})`;
    const plain = s.engine === "postgresql" && !["number", "date", "datetime", "time"].includes(column.kind) ? `${name}::text` : name;
    return total.fn === "distinct" ? `COUNT(DISTINCT ${plain})` : `${total.fn.toUpperCase()}(${plain})`;
  });
  const [row] = await s.values(`SELECT ${exprs.join(", ")} FROM ${tableName(s, table)}${whereSql(s.engine, detail, scope)}`);
  return (row ?? []).map(serializeCell);
}

function keySql(s: DbSession, pk: string[], key: Record<string, Cell>): string {
  return pk.map((n) => same(s, ident(s, n), literal(s.engine, key[n]!))).join(" AND ");
}

/** Rows by primary key, in the order asked for; null for one that is gone. */
export async function lookupRows(s: DbSession, table: string, keys: Record<string, Cell>[]): Promise<(Cell[] | null)[]> {
  const detail = await s.describe(table);
  const out: (Cell[] | null)[] = [];
  for (const key of keys) {
    const pk = requireKey(detail, key);
    const [row] = await s.values(`SELECT * FROM ${tableName(s, table)} WHERE ${keySql(s, pk, key)}`);
    out.push(row ? row.map(serializeCell) : null);
  }
  return out;
}

/** Carries the conflicts out of the transaction, which its throw rolls back. */
class BatchRefused extends Error {
  constructor(readonly conflicts: BatchConflict[]) {
    super("some rows changed since they were read");
  }
}

/**
 * Many rows at once, or none of them. Each edit is guarded by what its
 * cells held when they were read, as a single edit is; every conflict is
 * collected before giving up, so the grid can show them all together.
 */
export async function updateRows(s: DbSession, table: string, edits: RowBatchBody["edits"]): Promise<BatchConflict[]> {
  const detail = await s.describe(table);
  for (const edit of edits) {
    requireKey(detail, edit.key);
    requireColumns(detail, Object.keys(edit.values), "values");
    requireColumns(detail, Object.keys(edit.original), "original");
  }
  try {
    await s.transaction(async () => {
      const conflicts: BatchConflict[] = [];
      for (const [index, edit] of edits.entries()) {
        const names = Object.keys(edit.values);
        if (names.length === 0) continue;
        const key = keySql(s, detail.primaryKey, edit.key);
        const guard = guardedColumns(detail, edit.original).map((n) => ` AND ${same(s, guardName(s, detail, n), literal(s.engine, edit.original[n]!))}`);
        const sets = names.map((n) => `${ident(s, n)} = ${literal(s.engine, edit.values[n]!)}`).join(", ");
        const touched = await s.run(`UPDATE ${tableName(s, table)} SET ${sets} WHERE ${key}${guard.join("")}`);
        if (touched === 1) continue;
        const [row] = await s.values(`SELECT * FROM ${tableName(s, table)} WHERE ${key}`);
        conflicts.push({ index, row: row ? row.map(serializeCell) : null });
      }
      if (conflicts.length > 0) throw new BatchRefused(conflicts);
    });
    return [];
  } catch (error) {
    if (error instanceof BatchRefused) return error.conflicts;
    throw error;
  }
}

function guardName(s: DbSession, detail: TableDetail, name: string): string {
  const json = s.engine === "postgresql" && detail.columns.find((c) => c.name === name)?.dataType === "json";
  return json ? `${ident(s, name)}::text` : ident(s, name);
}

const CONSTANTS = new Set(["CURRENT_DATE", "CURRENT_TIME"]);

function insertValue(s: DbSession, fn: string | undefined, value: Cell | undefined): string {
  if (!fn) return literal(s.engine, value ?? null);
  const name = fn.toUpperCase();
  if (!(INSERT_FUNCTIONS[s.engine] as readonly string[]).includes(name)) throw new DbQueryError(`unknown function "${fn}"`);
  if (CONSTANTS.has(name)) return name;
  if (NULLARY_FUNCTIONS.includes(name)) return `${name}()`;
  return `${name}(${literal(s.engine, value ?? null)}${name === "SHA2" ? ", 256" : ""})`;
}

export async function insertRows(s: DbSession, table: string, rows: RowsInsertBody["rows"]): Promise<number> {
  const detail = await s.describe(table);
  return s.transaction(async () => {
    let inserted = 0;
    for (const row of rows) {
      const names = [...new Set([...Object.keys(row.values), ...Object.keys(row.functions)])];
      requireColumns(detail, names, "values");
      const into = `INSERT INTO ${tableName(s, table)}`;
      if (names.length === 0) inserted += await s.run(s.engine === "mysql" ? `${into} () VALUES ()` : `${into} DEFAULT VALUES`);
      else {
        const values = names.map((n) => insertValue(s, row.functions[n], row.values[n]));
        inserted += await s.run(`${into} (${names.map((n) => ident(s, n)).join(", ")}) VALUES (${values.join(", ")})`);
      }
    }
    return inserted;
  });
}

function replaceTarget(s: DbSession, detail: TableDetail, body: ReplaceBody): { column: string; where: string } {
  requireColumns(detail, [body.column], "column");
  const info = detail.columns.find((c) => c.name === body.column)!;
  if (info.kind !== "text") throw new DbQueryError(`${body.column}: find and replace works on text columns`);
  const column = ident(s, body.column);
  const find = literal(s.engine, body.find);
  // REPLACE is case-sensitive, so the rows counted are found the same way.
  return { column, where: s.engine === "mysql" ? `INSTR(BINARY ${column}, BINARY ${find}) > 0` : `strpos(${column}::text, ${find}) > 0` };
}

export async function previewReplace(s: DbSession, table: string, body: ReplaceBody): Promise<{ matches: number; samples: { before: string; after: string }[] }> {
  const { column, where } = replaceTarget(s, await s.describe(table), body);
  const swapped = `REPLACE(${s.engine === "mysql" ? column : `${column}::text`}, ${literal(s.engine, body.find)}, ${literal(s.engine, body.replace)})`;
  const from = `FROM ${tableName(s, table)} WHERE ${where}`;
  const [total] = await s.rows(`SELECT COUNT(*) AS n ${from}`);
  const samples = await s.values(`SELECT ${column}, ${swapped} ${from} LIMIT 10`);
  return { matches: Number(total?.n ?? 0), samples: samples.map(([before, after]) => ({ before: String(before), after: String(after) })) };
}

export async function replaceInRows(s: DbSession, table: string, body: ReplaceBody): Promise<number> {
  const { column, where } = replaceTarget(s, await s.describe(table), body);
  const source = s.engine === "mysql" ? column : `${column}::text`;
  return s.run(`UPDATE ${tableName(s, table)} SET ${column} = REPLACE(${source}, ${literal(s.engine, body.find)}, ${literal(s.engine, body.replace)}) WHERE ${where}`);
}

/** The grid's rows as an export streams them: the SQL after the table's name. */
export function scopeTail(s: Pick<DbSession, "engine">, detail: TableDetail, scope: RowScope & Partial<Pick<GridQuery, "sorts">>): string {
  return `${whereSql(s.engine, detail, scope)}${orderSql(s.engine, detail, scope.sorts ?? [])}`;
}

const SEARCH_TABLES_MAX = 300;

/** How many rows of each table hold the words. One table's error is its own line, not the search's end. */
export async function searchTables(s: DbSession, tables: string[], query: DbSearchQuery): Promise<TableSearchHit[]> {
  const hits: TableSearchHit[] = [];
  for (const table of tables.slice(0, SEARCH_TABLES_MAX)) {
    try {
      const detail = await s.describe(table);
      const [row] = await s.rows(`SELECT COUNT(*) AS n FROM ${tableName(s, table)} WHERE ${searchSql(s.engine, detail, query.q.trim(), query.mode)}`);
      hits.push({ table, matches: Number(row?.n ?? 0) });
    } catch (error) {
      hits.push({ table, matches: null, error: toDbError(error, "query").message });
    }
  }
  return hits;
}

/** What each column really holds, and a tighter type where that is plain. */
export async function adviseColumns(s: DbSession, table: string): Promise<import("@ucch/protocol").ColumnAdvice[]> {
  const detail = await s.describe(table);
  const columns = detail.columns.filter((c) => c.kind !== "bytes" && c.kind !== "json" && c.kind !== "other").slice(0, 60);
  if (columns.length === 0) return [];
  const length = s.engine === "mysql" ? "CHAR_LENGTH" : "char_length";
  const cast = (name: string) => (s.engine === "mysql" ? `CAST(${name} AS CHAR)` : `${name}::text`);
  const parts = columns.flatMap((c) => {
    const name = ident(s, c.name);
    const ordered = s.engine === "postgresql" && (c.kind === "bool" || c.kind === "enum") ? cast(name) : name;
    return [`COUNT(*) - COUNT(${name})`, `COUNT(DISTINCT ${name})`, cast(`MIN(${ordered})`), cast(`MAX(${ordered})`), `MAX(${length}(${cast(name)}))`];
  });
  // A sample: reading every value of a huge table would take longer than the answer is worth.
  const [row] = await s.values(`SELECT COUNT(*), ${parts.join(", ")} FROM (SELECT * FROM ${tableName(s, table)} LIMIT 100000) AS sampled`);
  const total = Number(row?.[0] ?? 0);
  return columns.map((column, i) => {
    const [nulls, distinct, min, max, maxLength] = (row ?? []).slice(1 + i * 5, 6 + i * 5);
    const advice = { nulls: Number(nulls), distinct: Number(distinct), min: text(min), max: text(max), maxLength: maxLength === null ? null : Number(maxLength) };
    return { column: column.name, type: column.type, ...advice, suggestion: total < 20 ? null : suggest(s, column, advice, total) };
  });
}

function suggest(
  s: DbSession,
  column: ColumnInfo,
  a: { nulls: number; distinct: number; min: string | null; max: string | null; maxLength: number | null },
  total: number,
): string | null {
  if (a.nulls === total) return "Always NULL: the column may be unused";
  const declared = /(?:char|character varying|character)\((\d+)\)/i.exec(column.type)?.[1];
  const roomy = a.maxLength === null ? 0 : Math.max(16, Math.ceil((a.maxLength * 1.5) / 16) * 16);
  if (declared && a.maxLength !== null && Number(declared) > roomy * 2) return `${s.engine === "mysql" ? "varchar" : "character varying"}(${roomy})`;
  if (column.kind === "text" && /text/i.test(column.type) && a.maxLength !== null && a.maxLength <= 120) return `varchar(${roomy})`;
  if (column.kind === "number" && /^bigint/i.test(column.type) && !column.autoincrement && a.min !== null && a.max !== null) {
    if (Math.abs(Number(a.min)) < 1e9 && Math.abs(Number(a.max)) < 1e9) return s.engine === "mysql" ? "int" : "integer";
  }
  if (column.nullable && a.nulls === 0) return "NOT NULL: no value is missing";
  return null;
}
