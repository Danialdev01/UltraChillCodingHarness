import type { TOTAL_FNS } from "@ucch/protocol/plain"

import type { GridColumn } from "./types"

/** How a person has arranged one table's grid. Kept in the browser; never holds a row's data. */
export interface GridLayout {
  /** Every column, pinned ones included, in the order each section draws them. */
  order: string[]
  hidden: string[]
  left: string[]
  right: string[]
  widths: Record<string, number>
  style: GridStyle
  mode: "pages" | "scroll"
  groupBy: string | null
  totals: Record<string, (typeof TOTAL_FNS)[number]>
  showSql: boolean
}

export const GRID_STYLES = ["default", "dense", "striped", "bordered", "borderless", "card"] as const
export type GridStyle = (typeof GRID_STYLES)[number]
export type PinSide = "left" | "right" | null

export const MIN_WIDTH = 56
export const MAX_WIDTH = 800

export function defaultLayout(columns: readonly GridColumn[]): GridLayout {
  return {
    order: columns.map((c) => c.name),
    hidden: [],
    left: columns.filter((c) => c.primary).slice(0, 1).map((c) => c.name),
    right: [],
    widths: {},
    style: "default",
    mode: "pages",
    groupBy: null,
    totals: {},
    showSql: true,
  }
}

const names = (value: unknown, known: Set<string>): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((n): n is string => typeof n === "string" && known.has(n)))] : []

/**
 * A stored layout against the columns there are now: dropped columns leave,
 * new ones join at the end, and anything malformed falls back.
 */
export function reconcile(stored: unknown, columns: readonly GridColumn[]): GridLayout {
  const base = defaultLayout(columns)
  if (!stored || typeof stored !== "object") return base
  const s = stored as Partial<Record<keyof GridLayout, unknown>>
  const known = new Set(base.order)
  const order = names(s.order, known)
  const left = names(s.left, known)
  const widths: Record<string, number> = {}
  for (const [name, width] of Object.entries((s.widths as object) ?? {})) if (known.has(name) && typeof width === "number") widths[name] = clampWidth(width)
  const totals: GridLayout["totals"] = {}
  for (const [name, fn] of Object.entries((s.totals as object) ?? {})) if (known.has(name) && typeof fn === "string") totals[name] = fn as GridLayout["totals"][string]
  return {
    order: [...order, ...base.order.filter((n) => !order.includes(n))],
    hidden: names(s.hidden, known),
    left,
    right: names(s.right, known).filter((n) => !left.includes(n)),
    widths,
    style: GRID_STYLES.find((v) => v === s.style) ?? base.style,
    mode: s.mode === "scroll" ? "scroll" : "pages",
    groupBy: typeof s.groupBy === "string" && known.has(s.groupBy) ? s.groupBy : null,
    totals,
    showSql: s.showSql !== false,
  }
}

export const clampWidth = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)))

export interface Sections {
  left: GridColumn[]
  middle: GridColumn[]
  right: GridColumn[]
}

/** The columns shown, by where they stay put. On a phone only the first pinned one does. */
export function sections(layout: GridLayout, columns: readonly GridColumn[], narrow = false): Sections {
  const byName = new Map(columns.map((c) => [c.name, c]))
  const shown = layout.order.filter((n) => byName.has(n) && !layout.hidden.includes(n))
  const left = layout.left.filter((n) => shown.includes(n)).slice(0, narrow ? 1 : undefined)
  const right = narrow ? [] : layout.right.filter((n) => shown.includes(n))
  const pick = (list: string[]) => list.map((n) => byName.get(n)!)
  return { left: pick(left), middle: pick(shown.filter((n) => !left.includes(n) && !right.includes(n))), right: pick(right) }
}

export function pin(layout: GridLayout, column: string, side: PinSide): GridLayout {
  const without = (list: string[]) => list.filter((n) => n !== column)
  return {
    ...layout,
    left: side === "left" ? [...without(layout.left), column] : without(layout.left),
    right: side === "right" ? [column, ...without(layout.right)] : without(layout.right),
  }
}

export const pinnedSide = (layout: GridLayout, column: string): PinSide =>
  layout.left.includes(column) ? "left" : layout.right.includes(column) ? "right" : null

/** Moves `column` to just before `before` (the end when null), joining the section `before` is in. */
export function moveColumn(layout: GridLayout, column: string, before: string | null, side: PinSide): GridLayout {
  if (column === before) return layout
  const place = (list: string[]) => {
    const rest = list.filter((n) => n !== column)
    const at = before === null ? -1 : rest.indexOf(before)
    return at === -1 ? [...rest, column] : [...rest.slice(0, at), column, ...rest.slice(at)]
  }
  const without = (list: string[]) => list.filter((n) => n !== column)
  return {
    ...layout,
    order: side === null ? place(layout.order) : layout.order,
    left: side === "left" ? place(layout.left) : without(layout.left),
    right: side === "right" ? place(layout.right) : without(layout.right),
  }
}

/** A starting width from what the column holds, before anyone drags it. */
export function columnWidth(layout: GridLayout, column: GridColumn): number {
  const set = layout.widths[column.name]
  if (set !== undefined) return set
  const header = column.name.length * 7.5 + 52
  const body = { number: 96, bool: 84, date: 116, time: 100, datetime: 176, enum: 128, json: 240, bytes: 120, text: 200, other: 160 }[column.kind]
  return clampWidth(Math.min(300, Math.max(header, body)))
}

const key = (scope: string) => `ucch:db-grid:${scope}`

export function readStored(scope: string): unknown {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(key(scope)) ?? "null")
  } catch {
    return null
  }
}

export function writeStored(scope: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key(scope), JSON.stringify(value))
  } catch {
    /* a full or blocked store only means the arrangement is not remembered */
  }
}
