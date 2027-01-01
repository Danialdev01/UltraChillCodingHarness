"use client"

import * as React from "react"
import { Loader2Icon } from "lucide-react"
import type { Cell, ColumnInfo, FilterOp, RowFilter, TableDetail } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { selectClass } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { ActionNote, Problem, Rows, useAction } from "@/components/database/parts"
import { Scatter, type Axis, type Dot } from "@/components/database/scatter"
import { arity, isComplete, opLabel, opsFor } from "@/components/data-grid/query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Segmented } from "@/components/ui/segmented"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { fetchRows, previewReplace, replaceInRows, type ReplacePreview } from "@/lib/database-tools-api"
import { cn } from "@/lib/utils"

const FILTERS_MAX = 10
const PLOT_ROWS = 500

/** Finding rows the long way round: a condition per column, a box drawn over a plot, or text to replace. */
export function TableSearchTab({ detail, onShow }: { detail: TableDetail; onShow: (filters: RowFilter[]) => void }) {
  const [mode, setMode] = React.useState<"columns" | "range" | "replace">("columns")
  return (
    <div className="flex flex-col gap-4 p-4">
      <Segmented
        aria-label="Kind of search"
        size="sm"
        className="self-start"
        value={mode}
        onChange={setMode}
        options={[
          { value: "columns", label: "By column" },
          { value: "range", label: "Range on a plot" },
          ...(detail.tableType === "table" ? [{ value: "replace" as const, label: "Find and replace" }] : []),
        ]}
      />
      {mode === "columns" && <ByColumn detail={detail} onShow={onShow} />}
      {mode === "range" && <ByRange detail={detail} onShow={onShow} />}
      {mode === "replace" && <FindReplace detail={detail} />}
    </div>
  )
}

interface Condition {
  op: FilterOp
  values: string[]
}

function ByColumn({ detail, onShow }: { detail: TableDetail; onShow: (filters: RowFilter[]) => void }) {
  const [draft, setDraft] = React.useState<Record<string, Condition>>({})
  const filters = detail.columns.flatMap((column): RowFilter[] => {
    const condition = draft[column.name]
    if (!condition) return []
    const filter = { column: column.name, op: condition.op, values: condition.op === "any_of" ? condition.values[0]!.split(",").map((v) => v.trim()).filter(Boolean) : condition.values }
    return isComplete(filter) ? [filter] : []
  })
  const set = (column: ColumnInfo, next: Partial<Condition>) =>
    setDraft((all) => {
      const before = all[column.name] ?? { op: opsFor(column.kind)[0]!, values: ["", ""] }
      return { ...all, [column.name]: { ...before, ...next } }
    })

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        onShow(filters.slice(0, FILTERS_MAX))
      }}
    >
      <p className="text-muted-foreground text-xs">Fill in the columns that matter. A row has to meet every condition.</p>
      <div className="max-w-4xl overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Column</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Condition</TableHead>
              <TableHead>Value</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {detail.columns.map((column) => {
              const condition = draft[column.name] ?? { op: opsFor(column.kind)[0]!, values: ["", ""] }
              const need = arity(condition.op)
              const box = (i: number, placeholder = "") => (
                <Input
                  aria-label={`${column.name} ${i === 0 ? "value" : "upper value"}`}
                  value={condition.values[i] ?? ""}
                  placeholder={placeholder}
                  onChange={(e) => set(column, { values: i === 0 ? [e.target.value, condition.values[1] ?? ""] : [condition.values[0] ?? "", e.target.value] })}
                  className="h-7 min-w-32 font-mono text-xs md:text-xs"
                />
              )
              return (
                <TableRow key={column.name}>
                  <TableCell className="font-mono text-xs font-medium">{column.name}</TableCell>
                  <TableCell className="text-muted-foreground max-w-40 truncate font-mono text-xs">{column.type}</TableCell>
                  <TableCell>
                    <select aria-label={`Condition for ${column.name}`} value={condition.op} onChange={(e) => set(column, { op: e.target.value as FilterOp })} className={cn(selectClass, "h-7 text-xs")}>
                      {opsFor(column.kind).map((op) => (
                        <option key={op} value={op}>
                          {opLabel(op, column.kind)}
                        </option>
                      ))}
                    </select>
                  </TableCell>
                  <TableCell>
                    <div className="flex gap-1.5">
                      {need !== 0 && box(0, need === "many" ? "a, b, c" : need === 2 ? "from" : "")}
                      {need === 2 && box(1, "to")}
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={filters.length === 0}>
          Search
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setDraft({})}>
          Clear
        </Button>
        {filters.length > FILTERS_MAX && <span className="text-muted-foreground text-xs">Only the first {FILTERS_MAX} conditions are used.</span>}
      </div>
    </form>
  )
}

const plottable = (c: ColumnInfo) => c.kind === "number" || c.kind === "date" || c.kind === "datetime"
const isDate = (c: ColumnInfo | undefined) => c !== undefined && c.kind !== "number"

/** Read as UTC, and written back the same way, so the two halves of the trip agree. */
function toNumber(cell: Cell, date: boolean): number {
  if (cell === null || typeof cell === "object") return NaN
  if (!date) return Number(cell)
  const text = String(cell).replace(" ", "T")
  return Date.parse(/[zZ]|[+-]\d\d(:?\d\d)?$/.test(text) && text.includes("T") ? text.replace(/([+-]\d\d)$/, "$1:00") : text.includes("T") ? `${text}Z` : text)
}

function ByRange({ detail, onShow }: { detail: TableDetail; onShow: (filters: RowFilter[]) => void }) {
  const { ref } = useDb()
  const options = detail.columns.filter(plottable)
  const [x, setX] = React.useState(options[0]?.name ?? "")
  const [y, setY] = React.useState(options[1]?.name ?? "")
  const [plot, setPlot] = React.useState<{ x: Axis; y: Axis; dots: Dot[]; total: number } | null>(null)
  const action = useAction()
  if (options.length < 2) return <p className="text-muted-foreground text-sm">A plot needs two number or date columns, and this table has {options.length}.</p>

  const column = (name: string) => options.find((c) => c.name === name)
  const draw = () =>
    action.run(async () => {
      const axes = { x: { name: x, date: isDate(column(x)) }, y: { name: y, date: isDate(column(y)) } }
      const page = await fetchRows(ref, detail.name, {
        page: 1,
        pageSize: PLOT_ROWS,
        filters: [x, y].map((name) => ({ column: name, op: "not_null" as const, values: [] })),
      })
      const xi = page.columns.findIndex((c) => c.name === x)
      const yi = page.columns.findIndex((c) => c.name === y)
      const dots = page.rows.map((r) => ({ x: toNumber(r[xi] ?? null, axes.x.date), y: toNumber(r[yi] ?? null, axes.y.date) })).filter((d) => Number.isFinite(d.x) && Number.isFinite(d.y))
      setPlot({ ...axes, dots, total: page.total })
    })

  const between = (axis: Axis, [lo, hi]: [number, number]): RowFilter => {
    const kind = column(axis.name)?.kind
    const write = (v: number) => (axis.date ? new Date(v).toISOString().slice(0, kind === "date" ? 10 : 19).replace("T", " ") : String(Number(v.toPrecision(15))))
    return { column: axis.name, op: "between", values: [write(lo), write(hi)] }
  }
  const pick = (label: string, value: string, change: (next: string) => void) => (
    <label className="flex items-center gap-1.5 text-xs">
      {label}
      <select
        value={value}
        onChange={(e) => {
          change(e.target.value)
          setPlot(null)
        }}
        className={cn(selectClass, "h-7 text-xs")}
      >
        {options.map((c) => (
          <option key={c.name}>{c.name}</option>
        ))}
      </select>
    </label>
  )

  return (
    <div className="flex max-w-4xl flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        {pick("Across", x, setX)}
        {pick("Up", y, setY)}
        <Button size="sm" onClick={() => void draw()} disabled={action.pending || x === y}>
          {action.pending && <Loader2Icon className="animate-spin" />}
          Plot
        </Button>
      </div>
      <ActionNote of={action} />
      {plot &&
        (plot.dots.length === 0 ? (
          <p className="text-muted-foreground text-sm">No rows have both values.</p>
        ) : (
          <>
            <Scatter x={plot.x} y={plot.y} dots={plot.dots} onPick={(box) => onShow([between(plot.x, box.x), between(plot.y, box.y)])} />
            {plot.total > plot.dots.length && <p className="text-muted-foreground text-xs">Plotted from the first {plot.dots.length} rows. The selection searches the whole table.</p>}
          </>
        ))}
    </div>
  )
}

function FindReplace({ detail }: { detail: TableDetail }) {
  const { ref } = useDb()
  const columns = detail.columns.filter((c) => !c.generated && c.kind === "text")
  const [column, setColumn] = React.useState(columns[0]?.name ?? "")
  const [find, setFind] = React.useState("")
  const [replace, setReplace] = React.useState("")
  const [preview, setPreview] = React.useState<ReplacePreview | null>(null)
  const [confirming, setConfirming] = React.useState(false)
  const action = useAction()
  if (columns.length === 0) return <p className="text-muted-foreground text-sm">This table has no text columns.</p>
  const body = { column, find, replace }
  const edit = <T,>(set: (next: T) => void) => (next: T) => {
    set(next)
    setPreview(null)
  }

  return (
    <form
      className="flex max-w-3xl flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        void action.run(async () => setPreview(await previewReplace(ref, detail.name, body)))
      }}
    >
      <div className="flex flex-wrap items-end gap-3 text-xs">
        <label className="flex flex-col gap-1">
          In column
          <select value={column} onChange={(e) => edit(setColumn)(e.target.value)} className={selectClass}>
            {columns.map((c) => (
              <option key={c.name}>{c.name}</option>
            ))}
          </select>
        </label>
        <label className="flex min-w-40 flex-1 flex-col gap-1">
          Find
          <Input value={find} onChange={(e) => edit(setFind)(e.target.value)} maxLength={1000} className="font-mono text-xs md:text-xs" />
        </label>
        <label className="flex min-w-40 flex-1 flex-col gap-1">
          Replace with
          <Input value={replace} onChange={(e) => edit(setReplace)(e.target.value)} maxLength={1000} className="font-mono text-xs md:text-xs" />
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={!find || action.pending}>
          Preview
        </Button>
      </div>
      <p className="text-muted-foreground text-xs">Upper and lower case count as different.</p>
      <ActionNote of={action} />
      {preview && (
        <>
          <Rows head={["Before", "After"]} empty="Nothing matches." rows={preview.samples.map((s, i) => ({ key: String(i), cells: [s.before, s.after].map((t, n) => <span key={n} className="block max-w-sm truncate font-mono">{t}</span>) }))} />
          {preview.matches > 0 && (
            <Button type="button" size="sm" className="self-start" disabled={action.pending} onClick={() => setConfirming(true)}>
              Replace in {preview.matches.toLocaleString()} row{preview.matches === 1 ? "" : "s"}
            </Button>
          )}
        </>
      )}
      {!detail.transactional && preview && <Problem>This table’s engine cannot undo a change that fails partway.</Problem>}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Change ${preview?.matches.toLocaleString() ?? ""} rows?`}
        description="The text is replaced in every matching row at once. There is no undo."
        confirmLabel="Replace"
        onConfirm={async () => {
          const { updated } = await replaceInRows(ref, detail.name, body)
          setPreview(null)
          void action.run(async () => `Changed ${updated.toLocaleString()} rows.`)
        }}
      />
    </form>
  )
}
