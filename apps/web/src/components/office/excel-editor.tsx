"use client"

import * as React from "react"
import type { Cell, CellValue, Workbook, Worksheet } from "exceljs"
import { Loader2Icon, SaveIcon, Undo2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { columnLetters } from "@/lib/office"
import { cn } from "@/lib/utils"

import type { OfficeEditorProps } from "./office-file"

/**
 * An Excel workbook, as a grid you can read and edit.
 *
 * ExcelJS reads the .xlsx into a workbook model and writes it back, which
 * keeps what this editor does not touch -- styles, column widths, merges,
 * other sheets -- as it was. Formulas are kept as formulas; their results
 * are not recomputed here, so a saved workbook asks Excel to recalculate
 * everything when it is next opened.
 *
 * The grid mounts only the cells in view, in both directions: a sheet of
 * fifty thousand rows costs a screenful of cells.
 */
export default function ExcelEditor({ bytes, onSave, saving }: OfficeEditorProps) {
  const [workbook, setWorkbook] = React.useState<Workbook | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [sheetIndex, setSheetIndex] = React.useState(0)
  // Bumped on every edit: the workbook is mutated in place, so this is what
  // tells React the cells changed.
  const [revision, setRevision] = React.useState(0)
  const [savedRevision, setSavedRevision] = React.useState(0)
  const revisionRef = React.useRef(0)
  const dirty = revision !== savedRevision
  const undo = React.useRef<{ sheet: number; row: number; col: number; value: CellValue }[]>([])

  React.useEffect(() => {
    let cancelled = false
    setWorkbook(null)
    setLoadError(null)
    void (async () => {
      try {
        const ExcelJS = (await import("exceljs")).default
        const book = new ExcelJS.Workbook()
        // Typed for Node's Buffer; the browser build takes an ArrayBuffer.
        await book.xlsx.load(bytes as unknown as Parameters<typeof book.xlsx.load>[0])
        if (cancelled) return
        setWorkbook(book)
        setSheetIndex(0)
        undo.current = []
      } catch (error) {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => {
      cancelled = true
    }
    // Only a new file (a reload) reloads the workbook; a save hands back the
    // bytes of the workbook already on screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sheets = workbook?.worksheets ?? []
  const sheet = sheets[sheetIndex] ?? null

  const setCell = React.useCallback(
    (row: number, col: number, value: CellValue, record = true) => {
      if (!sheet) return
      const cell = sheet.getCell(row, col)
      if (record) undo.current.push({ sheet: sheetIndex, row, col, value: cell.value })
      cell.value = value
      setRevision(++revisionRef.current)
    },
    [sheet, sheetIndex],
  )

  const undoLast = React.useCallback(() => {
    const last = undo.current.pop()
    if (!last || !workbook) return
    const target = workbook.worksheets[last.sheet]
    if (!target) return
    setSheetIndex(last.sheet)
    target.getCell(last.row, last.col).value = last.value
    setRevision(++revisionRef.current)
  }, [workbook])

  const save = React.useCallback(async () => {
    if (!workbook || saving || revisionRef.current === savedRevision) return
    const submittedRevision = revisionRef.current
    if (await onSave(async () => {
      workbook.calcProperties = { ...workbook.calcProperties, fullCalcOnLoad: true }
      return await workbook.xlsx.writeBuffer() as ArrayBuffer
    })) setSavedRevision(submittedRevision)
  }, [workbook, onSave, savedRevision, saving])

  if (loadError) {
    return (
      <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-8 text-sm">
        This workbook could not be read: {loadError}
      </div>
    )
  }
  if (!workbook) {
    return (
      <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center gap-2 p-8 text-sm">
        <Loader2Icon className="size-4 animate-spin" /> Opening workbook…
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col font-sans">
      {sheet ? (
        <SheetGrid
          key={sheetIndex}
          sheet={sheet}
          revision={revision}
          saving={saving}
          onEdit={setCell}
          onUndo={undoLast}
          onSave={() => void save()}
          toolbar={(pending, savePending) => (
            <>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                disabled={saving || undo.current.length === 0}
                onClick={undoLast}
                title="Undo (ctrl-Z)"
              >
                <Undo2Icon /> Undo
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                disabled={(!dirty && !pending) || saving}
                onClick={savePending}
                title="Save to the workspace (ctrl-S)"
              >
                {saving ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
                {dirty || pending ? "Save" : "Saved"}
              </Button>
            </>
          )}
        />
      ) : (
        <div className="text-muted-foreground flex flex-1 items-center justify-center text-sm">
          This workbook has no sheets.
        </div>
      )}

      {/* The sheet tabs, as Excel puts them: along the bottom. */}
      {sheets.length > 0 && (
        <div role="tablist" aria-label="Sheets" className="no-scrollbar flex h-8 shrink-0 items-stretch gap-px overflow-x-auto border-t text-xs">
          {sheets.map((ws, i) => (
            <button
              key={ws.id}
              type="button"
              role="tab"
              aria-selected={i === sheetIndex}
              onClick={() => setSheetIndex(i)}
              className={cn(
                "shrink-0 border-r px-3 outline-hidden",
                i === sheetIndex
                  ? "bg-background text-ucch-active border-t-ucch-active -mt-px border-t-2 font-medium"
                  : "text-muted-foreground hover:bg-muted/50",
              )}
            >
              {ws.name}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const ROW_HEIGHT = 22
const HEADER_HEIGHT = 22
const ROW_HEADER_WIDTH = 48
const DEFAULT_COL_WIDTH = 72
/** Blank rows and columns past the used range, so there is room to type beyond it. */
const SPARE_ROWS = 50
const SPARE_COLS = 10
const MAX_ROWS = 1_048_576
const MAX_COLS = 16_384

type Position = { row: number; col: number }

function SheetGrid({
  sheet,
  revision,
  saving,
  onEdit,
  onUndo,
  onSave,
  toolbar,
}: {
  sheet: Worksheet
  revision: number
  saving: boolean
  onEdit: (row: number, col: number, value: CellValue) => void
  onUndo: () => void
  onSave: () => void
  toolbar: (pending: boolean, savePending: () => void) => React.ReactNode
}) {
  const [selected, setSelected] = React.useState<Position>({ row: 1, col: 1 })
  const [editing, setEditing] = React.useState<{ text: string; from: "cell" | "bar" } | null>(null)
  const scrollerRef = React.useRef<HTMLDivElement>(null)
  const editorRef = React.useRef<HTMLInputElement>(null)
  const cancelledInput = React.useRef<HTMLInputElement | null>(null)

  const rowCount = Math.min(MAX_ROWS, Math.max(sheet.rowCount, selected.row) + SPARE_ROWS)
  const colCount = Math.min(MAX_COLS, Math.max(sheet.columnCount, selected.col) + SPARE_COLS)

  // Where each column starts, from the sheet's own widths (in characters).
  const colStarts = React.useMemo(() => {
    const starts = new Float64Array(colCount + 2)
    let x = 0
    for (let c = 1; c <= colCount + 1; c++) {
      starts[c] = x
      if (c <= colCount) x += columnWidth(sheet, c)
    }
    return starts
    // `revision`: a width could change with the sheet; cheap enough to redo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet, colCount, revision])
  const totalWidth = colStarts[colCount + 1]!
  const totalHeight = rowCount * ROW_HEIGHT

  // The window of cells in view, measured on scroll and resize.
  const [view, setView] = React.useState({ top: 0, left: 0, width: 1200, height: 800 })
  const measure = React.useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    setView((v) =>
      v.top === el.scrollTop && v.left === el.scrollLeft && v.width === el.clientWidth && v.height === el.clientHeight
        ? v
        : { top: el.scrollTop, left: el.scrollLeft, width: el.clientWidth, height: el.clientHeight },
    )
  }, [])
  React.useLayoutEffect(() => {
    measure()
    const el = scrollerRef.current
    if (!el) return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [measure])

  const firstRow = Math.max(1, Math.floor(view.top / ROW_HEIGHT) + 1 - 5)
  const lastRow = Math.min(rowCount, Math.ceil((view.top + view.height) / ROW_HEIGHT) + 5)
  const firstCol = Math.max(1, findColumn(colStarts, colCount, view.left - ROW_HEADER_WIDTH) - 2)
  const lastCol = Math.min(colCount, findColumn(colStarts, colCount, view.left + view.width) + 2)

  // Keeps the selected cell on screen as the keyboard moves it.
  const reveal = React.useCallback(
    (pos: Position) => {
      const el = scrollerRef.current
      if (!el) return
      const top = (pos.row - 1) * ROW_HEIGHT
      const viewTop = el.scrollTop
      const viewHeight = el.clientHeight - HEADER_HEIGHT
      if (top < viewTop) el.scrollTop = top
      else if (top + ROW_HEIGHT > viewTop + viewHeight) el.scrollTop = top + ROW_HEIGHT - viewHeight
      const left = colStarts[pos.col]!
      const right = colStarts[pos.col + 1]!
      const viewWidth = el.clientWidth - ROW_HEADER_WIDTH
      if (left < el.scrollLeft) el.scrollLeft = left
      else if (right > el.scrollLeft + viewWidth) el.scrollLeft = right - viewWidth
    },
    [colStarts],
  )

  const move = React.useCallback(
    (dRow: number, dCol: number) => {
      setSelected((current) => {
        const next = {
          row: Math.min(MAX_ROWS, Math.max(1, current.row + dRow)),
          col: Math.min(MAX_COLS, Math.max(1, current.col + dCol)),
        }
        requestAnimationFrame(() => reveal(next))
        return next
      })
    },
    [reveal],
  )

  const selectedCell = sheet.getCell(selected.row, selected.col)
  const selectedRaw = rawInput(selectedCell)

  const commit = React.useCallback(
    (text: string) => {
      if (saving) return
      const cell = sheet.getCell(selected.row, selected.col)
      if (text !== rawInput(cell)) {
        const next = parseInput(text)
        if (!sameValue(cell.value, next)) onEdit(selected.row, selected.col, next)
      }
      setEditing(null)
    },
    [sheet, selected, onEdit, saving],
  )

  const beginEdit = (text: string) => {
    setEditing({ text, from: "cell" })
    requestAnimationFrame(() => {
      const input = editorRef.current
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    })
  }

  const focusGrid = () => scrollerRef.current?.focus({ preventScroll: true })

  const onGridKey = (e: React.KeyboardEvent) => {
    if (editing || saving) return
    const mod = e.ctrlKey || e.metaKey
    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault()
      onSave()
      return
    }
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault()
      onUndo()
      return
    }
    switch (e.key) {
      case "ArrowUp":
        e.preventDefault()
        return move(-1, 0)
      case "ArrowDown":
        e.preventDefault()
        return move(1, 0)
      case "ArrowLeft":
        e.preventDefault()
        return move(0, -1)
      case "ArrowRight":
        e.preventDefault()
        return move(0, 1)
      case "Tab":
        e.preventDefault()
        return move(0, e.shiftKey ? -1 : 1)
      case "Enter":
        e.preventDefault()
        return e.shiftKey ? move(-1, 0) : beginEdit(selectedRaw)
      case "F2":
        e.preventDefault()
        return beginEdit(selectedRaw)
      case "Delete":
      case "Backspace":
        e.preventDefault()
        if (selectedCell.value !== null && selectedCell.value !== undefined) onEdit(selected.row, selected.col, null)
        return
    }
    // Typing on a selected cell replaces what is in it, as in Excel.
    if (e.key.length === 1 && !mod && !e.altKey) {
      e.preventDefault()
      beginEdit(e.key)
    }
  }

  const onEditorKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault()
      commit(e.currentTarget.value)
      onSave()
    } else if (e.key === "Enter") {
      e.preventDefault()
      commit(e.currentTarget.value)
      move(e.shiftKey ? -1 : 1, 0)
      focusGrid()
    } else if (e.key === "Tab") {
      e.preventDefault()
      commit(e.currentTarget.value)
      move(0, e.shiftKey ? -1 : 1)
      focusGrid()
    } else if (e.key === "Escape") {
      e.preventDefault()
      cancelledInput.current = e.currentTarget
      setEditing(null)
      focusGrid()
    }
  }

  const onEditorBlur = (event: React.FocusEvent<HTMLInputElement>) => {
    if (cancelledInput.current === event.currentTarget) {
      cancelledInput.current = null
      return
    }
    commit(event.currentTarget.value)
  }

  // The visible cells. `revision` is read so an edit redraws them.
  void revision
  const cells: React.ReactNode[] = []
  for (let r = firstRow; r <= lastRow; r++) {
    const row = r <= sheet.rowCount ? sheet.findRow(r) : undefined
    for (let c = firstCol; c <= lastCol; c++) {
      const cell = row?.findCell(c)
      const isSelected = r === selected.row && c === selected.col
      const isEditing = isSelected && editing?.from === "cell"
      const left = colStarts[c]!
      const width = colStarts[c + 1]! - left
      const top = (r - 1) * ROW_HEIGHT
      cells.push(
        <div
          key={`${r}:${c}`}
          role="gridcell"
          aria-selected={isSelected}
          className={cn(
            "absolute overflow-hidden border-r border-b px-1 leading-[21px] whitespace-nowrap",
            isSelected && "ring-ucch-active z-10 ring-2 ring-inset",
          )}
          style={{ left, top, width, height: ROW_HEIGHT, ...(cell ? cellStyle(cell) : null) }}
          onMouseDown={(e) => {
            if (isEditing) return
            e.preventDefault()
            if (editing) commit(editing.text)
            setSelected({ row: r, col: c })
            focusGrid()
          }}
          onDoubleClick={() => !saving && beginEdit(rawInput(sheet.getCell(r, c)))}
        >
          {isEditing ? (
            <input
              ref={editorRef}
              value={editing.text}
              onChange={(e) => setEditing({ text: e.target.value, from: "cell" })}
              onKeyDown={onEditorKey}
              onBlur={onEditorBlur}
              readOnly={saving}
              className="bg-background absolute inset-0 px-1 outline-hidden"
              aria-label={`Edit ${columnLetters(c)}${r}`}
            />
          ) : cell ? (
            displayText(cell)
          ) : null}
        </div>,
      )
    }
  }

  const colHeaders: React.ReactNode[] = []
  for (let c = firstCol; c <= lastCol; c++) {
    colHeaders.push(
      <div
        key={c}
        className={cn(
          "text-muted-foreground absolute top-0 flex items-center justify-center border-r border-b text-[11px]",
          c === selected.col && "bg-ucch-active-bg text-ucch-active",
        )}
        style={{ left: colStarts[c], width: colStarts[c + 1]! - colStarts[c]!, height: HEADER_HEIGHT }}
      >
        {columnLetters(c)}
      </div>,
    )
  }
  const rowHeaders: React.ReactNode[] = []
  for (let r = firstRow; r <= lastRow; r++) {
    rowHeaders.push(
      <div
        key={r}
        className={cn(
          "text-muted-foreground absolute left-0 flex items-center justify-end border-r border-b pr-1.5 text-[11px] tabular-nums",
          r === selected.row && "bg-ucch-active-bg text-ucch-active",
        )}
        style={{ top: (r - 1) * ROW_HEIGHT, width: ROW_HEADER_WIDTH, height: ROW_HEIGHT }}
      >
        {r}
      </div>,
    )
  }

  return (
    <>
      {/* The formula bar: the selected cell's name and what is really in it. */}
      <div className="flex h-8 shrink-0 items-center gap-2 border-b px-2 text-xs">
        <span className="text-muted-foreground w-16 shrink-0 font-mono">
          {columnLetters(selected.col)}
          {selected.row}
        </span>
        <span className="text-muted-foreground shrink-0 italic">fx</span>
        <input
          value={editing ? editing.text : selectedRaw}
          onFocus={() => {
            if (!editing) setEditing({ text: selectedRaw, from: "bar" })
          }}
          onChange={(e) => setEditing({ text: e.target.value, from: "bar" })}
          onKeyDown={onEditorKey}
          onBlur={(e) => {
            if (editing?.from === "bar") onEditorBlur(e)
          }}
          className="bg-background min-w-0 flex-1 rounded-sm border px-2 py-0.5 font-mono outline-hidden focus-visible:ring-1"
          readOnly={saving}
          aria-label="Cell contents"
        />
        <div className="flex shrink-0 items-center gap-1" onMouseDown={(event) => {
          // Keep the pending cell available until the Save click can commit it.
          if (editing) event.preventDefault()
        }}>
          {toolbar(editing !== null && editing.text !== selectedRaw, () => {
            if (editing) commit(editing.text)
            onSave()
          })}
        </div>
      </div>

      <div
        ref={scrollerRef}
        role="grid"
        aria-label={sheet.name}
        aria-rowcount={rowCount}
        aria-colcount={colCount}
        tabIndex={0}
        onScroll={measure}
        onKeyDown={onGridKey}
        className="bg-background relative min-h-0 flex-1 overflow-auto text-[13px] outline-hidden"
      >
        {/* Header row: sticky to the top, its corner sticky to the left too. */}
        <div className="sticky top-0 z-30 flex" style={{ width: ROW_HEADER_WIDTH + totalWidth, height: HEADER_HEIGHT }}>
          <div className="bg-muted sticky left-0 z-10 shrink-0 border-r border-b" style={{ width: ROW_HEADER_WIDTH }} />
          <div className="bg-muted relative shrink-0" style={{ width: totalWidth }}>
            {colHeaders}
          </div>
        </div>
        <div className="flex" style={{ width: ROW_HEADER_WIDTH + totalWidth, height: totalHeight }}>
          <div className="bg-muted sticky left-0 z-20 shrink-0" style={{ width: ROW_HEADER_WIDTH }}>
            <div className="relative h-full">{rowHeaders}</div>
          </div>
          {/* Contained, so a cell's edit never reflows anything outside the sheet. */}
          <div className="relative shrink-0 [contain:layout_paint]" style={{ width: totalWidth }}>
            {cells}
          </div>
        </div>
      </div>
    </>
  )
}

/** A column's width in pixels: Excel measures it in characters of the default font. */
function columnWidth(sheet: Worksheet, col: number): number {
  const width = sheet.getColumn(col).width
  if (!width) return DEFAULT_COL_WIDTH
  if (sheet.getColumn(col).hidden) return 0
  return Math.max(16, Math.round(width * 7 + 5))
}

/** The column at pixel `x` of the sheet. */
function findColumn(starts: Float64Array, count: number, x: number): number {
  let lo = 1
  let hi = count
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid]! <= x) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** What a cell holds, as you would type it: a formula with its `=`. */
function rawInput(cell: Cell): string {
  const value = cell.value
  if (value === null || value === undefined) return ""
  if (typeof value === "object" && !(value instanceof Date)) {
    if ("formula" in value && value.formula) return `=${value.formula}`
    if ("sharedFormula" in value && value.sharedFormula) return `=${cell.formula ?? ""}`
  }
  return plainText(value)
}

/** What was typed, as a cell value: a formula, a number, a boolean or text. */
export function parseInput(text: string): CellValue {
  if (text === "") return null
  if (text.startsWith("=") && text.length > 1) return { formula: text.slice(1) } as CellValue
  const trimmed = text.trim()
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(trimmed)) return Number(trimmed)
  if (/^true$/i.test(trimmed)) return true
  if (/^false$/i.test(trimmed)) return false
  return text
}

function sameValue(a: CellValue, b: CellValue): boolean {
  if (a === b) return true
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true
  if (a && b && typeof a === "object" && typeof b === "object" && "formula" in a && "formula" in b) {
    return a.formula === b.formula
  }
  return false
}

/** A value with no formatting applied. */
function plainText(value: CellValue): string {
  if (value === null || value === undefined) return ""
  if (value instanceof Date) return formatDate(value)
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((part) => part.text).join("")
    if ("hyperlink" in value) return String(value.text ?? value.hyperlink)
    if ("error" in value) return String(value.error)
    if ("result" in value) return plainText(value.result as CellValue)
    return ""
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
  return String(value)
}

/** What a cell shows: its value (or a formula's result) under its number format. */
function displayText(cell: Cell): React.ReactNode {
  // A cell inside a merge shows nothing: ExcelJS hands it the value of the
  // merge's first cell, which shows it.
  if (cell.isMerged && cell.master !== cell) return null
  const value = cell.value
  if (value === null || value === undefined) return null
  if (typeof value === "object" && !(value instanceof Date)) {
    const isFormula = ("formula" in value && value.formula) || ("sharedFormula" in value && value.sharedFormula)
    if (isFormula) {
      const result = (value as { result?: CellValue }).result
      if (result === undefined || result === null) {
        // Not computed yet (written here, or saved without results): the formula itself.
        return <span className="text-muted-foreground italic">{rawInput(cell)}</span>
      }
      return formatValue(result, cell.numFmt)
    }
  }
  return formatValue(value, cell.numFmt)
}

function formatValue(value: CellValue, numFmt: string | undefined): string {
  if (typeof value === "number") return formatNumber(value, numFmt)
  return plainText(value)
}

/** The common number formats: percentages, fixed decimals, thousands separators. */
export function formatNumber(value: number, numFmt: string | undefined): string {
  const fmt = (numFmt ?? "").split(";")[0] ?? ""
  if (!fmt || fmt === "General") return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(11)))
  const decimals = fmt.match(/\.(0+)/)?.[1]?.length ?? 0
  if (fmt.includes("%")) return `${(value * 100).toFixed(decimals)}%`
  if (/[dmyhs]/i.test(fmt.replace(/"[^"]*"/g, ""))) return formatDate(excelDate(value))
  const grouped = fmt.includes(",")
  const text = value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    useGrouping: grouped,
  })
  const prefix = fmt.match(/^"?([$€£¥])"?/)?.[1] ?? ""
  return prefix + text
}

/** An Excel serial date (days since 1899-12-30) as a Date. */
function excelDate(serial: number): Date {
  return new Date(Math.round((serial - 25569) * 86_400_000))
}

function formatDate(date: Date): string {
  const iso = date.toISOString()
  const time = iso.slice(11, 19)
  return time === "00:00:00" ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${time.slice(0, 5)}`
}

/** The cell's own look: bold, italic, colours, alignment. Numbers sit right, as in Excel. */
function cellStyle(cell: Cell): React.CSSProperties {
  const style: React.CSSProperties = {}
  const font = cell.font
  if (font?.bold) style.fontWeight = 600
  if (font?.italic) style.fontStyle = "italic"
  if (font?.underline || font?.strike) {
    style.textDecoration = [font.underline && "underline", font.strike && "line-through"].filter(Boolean).join(" ")
  }
  const color = argbColor(font?.color?.argb)
  if (color) style.color = color
  const fill = cell.fill
  if (fill?.type === "pattern" && fill.pattern === "solid") {
    const bg = argbColor(fill.fgColor?.argb)
    if (bg) {
      style.backgroundColor = bg
      // A filled cell is drawn as in Excel, light, whatever the app's theme.
      if (!color) style.color = "#111"
    }
  }
  const align = cell.alignment?.horizontal
  const value = cell.value
  const numeric =
    typeof value === "number" ||
    value instanceof Date ||
    (value !== null && typeof value === "object" && "result" in value && typeof value.result === "number")
  if (align === "center" || align === "centerContinuous") style.textAlign = "center"
  else if (align === "right") style.textAlign = "right"
  else if (align === "left") style.textAlign = "left"
  else if (numeric) style.textAlign = "right"
  return style
}

/** "FFRRGGBB" as a CSS colour; null for none or a theme colour this cannot resolve. */
function argbColor(argb: string | undefined): string | null {
  if (!argb || argb.length !== 8) return null
  return `#${argb.slice(2)}`
}
