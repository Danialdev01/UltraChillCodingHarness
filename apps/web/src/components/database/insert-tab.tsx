"use client"

import * as React from "react"
import { CopyPlusIcon, Loader2Icon, PlusIcon, Trash2Icon } from "lucide-react"
import { INSERT_FUNCTIONS, NULLARY_FUNCTIONS } from "@ucch/protocol/plain"
import type { Cell, ColumnInfo, TableDetail } from "@ucch/protocol"

import { Flag, selectClass } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { ActionNote, useAction } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { insertRows, lookupRows } from "@/lib/database-tools-api"
import { editText, isEditable, parseCellInput } from "@/lib/db-cells"
import { cn } from "@/lib/utils"

const ROWS_MAX = 50

interface FieldDraft {
  mode: "value" | "null" | "default"
  text: string
  fn: string
}
interface RowDraft {
  id: number
  fields: FieldDraft[]
}

const hasDefault = (c: ColumnInfo) => c.autoincrement || c.generated || c.default !== null
const blank = (c: ColumnInfo): FieldDraft => ({ mode: hasDefault(c) ? "default" : c.nullable ? "null" : "value", text: "", fn: "" })
const copied = (c: ColumnInfo, cell: Cell): FieldDraft =>
  c.autoincrement || c.generated || !isEditable(cell) ? blank(c) : cell === null ? { mode: "null", text: "", fn: "" } : { mode: "value", text: editText(cell), fn: "" }

/** Rows typed in by hand, as phpMyAdmin's Insert tab: as many as wanted, saved together or not at all. */
export function InsertTab({ detail, onInserted }: { detail: TableDetail; onInserted: () => void }) {
  const { ref, engine } = useDb()
  const ids = React.useRef(1)
  const fresh = (): RowDraft => ({ id: ids.current++, fields: detail.columns.map(blank) })
  const [rows, setRows] = React.useState<RowDraft[]>(() => [{ id: 0, fields: detail.columns.map(blank) }])
  const [again, setAgain] = React.useState(true)
  const [from, setFrom] = React.useState("")
  const action = useAction()
  const copy = useAction()

  const setField = (row: number, column: number, next: Partial<FieldDraft>) =>
    setRows((all) => all.map((r) => (r.id === row ? { ...r, fields: r.fields.map((f, i) => (i === column ? { ...f, ...next } : f)) } : r)))

  const submit = () =>
    action.run(async () => {
      const { inserted } = await insertRows(
        ref,
        detail.name,
        rows.map((row) => {
          const values: Record<string, Cell> = {}
          const functions: Record<string, string> = {}
          for (const [i, column] of detail.columns.entries()) {
            const field = row.fields[i]!
            if (field.mode === "default" && !field.fn) continue
            if (field.fn) functions[column.name] = field.fn
            values[column.name] = field.fn && NULLARY_FUNCTIONS.includes(field.fn) ? null : field.mode === "null" ? null : field.fn ? field.text : parseCellInput(field.text, { ...column, nullable: false })
          }
          return { values, functions }
        }),
      )
      if (!again) return onInserted()
      setRows([fresh()])
      return `Inserted ${inserted} row${inserted === 1 ? "" : "s"}.`
    })

  const key = detail.primaryKey.length === 1 ? detail.primaryKey[0]! : null

  return (
    <form
      className="flex flex-col gap-4 p-4"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium">Insert into {detail.name}</h2>
          <p className="text-muted-foreground text-xs">Fields left at their default are filled in by the server.{rows.length > 1 && detail.transactional && " If one row is refused, none are kept."}</p>
        </div>
        {key && (
          <div className="flex items-center gap-1.5 text-xs">
            <Input
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              aria-label={`Copy the row whose ${key} is`}
              placeholder={`Copy row by ${key}`}
              className="h-7 w-40 font-mono text-xs md:text-xs"
              onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!from || copy.pending}
              onClick={() =>
                void copy.run(async () => {
                  const column = detail.columns.find((c) => c.name === key)!
                  const [found] = await lookupRows(ref, detail.name, [{ [key]: parseCellInput(from, { ...column, nullable: false }) }])
                  if (!found) throw new Error(`No row has ${key} ${from}.`)
                  setRows((all) => [...all.filter((r) => r.fields.some((f) => f.text || f.fn)), { id: ids.current++, fields: detail.columns.map((c, i) => copied(c, found[i] ?? null)) }].slice(0, ROWS_MAX))
                })
              }
            >
              Copy
            </Button>
          </div>
        )}
      </div>
      <ActionNote of={copy} />

      {rows.map((row, n) => (
        <section key={row.id} className="max-w-3xl rounded-lg border">
          <header className="flex items-center gap-1 border-b px-3 py-1.5">
            <h3 className="text-muted-foreground mr-auto text-xs">Row {n + 1}</h3>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              title="Copy this row"
              disabled={rows.length >= ROWS_MAX}
              onClick={() => setRows((all) => all.flatMap((r) => (r.id === row.id ? [r, { id: ids.current++, fields: r.fields.map((f) => ({ ...f })) }] : [r])))}
            >
              <CopyPlusIcon />
              <span className="sr-only">Copy row {n + 1}</span>
            </Button>
            <Button type="button" size="icon-xs" variant="ghost" title="Remove" disabled={rows.length === 1} onClick={() => setRows((all) => all.filter((r) => r.id !== row.id))}>
              <Trash2Icon />
              <span className="sr-only">Remove row {n + 1}</span>
            </Button>
          </header>
          <div className="divide-y">
            {detail.columns.map((column, i) => (
              <FieldRow key={column.name} id={`insert-${row.id}-${i}`} column={column} field={row.fields[i] ?? blank(column)} functions={INSERT_FUNCTIONS[engine]} onChange={(next) => setField(row.id, i, next)} />
            ))}
          </div>
        </section>
      ))}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={action.pending}>
          {action.pending && <Loader2Icon className="animate-spin" />}
          Insert {rows.length > 1 ? `${rows.length} rows` : "row"}
        </Button>
        <Button type="button" variant="outline" disabled={rows.length >= ROWS_MAX} onClick={() => setRows((all) => [...all, fresh()])}>
          <PlusIcon />
          Another row
        </Button>
        <Flag id="insert-again" label="Stay here to insert more" checked={again} onChange={setAgain} className="text-sm" />
      </div>
      <ActionNote of={action} />
    </form>
  )
}

function FieldRow({ id, column, field, functions, onChange }: { id: string; column: ColumnInfo; field: FieldDraft; functions: readonly string[]; onChange: (next: Partial<FieldDraft>) => void }) {
  const noInput = column.generated || NULLARY_FUNCTIONS.includes(field.fn)
  const type = (text: string) => onChange({ text, mode: "value" })
  const shared = { id, value: noInput ? "" : field.text, disabled: noInput, spellCheck: false, placeholder: noInput ? "" : field.mode === "null" ? "NULL" : field.mode === "default" ? (column.autoincrement ? "automatic" : `default ${column.default ?? ""}`) : "" }
  return (
    <div className="grid items-center gap-x-3 gap-y-1.5 px-3 py-2 sm:grid-cols-[minmax(0,10rem)_9rem_minmax(0,1fr)_9rem]">
      <label htmlFor={id} className="min-w-0">
        <span className="block truncate font-mono text-xs font-medium">{column.name}</span>
        <span className="text-muted-foreground block truncate text-[11px]" title={column.type}>
          {column.type}
        </span>
      </label>
      <select aria-label={`Function for ${column.name}`} value={field.fn} disabled={column.generated} onChange={(e) => onChange({ fn: e.target.value, ...(e.target.value && field.mode !== "value" ? { mode: "value" } : {}) })} className={cn(selectClass, "h-7 w-full text-xs")}>
        <option value="">No function</option>
        {functions.map((fn) => (
          <option key={fn}>{fn}</option>
        ))}
      </select>
      {column.kind === "text" || column.kind === "json" ? (
        <Textarea {...shared} onChange={(e) => type(e.target.value)} rows={1} className="min-h-8 py-1.5 font-mono text-xs md:text-xs" />
      ) : (
        <Input {...shared} onChange={(e) => type(e.target.value)} autoComplete="off" className="h-8 font-mono text-xs md:text-xs" />
      )}
      <div className="text-muted-foreground flex w-36 gap-3 text-xs">
        {column.nullable && !column.generated && <Flag id={`${id}-null`} label="NULL" checked={field.mode === "null"} onChange={(on) => onChange({ mode: on ? "null" : "value", fn: "" })} />}
        {hasDefault(column) && !column.generated && <Flag id={`${id}-default`} label="Default" checked={field.mode === "default"} onChange={(on) => onChange({ mode: on ? "default" : "value", fn: "" })} />}
        {column.generated && "Generated"}
      </div>
    </div>
  )
}
