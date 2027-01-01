import { columnWidth, type GridLayout, type GridStyle, type Sections } from "./layout"
import type { GridColumn } from "./types"

/** Where each shown column sits. One object per arrangement, so a row redraws only when it changes. */
export interface PlacedColumn {
  column: GridColumn
  /** The column's place in a row's cells. */
  index: number
  width: number
  side: "left" | "middle" | "right"
  /** Distance from the edge it is pinned to. */
  offset: number
  /** The last pinned on the left, or the first on the right: the one that draws the dividing line. */
  edge: boolean
}

export interface Geometry {
  columns: PlacedColumn[]
  /** Checkbox, expander: the strip before the first column. */
  gutter: number
  /** The row's own buttons, after the last. */
  actions: number
  leftWidth: number
  rightWidth: number
  total: number
  rowHeight: number
  style: GridStyle
}

export const HEADER_HEIGHT = 36
const HEIGHTS: Record<GridStyle, number> = { default: 36, dense: 27, striped: 34, bordered: 34, borderless: 34, card: 44 }

export function place(shown: Sections, all: readonly GridColumn[], layout: GridLayout, parts: { select: boolean; expand: boolean; actions: number }): Geometry {
  const indexOf = new Map(all.map((c, i) => [c.name, i]))
  const gutter = (parts.select ? 36 : 0) + (parts.expand ? 28 : 0)
  const columns: PlacedColumn[] = []
  let left = gutter
  for (const [i, column] of shown.left.entries()) {
    const width = columnWidth(layout, column)
    columns.push({ column, index: indexOf.get(column.name)!, width, side: "left", offset: left, edge: i === shown.left.length - 1 })
    left += width
  }
  let middle = 0
  for (const column of shown.middle) {
    const width = columnWidth(layout, column)
    columns.push({ column, index: indexOf.get(column.name)!, width, side: "middle", offset: 0, edge: false })
    middle += width
  }
  const rights = shown.right.map((column) => ({ column, width: columnWidth(layout, column) }))
  const rightWidth = rights.reduce((sum, r) => sum + r.width, 0) + parts.actions
  let after = rightWidth
  for (const [i, { column, width }] of rights.entries()) {
    after -= width
    columns.push({ column, index: indexOf.get(column.name)!, width, side: "right", offset: after, edge: i === 0 })
  }
  return { columns, gutter, actions: parts.actions, leftWidth: left, rightWidth, total: left + middle + rightWidth, rowHeight: HEIGHTS[layout.style], style: layout.style }
}

/** The run of scrolling columns a row draws, as places in `geometry.columns`; `to` is the first left out. */
export interface ColumnSpan {
  from: number
  to: number
}

/** Fewer than this and every column is drawn: leaving some out would save nothing. */
const SPAN_MIN = 20
/** Spans start and end on multiples of this, so a sideways scroll redraws the rows once every few columns. */
const SPAN_STEP = 4

/** The scrolling columns in view, with a few on either side; null when all are drawn. */
export function spanAt(geometry: Geometry, scrollLeft: number, width: number): ColumnSpan | null {
  const first = geometry.columns.findIndex((c) => c.side === "middle")
  const count = geometry.columns.filter((c) => c.side === "middle").length
  if (count < SPAN_MIN) return null
  let from = count
  let to = 0
  let x = geometry.leftWidth - scrollLeft
  for (let i = 0; i < count; i++) {
    const next = x + geometry.columns[first + i]!.width
    if (next > geometry.leftWidth && x < width - geometry.rightWidth) {
      from = Math.min(from, i)
      to = i + 1
    }
    x = next
  }
  from = Math.max(0, Math.floor(from / SPAN_STEP) - 1) * SPAN_STEP
  to = Math.min(count, (Math.ceil(to / SPAN_STEP) + 1) * SPAN_STEP)
  return { from: first + Math.min(from, to), to: first + to }
}

/** How wide the columns left out before and after a span are. */
export function spanGaps(geometry: Geometry, span: ColumnSpan | null): { before: number; after: number } {
  let before = 0
  let after = 0
  if (span)
    for (const [i, c] of geometry.columns.entries()) {
      if (c.side !== "middle") continue
      if (i < span.from) before += c.width
      else if (i >= span.to) after += c.width
    }
  return { before, after }
}

/** The first right-pinned column takes up the slack, so pinned columns stay at the edge in a wide view. */
export const needsSpacer = (geometry: Geometry, i: number) => geometry.columns[i]?.side === "right" && geometry.columns[i - 1]?.side !== "right"

export const alignRight = (column: GridColumn) => column.kind === "number"
