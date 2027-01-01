"use client"

import * as React from "react"
import { Loader2Icon, SearchIcon } from "lucide-react"
import type { SEARCH_MODES } from "@ucch/protocol/plain"
import type { TableSearchHit } from "@ucch/protocol"

import { Flag, selectClass } from "@/components/database/fields"
import { useDb } from "@/components/database/db-context"
import { ActionNote, Rows, TabPage, useAction } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { searchDatabase } from "@/lib/database-tools-api"
import { databaseHref } from "@/lib/sections"
import { TransitionLink } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

type Mode = (typeof SEARCH_MODES)[number]
const MODES: Record<Mode, string> = { phrase: "the exact phrase", all: "all of the words", any: "any of the words", exact: "a cell that is exactly this" }

/** The same words looked for in many tables at once, each with a way to the rows that matched. */
export function DbSearchTab() {
  const { ref, connection, db, tables } = useDb()
  const ws = useWorkspaceHash()
  const [q, setQ] = React.useState("")
  const [mode, setMode] = React.useState<Mode>("phrase")
  const [left, setLeft] = React.useState<ReadonlySet<string>>(new Set())
  const [found, setFound] = React.useState<{ q: string; mode: Mode; hits: TableSearchHit[] } | null>(null)
  const action = useAction()
  const names = tables.state === "loaded" ? tables.data.map((t) => t.name) : []
  const chosen = names.filter((n) => !left.has(n))
  const hits = [...(found?.hits ?? [])].sort((a, b) => (b.matches ?? 0) - (a.matches ?? 0))
  const total = hits.reduce((n, h) => n + (h.matches ?? 0), 0)

  return (
    <TabPage title={`Search ${db}`} note="Every column of the tables you pick is read, so large databases take a while.">
      <form
        className="flex max-w-3xl flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          const asked = q.trim()
          if (!asked || chosen.length === 0) return
          void action.run(async () => {
            setFound(null)
            setFound({ q: asked, mode, hits: await searchDatabase(ref, { q: asked, mode, ...(left.size > 0 ? { tables: chosen.join(",") } : {}) }) })
          })
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Words or values to find" aria-label="Search for" maxLength={200} autoFocus className="min-w-48 flex-1" />
          <select aria-label="Match" value={mode} onChange={(e) => setMode(e.target.value as Mode)} className={selectClass}>
            {Object.entries(MODES).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <Button type="submit" disabled={!q.trim() || chosen.length === 0 || action.pending}>
            {action.pending ? <Loader2Icon className="animate-spin" /> : <SearchIcon />}
            Search
          </Button>
        </div>
        <details className="rounded-lg border px-3 py-2 text-sm">
          <summary className="cursor-pointer">
            In {chosen.length === names.length ? "every table" : `${chosen.length} of ${names.length} tables`}
          </summary>
          <div className="my-2 flex gap-3 text-xs">
            <button type="button" className="underline" onClick={() => setLeft(new Set())}>
              All
            </button>
            <button type="button" className="underline" onClick={() => setLeft(new Set(names))}>
              None
            </button>
          </div>
          <div className="grid max-h-60 gap-1.5 overflow-y-auto sm:grid-cols-3">
            {names.map((name, i) => (
              <Flag
                key={name}
                id={`search-table-${i}`}
                label={<span className="truncate font-mono text-xs">{name}</span>}
                checked={!left.has(name)}
                onChange={(on) => {
                  const next = new Set(left)
                  if (on) next.delete(name)
                  else next.add(name)
                  setLeft(next)
                }}
              />
            ))}
          </div>
        </details>
      </form>
      <ActionNote of={action} />
      {found && (
        <div className="flex max-w-3xl flex-col gap-2">
          <p role="status" className="text-sm">
            {total.toLocaleString()} matching row{total === 1 ? "" : "s"} for “{found.q}”
          </p>
          <Rows
            empty="No tables were searched."
            head={["Table", { label: "Matches", right: true }, { label: "", className: "w-32 text-right" }]}
            rows={hits.map((hit) => ({
              key: hit.table,
              cells: [
                <span key="t" className="font-mono font-medium">{hit.table}</span>,
                hit.error ? <span key="e" className="text-destructive">{hit.error}</span> : (hit.matches ?? 0).toLocaleString(),
                hit.matches ? (
                  <TransitionLink key="l" className="text-ucch-active underline underline-offset-2" href={`${databaseHref(ws, connection.id, db, hit.table)}?q=${encodeURIComponent(found.q)}&match=${found.mode}`}>
                    Show rows
                  </TransitionLink>
                ) : null,
              ],
            }))}
          />
        </div>
      )}
    </TabPage>
  )
}
