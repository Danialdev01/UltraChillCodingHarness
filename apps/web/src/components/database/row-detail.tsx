"use client"

import { ArrowUpRightIcon } from "lucide-react"
import type { Cell, TableDetail } from "@ucch/protocol"

import { CellValue } from "@/components/database/cell-value"
import { useDb } from "@/components/database/db-context"
import { databaseHref } from "@/lib/sections"
import { TransitionLink } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

function pretty(cell: Cell): string {
  if (typeof cell !== "string") return String(cell)
  try {
    return JSON.stringify(JSON.parse(cell), null, 2)
  } catch {
    return cell
  }
}

/** A row in full: long text and JSON uncut, and a way to each record it points to. */
export function RowDetail({ detail, cells, single = false }: { detail: TableDetail; cells: Cell[]; single?: boolean }) {
  const { connection, db } = useDb()
  const ws = useWorkspaceHash()
  const valueOf = (name: string) => cells[detail.columns.findIndex((c) => c.name === name)] ?? null

  return (
    <div className="flex flex-col gap-4 text-xs">
      <dl className={single ? "grid gap-3" : "grid gap-x-6 gap-y-3 sm:grid-cols-2 xl:grid-cols-3"}>
        {detail.columns.map((column, i) => {
          const cell = cells[i] ?? null
          const long = cell !== null && typeof cell !== "object" && (column.kind === "json" || String(cell).length > 80 || String(cell).includes("\n"))
          return (
            <div key={column.name} className={long ? "col-span-full min-w-0" : "min-w-0"}>
              <dt className="text-muted-foreground">
                {column.name} <span className="font-mono text-[10px]">{column.type}</span>
              </dt>
              <dd className="mt-0.5 min-w-0">
                {long ? (
                  <pre className="bg-background max-h-64 overflow-auto rounded-md border p-2 font-mono text-[11px] wrap-anywhere whitespace-pre-wrap">{column.kind === "json" ? pretty(cell) : String(cell)}</pre>
                ) : (
                  <CellValue cell={cell} className="wrap-anywhere" />
                )}
              </dd>
            </div>
          )
        })}
      </dl>
      {detail.foreignKeys.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {detail.foreignKeys.map((fk) => {
            const values = fk.columns.map(valueOf)
            if (values.some((v) => v === null || typeof v === "object")) return null
            const filters = fk.refColumns.map((column, i) => ({ column, op: "is", values: [String(values[i])] }))
            return (
              <TransitionLink
                key={fk.name}
                href={`${databaseHref(ws, connection.id, db, fk.refTable)}?filter=${encodeURIComponent(JSON.stringify(filters))}`}
                className="hover:bg-muted bg-background focus-visible:ring-ring inline-flex items-center gap-1 rounded-md border px-2 py-1 outline-none focus-visible:ring-2"
              >
                {fk.refTable} <span className="text-muted-foreground font-mono">{values.join(", ")}</span>
                <ArrowUpRightIcon className="size-3" />
              </TransitionLink>
            )
          })}
        </div>
      )}
    </div>
  )
}
