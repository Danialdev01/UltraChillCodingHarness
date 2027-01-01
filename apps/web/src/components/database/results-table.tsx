"use client"

import * as React from "react"
import { AlertCircleIcon, CheckIcon, DownloadIcon } from "lucide-react"
import type { Cell, RowSort, StatementResult } from "@ucch/protocol"

import { DataGrid } from "@/components/data-grid/data-grid"
import { defaultLayout, type GridLayout } from "@/components/data-grid/layout"
import { toggleSort } from "@/components/data-grid/query"
import type { GridColumn } from "@/components/data-grid/types"
import { Button } from "@/components/ui/button"
import { downloadText, toCsv } from "@/lib/table-file"

const ROW_HEIGHT = 36
const HEIGHT_MAX = 480

/**
 * What one statement came back with: a grid for a query, a line for
 * anything else, the engine's own words for an error.
 */
export function ResultsTable({ result, index }: { result: StatementResult; index: number }) {
  const ms = `${result.durationMs} ms`
  const { columns, rows } = result
  return (
    <section className="shrink-0 overflow-hidden rounded-lg border">
      <header className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
        <span className="text-muted-foreground shrink-0 tabular-nums">#{index + 1}</span>
        <code className="text-muted-foreground min-w-0 flex-1 truncate font-mono" title={result.statement}>
          {result.statement}
        </code>
        {result.error ? (
          <span className="text-destructive flex shrink-0 items-center gap-1">
            <AlertCircleIcon className="size-3.5" /> failed
          </span>
        ) : (
          <span className="text-muted-foreground flex shrink-0 items-center gap-1">
            <CheckIcon className="size-3.5" />
            {rows ? `${rows.length}${result.truncated ? "+" : ""} rows` : result.affectedRows !== undefined ? `${result.affectedRows} affected` : result.command ?? "ok"}
            {result.insertId !== undefined && ` · id ${result.insertId}`}
            {" · "}
            {ms}
          </span>
        )}
        {columns && rows && rows.length > 0 && (
          <Button variant="ghost" size="icon-xs" title="Download as CSV" onClick={() => downloadText(`result-${index + 1}.csv`, toCsv(columns, rows))}>
            <DownloadIcon />
            <span className="sr-only">Download as CSV</span>
          </Button>
        )}
      </header>
      {result.error ? (
        <p role="alert" className="text-destructive px-3 py-2 font-mono text-xs whitespace-pre-wrap">
          {result.error}
        </p>
      ) : columns && rows ? (
        rows.length === 0 ? (
          <p className="text-muted-foreground px-3 py-2 text-xs">No rows.</p>
        ) : (
          <>
            <ResultGrid names={columns} rows={rows} />
            {result.truncated && <p className="text-muted-foreground border-t px-3 py-1.5 text-xs">Cut at {rows.length} rows; raise the limit to see more.</p>}
          </>
        )
      ) : null}
    </section>
  )
}

/** NULL last; text in the reader's own order. */
function compare(a: Cell | undefined, b: Cell | undefined): number {
  if (a === null || a === undefined || b === null || b === undefined) return a === b ? 0 : a === null || a === undefined ? 1 : -1
  return typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b))
}

/** The data grid, read-only. A header sorts the rows here; the query is not run again. */
function ResultGrid({ names, rows }: { names: string[]; rows: NonNullable<StatementResult["rows"]> }) {
  // A join can name two columns alike, and the grid knows a column by its name.
  const columns = React.useMemo(() => {
    const seen = new Map<string, number>()
    return names.map((name, i): GridColumn => {
      const n = (seen.get(name) ?? 0) + 1
      seen.set(name, n)
      const values = rows.map((r) => r[i]).filter((v) => v !== null && v !== undefined)
      return { name: n === 1 ? name : `${name} (${n})`, kind: values.length > 0 && values.every((v) => typeof v === "number") ? "number" : "text" }
    })
  }, [names, rows])
  const [sorts, setSorts] = React.useState<RowSort[]>([])
  const items = React.useMemo(() => {
    const all = rows.map((cells, i) => ({ kind: "row" as const, row: { id: `#${i}`, cells } }))
    const by = sorts.map((s) => ({ index: columns.findIndex((c) => c.name === s.column), sign: s.dir === "asc" ? 1 : -1 }))
    if (by.length === 0) return all
    return all.sort((a, b) => by.reduce((found, { index, sign }) => found || sign * compare(a.row.cells[index], b.row.cells[index]), 0))
  }, [rows, columns, sorts])
  const [layout, setLayout] = React.useState<GridLayout>(() => defaultLayout(columns))
  return (
    <div className="flex" style={{ height: Math.min(HEIGHT_MAX, (rows.length + 1) * ROW_HEIGHT + 14) }}>
      <DataGrid label="Result" columns={columns} items={items} layout={layout} onLayout={setLayout} sorts={sorts} onSort={(column, add) => setSorts((all) => toggleSort(all, column, add))} />
    </div>
  )
}
