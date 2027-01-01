import type { CellKind, FilterOp, GridQuery, RowFilter, RowScope } from "@ucch/protocol"

import type { GridColumn } from "./types"

/** What is asked of the table: search, filters, sorts, and the views they are saved as. */
export type GridAsk = Omit<GridQuery, "page" | "pageSize">

export const EVERYTHING: GridAsk = { filters: [], match: "all", sorts: [] }

export interface SavedView {
  id: string
  name: string
  ask: GridAsk
}

export const OP_LABELS: Record<FilterOp, string> = {
  contains: "contains",
  not_contains: "excludes",
  is: "is",
  is_not: "is not",
  any_of: "is any of",
  starts_with: "starts with",
  ends_with: "ends with",
  gt: "is above",
  lt: "is below",
  gte: "at least",
  lte: "at most",
  between: "is between",
  empty: "is empty",
  not_empty: "is not empty",
  is_null: "is NULL",
  not_null: "is not NULL",
}
const DATE_LABELS: Partial<Record<FilterOp, string>> = { gt: "is after", lt: "is before", gte: "on or after", lte: "on or before" }

const TEXT_OPS: FilterOp[] = ["contains", "is", "is_not", "any_of", "starts_with", "ends_with", "not_contains", "empty", "not_empty", "is_null", "not_null"]
const ORDERED_OPS: FilterOp[] = ["is", "is_not", "gt", "lt", "gte", "lte", "between", "any_of", "is_null", "not_null"]

export function opsFor(kind: CellKind): FilterOp[] {
  switch (kind) {
    case "number":
    case "date":
    case "datetime":
    case "time":
      return ORDERED_OPS
    case "bool":
      return ["is", "is_not", "is_null", "not_null"]
    case "bytes":
      return ["is_null", "not_null"]
    case "enum":
      return ["is", "is_not", "any_of", "contains", "is_null", "not_null"]
    default:
      return TEXT_OPS
  }
}

export function opLabel(op: FilterOp, kind: CellKind): string {
  return (["date", "datetime", "time"].includes(kind) && DATE_LABELS[op]) || OP_LABELS[op]
}

/** How many values an operator takes; `many` for a list. */
export function arity(op: FilterOp): 0 | 1 | 2 | "many" {
  if (["empty", "not_empty", "is_null", "not_null"].includes(op)) return 0
  if (op === "between") return 2
  return op === "any_of" ? "many" : 1
}

export function isComplete(filter: RowFilter): boolean {
  const need = arity(filter.op)
  const given = filter.values.filter((v) => v !== "").length
  return need === "many" ? given > 0 : given >= need
}

export function filterText(filter: RowFilter, kind: CellKind): string {
  return [filter.column, opLabel(filter.op, kind), filter.values.join(filter.op === "between" ? " and " : ", ")].filter(Boolean).join(" ")
}

/** The scope without its sorts: what a count, a group or a total depends on. */
export function scopeOf(ask: GridAsk): RowScope {
  return { filters: ask.filters, match: ask.match, ...(ask.q ? { q: ask.q, ...(ask.qMode ? { qMode: ask.qMode } : {}) } : {}), ...(ask.where ? { where: ask.where } : {}) }
}

export const isFiltered = (ask: GridAsk) => ask.filters.length > 0 || Boolean(ask.q) || Boolean(ask.where)

/** A header clicked: ascending, descending, then not at all. `add` keeps the other sorts. */
export function toggleSort(sorts: GridAsk["sorts"], column: string, add: boolean): GridAsk["sorts"] {
  const current = sorts.find((s) => s.column === column)
  const next = !current ? "asc" : current.dir === "asc" ? "desc" : null
  if (!add) return next ? [{ column, dir: next }] : []
  if (!current) return [...sorts, { column, dir: "asc" as const }].slice(0, 5)
  return next ? sorts.map((s) => (s.column === column ? { column, dir: next } : s)) : sorts.filter((s) => s.column !== column)
}

/** A group's rows: the filter that picks exactly them. */
export function groupFilter(column: GridColumn, value: unknown): RowFilter {
  return value === null ? { column: column.name, op: "is_null", values: [] } : { column: column.name, op: "is", values: [String(value)] }
}

/** Filters for a column that is gone would fail every fetch, so they go with it. */
export function keepKnown(ask: GridAsk, columns: readonly GridColumn[]): GridAsk {
  const known = new Set(columns.map((c) => c.name))
  return { ...ask, filters: ask.filters.filter((f) => known.has(f.column)), sorts: ask.sorts.filter((s) => known.has(s.column)) }
}

/** Saved views as they were stored, leaving out anything that is not one. */
export function readViews(stored: unknown): SavedView[] {
  if (!Array.isArray(stored)) return []
  return stored.filter(
    (v): v is SavedView =>
      Boolean(v) && typeof v.id === "string" && typeof v.name === "string" && Array.isArray(v.ask?.filters) && Array.isArray(v.ask?.sorts),
  )
}
