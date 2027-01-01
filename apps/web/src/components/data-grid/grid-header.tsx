"use client"

import * as React from "react"
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, EyeOffIcon, FilterIcon, GroupIcon, KeyRoundIcon, MoveHorizontalIcon, PinIcon, PinOffIcon, SigmaIcon } from "lucide-react"
import { TOTAL_FNS } from "@ucch/protocol/plain"
import type { RowSort } from "@ucch/protocol"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

import { alignRight, HEADER_HEIGHT, needsSpacer, type Geometry, type PlacedColumn } from "./geometry"
import { cellStyle, edgeClass } from "./grid-row"
import { clampWidth, moveColumn, pin, pinnedSide, type GridLayout } from "./layout"

export const TOTAL_LABELS: Record<(typeof TOTAL_FNS)[number], string> = { count: "Count", distinct: "Distinct", sum: "Sum", avg: "Average", min: "Minimum", max: "Maximum" }

export interface HeaderProps {
  geometry: Geometry
  layout: GridLayout
  onLayout: (next: GridLayout) => void
  sorts: RowSort[]
  onSort: (column: string, add: boolean) => void
  /** Sets one direction outright, from the menu. */
  onSortTo?: (column: string, dir: "asc" | "desc") => void
  onFilterColumn?: (column: string) => void
  /** Grouping and totals are asked of the server, so only a table's grid offers them. */
  canAggregate: boolean
  fit: (column: string) => number
  select?: { all: boolean; some: boolean; onAll: (on: boolean) => void }
}

/** The header row: sort, resize, reorder by dragging, and each column's menu. Memoised: a menu per column is too much to redraw as the rows scroll. */
export const GridHeader = React.memo(function GridHeader(props: HeaderProps) {
  const { geometry, select } = props
  const row = React.useRef<HTMLDivElement>(null)
  const [drop, setDrop] = React.useState<{ before: string | null; x: number } | null>(null)

  return (
    <div ref={row} role="row" aria-rowindex={1} className="bg-background relative flex w-full text-xs [--row:var(--background)]" style={{ height: HEADER_HEIGHT, minWidth: geometry.total }}>
      {geometry.gutter > 0 && (
        <div role="columnheader" className="bg-background sticky left-0 z-[3] flex shrink-0 items-center border-b px-2" style={{ width: geometry.gutter }}>
          {select && (
            <input
              type="checkbox"
              aria-label="Select all rows shown"
              checked={select.all}
              ref={(el) => {
                if (el) el.indeterminate = select.some && !select.all
              }}
              onChange={(e) => select.onAll(e.target.checked)}
              className="accent-ucch-active size-3.5"
            />
          )}
        </div>
      )}
      {geometry.columns.map((placed, i) => (
        <React.Fragment key={placed.column.name}>
          {needsSpacer(geometry, i) && <div className="flex-1 border-b" />}
          <HeaderCell {...props} placed={placed} index={i} row={row} onDrop={setDrop} />
        </React.Fragment>
      ))}
      {geometry.columns.at(-1)?.side !== "right" && <div className="flex-1 border-b" />}
      {geometry.actions > 0 && <div className={cn("sticky right-0 z-[2] shrink-0 border-b", geometry.columns.at(-1)?.side === "right" ? "bg-background" : "pointer-events-none")} style={{ width: geometry.actions }} />}
      {drop && <span aria-hidden className="bg-ucch-active pointer-events-none absolute inset-y-0 z-10 w-0.5" style={{ left: drop.x }} />}
    </div>
  )
})

function HeaderCell({
  placed,
  index,
  geometry,
  layout,
  onLayout,
  sorts,
  onSort,
  onSortTo,
  onFilterColumn,
  canAggregate,
  fit,
  row,
  onDrop,
}: HeaderProps & {
  placed: PlacedColumn
  index: number
  row: React.RefObject<HTMLDivElement | null>
  onDrop: (drop: { before: string | null; x: number } | null) => void
}) {
  const { column, width } = placed
  const at = sorts.findIndex((s) => s.column === column.name)
  const sort = sorts[at]
  const side = pinnedSide(layout, column.name)
  /** A drag that moved the column must not also sort it. */
  const dragged = React.useRef(false)
  const setWidth = (next: number) => onLayout({ ...layout, widths: { ...layout.widths, [column.name]: clampWidth(next) } })

  function startReorder(event: React.PointerEvent) {
    dragged.current = false
    if (event.button !== 0 || event.pointerType !== "mouse") return
    const from = event.clientX
    let target: { before: string | null; side: PlacedColumn["side"] } | null = null
    const move = (e: PointerEvent) => {
      if (!dragged.current && Math.abs(e.clientX - from) < 6) return
      dragged.current = true
      const box = row.current!.getBoundingClientRect()
      const cells = [...row.current!.querySelectorAll<HTMLElement>("[data-header]")]
      // Pinned cells lie over the ones scrolled under them, so the last hit wins only among the visible.
      const hit = document.elementFromPoint(e.clientX, box.top + 4)?.closest<HTMLElement>("[data-header]")
      if (!hit || !cells.includes(hit)) return
      const over = geometry.columns[Number(hit.dataset.header)]!
      const rect = hit.getBoundingClientRect()
      const after = e.clientX > rect.left + rect.width / 2
      const next = geometry.columns[Number(hit.dataset.header) + 1]
      target = { side: over.side, before: after ? (next?.side === over.side ? next.column.name : null) : over.column.name }
      onDrop({ before: target.before, x: (after ? rect.right : rect.left) - box.left })
    }
    const end = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", end)
      window.removeEventListener("pointercancel", end)
      onDrop(null)
      if (dragged.current && target) onLayout(moveColumn(layout, column.name, target.before, target.side === "middle" ? null : target.side))
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", end)
    window.addEventListener("pointercancel", end)
  }

  function startResize(event: React.PointerEvent<HTMLElement>) {
    event.preventDefault()
    event.stopPropagation()
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    const from = event.clientX
    // A column pinned to the right grows leftwards.
    const sign = placed.side === "right" ? -1 : 1
    const move = (e: PointerEvent) => setWidth(width + (e.clientX - from) * sign)
    const end = () => {
      handle.removeEventListener("pointermove", move)
      handle.removeEventListener("lostpointercapture", end)
    }
    handle.addEventListener("pointermove", move)
    handle.addEventListener("lostpointercapture", end)
  }

  return (
    <div
      role="columnheader"
      aria-colindex={index + 1}
      aria-sort={sort ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
      data-header={index}
      style={cellStyle(placed)}
      className={cn("group/head bg-background relative flex shrink-0 items-center border-b font-medium", layout.style === "bordered" && "border-r", edgeClass(placed))}
    >
      <button
        type="button"
        title={column.type ? `${column.name}: ${column.type}` : column.name}
        onPointerDown={startReorder}
        onClick={(e) => {
          if (!dragged.current) onSort(column.name, e.shiftKey)
        }}
        className={cn(
          "text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-full min-w-0 flex-1 items-center gap-1 pr-5 pl-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset",
          alignRight(column) && "justify-end pl-5",
          sort && "text-foreground",
        )}
      >
        {column.primary && <KeyRoundIcon className="text-warning size-3 shrink-0" aria-label="primary key" />}
        <span className="truncate">{column.name}</span>
        {side && <PinIcon className="text-muted-foreground size-3 shrink-0" aria-label={`pinned ${side}`} />}
        {sort && (
          <span className="flex shrink-0 items-center">
            {sort.dir === "asc" ? <ArrowUpIcon className="size-3" /> : <ArrowDownIcon className="size-3" />}
            {sorts.length > 1 && <span className="text-[10px] tabular-nums">{at + 1}</span>}
          </span>
        )}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring absolute right-1.5 rounded p-0.5 opacity-0 outline-none group-hover/head:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 aria-expanded:opacity-100 pointer-coarse:opacity-100"
            />
          }
        >
          <ChevronDownIcon className="size-3" />
          <span className="sr-only">{column.name} options</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-48" align="end">
          <DropdownMenuItem onClick={() => (onSortTo ? onSortTo(column.name, "asc") : onSort(column.name, false))}>
            <ArrowUpIcon className="text-muted-foreground" />
            Sort ascending
          </DropdownMenuItem>
          {onSortTo && (
            <DropdownMenuItem onClick={() => onSortTo(column.name, "desc")}>
              <ArrowDownIcon className="text-muted-foreground" />
              Sort descending
            </DropdownMenuItem>
          )}
          {onFilterColumn && (
            <DropdownMenuItem onClick={() => onFilterColumn(column.name)}>
              <FilterIcon className="text-muted-foreground" />
              Filter…
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          {side !== "left" && (
            <DropdownMenuItem onClick={() => onLayout(pin(layout, column.name, "left"))}>
              <PinIcon className="text-muted-foreground" />
              Pin left
            </DropdownMenuItem>
          )}
          {side !== "right" && (
            <DropdownMenuItem onClick={() => onLayout(pin(layout, column.name, "right"))}>
              <PinIcon className="text-muted-foreground rotate-90" />
              Pin right
            </DropdownMenuItem>
          )}
          {side && (
            <DropdownMenuItem onClick={() => onLayout(pin(layout, column.name, null))}>
              <PinOffIcon className="text-muted-foreground" />
              Unpin
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => setWidth(fit(column.name))}>
            <MoveHorizontalIcon className="text-muted-foreground" />
            Fit to content
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onLayout({ ...layout, hidden: [...layout.hidden, column.name] })}>
            <EyeOffIcon className="text-muted-foreground" />
            Hide column
          </DropdownMenuItem>
          {canAggregate && column.kind !== "bytes" && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => onLayout({ ...layout, groupBy: layout.groupBy === column.name ? null : column.name })}>
                <GroupIcon className="text-muted-foreground" />
                {layout.groupBy === column.name ? "Stop grouping" : "Group by this"}
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <SigmaIcon className="text-muted-foreground" />
                  Total
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <TotalChoices layout={layout} onLayout={onLayout} column={column.name} numeric={column.kind === "number"} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <span
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${column.name}`}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={startResize}
        onDoubleClick={() => setWidth(fit(column.name))}
        onKeyDown={(e) => {
          const by = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0
          if (!by) return
          e.preventDefault()
          e.stopPropagation()
          setWidth(width + by)
        }}
        className={cn(
          "hover:bg-ucch-active focus-visible:bg-ucch-active absolute inset-y-2 w-1 cursor-col-resize touch-none rounded-full outline-none after:absolute after:-inset-x-1.5 after:-inset-y-2",
          placed.side === "right" ? "left-0" : "right-0",
        )}
      />
    </div>
  )
}

export function TotalChoices({ layout, onLayout, column, numeric }: { layout: GridLayout; onLayout: (next: GridLayout) => void; column: string; numeric: boolean }) {
  return (
    <DropdownMenuRadioGroup
      value={layout.totals[column] ?? "none"}
      onValueChange={(value: string) => {
        const { [column]: _gone, ...rest } = layout.totals
        onLayout({ ...layout, totals: value === "none" ? rest : { ...rest, [column]: value as (typeof TOTAL_FNS)[number] } })
      }}
    >
      <DropdownMenuRadioItem value="none">None</DropdownMenuRadioItem>
      {TOTAL_FNS.filter((fn) => numeric || (fn !== "sum" && fn !== "avg")).map((fn) => (
        <DropdownMenuRadioItem key={fn} value={fn}>
          {TOTAL_LABELS[fn]}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  )
}
