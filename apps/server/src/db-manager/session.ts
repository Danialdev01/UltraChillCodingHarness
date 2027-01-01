import type { Cell, DatabaseEngine, TableDetail } from "@ucch/protocol";
import { escape as mysqlEscape } from "mysql2";
import { DbRefusal } from "./adapter.js";
import { bindValue } from "./serialize.js";
import { qualified, quoteIdent } from "./sql-ident.js";

/**
 * One open connection, the same shape for both engines.
 *
 * What is built on it writes its values into the SQL with `literal`, the
 * one place a value becomes text. That keeps a raw WHERE fragment holding
 * `?` or `$1` from being read as a parameter, lets one statement both run
 * and be shown, and lets an export stream the same rows the grid lists.
 */
export interface DbSession {
  readonly engine: DatabaseEngine;
  readonly db: string | null;
  rows(sql: string): Promise<Record<string, unknown>[]>;
  /** The same as arrays, for when two columns may share a name. */
  values(sql: string): Promise<unknown[][]>;
  /** A write; how many rows it touched. */
  run(sql: string): Promise<number>;
  describe(table: string): Promise<TableDetail>;
  transaction<T>(work: () => Promise<T>): Promise<T>;
}

/**
 * A value as a literal. MySQL's are the driver's own escaping, which is how
 * it sends every "bound" value anyway. PostgreSQL's are quoted and left
 * untyped, so the engine reads them as the column's type the way it would a
 * parameter; a backslash forces the E'' form, correct whatever
 * `standard_conforming_strings` says.
 */
export function literal(engine: DatabaseEngine, cell: Cell): string {
  const value = bindValue(cell);
  if (engine === "mysql") return mysqlEscape(value);
  if (value === null) return "NULL";
  if (Buffer.isBuffer(value)) return `decode('${value.toString("hex")}', 'hex')`;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  const text = String(value);
  if (text.includes("\0")) throw new DbRefusal("PostgreSQL text cannot hold a NUL character");
  const quoted = `'${text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  return text.includes("\\") ? `E${quoted}` : quoted;
}

export function requireDb(s: DbSession): string {
  if (!s.db) throw new DbRefusal("no database selected");
  return s.db;
}

export const tableName = (s: DbSession, table: string) => qualified(s.engine, requireDb(s), table);
export const ident = (s: DbSession, name: string) => quoteIdent(s.engine, name);
/** `a` and `b` are equal, NULLs included. */
export const same = (s: DbSession, a: string, b: string) => (s.engine === "mysql" ? `${a} <=> ${b}` : `${a} is not distinct from ${b}`);
export const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
