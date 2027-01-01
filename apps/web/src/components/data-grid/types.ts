import type { Cell, CellKind } from "@ucch/protocol"

/** A column as the grid needs it: a table's, or a query result's with little known about it. */
export interface GridColumn {
  name: string
  kind: CellKind
  type?: string
  nullable?: boolean
  primary?: boolean
  generated?: boolean
}

export interface GridRow {
  /** Stable across refetches: the primary key, or the position when there is none. */
  id: string
  cells: Cell[]
}

/** What the grid draws, top to bottom. */
export type GridItem =
  | { kind: "row"; row: GridRow }
  | { kind: "detail"; row: GridRow }
  | { kind: "group"; id: string; value: Cell; count: number; open: boolean }
  | { kind: "more"; id: string; label: string; busy: boolean }

/** A cell by position: `row` among the rows drawn, `col` among the columns shown. */
export interface CellAt {
  row: number
  col: number
}
export interface CellRange {
  anchor: CellAt
  focus: CellAt
}

/** One cell's change. */
export interface CellEdit {
  rowId: string
  column: string
  value: Cell
}
