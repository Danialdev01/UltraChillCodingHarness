import type { SEARCH_MODES, CellKind, ColumnInfo, DatabaseEngine, RowFilter, RowScope, RowSort, TableDetail } from "@ucch/protocol";
import { DbQueryError, requireColumns } from "./adapter.js";
import { literal } from "./session.js";
import { escapeLike, quoteIdent } from "./sql-ident.js";
import { splitStatements } from "./sql-split.js";

/** What the grid's filters, search and sorts come to in SQL. Pure, so each engine's spelling is tested as text. */

const COMPARE = { is: "=", is_not: "<>", gt: ">", lt: "<", gte: ">=", lte: "<=" } as const;
const TEXTUAL = new Set<CellKind>(["text", "enum", "json", "other"]);
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

function asText(engine: DatabaseEngine, column: ColumnInfo): string {
  const name = quoteIdent(engine, column.name);
  if (engine === "postgresql") return `${name}::text`;
  return column.kind === "text" || column.kind === "enum" ? name : `CAST(${name} AS CHAR)`;
}

/** The side of a comparison that is the column: JSON and enums have no `=` of their own on PostgreSQL. */
function comparable(engine: DatabaseEngine, column: ColumnInfo): string {
  if (column.kind === "json" || (engine === "postgresql" && column.kind === "other")) return asText(engine, column);
  return quoteIdent(engine, column.name);
}

function valueSql(engine: DatabaseEngine, column: ColumnInfo, raw: string): string {
  if (column.kind === "number") {
    const number = raw.trim();
    if (!NUMBER.test(number)) throw new DbQueryError(`${column.name}: "${raw}" is not a number`);
    return literal(engine, number);
  }
  if (column.kind === "bool") {
    const word = raw.trim().toLowerCase();
    const on = ["true", "t", "1", "yes"].includes(word);
    if (!on && !["false", "f", "0", "no"].includes(word)) throw new DbQueryError(`${column.name}: "${raw}" is not true or false`);
    return on ? "TRUE" : "FALSE";
  }
  return literal(engine, raw);
}

function like(engine: DatabaseEngine, column: ColumnInfo, pattern: string): string {
  return `${asText(engine, column)} ${engine === "mysql" ? "LIKE" : "ILIKE"} ${literal(engine, pattern)}`;
}

export function filterSql(engine: DatabaseEngine, column: ColumnInfo, filter: RowFilter): string {
  const name = quoteIdent(engine, column.name);
  const { op, values } = filter;
  const first = values[0];
  const need = () => {
    if (first === undefined) throw new DbQueryError(`${column.name}: the filter needs a value`);
    return first;
  };
  // Only the null tests mean anything for bytes the page never fully sees.
  if (column.kind === "bytes" && !["is_null", "not_null", "empty", "not_empty"].includes(op)) {
    throw new DbQueryError(`${column.name}: binary columns can only be tested for being empty`);
  }
  switch (op) {
    case "is_null":
      return `${name} IS NULL`;
    case "not_null":
      return `${name} IS NOT NULL`;
    case "empty":
      return TEXTUAL.has(column.kind) ? `(${name} IS NULL OR ${asText(engine, column)} = '')` : `${name} IS NULL`;
    case "not_empty":
      return TEXTUAL.has(column.kind) ? `(${name} IS NOT NULL AND ${asText(engine, column)} <> '')` : `${name} IS NOT NULL`;
    case "contains":
      return like(engine, column, `%${escapeLike(need())}%`);
    case "not_contains":
      return `(${name} IS NULL OR NOT ${like(engine, column, `%${escapeLike(need())}%`)})`;
    case "starts_with":
      return like(engine, column, `${escapeLike(need())}%`);
    case "ends_with":
      return like(engine, column, `%${escapeLike(need())}`);
    case "any_of":
      need();
      return `${comparable(engine, column)} IN (${values.map((v) => valueSql(engine, column, v)).join(", ")})`;
    case "between": {
      if (values.length !== 2) throw new DbQueryError(`${column.name}: "between" needs two values`);
      return `${comparable(engine, column)} BETWEEN ${valueSql(engine, column, values[0]!)} AND ${valueSql(engine, column, values[1]!)}`;
    }
    case "is_not":
      return `(${name} IS NULL OR ${comparable(engine, column)} <> ${valueSql(engine, column, need())})`;
    default:
      return `${comparable(engine, column)} ${COMPARE[op]} ${valueSql(engine, column, need())}`;
  }
}

/** ` WHERE …` for the scope, or an empty string when it asks for every row. */
export function whereSql(engine: DatabaseEngine, detail: TableDetail, scope: RowScope): string {
  requireColumns(detail, scope.filters.map((f) => f.column), "filter");
  const clauses: string[] = [];
  if (scope.filters.length > 0) {
    const parts = scope.filters.map((f) => filterSql(engine, detail.columns.find((c) => c.name === f.column)!, f));
    clauses.push(parts.length === 1 ? parts[0]! : `(${parts.join(scope.match === "any" ? " OR " : " AND ")})`);
  }
  const q = scope.q?.trim();
  if (q) clauses.push(searchSql(engine, detail, q, scope.qMode));
  const raw = scope.where?.trim();
  if (raw) {
    if (splitStatements(raw, engine).length > 1) throw new DbQueryError("WHERE takes one condition, not several statements");
    // On lines of its own, so a trailing `--` comment ends with it.
    clauses.push(`(\n${raw}\n)`);
  }
  return clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
}

/**
 * Words looked for in every column, each compared as text whatever it holds,
 * so "12" is found in numbers too. A search of the whole database counts
 * with this and the grid shows with it, so the two agree.
 */
export function searchSql(engine: DatabaseEngine, detail: TableDetail, q: string, mode: (typeof SEARCH_MODES)[number] = "phrase"): string {
  const searchable = detail.columns.filter((c) => c.kind !== "bytes");
  if (searchable.length === 0) return "1 = 0";
  const words = mode === "any" || mode === "all" ? q.split(/\s+/).filter(Boolean) : [q];
  const inAny = (word: string) =>
    `(${searchable
      .map((c) => {
        if (mode !== "exact") return like(engine, c, `%${escapeLike(word)}%`);
        const name = quoteIdent(engine, c.name);
        return `${engine === "mysql" ? `CAST(${name} AS CHAR)` : `${name}::text`} = ${literal(engine, word)}`;
      })
      .join(" OR ")})`;
  return words.length === 1 ? inAny(words[0]!) : `(${words.map(inAny).join(mode === "any" ? " OR " : " AND ")})`;
}

/** The sorts in priority order, then the primary key, so a page boundary never repeats or skips a row. */
export function orderSql(engine: DatabaseEngine, detail: TableDetail, sorts: RowSort[]): string {
  requireColumns(detail, sorts.map((s) => s.column), "sort");
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const sort of [...sorts, ...detail.primaryKey.map((column) => ({ column, dir: "asc" as const }))]) {
    if (seen.has(sort.column)) continue;
    seen.add(sort.column);
    const column = detail.columns.find((c) => c.name === sort.column);
    const json = engine === "postgresql" && column?.dataType === "json";
    parts.push(`${quoteIdent(engine, sort.column)}${json ? "::text" : ""} ${sort.dir === "desc" ? "DESC" : "ASC"}`);
  }
  return parts.length > 0 ? ` ORDER BY ${parts.join(", ")}` : "";
}
