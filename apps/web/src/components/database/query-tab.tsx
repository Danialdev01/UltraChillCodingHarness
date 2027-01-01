"use client"

import * as React from "react"
import { PlusIcon, XIcon } from "lucide-react"
import type { RelationTable } from "@ucch/protocol"

import { Flag, selectClass } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { Outcome, useLoaded } from "@/components/database/parts"
import { SqlTab } from "@/components/database/sql-tab"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { fetchRelations } from "@/lib/database-tools-api"
import { buildSelect, QUERY_FUNCTIONS, QUERY_OPS, type QueryField, type QueryJoin, type QuerySpec } from "@/lib/query-builder"
import { cn } from "@/lib/utils"

const small = cn(selectClass, "h-7 min-w-0 text-xs")
const emptyField = (table: string): QueryField => ({ table, column: "", show: true, fn: "", sort: "", op: "", value: "" })

/** How a table is most likely joined to those in the query: along a foreign key, whichever side holds it. */
function suggestJoin(all: RelationTable[], used: string[], table: string): Pick<QueryJoin, "left" | "right"> {
  const joining = all.find((t) => t.name === table)
  for (const name of used) {
    const out = joining?.foreignKeys.find((fk) => fk.refTable === name)
    if (out) return { left: { table: name, column: out.refColumns[0]! }, right: out.columns[0]! }
    const back = all.find((t) => t.name === name)?.foreignKeys.find((fk) => fk.refTable === table)
    if (back) return { left: { table: name, column: back.columns[0]! }, right: back.refColumns[0]! }
  }
  const first = (t: RelationTable | undefined) => t?.columns[0]?.name ?? ""
  return { left: { table: used[0]!, column: first(all.find((t) => t.name === used[0])) }, right: first(joining) }
}

/** A SELECT put together from menus. It writes SQL into the console below, where it can be changed and run. */
export function QueryTab() {
  const { ref } = useDb()
  const load = React.useCallback(() => fetchRelations(ref), [ref])
  const relations = useLoaded(load)
  return relations.data ? relations.data.length > 0 ? <Builder all={relations.data} /> : <p className="text-muted-foreground p-4 text-sm">This database has no tables to query yet.</p> : <div className="p-4"><Outcome of={relations}>{() => null}</Outcome></div>
}

function Builder({ all }: { all: RelationTable[] }) {
  const { engine } = useDb()
  const [spec, setSpec] = React.useState<QuerySpec>(() => ({ from: all[0]!.name, joins: [], fields: [emptyField(all[0]!.name)], match: "all", distinct: false, limit: 100 }))
  const [written, setWritten] = React.useState<{ sql: string; n: number } | null>(null)
  const used = [spec.from, ...spec.joins.map((j) => j.table)]
  const unused = all.filter((t) => !used.includes(t.name))
  const columnsOf = (table: string) => all.find((t) => t.name === table)?.columns ?? []
  const setField = (i: number, next: Partial<QueryField>) => setSpec((s) => ({ ...s, fields: s.fields.map((f, n) => (n === i ? { ...f, ...next } : f)) }))
  const setJoin = (i: number, next: Partial<QueryJoin>) => setSpec((s) => ({ ...s, joins: s.joins.map((j, n) => (n === i ? { ...j, ...next } : j)) }))

  const options = (table: string) => columnsOf(table).map((c) => <option key={c.name}>{c.name}</option>)
  /** Table and column in one menu, as `table.column`. */
  const columnMenu = (value: { table: string; column: string }, tables: string[], onPick: (next: { table: string; column: string }) => void, label: string) => (
    <select
      aria-label={label}
      value={value.column ? JSON.stringify([value.table, value.column]) : ""}
      onChange={(e) => {
        const [table, column] = JSON.parse(e.target.value || '["",""]') as [string, string]
        onPick({ table: table || spec.from, column })
      }}
      className={cn(small, "w-full")}
    >
      <option value="">Choose a column</option>
      {tables.map((t) => (
        <optgroup key={t} label={t}>
          {columnsOf(t).map((c) => (
            <option key={c.name} value={JSON.stringify([t, c.name])}>
              {tables.length > 1 ? `${t}.${c.name}` : c.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <form
        className="flex shrink-0 flex-col gap-4 border-b p-4"
        onSubmit={(e) => {
          e.preventDefault()
          setWritten((w) => ({ sql: buildSelect(engine, spec), n: (w?.n ?? 0) + 1 }))
        }}
      >
        <section className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="w-16">From</span>
            <select aria-label="From table" value={spec.from} onChange={(e) => setSpec((s) => ({ ...s, from: e.target.value, joins: [], fields: [emptyField(e.target.value)] }))} className={small}>
              {all.map((t) => (
                <option key={t.name}>{t.name}</option>
              ))}
            </select>
            {unused.length > 0 && (
              <select aria-label="Join another table" value="" onChange={(e) => e.target.value && setSpec((s) => ({ ...s, joins: [...s.joins, { table: e.target.value, kind: "INNER", ...suggestJoin(all, used, e.target.value) }] }))} className={small}>
                <option value="">Join another table…</option>
                {unused.map((t) => (
                  <option key={t.name}>{t.name}</option>
                ))}
              </select>
            )}
          </div>
          {spec.joins.map((join, i) => (
            <div key={join.table} className="flex flex-wrap items-center gap-2 text-xs">
              <select aria-label="Kind of join" value={join.kind} onChange={(e) => setJoin(i, { kind: e.target.value as QueryJoin["kind"] })} className={small}>
                <option value="INNER">Matching rows of</option>
                <option value="LEFT">All rows so far, plus</option>
                <option value="RIGHT">All rows of</option>
              </select>
              <span className="font-mono font-medium">{join.table}</span>
              <span className="text-muted-foreground">where</span>
              <select aria-label={`Column of ${join.table}`} value={join.right} onChange={(e) => setJoin(i, { right: e.target.value })} className={small}>
                {options(join.table)}
              </select>
              <span className="text-muted-foreground">is</span>
              <span className="w-48">{columnMenu(join.left, used.slice(0, i + 1), (left) => setJoin(i, { left }), "Matches column")}</span>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="Remove"
                // Later joins may hang off this one, so they go with it.
                onClick={() =>
                  setSpec((s) => {
                    const joins = s.joins.slice(0, i)
                    const left = new Set([s.from, ...joins.map((j) => j.table)])
                    return { ...s, joins, fields: s.fields.filter((f) => left.has(f.table)) }
                  })
                }
              >
                <XIcon />
                <span className="sr-only">Remove {join.table}</span>
              </Button>
            </div>
          ))}
        </section>

        <section className="overflow-x-auto">
          <table className="w-full min-w-[46rem] text-xs">
            <thead className="text-muted-foreground text-left">
              <tr>
                {["Column", "Show", "Calculate", "Sort", "Only where", "", ""].map((h, i) => (
                  <th key={i} className="pr-2 pb-1 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {spec.fields.map((field, i) => (
                <tr key={i}>
                  <td className="w-56 py-1 pr-2">{columnMenu(field, used, (next) => setField(i, next), `Column ${i + 1}`)}</td>
                  <td className="py-1 pr-2">
                    <input type="checkbox" aria-label="Show" checked={field.show} onChange={(e) => setField(i, { show: e.target.checked })} className="accent-ucch-active size-3.5" />
                  </td>
                  <td className="py-1 pr-2">
                    <select aria-label="Calculate" value={field.fn} onChange={(e) => setField(i, { fn: e.target.value as QueryField["fn"] })} className={small}>
                      <option value="">—</option>
                      {QUERY_FUNCTIONS.map((fn) => (
                        <option key={fn}>{fn}</option>
                      ))}
                    </select>
                  </td>
                  <td className="py-1 pr-2">
                    <select aria-label="Sort" value={field.sort} onChange={(e) => setField(i, { sort: e.target.value as QueryField["sort"] })} className={small}>
                      <option value="">—</option>
                      <option value="asc">Ascending</option>
                      <option value="desc">Descending</option>
                    </select>
                  </td>
                  <td className="py-1 pr-2">
                    <select aria-label="Condition" value={field.op} onChange={(e) => setField(i, { op: e.target.value as QueryField["op"] })} className={small}>
                      <option value="">Any value</option>
                      {QUERY_OPS.map((op) => (
                        <option key={op}>{op}</option>
                      ))}
                    </select>
                  </td>
                  <td className="py-1 pr-2">
                    <Input aria-label="Value" value={field.value} disabled={field.op === "" || field.op === "is null" || field.op === "is not null"} placeholder={field.op === "in list" ? "a, b, c" : ""} onChange={(e) => setField(i, { value: e.target.value })} className="h-7 font-mono text-xs md:text-xs" />
                  </td>
                  <td className="py-1">
                    <Button type="button" size="icon-xs" variant="ghost" title="Remove" onClick={() => setSpec((s) => ({ ...s, fields: s.fields.filter((_, n) => n !== i) }))}>
                      <XIcon />
                      <span className="sr-only">Remove column {i + 1}</span>
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Button type="button" size="xs" variant="ghost" onClick={() => setSpec((s) => ({ ...s, fields: [...s.fields, emptyField(s.from)] }))}>
            <PlusIcon />
            Another column
          </Button>
        </section>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <Button type="submit" size="sm">
            Write the SQL
          </Button>
          <label className="flex items-center gap-1.5">
            Meet
            <select value={spec.match} onChange={(e) => setSpec((s) => ({ ...s, match: e.target.value as QuerySpec["match"] }))} className={small}>
              <option value="all">every condition</option>
              <option value="any">any condition</option>
            </select>
          </label>
          <Flag id="query-distinct" label="Leave out repeated rows" checked={spec.distinct} onChange={(distinct) => setSpec((s) => ({ ...s, distinct }))} />
          <label className="flex items-center gap-1.5">
            At most
            <Input value={spec.limit ?? ""} inputMode="numeric" placeholder="all" onChange={(e) => setSpec((s) => ({ ...s, limit: Number(e.target.value.replace(/\D/g, "").slice(0, 9)) || null }))} className="h-7 w-20 text-xs md:text-xs" />
            rows
          </label>
        </div>
      </form>
      {written ? <SqlTab key={written.n} initial={written.sql} /> : <p className="text-muted-foreground p-4 text-sm">Pick columns above, then write the SQL. You can change it before running it.</p>}
    </div>
  )
}
