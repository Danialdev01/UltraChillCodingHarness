"use client"

import * as React from "react"
import dynamic from "next/dynamic"
import { AlignLeftIcon, BookmarkIcon, HistoryIcon, Loader2Icon, PlayIcon, XIcon } from "lucide-react"
import type { DatabaseEngine, StatementResult } from "@ucch/protocol"

import { Flag, selectClass } from "@/components/database/fields"
import { errorText } from "@/components/database/db-context"
import { ResultsTable } from "@/components/database/results-table"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { formatSql } from "@/lib/sql-format"
import { keep, readNotebook, remember, writeNotebook, type SqlNotebook } from "@/lib/sql-history"
import { cn } from "@/lib/utils"

// CodeMirror and the SQL grammar arrive with the console, not with every
// database page that might show one.
const SqlEditor = dynamic(
  () => import("@/components/database/sql-editor").then((m) => m.SqlEditor),
  { ssr: false, loading: () => <div className="min-h-32" /> },
)

const LIMITS = [100, 1000, 5000] as const
const EXPLAINABLE = /^\s*(?:select|with|insert|update|delete|replace|table|values)\b/i

export type RunSql = (sql: string, opts: { maxRows?: number; continueOnError?: boolean }) => Promise<StatementResult[]>

/**
 * A SQL console. Whatever is typed runs as the connection's user, statement
 * by statement, and each statement's result is shown under it -- rows, a
 * count, or the engine's error. What was run, and what was kept by name,
 * is remembered in this browser under `scope`.
 */
export function SqlConsole({ initial = "", engine, scope, onRun, onRan }: { initial?: string; engine: DatabaseEngine; scope: string; onRun: RunSql; onRan?: () => void }) {
  const text = React.useRef(initial)
  // The editor is uncontrolled; a new seed is a new document.
  const [seed, setSeed] = React.useState({ text: initial, n: 0 })
  const load = (next: string) => setSeed((s) => ({ text: next, n: s.n + 1 }))
  const [maxRows, setMaxRows] = React.useState<number>(1000)
  const [continueOnError, setContinueOnError] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const [results, setResults] = React.useState<StatementResult[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notebook, setNotebook] = React.useState<SqlNotebook>(() => readNotebook(scope))
  const change = (next: SqlNotebook) => {
    setNotebook(next)
    writeNotebook(scope, next)
  }

  async function run(explain = false) {
    const sql = text.current.trim()
    if (!sql || running) return
    if (explain && !EXPLAINABLE.test(sql)) return setError("Explain works on a query: SELECT, INSERT, UPDATE or DELETE.")
    setRunning(true)
    setError(null)
    if (!explain) change(remember(notebook, sql))
    try {
      setResults(await onRun(explain ? `EXPLAIN ${sql}` : sql, { maxRows, continueOnError: explain ? false : continueOnError }))
      if (!explain) onRan?.()
    } catch (caught) {
      setError(errorText(caught, "Could not run the SQL."))
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b">
        <SqlEditor
          key={seed.n}
          initial={seed.text}
          engine={engine}
          onChange={(next) => {
            text.current = next
          }}
          onRun={() => void run()}
          className="max-h-[40svh] min-h-32 overflow-auto"
        />
        <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2 text-xs">
          <Button size="sm" onClick={() => void run()} disabled={running}>
            {running ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
            Run
            <kbd className="text-primary-foreground ml-1 font-sans text-[10px]">⌘⏎</kbd>
          </Button>
          <Button size="sm" variant="outline" onClick={() => void run(true)} disabled={running} title="Show how the server would run it">
            Explain
          </Button>
          <Button size="sm" variant="ghost" onClick={() => load(formatSql(text.current))}>
            <AlignLeftIcon />
            Format
          </Button>
          <Remembered
            icon={HistoryIcon}
            label="History"
            empty="Nothing has been run here yet."
            items={notebook.history.map((sql) => ({ key: sql, sql }))}
            onPick={load}
            onRemove={(sql) => change({ ...notebook, history: notebook.history.filter((s) => s !== sql) })}
          />
          <Remembered
            icon={BookmarkIcon}
            label="Saved"
            empty="No saved queries."
            items={notebook.saved.map((s) => ({ key: s.name, name: s.name, sql: s.sql }))}
            onPick={load}
            onRemove={(name) => change({ ...notebook, saved: notebook.saved.filter((s) => s.name !== name) })}
            onSave={(name) => text.current.trim() && change(keep(notebook, { name, sql: text.current.trim() }))}
          />
          <label className="text-muted-foreground flex items-center gap-1.5">
            Up to
            <select value={maxRows} onChange={(e) => setMaxRows(Number(e.target.value))} className={cn(selectClass, "h-7 text-xs")}>
              {LIMITS.map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()}
                </option>
              ))}
            </select>
            rows
          </label>
          <Flag id="sql-continue" label="Keep going after an error" checked={continueOnError} onChange={setContinueOnError} className="text-muted-foreground" />
          {results && !running && (
            <span className="text-muted-foreground ml-auto tabular-nums">
              {results.length} statement{results.length === 1 ? "" : "s"} · {results.reduce((s, r) => s + r.durationMs, 0)} ms
            </span>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        {results === null && !error && (
          <p className="text-muted-foreground text-sm">Results appear here. Several statements can be run at once, separated by semicolons.</p>
        )}
        {results?.map((result, i) => <ResultsTable key={`${i}-${result.statement}`} result={result} index={i} />)}
      </div>
    </div>
  )
}

function Remembered({
  icon: Icon,
  label,
  empty,
  items,
  onPick,
  onRemove,
  onSave,
}: {
  icon: typeof HistoryIcon
  label: string
  empty: string
  items: { key: string; name?: string; sql: string }[]
  onPick: (sql: string) => void
  onRemove: (key: string) => void
  onSave?: (name: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState("")
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="ghost" />}>
        <Icon />
        {label}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(26rem,calc(100vw-1.5rem))] p-0">
        {onSave && (
          <form
            className="flex gap-2 border-b p-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (!name.trim()) return
              onSave(name.trim())
              setName("")
            }}
          >
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Save this query as…" aria-label="Name" maxLength={60} className="h-7 text-xs md:text-xs" />
            <Button type="submit" size="sm" disabled={!name.trim()}>
              Save
            </Button>
          </form>
        )}
        {items.length === 0 ? (
          <p className="text-muted-foreground p-3 text-xs">{empty}</p>
        ) : (
          <ul className="max-h-72 overflow-y-auto p-1">
            {items.map((item) => (
              <li key={item.key} className="hover:bg-muted flex items-center rounded-md">
                <button
                  type="button"
                  title={item.sql}
                  className="focus-visible:ring-ring min-w-0 flex-1 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2"
                  onClick={() => {
                    onPick(item.sql)
                    setOpen(false)
                  }}
                >
                  {item.name && <span className="block truncate text-xs font-medium">{item.name}</span>}
                  <span className={cn("block truncate font-mono text-[11px]", item.name && "text-muted-foreground")}>{item.sql.replace(/\s+/g, " ")}</span>
                </button>
                <Button variant="ghost" size="icon-xs" title="Remove" onClick={() => onRemove(item.key)}>
                  <XIcon />
                  <span className="sr-only">Remove {item.name ?? "from history"}</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  )
}
