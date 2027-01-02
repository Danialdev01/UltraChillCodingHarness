"use client"

import * as React from "react"
import { PlusIcon, Trash2Icon, XIcon } from "lucide-react"
import { Identifier } from "@ucch/protocol/database"
import { FK_RULES } from "@ucch/protocol/plain"
import type { ColumnInfo, IndexSpec, TableDetail } from "@ucch/protocol"

import { ColumnFields, emptyColumn, specFromDraft, type ColumnDraft } from "@/components/database/column-form"
import { Flag, selectClass } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { FormDialog, useLoaded } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { addColumn, addIndex, fetchTable } from "@/lib/database-api"
import { addForeignKey, moveColumn } from "@/lib/database-tools-api"
import { cn } from "@/lib/utils"

interface Props {
  detail: TableDetail
  onClose: () => void
  onChanged: () => void
}

const label = "flex flex-col gap-1 text-sm"

/** One new column or several, each where it is wanted. */
export function AddColumnsDialog({ detail, onClose, onChanged }: Props) {
  const { ref, engine } = useDb()
  const [drafts, setDrafts] = React.useState<(ColumnDraft & { id: number })[]>(() => [{ ...emptyColumn(), id: 0 }])
  const ids = React.useRef(1)
  const [after, setAfter] = React.useState("")
  return (
    <FormDialog
      wide
      title="Add columns"
      description="Empty, or at their default, in every row there is."
      submitLabel={drafts.length > 1 ? `Add ${drafts.length} columns` : "Add column"}
      onClose={onClose}
      onSubmit={async () => {
        const specs = drafts.map((draft, i) => {
          const made = specFromDraft(draft)
          if ("error" in made) throw new Error(drafts.length > 1 ? `Column ${i + 1}, ${made.error}` : made.error)
          return made.spec
        })
        let place = after
        for (const [i, spec] of specs.entries()) {
          try {
            await addColumn(ref, detail.name, { column: spec, ...(place ? { after: place } : {}) })
          } catch (error) {
            // Each is a statement of its own. Those already added leave the form, so Save tries only the rest.
            setDrafts((all) => all.slice(i))
            if (place) setAfter(place)
            if (i > 0) onChanged()
            throw error
          }
          if (place) place = spec.name
        }
        onChanged()
      }}
    >
      {drafts.map((draft, i) => (
        <section key={draft.id} className="rounded-lg border p-3">
          {drafts.length > 1 && (
            <div className="mb-2 flex items-center justify-between">
              <span className="text-muted-foreground text-xs">Column {i + 1}</span>
              <Button type="button" size="icon-xs" variant="ghost" title="Remove" onClick={() => setDrafts((all) => all.filter((d) => d.id !== draft.id))}>
                <Trash2Icon />
                <span className="sr-only">Remove column {i + 1}</span>
              </Button>
            </div>
          )}
          <ColumnFields draft={draft} engine={engine} idPrefix={`add-${draft.id}`} onChange={(next) => setDrafts((all) => all.map((d) => (d.id === draft.id ? { ...next, id: d.id } : d)))} />
        </section>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" variant="outline" disabled={drafts.length >= 20} onClick={() => setDrafts((all) => [...all, { ...emptyColumn(), id: ids.current++ }])}>
          <PlusIcon />
          Another column
        </Button>
        {engine === "mysql" && <Place columns={detail.columns} value={after} onChange={setAfter} last="At the end" />}
      </div>
    </FormDialog>
  )
}

function Place({ columns, value, onChange, last }: { columns: ColumnInfo[]; value: string; onChange: (next: string) => void; last: string }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      Place
      <select value={value} onChange={(e) => onChange(e.target.value)} className={selectClass}>
        <option value="">{last}</option>
        {columns.map((c) => (
          <option key={c.name} value={c.name}>
            After {c.name}
          </option>
        ))}
      </select>
    </label>
  )
}

export function MoveColumnDialog({ detail, column, onClose, onChanged }: Props & { column: string }) {
  const { ref } = useDb()
  const at = detail.columns.findIndex((c) => c.name === column)
  const [after, setAfter] = React.useState(detail.columns[at - 1]?.name ?? "")
  return (
    <FormDialog
      title={`Move ${column}`}
      description="The table may be rebuilt, which takes a while when it is large."
      submitLabel="Move"
      onClose={onClose}
      onSubmit={async () => {
        await moveColumn(ref, detail.name, column, after || null)
        onChanged()
      }}
    >
      <Place columns={detail.columns.filter((c) => c.name !== column)} value={after} onChange={setAfter} last="First" />
    </FormDialog>
  )
}

const KINDS = [
  ["index", "Index"],
  ["unique", "Unique"],
  ["fulltext", "Full text"],
  ["primary", "Primary key"],
] as const

export function AddIndexDialog({ detail, onClose, onChanged }: Props) {
  const { ref } = useDb()
  const hasPrimary = detail.primaryKey.length > 0
  const [kind, setKind] = React.useState<(typeof KINDS)[number][0]>("index")
  const [name, setName] = React.useState("")
  const [chosen, setChosen] = React.useState<string[]>([])
  const suggested = chosen.length > 0 ? `${kind === "unique" ? "uq" : kind === "fulltext" ? "ft" : "idx"}_${chosen.join("_")}`.slice(0, 63) : ""
  return (
    <FormDialog
      title="Add index"
      description="Columns are indexed in the order you pick them."
      submitLabel="Add index"
      onClose={onClose}
      onSubmit={async () => {
        if (chosen.length === 0) throw new Error("Pick at least one column.")
        const parsed = Identifier.safeParse(kind === "primary" ? "PRIMARY" : (name || suggested).trim())
        if (!parsed.success) throw new Error(`name: ${parsed.error.issues[0]!.message}`)
        const spec: IndexSpec = { name: parsed.data, columns: chosen, unique: kind === "unique", kind: kind === "unique" ? "index" : kind }
        await addIndex(ref, detail.name, spec)
        onChanged()
      }}
    >
      <label className={label}>
        Kind
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} className={selectClass}>
          {KINDS.filter(([k]) => k !== "primary" || !hasPrimary).map(([k, text]) => (
            <option key={k} value={k}>
              {text}
            </option>
          ))}
        </select>
      </label>
      {kind !== "primary" && (
        <label className={label}>
          Name
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={suggested || "idx_column"} autoComplete="off" spellCheck={false} className="font-mono text-sm" />
        </label>
      )}
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-sm">Columns</legend>
        <div className="grid max-h-56 gap-1.5 overflow-y-auto rounded-lg border p-2 sm:grid-cols-2">
          {detail.columns.map((c, i) => {
            const at = chosen.indexOf(c.name)
            return (
              <Flag
                key={c.name}
                id={`index-col-${i}`}
                checked={at !== -1}
                onChange={(on) => setChosen((all) => (on ? [...all, c.name] : all.filter((n) => n !== c.name)))}
                label={
                  <span className="truncate font-mono text-xs">
                    {c.name}
                    {at !== -1 && chosen.length > 1 && <span className="text-muted-foreground"> · {at + 1}</span>}
                  </span>
                }
              />
            )
          })}
        </div>
      </fieldset>
    </FormDialog>
  )
}

/** A key from this table to another. `start` fills it in from a line drawn in the designer. */
export function ForeignKeyDialog({ detail, start, onClose, onChanged }: Props & { start?: { column: string; refTable: string; refColumn: string } }) {
  const { ref, engine, tables } = useDb()
  const [refTable, setRefTable] = React.useState(start?.refTable ?? "")
  const [pairs, setPairs] = React.useState([{ id: 0, column: start?.column ?? "", ref: start?.refColumn ?? "" }])
  const ids = React.useRef(1)
  const [onUpdate, setOnUpdate] = React.useState<(typeof FK_RULES)[number]>("NO ACTION")
  const [onDelete, setOnDelete] = React.useState<(typeof FK_RULES)[number]>("NO ACTION")
  const load = React.useCallback(() => (refTable ? fetchTable(ref, refTable) : Promise.resolve(null)), [ref, refTable])
  const target = useLoaded(load)
  // InnoDB refuses SET DEFAULT.
  const rules = FK_RULES.filter((r) => engine === "postgresql" || r !== "SET DEFAULT")

  return (
    <FormDialog
      title={`Add a foreign key to ${detail.name}`}
      description="Values in these columns will have to exist in the other table."
      submitLabel="Add foreign key"
      onClose={onClose}
      onSubmit={async () => {
        if (!refTable) throw new Error("Choose the table it points to.")
        if (pairs.some((p) => !p.column || !p.ref)) throw new Error("Choose a column on both sides.")
        await addForeignKey(ref, detail.name, { columns: pairs.map((p) => p.column), refTable, refColumns: pairs.map((p) => p.ref), onUpdate, onDelete })
        onChanged()
      }}
    >
      <label className={label}>
        Points to
        <select
          value={refTable}
          onChange={(e) => {
            setRefTable(e.target.value)
            setPairs((all) => all.map((p) => ({ ...p, ref: "" })))
          }}
          className={selectClass}
        >
          <option value="">Choose a table</option>
          {tables.state === "loaded" && tables.data.filter((t) => t.tableType === "table").map((t) => <option key={t.name}>{t.name}</option>)}
        </select>
      </label>
      {pairs.map((pair, i) => {
        const set = (next: Partial<typeof pair>) => setPairs((all) => all.map((p) => (p.id === pair.id ? { ...p, ...next } : p)))
        return (
          <div key={pair.id} className="flex items-center gap-2">
            <select aria-label={`Column ${i + 1}`} value={pair.column} onChange={(e) => set({ column: e.target.value })} className={cn(selectClass, "min-w-0 flex-1")}>
              <option value="">Column here</option>
              {detail.columns.map((c) => (
                <option key={c.name}>{c.name}</option>
              ))}
            </select>
            <span className="text-muted-foreground" aria-hidden>
              →
            </span>
            <select aria-label={`Referenced column ${i + 1}`} value={pair.ref} onChange={(e) => set({ ref: e.target.value })} disabled={!target.data} aria-busy={Boolean(refTable) && target.busy} className={cn(selectClass, "min-w-0 flex-1")}>
              <option value="">Column there</option>
              {target.data?.columns.map((c) => (
                <option key={c.name}>{c.name}</option>
              ))}
            </select>
            {pairs.length > 1 && (
              <Button type="button" size="icon-xs" variant="ghost" title="Remove" onClick={() => setPairs((all) => all.filter((p) => p.id !== pair.id))}>
                <XIcon />
                <span className="sr-only">Remove pair {i + 1}</span>
              </Button>
            )}
          </div>
        )
      })}
      <Button type="button" size="xs" variant="ghost" className="self-start" onClick={() => setPairs((all) => [...all, { id: ids.current++, column: "", ref: "" }])}>
        <PlusIcon />
        Another column
      </Button>
      <div className="grid grid-cols-2 gap-3">
        {(
          [
            ["When it is deleted there", onDelete, setOnDelete],
            ["When it changes there", onUpdate, setOnUpdate],
          ] as const
        ).map(([text, value, set]) => (
          <label key={text} className={label}>
            {text}
            <select value={value} onChange={(e) => set(e.target.value as (typeof FK_RULES)[number])} className={selectClass}>
              {rules.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </FormDialog>
  )
}
