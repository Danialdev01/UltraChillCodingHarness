"use client"

import * as React from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ChevronRightIcon, Loader2Icon } from "lucide-react"
import type { Cell, RowSort } from "@ucch/protocol"

import { CellValue } from "@/components/database/cell-value"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import { useIsMobile } from "@/hooks/use-mobile"
import { editText, isEditable, parseCellInput } from "@/lib/db-cells"
import { cn } from "@/lib/utils"

import { HEADER_HEIGHT, alignRight, needsSpacer, place, spanAt, type ColumnSpan } from "./geometry"
import { GridHeader, TOTAL_LABELS } from "./grid-header"
import { cellStyle, edgeClass, GridRowView, type CellEditor, type RowActions } from "./grid-row"
import { clampWidth, sections, type GridLayout } from "./layout"
import type { Pending } from "./pending"
import { cellText, clampAt, fillEdits, fillRect, parseTsv, pasteTargets, rectOf, sizeOf, step, toTsv, type Rect } from "./range"
import type { CellAt, CellEdit, CellRange, GridColumn, GridItem, GridRow } from "./types"

/** What a right-click landed on. */
export interface MenuTarget {
  row: GridRow
  column: GridColumn
  value: Cell
  /** The cells selected, as edits would name them: for acting on a whole range. */
  cells: { rowId: string; column: string }[]
  copy: () => void
}

export interface DataGridProps {
  label: string
  columns: readonly GridColumn[]
  items: readonly GridItem[]
  layout: GridLayout
  onLayout: (next: GridLayout) => void
  sorts: RowSort[]
  onSort: (column: string, add: boolean) => void
  onSortTo?: (column: string, dir: "asc" | "desc") => void
  onFilterColumn?: (column: string) => void
  canAggregate?: boolean
  /** One cell typed into. Resolves false to keep the editor open. */
  onEditCell?: (edit: CellEdit) => Promise<boolean>
  /** Many at once: a paste, a fill, a cleared range. */
  onEditRange?: (edits: CellEdit[], what: string) => void
  onUndo?: () => void
  onRedo?: () => void
  pending?: Pending
  selected?: ReadonlySet<string>
  onSelected?: (next: Set<string>) => void
  pinnedRows?: readonly GridRow[]
  onUnpin?: (row: GridRow) => void
  expanded?: ReadonlySet<string>
  onExpand?: (row: GridRow) => void
  renderDetail?: (row: GridRow) => React.ReactNode
  actions?: RowActions
  menu?: (target: MenuTarget) => React.ReactNode
  /** On a phone a tap opens the row rather than selecting a cell. */
  onOpenRow?: (row: GridRow) => void
  onGroup?: (id: string) => void
  onMore?: (id: string) => void
  /** The last rows are near: time for the next page. */
  onEnd?: () => void
  totals?: ReadonlyMap<string, Cell | undefined>
  dim?: boolean
  className?: string
}

const NO_PENDING: Pending = new Map()
const DETAIL_ESTIMATE = 220

/**
 * The grid: a spreadsheet over whatever rows it is given. It holds what is
 * selected and being typed; what the rows are, and what an edit does, is
 * the caller's.
 *
 * Cells are found by `data-row`/`data-cell` from a few listeners on the
 * scroller rather than each carrying its own, and only the rows in view
 * exist, so five thousand rows drag as lightly as fifty.
 */
export function DataGrid(props: DataGridProps) {
  "use no memo"
  const { label, columns, items, layout, onLayout, sorts, selected, onSelected, pinnedRows = [], expanded, pending = NO_PENDING, totals, menu } = props
  const gridId = React.useId()
  const scroller = React.useRef<HTMLDivElement>(null)
  const narrow = useIsMobile()
  const [range, setRange] = React.useState<CellRange | null>(null)
  const [fill, setFill] = React.useState<Rect | null>(null)
  const [editing, setEditing] = React.useState<{ at: CellAt; text: string } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [target, setTarget] = React.useState<CellAt | null>(null)

  const editable = props.onEditCell !== undefined
  const hasActions = props.actions !== undefined && !narrow
  const geometry = React.useMemo(
    () =>
      place(sections(layout, columns, narrow), columns, layout, {
        select: onSelected !== undefined || pinnedRows.length > 0,
        expand: props.onExpand !== undefined,
        actions: hasActions ? 84 : 0,
      }),
    [layout, columns, narrow, onSelected, pinnedRows.length, props.onExpand, hasActions],
  )
  const rows = React.useMemo(() => items.flatMap((item) => (item.kind === "row" ? [item.row] : [])), [items])
  /** Each item's row number, and each row's item. */
  const { rowOf, itemOf } = React.useMemo(() => {
    const rowOf: number[] = []
    const itemOf: number[] = []
    for (const [i, item] of items.entries()) {
      rowOf.push(item.kind === "row" ? itemOf.length : -1)
      if (item.kind === "row") itemOf.push(i)
    }
    return { rowOf, itemOf }
  }, [items])
  const cols = geometry.columns.length

  const valueAt = React.useCallback(
    (r: number, c: number): Cell => {
      const row = rows[r]
      const placed = geometry.columns[c]
      if (!row || !placed) return null
      const change = pending.get(row.id)?.get(placed.column.name)
      return change ? change.value : (row.cells[placed.index] ?? null)
    },
    [rows, geometry, pending],
  )
  const canEdit = (r: number, c: number) => editable && !geometry.columns[c]?.column.generated && isEditable(valueAt(r, c))

  const sticky = HEADER_HEIGHT + pinnedRows.length * geometry.rowHeight
  // eslint-disable-next-line react/incompatible-library -- this component opts out of the compiler above
  const virtual = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => (items[i]?.kind === "detail" ? DETAIL_ESTIMATE : geometry.rowHeight),
    getItemKey: (i) => {
      const item = items[i]!
      return item.kind === "row" || item.kind === "detail" ? `${item.kind}:${item.row.id}` : `${item.kind}:${item.id}`
    },
    overscan: 12,
    scrollMargin: sticky,
    scrollPaddingStart: sticky,
    scrollPaddingEnd: totals ? geometry.rowHeight : 0,
  })
  const drawn = virtual.getVirtualItems()

  const [span, setSpan] = React.useState<ColumnSpan | null>(() => spanAt(geometry, 0, 1600))
  React.useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const update = () =>
      setSpan((old) => {
        const next = spanAt(geometry, el.scrollLeft, el.clientWidth)
        return next && old && next.from === old.from && next.to === old.to ? old : next
      })
    update()
    el.addEventListener("scroll", update, { passive: true })
    const resized = new ResizeObserver(update)
    resized.observe(el)
    return () => {
      el.removeEventListener("scroll", update)
      resized.disconnect()
    }
  }, [geometry])
  React.useEffect(() => virtual.measure(), [virtual, geometry.rowHeight])

  const last = drawn.at(-1)?.index ?? 0
  const { onEnd } = props
  React.useEffect(() => {
    if (onEnd && items.length > 0 && last >= items.length - 20) onEnd()
  }, [onEnd, last, items.length])

  // Rows or columns went away under the selection: keep it inside what is left.
  const shape = `${rows.length}:${cols}`
  React.useEffect(() => {
    setRange((r) => (r && rows.length > 0 && cols > 0 ? { anchor: clampAt(r.anchor, rows.length, cols), focus: clampAt(r.focus, rows.length, cols) } : null))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `shape` is both numbers
  }, [shape])

  const reveal = React.useCallback(
    (at: CellAt) => {
      const item = itemOf[at.row]
      if (item !== undefined) virtual.scrollToIndex(item, { align: "auto" })
      const el = scroller.current
      const placed = geometry.columns[at.col]
      if (!el || placed?.side !== "middle") return
      const left = geometry.leftWidth + geometry.columns.slice(0, at.col).reduce((sum, c) => sum + (c.side === "middle" ? c.width : 0), 0)
      const min = left + placed.width - el.clientWidth + geometry.rightWidth
      const max = left - geometry.leftWidth
      if (el.scrollLeft > max) el.scrollLeft = max
      else if (el.scrollLeft < min) el.scrollLeft = min
    },
    [geometry, itemOf, virtual],
  )
  const go = (focus: CellAt, extend = false) => {
    setRange((r) => ({ anchor: extend && r ? r.anchor : focus, focus }))
    reveal(focus)
  }

  // --- typing --------------------------------------------------------------------

  const startEdit = (at: CellAt, text?: string) => {
    if (!canEdit(at.row, at.col)) return
    setRange({ anchor: at, focus: at })
    setEditing({ at, text: text ?? editText(valueAt(at.row, at.col)) })
  }
  /** Leaving the editor by key also blurs it; the second call must do nothing. */
  const finishing = React.useRef(false)
  const finish = async (then?: CellAt, refocus = true) => {
    if (!editing || finishing.current) return
    finishing.current = true
    const row = rows[editing.at.row]
    const column = geometry.columns[editing.at.col]?.column
    const before = valueAt(editing.at.row, editing.at.col)
    let done = true
    if (row && column && editing.text !== editText(before)) {
      setBusy(true)
      done = await props.onEditCell!({ rowId: row.id, column: column.name, value: parseCellInput(editing.text, { kind: column.kind, nullable: column.nullable ?? true }) })
      setBusy(false)
    }
    finishing.current = false
    if (!done) return
    setEditing(null)
    if (refocus) scroller.current?.focus({ preventScroll: true })
    if (then) go(clampAt(then, rows.length, cols))
  }

  const editorFor = (r: number): CellEditor | null =>
    editing?.at.row === r
      ? {
          col: editing.at.col,
          text: editing.text,
          busy,
          onChange: (text) => setEditing({ ...editing, text }),
          onBlur: () => void finish(undefined, false),
          onKeyDown: (e) => {
            const { at } = editing
            e.stopPropagation()
            if (e.key === "Escape") {
              e.preventDefault()
              finishing.current = true
              setEditing(null)
              scroller.current?.focus({ preventScroll: true })
              queueMicrotask(() => (finishing.current = false))
            } else if (e.key === "Enter" && !e.altKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void finish({ row: at.row + (e.shiftKey ? -1 : 1), col: at.col })
            } else if (e.key === "Enter" && e.altKey) {
              e.preventDefault()
              setEditing({ ...editing, text: `${editing.text}\n` })
            } else if (e.key === "Tab") {
              e.preventDefault()
              void finish({ row: at.row, col: at.col + (e.shiftKey ? -1 : 1) })
            }
          },
        }
      : null

  const editRect = (rect: Rect, value: Cell, what: string) => {
    const edits: CellEdit[] = []
    for (let r = rect.top; r <= rect.bottom; r += 1) {
      for (let c = rect.left; c <= rect.right; c += 1) {
        const { column } = geometry.columns[c]!
        if (canEdit(r, c)) edits.push({ rowId: rows[r]!.id, column: column.name, value: value === null && column.nullable === false ? "" : value })
      }
    }
    if (edits.length > 0) props.onEditRange?.(edits, what)
  }

  const rangeCells = (rect: Rect) => {
    const out: Cell[][] = []
    for (let r = rect.top; r <= rect.bottom; r += 1) {
      const line: Cell[] = []
      for (let c = rect.left; c <= rect.right; c += 1) line.push(valueAt(r, c))
      out.push(line)
    }
    return out
  }

  function onKeyDown(event: React.KeyboardEvent) {
    // A control inside the grid -- a checkbox, a header -- keeps its own keys.
    if (event.target !== scroller.current || editing || rows.length === 0) return
    const mod = event.ctrlKey || event.metaKey
    const focus = range?.focus ?? { row: 0, col: 0 }
    if (mod && event.key.toLowerCase() === "a") {
      event.preventDefault()
      setRange({ anchor: { row: 0, col: 0 }, focus: { row: rows.length - 1, col: cols - 1 } })
      return
    }
    if (mod && event.key.toLowerCase() === "z" && (props.onUndo || props.onRedo)) {
      event.preventDefault()
      if (event.shiftKey) props.onRedo?.()
      else props.onUndo?.()
      return
    }
    if (mod && event.key.toLowerCase() === "y" && props.onRedo) {
      event.preventDefault()
      props.onRedo()
      return
    }
    const page = Math.max(1, Math.floor(((scroller.current?.clientHeight ?? 0) - sticky) / geometry.rowHeight) - 1)
    const next = step(focus, event.key, { far: mod, page, rows: rows.length, cols })
    if (next) {
      event.preventDefault()
      go(range ? next : focus, event.shiftKey)
      return
    }
    if (event.key === "Escape" && range) setRange(null)
    else if (event.key === "Tab" && range) {
      const to = focus.col + (event.shiftKey ? -1 : 1)
      if (to < 0 || to >= cols) return
      event.preventDefault()
      go({ row: focus.row, col: to })
    } else if ((event.key === "Enter" || event.key === "F2") && range) {
      event.preventDefault()
      startEdit(focus)
    } else if (event.key === " " && range && onSelected) {
      event.preventDefault()
      const row = rows[focus.row]!
      select(row, !selected?.has(row.id), false)
    } else if ((event.key === "Delete" || event.key === "Backspace") && range && props.onEditRange) {
      event.preventDefault()
      editRect(rectOf(range), null, "Cleared")
    } else if (event.key.length === 1 && !mod && !event.altKey && range) {
      event.preventDefault()
      startEdit(focus, event.key)
    }
  }

  // --- clipboard -------------------------------------------------------------------

  const live = { range, editing, rangeCells, editRect, props, rows, cols, geometry, canEdit }
  const latest = React.useRef(live)
  React.useLayoutEffect(() => {
    latest.current = live
  })
  React.useEffect(() => {
    // On the document, because nothing in the grid holds a text selection for
    // the browser to aim the event at; only while the grid has the focus.
    const mine = () => document.activeElement === scroller.current && latest.current.range !== null && latest.current.editing === null
    const onCopy = (event: ClipboardEvent) => {
      if (!mine() || !event.clipboardData) return
      const now = latest.current
      const rect = rectOf(now.range!)
      event.preventDefault()
      event.clipboardData.setData("text/plain", toTsv(now.rangeCells(rect)))
      if (event.type === "cut" && now.props.onEditRange) now.editRect(rect, null, "Cut")
    }
    const onPaste = (event: ClipboardEvent) => {
      const now = latest.current
      if (!mine() || !now.props.onEditRange || !event.clipboardData) return
      event.preventDefault()
      const rect = rectOf(now.range!)
      const edits: CellEdit[] = []
      for (const { at, text } of pasteTargets(parseTsv(event.clipboardData.getData("text/plain")), rect, now.rows.length, now.cols)) {
        const { column } = now.geometry.columns[at.col]!
        if (!now.canEdit(at.row, at.col)) continue
        edits.push({ rowId: now.rows[at.row]!.id, column: column.name, value: parseCellInput(text, { kind: column.kind, nullable: column.nullable ?? true }) })
      }
      if (edits.length > 0) now.props.onEditRange(edits, "Pasted")
    }
    document.addEventListener("copy", onCopy)
    document.addEventListener("cut", onCopy)
    document.addEventListener("paste", onPaste)
    return () => {
      document.removeEventListener("copy", onCopy)
      document.removeEventListener("cut", onCopy)
      document.removeEventListener("paste", onPaste)
    }
  }, [])

  // --- pointer ---------------------------------------------------------------------

  const cellAt = (el: Element | null): CellAt | null => {
    const cell = el?.closest<HTMLElement>("[data-cell]")
    const row = cell?.closest<HTMLElement>("[data-row]")
    return cell && row && scroller.current?.contains(cell) ? { row: Number(row.dataset.row), col: Number(cell.dataset.cell) } : null
  }

  function onPointerDown(event: React.PointerEvent) {
    const el = event.target as HTMLElement
    if (event.button !== 0 || el.closest("button, input, textarea, a")) return
    const at = cellAt(el)
    if (!at) return
    // Fingers scroll; a tap is handled as a click.
    if (event.pointerType !== "mouse") return
    event.preventDefault()
    scroller.current?.focus({ preventScroll: true })
    const filling = el.closest("[data-fill-handle]") !== null && range !== null
    const source = range ? rectOf(range) : null
    const anchor = event.shiftKey && range ? range.anchor : at
    if (!filling) setRange({ anchor, focus: at })
    let over = at
    let filled: Rect | null = null
    let pointer = { x: event.clientX, y: event.clientY }
    let frame = 0
    const follow = () => {
      const found = cellAt(document.elementFromPoint(pointer.x, pointer.y))
      if (!found || (found.row === over.row && found.col === over.col)) return
      over = found
      if (filling) {
        filled = fillRect(source!, found)
        setFill(filled)
      } else setRange({ anchor, focus: found })
    }
    // Held past an edge, the grid scrolls on under the pointer.
    const tick = () => {
      const box = scroller.current?.getBoundingClientRect()
      if (!box) return
      const pull = (v: number, low: number, high: number) => (v < low ? v - low : v > high ? v - high : 0)
      const dx = pull(pointer.x, box.left + 24, box.right - 24)
      const dy = pull(pointer.y, box.top + sticky, box.bottom - 24)
      if (dx || dy) {
        scroller.current!.scrollBy(dx / 3, dy / 3)
        follow()
      }
      frame = requestAnimationFrame(tick)
    }
    const move = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY }
      if (!frame) frame = requestAnimationFrame(tick)
      follow()
    }
    const end = () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", end)
      window.removeEventListener("pointercancel", end)
      if (!filling) return
      setFill(null)
      if (!filled || sizeOf(filled) === sizeOf(source!)) return
      const now = latest.current
      const edits = fillEdits(source!, filled, valueAt)
        .filter(({ at: a }) => now.canEdit(a.row, a.col))
        .map(({ at: a, value }) => ({ rowId: rows[a.row]!.id, column: geometry.columns[a.col]!.column.name, value }))
      if (edits.length > 0) props.onEditRange?.(edits, "Filled")
      setRange({ anchor: { row: filled.top, col: filled.left }, focus: { row: filled.bottom, col: filled.right } })
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", end)
    window.addEventListener("pointercancel", end)
  }

  function onClick(event: React.MouseEvent) {
    const el = event.target as HTMLElement
    if ((event.nativeEvent as PointerEvent).pointerType === "mouse" || el.closest("button, input, textarea, a")) return
    const at = cellAt(el)
    if (!at) return
    if (narrow && props.onOpenRow) props.onOpenRow(rows[at.row]!)
    else setRange({ anchor: at, focus: at })
  }

  // --- rows chosen -------------------------------------------------------------------

  const lastPicked = React.useRef<string | null>(null)
  const picking = { rows, selected, onSelected }
  const pickingRef = React.useRef(picking)
  React.useLayoutEffect(() => {
    pickingRef.current = picking
  })
  const select = React.useCallback((row: GridRow, on: boolean, shift: boolean) => {
    const now = pickingRef.current
    const next = new Set(now.selected)
    const from = now.rows.findIndex((r) => r.id === lastPicked.current)
    const to = now.rows.findIndex((r) => r.id === row.id)
    const run = shift && from !== -1 ? now.rows.slice(Math.min(from, to), Math.max(from, to) + 1) : [row]
    for (const r of run) {
      if (on) next.add(r.id)
      else next.delete(r.id)
    }
    lastPicked.current = row.id
    now.onSelected?.(next)
  }, [])

  /** As wide as the widest value loaded, measured in the cell's own font. */
  const fit = React.useCallback((name: string): number => {
    const column = columns.find((c) => c.name === name)
    const index = columns.findIndex((c) => c.name === name)
    const context = document.createElement("canvas").getContext("2d")
    if (!column || !context || !scroller.current) return 160
    context.font = `12px ${getComputedStyle(scroller.current).fontFamily}`
    const widest = rows.slice(0, 2000).reduce((most, row) => Math.max(most, context.measureText(cellText(row.cells[index] ?? null).slice(0, 160)).width), 24)
    return clampWidth(Math.max(widest + 26, context.measureText(name).width + 56))
  }, [columns, rows])

  const rect = range && rows.length > 0 ? rectOf(range) : null
  const rectFor = (r: number, of: Rect | null) => (of && r >= of.top && r <= of.bottom ? of : null)
  const chosen = selected ? rows.reduce((n, r) => n + (selected.has(r.id) ? 1 : 0), 0) : 0
  const selectAll = React.useMemo(
    () => onSelected && { all: rows.length > 0 && chosen === rows.length, some: chosen > 0, onAll: (on: boolean) => onSelected(new Set(on ? rows.map((r) => r.id) : [])) },
    [onSelected, rows, chosen],
  )
  const rowProps = (row: GridRow, index: number) => ({
    row,
    index,
    geometry,
    span,
    gridId,
    selectable: onSelected !== undefined,
    selected: selected?.has(row.id) ?? false,
    onSelect: select,
    expanded: expanded?.has(row.id) ?? false,
    onExpand: props.onExpand,
    actions: props.actions,
    onUnpin: props.onUnpin,
    pending: pending.get(row.id),
  })

  const body = (
    <div
      ref={scroller}
      role="grid"
      aria-label={label}
      aria-rowcount={rows.length + 1}
      aria-colcount={cols}
      aria-multiselectable
      aria-activedescendant={range ? `${gridId}-${range.focus.row}-${range.focus.col}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onClick={onClick}
      onDoubleClick={(e) => {
        const at = (e.target as HTMLElement).closest("button, input, textarea, a") ? null : cellAt(e.target as HTMLElement)
        if (at) startEdit(at)
      }}
      onContextMenuCapture={(e) => {
        const at = cellAt(e.target as HTMLElement)
        if (!at || !menu) return e.stopPropagation()
        setTarget(at)
        // Inside the selection it acts on all of it; outside, on the cell alone.
        const inside = rect && at.row >= rect.top && at.row <= rect.bottom && at.col >= rect.left && at.col <= rect.right
        if (!inside) setRange({ anchor: at, focus: at })
      }}
      className={cn(
        "focus-visible:ring-ring relative min-h-0 flex-1 overflow-auto overscroll-contain outline-none select-none focus-visible:ring-1 focus-visible:ring-inset",
        layout.style === "card" && "px-2",
        props.className,
      )}
    >
      <div className={cn("relative transition-opacity", props.dim && "opacity-60")} style={{ minWidth: geometry.total }}>
        <div className="sticky top-0 z-20">
          <GridHeader
            geometry={geometry}
            layout={layout}
            onLayout={onLayout}
            sorts={sorts}
            onSort={props.onSort}
            onSortTo={props.onSortTo}
            onFilterColumn={props.onFilterColumn}
            canAggregate={props.canAggregate ?? false}
            fit={fit}
            select={selectAll}
          />
          {pinnedRows.map((row) => (
            <GridRowView key={row.id} {...rowProps(row, -1)} range={null} focusCol={null} fill={null} showHandle={false} editor={null} />
          ))}
        </div>
        <div role="rowgroup" className="relative" style={{ height: virtual.getTotalSize() }}>
          {drawn.map((v) => {
            const item = items[v.index]!
            const index = rowOf[v.index]!
            const at: React.CSSProperties = { position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${v.start - sticky}px)`, zIndex: editing && editing.at.row === index && index !== -1 ? 5 : undefined }
            if (item.kind === "row")
              return (
                <div key={v.key} style={at}>
                  <GridRowView
                    {...rowProps(item.row, index)}
                    range={rectFor(index, rect)}
                    focusCol={range?.focus.row === index && rect && sizeOf(rect) > 1 ? range.focus.col : null}
                    fill={rectFor(index, fill)}
                    showHandle={props.onEditRange !== undefined && fill === null}
                    editor={editorFor(index)}
                  />
                </div>
              )
            if (item.kind === "detail")
              return (
                <div key={v.key} ref={virtual.measureElement} data-index={v.index} style={at} className="bg-muted/20 border-b select-text">
                  <div className="sticky left-0 p-4" style={{ width: scroller.current?.clientWidth }}>
                    {props.renderDetail?.(item.row)}
                  </div>
                </div>
              )
            if (item.kind === "group")
              return (
                <div key={v.key} role="row" style={{ ...at, height: geometry.rowHeight }} className="bg-muted/40 border-b">
                  <button
                    type="button"
                    aria-expanded={item.open}
                    onClick={() => props.onGroup?.(item.id)}
                    className="focus-visible:ring-ring sticky left-0 flex h-full items-center gap-2 px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset"
                  >
                    <ChevronRightIcon className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", item.open && "rotate-90")} />
                    <CellValue cell={item.value === "" ? '""' : item.value} />
                    <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[11px] tabular-nums">{item.count.toLocaleString()}</span>
                  </button>
                </div>
              )
            return (
              <div key={v.key} style={{ ...at, height: geometry.rowHeight }} className="border-b">
                <button
                  type="button"
                  disabled={item.busy}
                  onClick={() => props.onMore?.(item.id)}
                  className="text-muted-foreground hover:text-foreground sticky left-0 flex h-full items-center gap-2 px-8 text-xs underline-offset-2 hover:underline"
                >
                  {item.busy && <Loader2Icon className="size-3 animate-spin" />}
                  {item.label}
                </button>
              </div>
            )
          })}
        </div>
        {totals && (
          <div role="row" className="bg-background sticky bottom-0 z-20 flex border-t text-xs font-medium [--row:var(--background)]" style={{ height: geometry.rowHeight, minWidth: geometry.total }}>
            {geometry.gutter > 0 && <div className="bg-background sticky left-0 z-[3] shrink-0" style={{ width: geometry.gutter }} />}
            {geometry.columns.map((placed, c) => {
              const fn = layout.totals[placed.column.name]
              const value = totals.get(placed.column.name)
              return (
                <React.Fragment key={placed.column.name}>
                  {needsSpacer(geometry, c) && <div className="flex-1" />}
                  <div
                    role="gridcell"
                    style={cellStyle(placed)}
                    className={cn("bg-background flex shrink-0 items-center gap-1.5 overflow-hidden px-2.5 whitespace-nowrap", alignRight(placed.column) && "justify-end", edgeClass(placed))}
                  >
                    {fn && (
                      // One line high, so in a narrow column the name drops out of sight and the figure stays whole.
                      <span title={TOTAL_LABELS[fn]} className={cn("flex h-4 min-w-0 flex-row-reverse flex-wrap gap-x-1.5 overflow-hidden leading-4", !alignRight(placed.column) && "justify-end")}>
                        {value === undefined ? <span className="text-muted-foreground">…</span> : <CellValue cell={value} className="truncate tabular-nums" />}
                        <span className="text-muted-foreground font-normal">{TOTAL_LABELS[fn]}</span>
                      </span>
                    )}
                  </div>
                </React.Fragment>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )

  const menuRow = target && rows[target.row]
  const menuColumn = target && geometry.columns[target.col]?.column
  if (!menu) return body
  return (
    <ContextMenu>
      <ContextMenuTrigger render={body} />
      <ContextMenuContent className="w-52">
        {menuRow && menuColumn
          ? menu({
              row: menuRow,
              column: menuColumn,
              value: valueAt(target.row, target.col),
              cells: cellsOf(rect, rows, geometry.columns.map((c) => c.column)),
              copy: () => rect && void navigator.clipboard?.writeText(toTsv(rangeCells(rect))),
            })
          : null}
      </ContextMenuContent>
    </ContextMenu>
  )
}

function cellsOf(rect: Rect | null, rows: readonly GridRow[], columns: readonly GridColumn[]): { rowId: string; column: string }[] {
  if (!rect) return []
  return rows.slice(rect.top, rect.bottom + 1).flatMap((row) => columns.slice(rect.left, rect.right + 1).map((column) => ({ rowId: row.id, column: column.name })))
}
