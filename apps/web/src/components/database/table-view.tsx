"use client"

import * as React from "react"
import { Suspense } from "react"
import dynamic from "next/dynamic"
import { usePathname, useSearchParams } from "next/navigation"
import { DownloadIcon, ListTreeIcon, PlusIcon, SearchIcon, TableIcon, TerminalIcon, UploadIcon, UsersIcon, WrenchIcon, ZapIcon } from "lucide-react"
import type { RowFilter, TableDetail } from "@ucch/protocol"

import { BrowseTab } from "@/components/database/browse-tab"
import { errorText, useDb, type Listing } from "@/components/database/db-context"
import { TablesColumnToggle } from "@/components/database/tables-column-toggle"
import { useTab } from "@/components/database/use-tab"
import { ViewTabs, type ViewTab } from "@/components/database/view-tabs"
import { DatabaseViewSkeleton, TableRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { fetchTable } from "@/lib/database-api"
import { quoteIdent } from "@/lib/db-cells"
import { useTransitionRouter } from "@/lib/view-transitions"

// Rows are what a table is opened for; the other tabs arrive when asked for.
const loading = () => <TableRowsSkeleton />
const TableStructureTab = dynamic(() => import("@/components/database/table-structure-tab").then((m) => m.TableStructureTab), { loading })
const SqlTab = dynamic(() => import("@/components/database/sql-tab").then((m) => m.SqlTab), { loading })
const TableSearchTab = dynamic(() => import("@/components/database/table-search-tab").then((m) => m.TableSearchTab), { loading })
const InsertTab = dynamic(() => import("@/components/database/insert-tab").then((m) => m.InsertTab), { loading })
const ExportTab = dynamic(() => import("@/components/database/export-tab").then((m) => m.ExportTab), { loading })
const ImportTab = dynamic(() => import("@/components/database/import-tab").then((m) => m.ImportTab), { loading })
const TablePrivilegesTab = dynamic(() => import("@/components/database/table-privileges-tab").then((m) => m.TablePrivilegesTab), { loading })
const OperationsTab = dynamic(() => import("@/components/database/operations-tab").then((m) => m.OperationsTab), { loading })
const ObjectsTab = dynamic(() => import("@/components/database/objects-tab").then((m) => m.ObjectsTab), { loading })

const TABS = [
  { id: "browse", label: "Browse", icon: TableIcon },
  { id: "structure", label: "Structure", icon: ListTreeIcon },
  { id: "sql", label: "SQL", icon: TerminalIcon },
  { id: "search", label: "Search", icon: SearchIcon },
  { id: "insert", label: "Insert", icon: PlusIcon },
  { id: "export", label: "Export", icon: DownloadIcon },
  { id: "import", label: "Import", icon: UploadIcon },
  { id: "privileges", label: "Privileges", icon: UsersIcon },
  { id: "operations", label: "Operations", icon: WrenchIcon },
  { id: "triggers", label: "Triggers", icon: ZapIcon },
] as const satisfies readonly ViewTab[]

const NOT_FOR_VIEWS = ["insert", "import", "triggers"]
const RENAMED = { data: "browse" } as const

/**
 * One table. Its description -- columns, keys, indexes -- is fetched once
 * here and handed to every tab, since all of them need it: the grid to know
 * which columns make a key, the form to know what to ask for, the structure
 * view to show it. `version` bumps after a structural change so the
 * description is re-read without the tabs each having to ask.
 */
export function TableView({ table }: { table: string }) {
  return (
    <Suspense fallback={<DatabaseViewSkeleton />}>
      <View key={table} table={table} />
    </Suspense>
  )
}

function View({ table }: { table: string }) {
  const { ref, engine, change } = useDb()
  const pathname = usePathname()
  const params = useSearchParams()
  const router = useTransitionRouter()
  const [detail, setDetail] = React.useState<Listing<TableDetail>>({ state: "loading" })
  const [version, setVersion] = React.useState(0)
  const [sql, setSql] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    setDetail((prev) => (prev.state === "loaded" ? prev : { state: "loading" }))
    fetchTable(ref, table)
      .then((data) => !cancelled && setDetail({ state: "loaded", data }))
      .catch((error) => !cancelled && setDetail({ state: "failed", error: errorText(error, "Could not read the table.") }))
    return () => {
      cancelled = true
    }
  }, [ref, table, version])

  const reload = React.useCallback(() => setVersion((v) => v + 1), [])

  // Its structure changed in another tab.
  React.useEffect(() => {
    if (change && (change.table === table || change.table === "")) reload()
  }, [change, table, reload])
  const isView = detail.state === "loaded" && detail.data.tableType === "view"
  const tabs = React.useMemo(() => (isView ? TABS.filter((t) => !NOT_FOR_VIEWS.includes(t.id)) : TABS), [isView])
  const [tab, setTab] = useTab(tabs, RENAMED)

  return (
    <>
      <ViewTabs tabs={tabs} value={tab} onChange={setTab} trailing={<TablesColumnToggle />} />
      <div className="flex min-h-0 flex-1 flex-col">
        {detail.state === "loading" ? (
          <TableRowsSkeleton rows={12} />
        ) : detail.state === "failed" ? (
          <div className="p-4">
            <p role="alert" className="text-destructive text-sm">
              {detail.error}
            </p>
            <Button variant="outline" size="sm" className="mt-2" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : (
          <>
            {tab === "browse" && (
              <BrowseTab
                // A link to other rows of the same table is a fresh look at it.
                key={`${params.get("filter")}|${params.get("q")}`}
                table={table}
                detail={detail.data}
                onOpenSql={(text) => {
                  setSql(text)
                  setTab("sql")
                }}
              />
            )}
            {tab === "structure" && <TableStructureTab detail={detail.data} onChanged={reload} />}
            {tab === "sql" && <SqlTab initial={sql ?? `SELECT * FROM ${quoteIdent(table, engine)} LIMIT 100;`} />}
            {tab === "search" && <TableSearchTab detail={detail.data} onShow={(filters: RowFilter[]) => router.push(`${pathname}?filter=${encodeURIComponent(JSON.stringify(filters))}`)} />}
            {tab === "insert" && <InsertTab detail={detail.data} onInserted={() => setTab("browse")} />}
            {tab === "export" && <ExportTab detail={detail.data} />}
            {tab === "import" && <ImportTab table={table} />}
            {tab === "privileges" && <TablePrivilegesTab detail={detail.data} />}
            {tab === "operations" && <OperationsTab detail={detail.data} onChanged={reload} />}
            {tab === "triggers" && <ObjectsTab kind="triggers" table={table} />}
          </>
        )}
      </div>
    </>
  )
}
