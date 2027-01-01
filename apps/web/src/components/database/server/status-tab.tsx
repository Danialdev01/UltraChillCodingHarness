"use client"

import * as React from "react"
import type { DatabaseConnectionSummary, ServerProcess } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Flag } from "@/components/database/fields"
import { FilterBox, Outcome, Rows, TabPage, useLoaded } from "@/components/database/parts"
import { Button } from "@/components/ui/button"
import { fetchServerStatus, stopProcess } from "@/lib/database-tools-api"
import { uptimeText } from "@/lib/queries/server-overview"
import { formatBytes } from "@/lib/stats-format"

const REFRESH_MS = 5000

const label = (name: string) => {
  const words = name.replace(/^Com_/, "").replace(/_/g, " ").toLowerCase()
  return `${words[0]!.toUpperCase()}${words.slice(1)}${name.startsWith("Com_") ? " statements" : ""}`
}
const figure = (name: string, value: string) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return value
  return name === "Uptime" ? uptimeText(n) : name.startsWith("Bytes_") ? formatBytes(n) : n.toLocaleString()
}

/** What the server has done since it started, and what it is doing now. */
export function StatusTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const load = React.useCallback(() => fetchServerStatus(connection.id), [connection.id])
  const status = useLoaded(load)
  const [auto, setAuto] = React.useState(false)
  const [filter, setFilter] = React.useState("")
  const [stopping, setStopping] = React.useState<ServerProcess | null>(null)
  const { reload, busy } = status

  // Counted from the last answer, so a slow server is never asked twice at once.
  React.useEffect(() => {
    if (!auto || busy) return
    const timer = setTimeout(() => document.visibilityState === "visible" && void reload(), REFRESH_MS)
    return () => clearTimeout(timer)
  }, [auto, busy, reload])

  const needle = filter.trim().toLowerCase()
  return (
    <TabPage title="Status" onRefresh={() => void reload()} busy={busy} actions={<Flag id="status-auto" label="Refresh every 5 seconds" checked={auto} onChange={setAuto} className="text-xs" />}>
      <Outcome of={status}>
        {(data) => (
          <>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-lg border p-4 text-xs sm:grid-cols-3 lg:grid-cols-5">
              {data.counters.map((c) => (
                <div key={c.name} className="min-w-0">
                  <dt className="text-muted-foreground truncate" title={c.name}>
                    {label(c.name)}
                  </dt>
                  <dd className="mt-0.5 text-sm font-medium tabular-nums">{figure(c.name, c.value)}</dd>
                </div>
              ))}
            </dl>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-medium">Processes</h3>
              <span className="text-muted-foreground text-xs">{data.processes.length}</span>
              <FilterBox value={filter} onChange={setFilter} label="Filter processes" className="ml-auto" />
            </div>
            <Rows
              empty="No processes to show."
              head={["ID", "User", "Database", "State", { label: "Time", right: true }, "Statement", { label: "", className: "w-16" }]}
              rows={data.processes
                .filter((p) => !needle || [p.id, p.user, p.host, p.db, p.state, p.query].some((v) => v?.toLowerCase().includes(needle)))
                .map((p) => ({
                  key: p.id,
                  cells: [
                    <span key="i" className="tabular-nums">{p.id}</span>,
                    <span key="u" title={p.host ?? undefined}>{p.user}</span>,
                    p.db ?? "—",
                    p.state ?? "—",
                    p.seconds === null ? "—" : `${p.seconds.toLocaleString()} s`,
                    <code key="q" className="block max-w-md truncate font-mono" title={p.query ?? undefined}>{p.query ?? "—"}</code>,
                    p.self ? (
                      <span key="s" className="text-muted-foreground whitespace-nowrap">This one</span>
                    ) : (
                      <Button key="s" size="xs" variant="ghost" onClick={() => setStopping(p)}>
                        Stop
                      </Button>
                    ),
                  ],
                }))}
            />
          </>
        )}
      </Outcome>
      <ConfirmDialog
        open={stopping !== null}
        onOpenChange={(open) => !open && setStopping(null)}
        title={`Stop process ${stopping?.id ?? ""}?`}
        description={`${stopping?.user ?? ""} is disconnected, and what it was doing is undone where the engine can.`}
        confirmLabel="Stop"
        onConfirm={async () => {
          if (!stopping) return
          await stopProcess(connection.id, stopping.id)
          await reload()
        }}
      />
    </TabPage>
  )
}
