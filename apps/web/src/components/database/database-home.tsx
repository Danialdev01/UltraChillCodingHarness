"use client"

import * as React from "react"
import { Suspense } from "react"
import dynamic from "next/dynamic"
import { CalendarClockIcon, CodeIcon, DownloadIcon, ListTreeIcon, SearchIcon, TableCellsSplitIcon, TerminalIcon, UploadIcon, UsersIcon, WorkflowIcon, WrenchIcon, ZapIcon } from "lucide-react"

import { useDb } from "@/components/database/db-context"
import { StructureTab } from "@/components/database/structure-tab"
import { TablesColumnToggle } from "@/components/database/tables-column-toggle"
import { useTab } from "@/components/database/use-tab"
import { ViewTabs, type ViewTab } from "@/components/database/view-tabs"
import { DatabaseViewSkeleton, TableRowsSkeleton } from "@/components/page-skeletons"

const loading = () => <TableRowsSkeleton />
const SqlTab = dynamic(() => import("@/components/database/sql-tab").then((m) => m.SqlTab), { loading })
const DbSearchTab = dynamic(() => import("@/components/database/db-search-tab").then((m) => m.DbSearchTab), { loading })
const QueryTab = dynamic(() => import("@/components/database/query-tab").then((m) => m.QueryTab), { loading })
const ExportTab = dynamic(() => import("@/components/database/export-tab").then((m) => m.ExportTab), { loading })
const ImportTab = dynamic(() => import("@/components/database/import-tab").then((m) => m.ImportTab), { loading })
const DbOperationsTab = dynamic(() => import("@/components/database/db-operations-tab").then((m) => m.DbOperationsTab), { loading })
const PermissionsTab = dynamic(() => import("@/components/database/permissions-tab").then((m) => m.PermissionsTab), { loading })
const ObjectsTab = dynamic(() => import("@/components/database/objects-tab").then((m) => m.ObjectsTab), { loading })
const DesignerTab = dynamic(() => import("@/components/database/designer-tab").then((m) => m.DesignerTab), { loading })

const TABS = [
  { id: "structure", label: "Structure", icon: ListTreeIcon },
  { id: "sql", label: "SQL", icon: TerminalIcon },
  { id: "search", label: "Search", icon: SearchIcon },
  { id: "query", label: "Query", icon: TableCellsSplitIcon },
  { id: "export", label: "Export", icon: DownloadIcon },
  { id: "import", label: "Import", icon: UploadIcon },
  { id: "operations", label: "Operations", icon: WrenchIcon },
  { id: "privileges", label: "Privileges", icon: UsersIcon },
  { id: "routines", label: "Routines", icon: CodeIcon },
  { id: "events", label: "Events", icon: CalendarClockIcon },
  { id: "triggers", label: "Triggers", icon: ZapIcon },
  { id: "designer", label: "Designer", icon: WorkflowIcon },
] as const satisfies readonly ViewTab[]

const RENAMED = { permissions: "privileges" } as const

/** The database as a whole: what phpMyAdmin shows when you click a database name. */
export function DatabaseHome() {
  // Suspense because the tab hook reads the search params, which Next
  // wants fenced off from any static parent.
  return (
    <Suspense fallback={<DatabaseViewSkeleton />}>
      <Home />
    </Suspense>
  )
}

function Home() {
  const { engine } = useDb()
  // PostgreSQL has no scheduled events of its own.
  const tabs = React.useMemo(() => (engine === "mysql" ? TABS : TABS.filter((t) => t.id !== "events")), [engine])
  const [tab, setTab] = useTab(tabs, RENAMED)
  return (
    <>
      <ViewTabs tabs={tabs} value={tab} onChange={setTab} trailing={<TablesColumnToggle />} />
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === "structure" && <StructureTab />}
        {tab === "sql" && <SqlTab />}
        {tab === "search" && <DbSearchTab />}
        {tab === "query" && <QueryTab />}
        {tab === "export" && <ExportTab />}
        {tab === "import" && <ImportTab />}
        {tab === "operations" && <DbOperationsTab />}
        {tab === "privileges" && <PermissionsTab />}
        {(tab === "routines" || tab === "events" || tab === "triggers") && <ObjectsTab key={tab} kind={tab} />}
        {tab === "designer" && <DesignerTab />}
      </div>
    </>
  )
}
