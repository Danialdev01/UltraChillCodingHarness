"use client"

import * as React from "react"
import { CylinderIcon, DownloadIcon, ExternalLinkIcon, LockIcon, LockOpenIcon, MoreHorizontalIcon, PlusIcon, Trash2Icon, UploadIcon } from "lucide-react"
import type { DatabaseConnectionSummary, ServerOverview } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Flag } from "@/components/database/fields"
import { FilterBox, Outcome, Rows, TabPage } from "@/components/database/parts"
import { CreateDatabaseDialog } from "@/components/on-demand"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { announceDatabasesChanged, dropDatabase, exportUrl } from "@/lib/database-api"
import { uptimeText, useServerOverview } from "@/lib/queries/server-overview"
import { databaseHref } from "@/lib/sections"
import { formatBytes } from "@/lib/stats-format"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { TransitionLink } from "@/lib/view-transitions"

/** The server at a glance, and every database on it. */
export function DatabasesTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const ws = useWorkspaceHash()
  const overview = useServerOverview(connection.id)
  const [filter, setFilter] = React.useState("")
  const [system, setSystem] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [dropping, setDropping] = React.useState<string | null>(null)
  const reload = async () => void (await overview.refetch())
  /** The sidebar lists the same databases; tell it. */
  const changed = async () => {
    await reload()
    announceDatabasesChanged(connection.id)
  }
  const shown = (overview.data?.databases ?? []).filter((d) => (system || !d.system) && d.name.toLowerCase().includes(filter.trim().toLowerCase()))
  const bytes = shown.reduce((n, d) => n + (d.sizeBytes ?? 0), 0)

  return (
    <TabPage
      title="Databases"
      note={overview.data && `${shown.length}${bytes > 0 ? ` · ${formatBytes(bytes)}` : ""}`}
      onRefresh={() => void reload()}
      busy={overview.isFetching}
      actions={
        <>
          <Flag id="server-system" label="System databases" checked={system} onChange={setSystem} className="text-xs" />
          <FilterBox value={filter} onChange={setFilter} label="Filter databases" />
          <Button size="sm" onClick={() => setCreating(true)}>
            <PlusIcon />
            New database
          </Button>
        </>
      }
    >
      <Outcome of={{ data: overview.data ?? null, error: overview.error?.message ?? null, busy: overview.isFetching, reload }}>
        {(data) => (
          <>
            <ServerPanel overview={data} address={`${connection.host}:${connection.port}`} />
            <Rows
              empty="No databases to show. This account may not be allowed to see them."
              head={["Database", { label: "Tables", right: true }, { label: "Size", right: true }, "Collation", { label: "", className: "w-10" }]}
              rows={shown.map((db) => {
                const href = databaseHref(ws, connection.id, db.name)
                return {
                  key: db.name,
                  cells: [
                    <TransitionLink key="n" href={href} className="flex items-center gap-2 text-sm font-medium hover:underline">
                      <CylinderIcon className="text-muted-foreground size-3.5" />
                      {db.name}
                      {db.system && <span className="text-muted-foreground text-xs font-normal">system</span>}
                    </TransitionLink>,
                    db.tables?.toLocaleString() ?? "—",
                    db.sizeBytes === null ? "—" : formatBytes(db.sizeBytes),
                    <span key="c" className="text-muted-foreground">{db.collation ?? "—"}</span>,
                    <DropdownMenu key="m">
                      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" />}>
                        <MoreHorizontalIcon />
                        <span className="sr-only">More for {db.name}</span>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent className="w-48" align="end">
                        <DropdownMenuItem render={<TransitionLink href={href} />}>
                          <ExternalLinkIcon className="text-muted-foreground" />
                          Open
                        </DropdownMenuItem>
                        {/* A plain link so the browser streams the dump to a file. */}
                        <DropdownMenuItem nativeButton={false} render={<a href={exportUrl({ connectionId: connection.id, db: db.name }, { format: "sql" })} download />}>
                          <DownloadIcon className="text-muted-foreground" />
                          Back up (SQL)
                        </DropdownMenuItem>
                        <DropdownMenuItem render={<TransitionLink href={`${href}?tab=import`} />}>
                          <UploadIcon className="text-muted-foreground" />
                          Import
                        </DropdownMenuItem>
                        <DropdownMenuItem render={<TransitionLink href={`${href}?tab=operations`} />}>Rename or copy</DropdownMenuItem>
                        {!db.system && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem variant="destructive" onClick={() => setDropping(db.name)}>
                              <Trash2Icon />
                              Drop…
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>,
                  ],
                }
              })}
            />
          </>
        )}
      </Outcome>
      {creating && <CreateDatabaseDialog connectionId={connection.id} connectionName={connection.name} open onOpenChange={setCreating} onCreated={changed} />}
      <ConfirmDialog
        open={dropping !== null}
        onOpenChange={(open) => !open && setDropping(null)}
        title={`Drop ${dropping ?? "database"}?`}
        description="Every table in it, and every row, is gone for good."
        confirmLabel="Drop database"
        typeToConfirm={dropping ?? undefined}
        onConfirm={async () => {
          if (!dropping) return
          await dropDatabase(connection.id, dropping)
          await changed()
        }}
      />
    </TabPage>
  )
}

function ServerPanel({ overview, address }: { overview: ServerOverview; address: string }) {
  const facts: [string, React.ReactNode][] = [
    ["Server", `${overview.product} ${overview.version}`],
    ["Address", address],
    ["Signed in as", overview.user],
    [
      "Encryption",
      <span key="e" className="inline-flex items-center gap-1">
        {overview.encrypted ? <LockIcon className="size-3" /> : <LockOpenIcon className="text-warning size-3" />}
        {overview.encrypted ? "TLS in use" : "Not encrypted"}
      </span>,
    ],
    ["Character set", `${overview.charset} (${overview.collation})`],
    ["Running for", overview.uptimeSeconds === null ? "—" : uptimeText(overview.uptimeSeconds)],
    ["Response time", `${overview.latencyMs} ms`],
  ]
  return (
    <dl className="grid gap-x-6 gap-y-3 rounded-lg border p-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
      {facts.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="mt-0.5 font-medium wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  )
}
