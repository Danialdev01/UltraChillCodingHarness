import type { DatabaseEngine } from "@ucch/protocol"

import { quoteIdent } from "./db-cells"

/** What the visual query builder holds, and the SELECT it comes to. */

export const QUERY_OPS = ["=", "<>", ">", "<", ">=", "<=", "contains", "starts with", "in list", "is null", "is not null"] as const
export type QueryOp = (typeof QUERY_OPS)[number]
export const QUERY_FUNCTIONS = ["COUNT", "COUNT DISTINCT", "SUM", "AVG", "MIN", "MAX"] as const
export type QueryFunction = (typeof QUERY_FUNCTIONS)[number]

export interface ColumnRef {
  table: string
  column: string
}
export interface QueryJoin {
  table: string
  kind: "INNER" | "LEFT" | "RIGHT"
  /** A column of a table already in the query, and the joined table's own. */
  left: ColumnRef
  right: string
}
export interface QueryField extends ColumnRef {
  show: boolean
  fn: QueryFunction | ""
  sort: "" | "asc" | "desc"
  op: QueryOp | ""
  value: string
}
export interface QuerySpec {
  from: string
  joins: QueryJoin[]
  fields: QueryField[]
  match: "all" | "any"
  distinct: boolean
  limit: number | null
}

export function buildSelect(engine: DatabaseEngine, spec: QuerySpec): string {
  const id = (name: string) => quoteIdent(name, engine)
  const ref = (r: ColumnRef) => (spec.joins.length > 0 ? `${id(r.table)}.${id(r.column)}` : id(r.column))
  // MySQL reads a backslash as an escape, PostgreSQL as itself.
  const text = (value: string) => `'${(engine === "mysql" ? value.replace(/\\/g, "\\\\") : value).replace(/'/g, "''")}'`
  const pattern = (value: string) => value.replace(/[\\%_]/g, "\\$&")
  const applied = (f: QueryField) => (f.fn === "" ? ref(f) : f.fn === "COUNT DISTINCT" ? `COUNT(DISTINCT ${ref(f)})` : `${f.fn}(${ref(f)})`)
  const like = (f: QueryField, value: string) => (engine === "mysql" ? `${applied(f)} LIKE ${text(value)}` : `${applied(f)}::text ILIKE ${text(value)}`)
  const condition = (f: QueryField): string => {
    switch (f.op) {
      case "is null":
        return `${applied(f)} IS NULL`
      case "is not null":
        return `${applied(f)} IS NOT NULL`
      case "contains":
        return like(f, `%${pattern(f.value)}%`)
      case "starts with":
        return like(f, `${pattern(f.value)}%`)
      case "in list":
        return `${applied(f)} IN (${f.value.split(",").map((v) => text(v.trim())).join(", ")})`
      default:
        return `${applied(f)} ${f.op} ${text(f.value)}`
    }
  }

  const fields = spec.fields.filter((f) => f.column)
  const shown = fields.filter((f) => f.show)
  const grouped = fields.some((f) => f.fn !== "")
  const plain = [...new Set(shown.filter((f) => f.fn === "").map(ref))]
  const joiner = spec.match === "all" ? "\n  AND " : "\n  OR "
  const where = fields.filter((f) => f.op !== "" && f.fn === "").map(condition)
  const having = fields.filter((f) => f.op !== "" && f.fn !== "").map(condition)
  const order = fields.filter((f) => f.sort !== "").map((f) => `${applied(f)} ${f.sort.toUpperCase()}`)

  return [
    `SELECT ${spec.distinct ? "DISTINCT " : ""}${shown.length > 0 ? shown.map(applied).join(", ") : "*"}`,
    `FROM ${id(spec.from)}`,
    ...spec.joins.map((j) => `${j.kind} JOIN ${id(j.table)} ON ${ref(j.left)} = ${ref({ table: j.table, column: j.right })}`),
    ...(where.length > 0 ? [`WHERE ${where.join(joiner)}`] : []),
    ...(grouped && plain.length > 0 ? [`GROUP BY ${plain.join(", ")}`] : []),
    ...(having.length > 0 ? [`HAVING ${having.join(joiner)}`] : []),
    ...(order.length > 0 ? [`ORDER BY ${order.join(", ")}`] : []),
    ...(spec.limit ? [`LIMIT ${spec.limit}`] : []),
  ].join("\n") + ";"
}
