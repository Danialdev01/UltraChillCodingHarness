"use client"

import * as React from "react"
import { Suspense } from "react"
import dynamic from "next/dynamic"
import { ActivityIcon, CogIcon, CopyIcon, CylinderIcon, DownloadIcon, LanguagesIcon, PuzzleIcon, SettingsIcon, SlidersHorizontalIcon, TerminalIcon, UploadIcon, UsersIcon } from "lucide-react"
import type { DatabaseConnectionSummary } from "@ucch/protocol"

import { DatabasesTab } from "@/components/database/server/databases-tab"
import { useTab } from "@/components/database/use-tab"
import { ViewTabs, type ViewTab } from "@/components/database/view-tabs"
import { ConnectionSkeleton, TableRowsSkeleton } from "@/components/page-skeletons"
import { useBootstrap } from "@/lib/queries/bootstrap"
import { useActiveWorkspace } from "@/lib/workspace-context"

const loading = () => <TableRowsSkeleton />
const ServerSqlTab = dynamic(() => import("@/components/database/server/sql-tab").then((m) => m.ServerSqlTab), { loading })
const StatusTab = dynamic(() => import("@/components/database/server/status-tab").then((m) => m.StatusTab), { loading })
const AccountsTab = dynamic(() => import("@/components/database/server/accounts-tab").then((m) => m.AccountsTab), { loading })
const ServerExportTab = dynamic(() => import("@/components/database/server/transfer-tabs").then((m) => m.ServerExportTab), { loading })
const ServerImportTab = dynamic(() => import("@/components/database/server/transfer-tabs").then((m) => m.ServerImportTab), { loading })
const SettingsTab = dynamic(() => import("@/components/database/server/settings-tab").then((m) => m.SettingsTab), { loading })
const VariablesTab = dynamic(() => import("@/components/database/server/variables-tab").then((m) => m.VariablesTab), { loading })
const ListTab = dynamic(() => import("@/components/database/server/list-tab").then((m) => m.ListTab), { loading })

const TABS = [
  { id: "databases", label: "Databases", icon: CylinderIcon },
  { id: "sql", label: "SQL", icon: TerminalIcon },
  { id: "status", label: "Status", icon: ActivityIcon },
  { id: "accounts", label: "User accounts", icon: UsersIcon },
  { id: "export", label: "Export", icon: DownloadIcon },
  { id: "import", label: "Import", icon: UploadIcon },
  { id: "settings", label: "Settings", icon: SettingsIcon },
  { id: "replication", label: "Replication", icon: CopyIcon },
  { id: "variables", label: "Variables", icon: SlidersHorizontalIcon },
  { id: "charsets", label: "Charsets", icon: LanguagesIcon },
  { id: "engines", label: "Engines", icon: CogIcon },
  { id: "plugins", label: "Plugins", icon: PuzzleIcon },
] as const satisfies readonly ViewTab[]

/**
 * A connection's own page: what phpMyAdmin shows when you click the server
 * rather than a database. Its databases first, then everything about the
 * server itself.
 */
export function ConnectionHome({ connection }: { connection: DatabaseConnectionSummary }) {
  return (
    <Suspense fallback={<ConnectionSkeleton />}>
      <Home connection={connection} />
    </Suspense>
  )
}

function Home({ connection: rendered }: { connection: DatabaseConnectionSummary }) {
  // The shell's copy once it has one: an edit in the settings
  // invalidates bootstrap, and the page shows the new name and address.
  const live = useBootstrap(useActiveWorkspace()?.hash ?? null).data?.connections.find((c) => c.id === rendered.id)
  const connection = live ?? rendered
  const mysql = connection.engine === "mysql"
  const tabs = React.useMemo<readonly (typeof TABS)[number][]>(
    // PostgreSQL has one storage engine, and calls its plugins extensions.
    () => (mysql ? TABS : TABS.filter((t) => t.id !== "engines")),
    [mysql],
  )
  const [tab, setTab] = useTab(tabs)
  const shown = mysql ? tabs : tabs.map((t) => (t.id === "plugins" ? { ...t, label: "Extensions" } : t.id === "accounts" ? { ...t, label: "Roles" } : t))
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <ViewTabs tabs={shown} value={tab} onChange={setTab} />
      {tab === "databases" && <DatabasesTab connection={connection} />}
      {tab === "sql" && <ServerSqlTab connection={connection} />}
      {tab === "status" && <StatusTab connection={connection} />}
      {tab === "accounts" && <AccountsTab connection={connection} />}
      {tab === "export" && <ServerExportTab connection={connection} />}
      {tab === "import" && <ServerImportTab connection={connection} />}
      {tab === "settings" && <SettingsTab connection={connection} />}
      {tab === "variables" && <VariablesTab connection={connection} />}
      {(tab === "replication" || tab === "charsets" || tab === "engines" || tab === "plugins") && (
        <ListTab key={tab} connection={connection} list={tab} title={shown.find((t) => t.id === tab)!.label} />
      )}
    </div>
  )
}
