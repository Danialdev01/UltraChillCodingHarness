"use client"

import * as React from "react"
import { ChevronRightIcon, CopyPlusIcon, PencilIcon, PinOffIcon, Trash2Icon } from "lucide-react"
import type { Cell } from "@ucch/protocol"

import { CellValue } from "@/components/database/cell-value"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

import { alignRight, needsSpacer, spanGaps, type ColumnSpan, type Geometry, type PlacedColumn } from "./geometry"
import type { PendingCell } from "./pending"
import type { Rect } from "./range"
import type { GridRow } from "./types"

/** What a row's own buttons do. */
export interface RowActions {
  onEdit?: (row: GridRow) => void
  onDuplicate?: (row: GridRow) => void
  onDelete?: (row: GridRow) => void
}

export interface CellEditor {
  col: number
  text: string
  onChange: (text: string) => void
  onKeyDown: (event: React.KeyboardEvent) => void
  onBlur: () => void
  busy: boolean
}

export function cellStyle(c: PlacedColumn): React.CSSProperties {
  if (c.side === "middle") return { width: c.width }
  return { width: c.width, position: "sticky", [c.side]: c.offset, zIndex: 2 }
}

export const edgeClass = (c: PlacedColumn) => cn(c.edge && c.side === "left" && "shadow-[inset_-1px_0_0_var(--border)]", c.edge && c.side === "right" && "shadow-[inset_1px_0_0_var(--border)]")

/**
 * One row. Memoised on purpose: a drag across the grid moves only the
 * rectangle, and only rows it enters or leaves are given new props.
 */
export const GridRowView = React.memo(function GridRowView({
  row,
  index,
  geometry,
  span,
  gridId,
  selectable,
  selected,
  onSelect,
  expanded,
  onExpand,
  actions,
  onUnpin,
  pending,
  range,
  focusCol,
  fill,
  showHandle,
  editor,
}: {
  row: GridRow
  /** Its place among the rows; -1 for a copy pinned to the top, which takes no part in ranges. */
  index: number
  geometry: Geometry
  /** The scrolling columns to draw; null for all. */
  span: ColumnSpan | null
  gridId: string
  selectable: boolean
  selected: boolean
  onSelect?: (row: GridRow, on: boolean, shift: boolean) => void
  expanded: boolean
  onExpand?: (row: GridRow) => void
  actions?: RowActions
  onUnpin?: (row: GridRow) => void
  pending?: ReadonlyMap<string, PendingCell>
  range: Rect | null
  focusCol: number | null
  fill: Rect | null
  showHandle: boolean
  editor: CellEditor | null
}) {
  const { columns, style } = geometry
  const pinned = index === -1
  // An open editor must not go when its column scrolls out of view.
  const shown = editor ? null : span
  const gaps = spanGaps(geometry, shown)
  return (
    <div
      role="row"
      aria-rowindex={pinned ? undefined : index + 2}
      aria-selected={selectable ? selected : undefined}
      data-row={pinned ? undefined : index}
      className={cn(
        "group/row relative flex w-full text-xs [--row:var(--background)] hover:[--row:color-mix(in_oklab,var(--muted)_45%,var(--background))]",
        style === "striped" && index % 2 === 1 && "[--row:color-mix(in_oklab,var(--muted)_35%,var(--background))]",
        style === "card" && "[--row:var(--card)] hover:[--row:color-mix(in_oklab,var(--muted)_45%,var(--card))]",
        pinned && "[--row:color-mix(in_oklab,var(--muted)_30%,var(--background))]",
        selected && "[--row:color-mix(in_oklab,var(--ucch-active)_14%,var(--background))] hover:[--row:color-mix(in_oklab,var(--ucch-active)_18%,var(--background))]",
      )}
      style={{ height: geometry.rowHeight, minWidth: geometry.total, zIndex: editor ? 5 : undefined }}
    >
      {geometry.gutter > 0 && (
        <div role="gridcell" className={cn(cellBase(style), "sticky left-0 z-[3] gap-1 px-2")} style={{ width: geometry.gutter }}>
          {pinned ? (
            <Button variant="ghost" size="icon-xs" className="-ml-1" title="Unpin row" onClick={() => onUnpin?.(row)}>
              <PinOffIcon />
              <span className="sr-only">Unpin row</span>
            </Button>
          ) : (
            selectable && (
              <input
                type="checkbox"
                aria-label={`Select row ${index + 1}`}
                checked={selected}
                onChange={(e) => onSelect?.(row, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey)}
                className="accent-ucch-active size-3.5 shrink-0"
              />
            )
          )}
          {onExpand && !pinned && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={expanded ? "Hide details" : "Show details"}
              onClick={() => onExpand(row)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring ml-auto rounded p-0.5 outline-none focus-visible:ring-2"
            >
              <ChevronRightIcon className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", expanded && "rotate-90")} />
            </button>
          )}
        </div>
      )}
      {columns.map((placed, c) => {
        if (shown && placed.side === "middle" && (c < shown.from || c >= shown.to)) return null
        const { column } = placed
        const change = pending?.get(column.name)
        const value: Cell = change ? change.value : (row.cells[placed.index] ?? null)
        const inRange = range !== null && c >= range.left && c <= range.right
        const inFill = fill !== null && c >= fill.left && c <= fill.right
        const editing = editor?.col === c
        return (
          <React.Fragment key={column.name}>
            {shown?.from === c && gaps.before > 0 && <div className={cellBase(style)} style={{ width: gaps.before }} />}
            {needsSpacer(geometry, c) && <div className={cn(cellBase(style), "flex-1")} />}
            <div
              role="gridcell"
              id={pinned ? undefined : `${gridId}-${index}-${c}`}
              aria-colindex={c + 1}
              aria-selected={pinned ? undefined : inRange}
              data-cell={pinned ? undefined : c}
              style={cellStyle(placed)}
              className={cn(
                cellBase(style),
                "px-2.5",
                alignRight(column) && "justify-end text-right tabular-nums",
                column.kind === "json" && "font-mono text-[11px]",
                change && "bg-[color-mix(in_oklab,var(--warning)_16%,var(--row))]",
                inRange && !editing && "bg-[color-mix(in_oklab,var(--ucch-active)_16%,var(--row))]",
                edgeClass(placed),
                editing && "z-[4]",
              )}
            >
              {editing ? <Editor editor={editor} numeric={alignRight(column)} label={column.name} /> : <CellValue cell={value} className="truncate" />}
              {(inRange || inFill) && !editing && (
                <RangeBorder
                  rect={(inFill && fill) || range!}
                  row={index}
                  col={c}
                  dashed={!inRange}
                  focus={focusCol === c}
                  handle={showHandle && range !== null && index === range.bottom && c === range.right}
                />
              )}
            </div>
            {shown?.to === c + 1 && gaps.after > 0 && <div className={cellBase(style)} style={{ width: gaps.after }} />}
          </React.Fragment>
        )
      })}
      {geometry.columns.at(-1)?.side !== "right" && <div className={cn(cellBase(style), "flex-1")} />}
      {geometry.actions > 0 && (
        <div
          role="gridcell"
          className={cn(
            cellBase(style),
            "sticky right-0 z-[2] justify-end pr-1.5",
            // The strip lies over the last column, so it only covers it while its buttons show.
            geometry.columns.at(-1)?.side !== "right" &&
              "pointer-events-none bg-transparent group-hover/row:pointer-events-auto group-hover/row:bg-(--row) focus-within:pointer-events-auto focus-within:bg-(--row) pointer-coarse:pointer-events-auto pointer-coarse:bg-(--row)",
          )}
          style={{ width: geometry.actions }}
        >
          {actions && (
            <span className="flex opacity-0 transition-opacity duration-100 group-hover/row:opacity-100 focus-within:opacity-100 motion-reduce:transition-none pointer-coarse:opacity-100">
              {actions.onEdit && <Action icon={PencilIcon} label="Edit row" onClick={() => actions.onEdit!(row)} />}
              {actions.onDuplicate && <Action icon={CopyPlusIcon} label="Copy row" onClick={() => actions.onDuplicate!(row)} />}
              {actions.onDelete && <Action icon={Trash2Icon} label="Delete row" onClick={() => actions.onDelete!(row)} />}
            </span>
          )}
        </div>
      )}
    </div>
  )
})

function cellBase(style: Geometry["style"]): string {
  return cn(
    "relative flex h-full shrink-0 items-center overflow-hidden bg-(--row) whitespace-nowrap",
    style !== "borderless" && style !== "card" && "border-b",
    style === "bordered" && "border-r",
    style === "card" && "h-[calc(100%-6px)] border-y",
  )
}

function Action({ icon: Icon, label, onClick }: { icon: typeof PencilIcon; label: string; onClick: () => void }) {
  return (
    <Button variant="ghost" size="icon-xs" title={label} onClick={onClick}>
      <Icon />
      <span className="sr-only">{label}</span>
    </Button>
  )
}

/** The outline around a range, drawn by the cells on its edge, and the corner that fills. */
function RangeBorder({ rect, row, col, dashed, focus, handle }: { rect: Rect; row: number; col: number; dashed: boolean; focus: boolean; handle: boolean }) {
  return (
    <>
      <span
        aria-hidden
        className={cn(
          "border-ucch-active pointer-events-none absolute inset-0",
          dashed && "border-dashed",
          row === rect.top && "border-t-2",
          row === rect.bottom && "border-b-2",
          col === rect.left && "border-l-2",
          col === rect.right && "border-r-2",
          focus && "bg-(--row)/60",
        )}
      />
      {handle && <span data-fill-handle className="bg-ucch-active border-background absolute right-0 bottom-0 z-[3] size-2 cursor-crosshair border pointer-coarse:size-4" />}
    </>
  )
}

function Editor({ editor, numeric, label }: { editor: CellEditor; numeric: boolean; label: string }) {
  const ref = React.useRef<HTMLTextAreaElement>(null)
  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  return (
    <textarea
      ref={ref}
      rows={1}
      aria-label={`Edit ${label}`}
      value={editor.text}
      disabled={editor.busy}
      onChange={(e) => editor.onChange(e.target.value)}
      onKeyDown={editor.onKeyDown}
      onBlur={editor.onBlur}
      spellCheck={false}
      className={cn(
        "bg-background ring-ucch-active absolute inset-0 h-full w-full resize-none overflow-auto px-2.5 py-[calc((100%-1rem)/2)] font-mono text-xs leading-4 ring-2 outline-none ring-inset",
        numeric && "text-right",
      )}
    />
  )
}
