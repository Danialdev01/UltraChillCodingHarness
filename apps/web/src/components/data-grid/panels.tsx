"use client"

import * as React from "react"
import { EyeIcon, EyeOffIcon, MoreHorizontalIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react"
import type { FilterOp, RowFilter, RowSort } from "@ucch/protocol"

import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Segmented } from "@/components/ui/segmented"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

import { clampWidth, moveColumn, pin, pinnedSide, type GridLayout, type PinSide } from "./layout"
import { arity, EVERYTHING, isComplete, opLabel, opsFor, type GridAsk } from "./query"
import { Sortable } from "./sortable"
import type { GridColumn } from "./types"

/** The Filter, Sort and Columns panels. Filters and sorts are a draft until applied: each one asks the server. */

const selectClass =
  "border-input bg-background focus-visible:border-ring focus-visible:ring-ring h-7 min-w-0 rounded-md border px-1.5 text-xs outline-none focus-visible:ring-2 dark:bg-input/30"

function PanelHeader({ title, onReset }: { title: string; onReset: () => void }) {
  return (
    <div className="flex items-center justify-between px-3 pt-2.5 pb-1.5">
      <h3 className="text-sm font-medium">{title}</h3>
      <button type="button" onClick={onReset} className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded text-xs outline-none focus-visible:ring-2">
        Reset
      </button>
    </div>
  )
}

const INPUT_TYPES: Partial<Record<GridColumn["kind"], string>> = { date: "date", datetime: "text", time: "text" }

export function FilterPanel({ columns, ask, start, onApply }: { columns: readonly GridColumn[]; ask: GridAsk; start?: string; onApply: (next: Pick<GridAsk, "filters" | "match" | "where">) => void }) {
  const fresh = (name?: string): RowFilter => {
    const column = columns.find((c) => c.name === name) ?? columns.find((c) => !c.primary) ?? columns[0]!
    return { column: column.name, op: opsFor(column.kind)[0]!, values: [""] }
  }
  const [draft, setDraft] = React.useState<(RowFilter & { id: number })[]>(() => {
    const from = start ? [...ask.filters, fresh(start)] : ask.filters.length > 0 ? ask.filters : [fresh()]
    return from.slice(0, 10).map((f, id) => ({ ...f, id }))
  })
  const ids = React.useRef(draft.length)
  const [match, setMatch] = React.useState(ask.match)
  const [where, setWhere] = React.useState(ask.where ?? "")
  const [advanced, setAdvanced] = React.useState(Boolean(ask.where))
  const change = (id: number, next: Partial<RowFilter>) => setDraft((all) => all.map((f) => (f.id === id ? { ...f, ...next } : f)))

  // A row left untouched is not a mistake, only one not wanted.
  const started = draft.filter((f) => f.values.some((v) => v !== "") || arity(f.op) === 0)
  const complete = started.every(isComplete)

  return (
    <form
      className="flex w-[min(34rem,calc(100vw-1.5rem))] flex-col"
      onSubmit={(e) => {
        e.preventDefault()
        if (!complete) return
        const filters = started.map(({ id: _id, ...f }) => ({ ...f, values: arity(f.op) === 0 ? [] : f.values.filter((v) => v !== "") }))
        onApply({ filters, match, where: where.trim() || undefined })
      }}
    >
      <PanelHeader title="Filter rows" onReset={() => onApply({ filters: [], match: "all", where: undefined })} />
      <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto px-3 py-1">
        {draft.map((filter, i) => {
          const column = columns.find((c) => c.name === filter.column) ?? columns[0]!
          const need = arity(filter.op)
          return (
            <div key={filter.id} className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground w-10 shrink-0 text-xs">
                {i === 0 ? (
                  "Where"
                ) : i === 1 ? (
                  <select aria-label="Combine conditions" value={match} onChange={(e) => setMatch(e.target.value as GridAsk["match"])} className={cn(selectClass, "w-full px-0.5")}>
                    <option value="all">and</option>
                    <option value="any">or</option>
                  </select>
                ) : match === "all" ? (
                  "and"
                ) : (
                  "or"
                )}
              </span>
              <select
                aria-label={`Field ${i + 1}`}
                value={filter.column}
                onChange={(e) => {
                  const next = columns.find((c) => c.name === e.target.value)!
                  const ops = opsFor(next.kind)
                  change(filter.id, { column: next.name, ...(ops.includes(filter.op) ? {} : { op: ops[0]! }) })
                }}
                className={cn(selectClass, "w-36")}
              >
                {columns.map((c) => (
                  <option key={c.name}>{c.name}</option>
                ))}
              </select>
              <select
                aria-label={`Operator ${i + 1}`}
                value={filter.op}
                onChange={(e) => {
                  const op = e.target.value as FilterOp
                  change(filter.id, { op, values: arity(op) === 2 ? [filter.values[0] ?? "", filter.values[1] ?? ""] : filter.values.length > 0 ? filter.values.slice(0, 1) : [""] })
                }}
                className={cn(selectClass, "w-28")}
              >
                {opsFor(column.kind).map((op) => (
                  <option key={op} value={op}>
                    {opLabel(op, column.kind)}
                  </option>
                ))}
              </select>
              {column.kind === "bool" && need === 1 ? (
                <select aria-label={`Value ${i + 1}`} value={filter.values[0] ?? ""} onChange={(e) => change(filter.id, { values: [e.target.value] })} className={cn(selectClass, "min-w-24 flex-1")}>
                  <option value="">Choose…</option>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : need === "many" ? (
                <Input
                  aria-label={`Values ${i + 1}, separated by commas`}
                  placeholder="one, two, three"
                  defaultValue={filter.values.join(", ")}
                  onChange={(e) => change(filter.id, { values: e.target.value.split(",").map((v) => v.trim()) })}
                  className="h-7 min-w-24 flex-1 text-xs md:text-xs"
                />
              ) : (
                Array.from({ length: need }, (_, n) => (
                  <Input
                    key={n}
                    aria-label={need === 2 ? (n === 0 ? `From ${i + 1}` : `To ${i + 1}`) : `Value ${i + 1}`}
                    type={INPUT_TYPES[column.kind] ?? "text"}
                    inputMode={column.kind === "number" ? "decimal" : undefined}
                    placeholder={column.kind === "datetime" ? "2027-01-31 12:00" : need === 2 ? (n === 0 ? "from" : "to") : "value"}
                    value={filter.values[n] ?? ""}
                    autoFocus={n === 0 && i === draft.length - 1}
                    onChange={(e) => change(filter.id, { values: Array.from({ length: need }, (_x, k) => (k === n ? e.target.value : (filter.values[k] ?? ""))) })}
                    className="h-7 min-w-20 flex-1 text-xs md:text-xs"
                  />
                ))
              )}
              <Button type="button" variant="ghost" size="icon-xs" className="ml-auto" onClick={() => setDraft((all) => all.filter((f) => f.id !== filter.id))}>
                <XIcon />
                <span className="sr-only">Remove condition {i + 1}</span>
              </Button>
            </div>
          )
        })}
        {draft.length < 10 && (
          <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => setDraft((all) => [...all, { ...fresh(), id: ids.current++ }])}>
            <PlusIcon />
            Add condition
          </Button>
        )}
        {advanced ? (
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">And this SQL condition</span>
            <Textarea value={where} onChange={(e) => setWhere(e.target.value)} placeholder="status = 'open' AND total > 100" spellCheck={false} rows={2} className="min-h-0 font-mono text-xs md:text-xs" />
          </label>
        ) : (
          <button type="button" className="text-muted-foreground hover:text-foreground self-start px-2.5 text-xs" onClick={() => setAdvanced(true)}>
            Advanced: write a WHERE condition
          </button>
        )}
      </div>
      <PanelFooter hint={complete ? "" : "Complete each condition"} label="Apply filters" disabled={!complete} />
    </form>
  )
}

function PanelFooter({ hint, label, disabled }: { hint: string; label: string; disabled?: boolean }) {
  return (
    <div className="mt-1.5 flex items-center justify-between gap-2 border-t px-3 py-2">
      <span className="text-muted-foreground text-xs">{hint}</span>
      <Button type="submit" size="sm" disabled={disabled}>
        {label}
      </Button>
    </div>
  )
}

export function SortPanel({ columns, sorts, onApply }: { columns: readonly GridColumn[]; sorts: RowSort[]; onApply: (next: RowSort[]) => void }) {
  const [draft, setDraft] = React.useState(sorts)
  const free = columns.filter((c) => c.kind !== "bytes" && !draft.some((s) => s.column === c.name))
  const words = (name: string): [string, string] => {
    const kind = columns.find((c) => c.name === name)?.kind ?? "text"
    if (kind === "number") return ["Low to high", "High to low"]
    if (kind === "date" || kind === "datetime" || kind === "time") return ["Oldest first", "Newest first"]
    return kind === "bool" ? ["False first", "True first"] : ["A to Z", "Z to A"]
  }
  return (
    <form
      className="flex w-[min(24rem,calc(100vw-1.5rem))] flex-col"
      onSubmit={(e) => {
        e.preventDefault()
        onApply(draft)
      }}
    >
      <PanelHeader title="Sort priority" onReset={() => onApply([])} />
      <div className="flex flex-col gap-1 px-2 py-1">
        {draft.length === 0 && <p className="text-muted-foreground px-1 py-1 text-xs">Rows are in primary key order.</p>}
        <Sortable
          items={draft}
          keyOf={(s) => s.column}
          label={(s) => s.column}
          onMove={(from, to) =>
            setDraft((all) => {
              const next = [...all]
              next.splice(to, 0, ...next.splice(from, 1))
              return next
            })
          }
        >
          {(sort, i) => (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5">
              <span className="text-muted-foreground w-12 shrink-0 text-xs">{i === 0 ? "Sort by" : "then by"}</span>
              <select
                aria-label={`Sort column ${i + 1}`}
                value={sort.column}
                onChange={(e) => setDraft((all) => all.map((s, n) => (n === i ? { ...s, column: e.target.value } : s)))}
                className={cn(selectClass, "flex-1")}
              >
                {[sort.column, ...free.map((c) => c.name)].map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
              <select
                aria-label={`Direction for ${sort.column}`}
                value={sort.dir}
                onChange={(e) => setDraft((all) => all.map((s, n) => (n === i ? { ...s, dir: e.target.value as RowSort["dir"] } : s)))}
                className={selectClass}
              >
                <option value="asc">{words(sort.column)[0]}</option>
                <option value="desc">{words(sort.column)[1]}</option>
              </select>
              <Button type="button" variant="ghost" size="icon-xs" onClick={() => setDraft((all) => all.filter((_, n) => n !== i))}>
                <XIcon />
                <span className="sr-only">Remove {sort.column} sort</span>
              </Button>
            </div>
          )}
        </Sortable>
        {draft.length < 5 && free.length > 0 && (
          <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => setDraft((all) => [...all, { column: free[0]!.name, dir: "asc" }])}>
            <PlusIcon />
            Add sort
          </Button>
        )}
      </div>
      <PanelFooter hint={draft.length > 1 ? "Drag to change priority" : ""} label="Apply sort" />
    </form>
  )
}

export function ColumnsPanel({ columns, layout, onLayout, onReset }: { columns: readonly GridColumn[]; layout: GridLayout; onLayout: (next: GridLayout) => void; onReset: () => void }) {
  const [needle, setNeedle] = React.useState("")
  const byName = new Map(columns.map((c) => [c.name, c]))
  const middle = layout.order.filter((n) => pinnedSide(layout, n) === null)
  const groups: { title: string; side: PinSide; names: string[] }[] = [
    { title: "Pinned left", side: "left", names: layout.left },
    { title: "Scrollable", side: null, names: middle },
    { title: "Pinned right", side: "right", names: layout.right },
  ]
  const hidden = new Set(layout.hidden)
  const shows = (name: string) => byName.has(name) && name.toLowerCase().includes(needle.trim().toLowerCase())
  const toggle = (name: string) => onLayout({ ...layout, hidden: hidden.has(name) ? layout.hidden.filter((n) => n !== name) : [...layout.hidden, name] })

  return (
    <div className="flex w-[min(20rem,calc(100vw-1.5rem))] flex-col">
      <PanelHeader title="Columns" onReset={onReset} />
      <label className="border-input focus-within:ring-ring mx-3 flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs focus-within:ring-2">
        <SearchIcon className="text-muted-foreground size-3.5" />
        <input value={needle} onChange={(e) => setNeedle(e.target.value)} placeholder="Find a column" className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent outline-none" spellCheck={false} />
      </label>
      <div className="flex max-h-96 flex-col gap-1 overflow-y-auto px-2 py-2">
        {groups.map(({ title, side, names }) => {
          const list = names.filter(shows)
          if (list.length === 0) return null
          return (
            <section key={title} aria-label={title}>
              <h4 className="text-muted-foreground px-1 py-1 text-[11px] font-medium">{title}</h4>
              <Sortable
                items={list}
                keyOf={(n) => n}
                label={(n) => n}
                onMove={(from, to) => onLayout(moveColumn(layout, list[from]!, (to > from ? list[to + 1] : list[to]) ?? null, side))}
              >
                {(name) => (
                  <div className="flex h-7 min-w-0 flex-1 items-center gap-1">
                    <span className={cn("min-w-0 flex-1 truncate text-xs", hidden.has(name) && "text-muted-foreground line-through")}>{name}</span>
                    <Button variant="ghost" size="icon-xs" aria-pressed={!hidden.has(name)} onClick={() => toggle(name)}>
                      {hidden.has(name) ? <EyeOffIcon /> : <EyeIcon />}
                      <span className="sr-only">{hidden.has(name) ? "Show" : "Hide"} {name}</span>
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" />}>
                        <MoreHorizontalIcon />
                        <span className="sr-only">{name} options</span>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-36">
                        {side !== "left" && <DropdownMenuItem onClick={() => onLayout(pin(layout, name, "left"))}>Pin left</DropdownMenuItem>}
                        {side !== "right" && <DropdownMenuItem onClick={() => onLayout(pin(layout, name, "right"))}>Pin right</DropdownMenuItem>}
                        {side !== null && <DropdownMenuItem onClick={() => onLayout(pin(layout, name, null))}>Unpin</DropdownMenuItem>}
                        <DropdownMenuItem onClick={() => onLayout({ ...layout, widths: { ...layout.widths, [name]: clampWidth(320) } })}>Widen</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                )}
              </Sortable>
            </section>
          )
        })}
      </div>
      {hidden.size > 0 && (
        <div className="border-t px-3 py-2">
          <Button variant="outline" size="sm" onClick={() => onLayout({ ...layout, hidden: [] })}>
            Show all {columns.length}
          </Button>
        </div>
      )}
    </div>
  )
}

/** Naming the current filters and sorts, to come back to as a tab. */
export function SaveViewPanel({ onSave }: { onSave: (name: string) => void }) {
  const [name, setName] = React.useState("")
  return (
    <form
      className="flex items-center gap-2 p-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (name.trim()) onSave(name.trim().slice(0, 40))
      }}
    >
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="View name" aria-label="View name" autoFocus className="h-7 w-44 text-xs md:text-xs" />
      <Button type="submit" size="sm" disabled={!name.trim()}>
        Save view
      </Button>
    </form>
  )
}

export function RowsModeSwitch({ layout, onLayout }: { layout: GridLayout; onLayout: (next: GridLayout) => void }) {
  return (
    <Segmented
      aria-label="How rows load"
      size="sm"
      value={layout.mode}
      onChange={(mode) => onLayout({ ...layout, mode })}
      options={[
        { value: "pages", label: "Pages" },
        { value: "scroll", label: "Scroll" },
      ]}
    />
  )
}

/** Nothing asked: what Clear goes back to. */
export const clearedAsk = (ask: GridAsk): GridAsk => ({ ...EVERYTHING, sorts: ask.sorts })
