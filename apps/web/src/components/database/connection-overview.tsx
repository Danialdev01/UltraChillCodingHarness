"use client"

import * as React from "react"
import { CylinderIcon, HardDriveIcon, PlusIcon, RefreshCwIcon, ServerIcon, TableIcon } from "lucide-react"
import { DATABASE_ENGINE_LABELS } from "@ucch/protocol/plain"
import type { DatabaseConnectionSummary, ServerOverview } from "@ucch/protocol"

import { StatCard } from "@/components/dashboard-stats"
import { Flag, selectClass } from "@/components/database/fields"
import { FilterBox, Problem, Rows } from "@/components/database/parts"
import { NewDatabaseDialog } from "@/components/on-demand"
import { ConnectionOverviewSkeleton, TableRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { useBootstrap } from "@/lib/queries/bootstrap"
import { uptimeText, useServerOverviews } from "@/lib/queries/server-overview"
import { connectionHref, databaseHref } from "@/lib/sections"
import { compactNumber, formatBytes } from "@/lib/stats-format"
import { useActiveWorkspace, useWorkspaceHash } from "@/lib/workspace-context"
import { TransitionLink } from "@/lib/view-transitions"
import { cn } from "@/lib/utils"

type Sort = "name" | "size" | "tables"
type Listed = ServerOverview["databases"][number]

const SORTS: Record<Sort, (a: Listed, b: Listed) => number> = {
  name: (a, b) => a.name.localeCompare(b.name),
  size: (a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1),
  tables: (a, b) => (b.tables ?? -1) - (a.tables ?? -1),
}

/**
 * The Database section's front page: what every saved server holds, as four
 * figures and then database by database. Each server answers for itself --
 * a slow or dead one never holds up the rest, and its last known figures
 * stay on screen marked as such.
 */
export function ConnectionOverview() {
  const workspace = useActiveWorkspace()
  const connections = useBootstrap(workspace?.hash ?? null).data?.connections
  const [adding, setAdding] = React.useState(false)
  if (!connections || !workspace) return <ConnectionOverviewSkeleton />
  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6">
      {connections.length === 0 ? (
        <div className="flex flex-col items-start gap-3 rounded-lg border p-6">
          <h2 className="text-sm font-medium">No database servers yet</h2>
          <p className="text-muted-foreground max-w-prose text-sm">Add a MySQL, MariaDB or PostgreSQL server to browse its tables, edit rows, run SQL and manage its accounts.</p>
          <Button size="sm" onClick={() => setAdding(true)}>
            <PlusIcon />
            Add connection
          </Button>
        </div>
      ) : (
        <Overview connections={connections} onAdd={() => setAdding(true)} />
      )}
      {adding && <NewDatabaseDialog workspaceId={workspace.id} open onOpenChange={setAdding} />}
    </div>
  )
}

function Overview({ connections, onAdd }: { connections: DatabaseConnectionSummary[]; onAdd: () => void }) {
  const answers = useServerOverviews(connections.map((c) => c.id))
  const [filter, setFilter] = React.useState("")
  const [sort, setSort] = React.useState<Sort>("name")
  const [system, setSystem] = React.useState(false)
  const needle = filter.trim().toLowerCase()

  const known = answers.flatMap((a) => (a.data ? [a.data] : []))
  const own = known.flatMap((o) => o.databases.filter((d) => system || !d.system))
  const online = answers.filter((a) => a.data && !a.error).length
  const offline = answers.filter((a) => a.error).length
  const checking = answers.filter((a) => a.isFetching).length
  // Servers still unheard of, or databases not counted, make a total a floor.
  const more = known.length < connections.length ? "+" : ""
  const tables = own.reduce((n, d) => n + (d.tables ?? 0), 0)
  const bytes = own.reduce((n, d) => n + (d.sizeBytes ?? 0), 0)
  const biggest = [...own].sort(SORTS.size)[0]
  const fullest = [...own].sort(SORTS.tables)[0]
  const nothing = known.length === 0

  return (
    <>
      <div className="grid grid-cols-2 gap-2 sm:gap-4 xl:grid-cols-4">
        <StatCard
          icon={ServerIcon}
          label="Connections online"
          value={nothing && checking > 0 ? "—" : `${online} of ${connections.length}`}
          detail={offline > 0 ? `${offline} not answering` : checking > 0 ? "Checking…" : "All answering"}
          footnote={known.length > 0 ? [...new Set(known.map((o) => o.product))].join(", ") : "No server has answered yet"}
        />
        <StatCard icon={CylinderIcon} label="Databases" value={nothing ? "—" : `${own.length}${more}`} detail={nothing ? "Waiting for a server" : `On ${known.length} server${known.length === 1 ? "" : "s"}`} footnote={system ? "System databases included" : "System databases left out"} muted={nothing} />
        <StatCard
          icon={TableIcon}
          label="Tables"
          value={nothing ? "—" : `${compactNumber(tables)}${more || (known.some((o) => o.tablesPartial) ? "+" : "")}`}
          title={`${tables.toLocaleString()} tables`}
          detail={fullest?.tables ? `Most in ${fullest.name}` : nothing ? "Waiting for a server" : "None found"}
          footnote={fullest?.tables ? `${fullest.tables.toLocaleString()} tables there` : "Views are counted too"}
          muted={nothing}
        />
        <StatCard
          icon={HardDriveIcon}
          label="Total size"
          value={nothing ? "—" : `${formatBytes(bytes)}${more}`}
          detail={biggest?.sizeBytes ? `Largest is ${biggest.name}` : nothing ? "Waiting for a server" : "No sizes reported"}
          footnote={biggest?.sizeBytes ? `${formatBytes(biggest.sizeBytes)}, data and indexes` : nothing ? "Data and indexes" : "The account may not be allowed to read them"}
          muted={nothing}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <FilterBox value={filter} onChange={setFilter} label="Search databases" />
        <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
          Sort by
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} className={cn(selectClass, "text-foreground h-7 text-xs")}>
            <option value="name">Name</option>
            <option value="size">Size</option>
            <option value="tables">Tables</option>
          </select>
        </label>
        <Flag id="overview-system" label="Include system databases" checked={system} onChange={setSystem} className="text-xs" />
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="ghost" size="icon-sm" title="Check every server again" onClick={() => answers.forEach((a) => void a.refetch())}>
            <RefreshCwIcon className={cn(checking > 0 && "animate-spin motion-reduce:animate-none")} />
            <span className="sr-only">Check every server again</span>
          </Button>
          <Button size="sm" onClick={onAdd}>
            <PlusIcon />
            Add connection
          </Button>
        </div>
      </div>

      {connections.map((connection, i) => {
        const answer = answers[i]!
        const named = connection.name.toLowerCase().includes(needle)
        const list = (answer.data?.databases ?? []).filter((d) => (system || !d.system) && (named || d.name.toLowerCase().includes(needle))).sort(SORTS[sort])
        if (needle && !named && list.length === 0) return null
        return <Server key={connection.id} connection={connection} overview={answer.data ?? null} databases={list} error={answer.error?.message ?? null} checking={answer.isFetching} onRetry={() => void answer.refetch()} />
      })}
    </>
  )
}

function Server({ connection, overview, databases, error, checking, onRetry }: { connection: DatabaseConnectionSummary; overview: ServerOverview | null; databases: Listed[]; error: string | null; checking: boolean; onRetry: () => void }) {
  const ws = useWorkspaceHash()
  const state = error ? "Offline" : overview ? "Online" : "Checking"
  return (
    <section aria-label={connection.name} className="flex flex-col gap-2">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="min-w-0 text-sm font-medium">
          <TransitionLink href={connectionHref(ws, connection.id)} className="hover:underline">
            {connection.name}
          </TransitionLink>
        </h2>
        <span className="flex items-center gap-1.5 text-xs">
          <span aria-hidden className={cn("size-1.5 rounded-full", error ? "bg-destructive" : overview ? "bg-success" : "bg-muted-foreground/50")} />
          {state}
        </span>
        <span className="text-muted-foreground min-w-0 text-xs wrap-anywhere">
          {overview ? `${overview.product} ${overview.version.split(/[-\s]/)[0]}` : DATABASE_ENGINE_LABELS[connection.engine]} · {connection.host}:{connection.port}
          {overview && !error && (
            <>
              {" · "}
              {overview.latencyMs} ms{overview.uptimeSeconds !== null && ` · up ${uptimeText(overview.uptimeSeconds)}`}
            </>
          )}
        </span>
      </header>
      {error && (
        <div className="flex flex-col gap-1">
          <Problem onRetry={checking ? undefined : onRetry}>{error}</Problem>
          {overview && <p className="text-muted-foreground text-xs">Showing what it held the last time it answered.</p>}
        </div>
      )}
      {overview ? (
        <Rows
          empty="No databases match, or this account cannot see any."
          head={["Database", { label: "Tables", right: true, className: "w-24" }, { label: "Size", right: true, className: "w-28" }, { label: "Collation", className: "hidden w-56 sm:table-cell" }]}
          rows={databases.map((d) => ({
            key: d.name,
            cells: [
              <TransitionLink key="n" href={databaseHref(ws, connection.id, d.name)} className="flex items-center gap-2 text-sm font-medium hover:underline">
                <CylinderIcon className="text-muted-foreground size-3.5 shrink-0" />
                {d.name}
                {d.system && <span className="text-muted-foreground text-xs font-normal">system</span>}
              </TransitionLink>,
              d.tables?.toLocaleString() ?? "—",
              d.sizeBytes === null ? "—" : formatBytes(d.sizeBytes),
              <span key="c" className="text-muted-foreground">{d.collation ?? "—"}</span>,
            ],
          }))}
        />
      ) : error ? null : (
        <div className="rounded-lg border">
          <TableRowsSkeleton rows={3} />
        </div>
      )}
    </section>
  )
}
