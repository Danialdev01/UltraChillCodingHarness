"use client"

import * as React from "react"
import { ArrowDownUpIcon, FilterIcon, Maximize2Icon, Minimize2Icon, MoreHorizontalIcon, PlusIcon, RefreshCwIcon, SearchIcon, Settings2Icon, XIcon } from "lucide-react"
import type { ExportFormat, TableDetail } from "@ucch/protocol"

import { useDb } from "@/components/database/db-context"
import { defaultLayout, GRID_STYLES, type GridLayout } from "@/components/data-grid/layout"
import { ColumnsPanel, FilterPanel, SaveViewPanel, SortPanel } from "@/components/data-grid/panels"
import { EVERYTHING, filterText, isFiltered, keepKnown, scopeOf, type GridAsk, type SavedView } from "@/components/data-grid/query"
import type { GridRow } from "@/components/data-grid/types"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { exportUrl } from "@/lib/database-api"
import { fetchCount } from "@/lib/database-tools-api"
import { printTables } from "@/lib/table-file"
import { compactNumber } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

const SEARCH_DELAY = 300

/** The grid's toolbar: search, saved views, filter, sort, columns, and the rest under ⋯. */
export function BrowseToolbar({
  table,
  detail,
  ask,
  onAsk,
  layout,
  onLayout,
  views,
  onViews,
  view,
  onView,
  total,
  version,
  rows,
  filterFor,
  onFilterFor,
  full,
  onFull,
  loading,
  onRefresh,
  onReset,
  onInsert,
}: {
  table: string
  detail: TableDetail
  ask: GridAsk
  onAsk: (next: GridAsk | ((ask: GridAsk) => GridAsk)) => void
  layout: GridLayout
  onLayout: (next: GridLayout) => void
  views: SavedView[]
  onViews: (next: SavedView[]) => void
  view: string | null
  onView: (id: string | null) => void
  total: { total: number; exact: boolean } | null
  version: number
  rows: GridRow[]
  filterFor: string | undefined | null
  onFilterFor: (column: string | null) => void
  full: boolean
  onFull: (full: boolean) => void
  loading: boolean
  onRefresh: () => void
  onReset: () => void
  onInsert?: () => void
}) {
  const { ref } = useDb()
  const [panel, setPanel] = React.useState<"filter" | "sort" | "columns" | "save" | null>(null)
  const open = filterFor ? "filter" : panel
  const close = () => {
    setPanel(null)
    onFilterFor(null)
  }
  const toggle = (name: NonNullable<typeof panel>) => (on: boolean) => (on ? setPanel(name) : close())
  const filters = ask.filters.length + (ask.where ? 1 : 0)
  const kindOf = (name: string) => detail.columns.find((c) => c.name === name)?.kind ?? "text"

  const download = (format: ExportFormat) =>
    exportUrl(ref, { format, tables: [table], scope: { ...scopeOf(ask), sorts: ask.sorts }, columns: layout.order.filter((n) => !layout.hidden.includes(n)) })

  return (
    <div className="flex shrink-0 flex-col border-b">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <SearchBox value={ask.q ?? ""} onChange={(q) => onAsk((a) => ({ ...a, q: q || undefined, qMode: undefined }))} label={table} />
        <ViewTabs
          detail={detail}
          table={table}
          ask={ask}
          views={views}
          view={view}
          total={total}
          version={version}
          onPick={(next) => {
            onView(next?.id ?? null)
            onAsk(next ? keepKnown(next.ask, detail.columns) : { ...EVERYTHING, sorts: ask.sorts })
          }}
          onRemove={(id) => {
            onViews(views.filter((v) => v.id !== id))
            if (view === id) onView(null)
          }}
        />
        <div className="ml-auto flex items-center gap-1.5">
          <Popover open={open === "filter"} onOpenChange={toggle("filter")}>
            <PopoverTrigger render={<Button variant={filters > 0 ? "secondary" : "outline"} size="sm" />}>
              <FilterIcon />
              Filter
              {filters > 0 && <Count n={filters} />}
            </PopoverTrigger>
            <PopoverContent align="end">
              <FilterPanel
                key={filterFor ?? ""}
                columns={detail.columns}
                ask={ask}
                start={filterFor ?? undefined}
                onApply={(next) => {
                  onAsk((a) => ({ ...a, ...next }))
                  close()
                }}
              />
            </PopoverContent>
          </Popover>
          <Popover open={open === "sort"} onOpenChange={toggle("sort")}>
            <PopoverTrigger render={<Button variant={ask.sorts.length > 0 ? "secondary" : "outline"} size="sm" />}>
              <ArrowDownUpIcon />
              Sort
              {ask.sorts.length > 0 && <Count n={ask.sorts.length} />}
            </PopoverTrigger>
            <PopoverContent align="end">
              <SortPanel
                columns={detail.columns}
                sorts={ask.sorts}
                onApply={(sorts) => {
                  onAsk((a) => ({ ...a, sorts }))
                  close()
                }}
              />
            </PopoverContent>
          </Popover>
          <Popover open={open === "columns"} onOpenChange={toggle("columns")}>
            <PopoverTrigger render={<Button variant={layout.hidden.length > 0 ? "secondary" : "outline"} size="sm" />}>
              <Settings2Icon />
              Columns
              {layout.hidden.length > 0 && <Count n={layout.order.length - layout.hidden.length} />}
            </PopoverTrigger>
            <PopoverContent align="end">
              <ColumnsPanel
                columns={detail.columns}
                layout={layout}
                onLayout={onLayout}
                onReset={() => {
                  const { order, hidden, left, right, widths } = defaultLayout(detail.columns)
                  onLayout({ ...layout, order, hidden, left, right, widths })
                }}
              />
            </PopoverContent>
          </Popover>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" size="icon-sm" title="Table options" />}>
              <MoreHorizontalIcon />
              <span className="sr-only">Table options</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Export {isFiltered(ask) ? "matching rows" : "rows"}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {(["csv", "json", "sql"] as const).map((format) => (
                    <DropdownMenuItem key={format} nativeButton={false} render={<a href={download(format)} download />}>
                      {format.toUpperCase()}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuItem onClick={() => printTables(table, [{ title: "", columns: detail.columns.map((c) => c.name), rows: rows.map((r) => r.cells) }])}>Print rows shown</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Style</DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup value={layout.style} onValueChange={(style: GridLayout["style"]) => onLayout({ ...layout, style })}>
                    {GRID_STYLES.map((style) => (
                      <DropdownMenuRadioItem key={style} value={style} className="capitalize">
                        {style}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Group by</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
                  <DropdownMenuRadioGroup value={layout.groupBy ?? ""} onValueChange={(name: string) => onLayout({ ...layout, groupBy: name || null })}>
                    <DropdownMenuRadioItem value="">Nothing</DropdownMenuRadioItem>
                    {detail.columns
                      .filter((c) => c.kind !== "bytes")
                      .map((c) => (
                        <DropdownMenuRadioItem key={c.name} value={c.name}>
                          {c.name}
                        </DropdownMenuRadioItem>
                      ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuCheckboxItem checked={layout.showSql} onCheckedChange={(showSql) => onLayout({ ...layout, showSql })}>
                Show the SQL
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onReset}>Reset table</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="ghost" size="icon-sm" onClick={() => onFull(!full)} title={full ? "Back to the page" : "Full size"}>
            {full ? <Minimize2Icon /> : <Maximize2Icon />}
            <span className="sr-only">{full ? "Back to the page" : "Full size"}</span>
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={onRefresh} title="Refresh">
            <RefreshCwIcon className={cn(loading && "animate-spin motion-reduce:animate-none")} />
            <span className="sr-only">Refresh</span>
          </Button>
          {onInsert && (
            <Button size="sm" onClick={onInsert}>
              <PlusIcon />
              Insert
            </Button>
          )}
        </div>
      </div>
      {filters > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2 text-xs">
          {ask.filters.map((filter, i) => (
            <Chip key={`${filter.column}-${filter.op}-${i}`} text={filterText(filter, kindOf(filter.column))} onRemove={() => onAsk((a) => ({ ...a, filters: a.filters.filter((_, n) => n !== i) }))} />
          ))}
          {ask.where && <Chip mono text={ask.where} onRemove={() => onAsk((a) => ({ ...a, where: undefined }))} />}
          <Popover open={open === "save"} onOpenChange={toggle("save")}>
            <PopoverTrigger render={<Button variant="ghost" size="xs" />}>Save as view</PopoverTrigger>
            <PopoverContent>
              <SaveViewPanel
                onSave={(name) => {
                  const made = { id: `${Date.now()}`, name, ask }
                  onViews([...views, made].slice(-20))
                  onView(made.id)
                  close()
                }}
              />
            </PopoverContent>
          </Popover>
        </div>
      )}
    </div>
  )
}

const Count = ({ n }: { n: number }) => <span className="bg-background/70 rounded px-1 text-[10px] tabular-nums">{n}</span>

function Chip({ text, mono, onRemove }: { text: string; mono?: boolean; onRemove: () => void }) {
  return (
    <span className="bg-muted flex max-w-72 items-center gap-1 rounded-md py-0.5 pr-0.5 pl-2">
      <span className={cn("truncate", mono && "font-mono text-[11px]")} title={text}>
        {text}
      </span>
      <button type="button" onClick={onRemove} className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded p-0.5 outline-none focus-visible:ring-2">
        <XIcon className="size-3" />
        <span className="sr-only">Remove filter {text}</span>
      </button>
    </span>
  )
}

/** Searches as it is typed, once typing pauses. */
function SearchBox({ value, onChange, label }: { value: string; onChange: (q: string) => void; label: string }) {
  const [text, setText] = React.useState(value)
  const sent = React.useRef(value)
  const latest = React.useRef(onChange)
  latest.current = onChange
  // Cleared, or set by a view, from outside.
  React.useEffect(() => {
    if (value === sent.current) return
    sent.current = value
    setText(value)
  }, [value])
  React.useEffect(() => {
    const next = text.trim()
    if (next === sent.current) return
    const timer = setTimeout(() => {
      sent.current = next
      latest.current(next)
    }, SEARCH_DELAY)
    return () => clearTimeout(timer)
  }, [text])
  return (
    <label className="bg-background text-muted-foreground border-input focus-within:border-ring focus-within:ring-ring flex h-7 w-52 items-center gap-1.5 rounded-lg border px-2 text-xs focus-within:ring-2">
      <SearchIcon className="size-3.5 shrink-0" />
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Search rows" aria-label={`Search ${label}`} maxLength={200} spellCheck={false} className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent outline-none" />
      {text && (
        <button type="button" onClick={() => setText("")} className="hover:text-foreground">
          <XIcon className="size-3.5" />
          <span className="sr-only">Clear search</span>
        </button>
      )}
    </label>
  )
}

/** All rows, then each saved view, with how many rows it holds now. */
function ViewTabs({
  detail,
  table,
  ask,
  views,
  view,
  total,
  version,
  onPick,
  onRemove,
}: {
  detail: TableDetail
  table: string
  ask: GridAsk
  views: SavedView[]
  view: string | null
  total: { total: number; exact: boolean } | null
  version: number
  onPick: (view: SavedView | null) => void
  onRemove: (id: string) => void
}) {
  const { ref } = useDb()
  const [counts, setCounts] = React.useState<Record<string, number>>({})
  React.useEffect(() => {
    let cancelled = false
    // One after another: each is a count on somebody's server.
    void (async () => {
      for (const v of views) {
        if (cancelled) return
        const found = await fetchCount(ref, table, scopeOf(keepKnown(v.ask, detail.columns))).catch(() => null)
        if (found && !cancelled) setCounts((all) => ({ ...all, [v.id]: found.total }))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [ref, table, views, version, detail.columns])

  if (views.length === 0) return null
  const all = view === null && !isFiltered(ask)
  const tab = "focus-visible:ring-ring flex h-6 items-center gap-1.5 rounded-md px-2 text-xs whitespace-nowrap outline-none focus-visible:ring-2"
  return (
    <div role="group" aria-label="Views" className="bg-muted/60 no-scrollbar flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border p-0.5">
      <button type="button" aria-pressed={all} onClick={() => onPick(null)} className={cn(tab, all ? "bg-background shadow-xs" : "text-muted-foreground hover:text-foreground")}>
        All rows
        {all && total && <span className="bg-muted rounded px-1 text-[10px] tabular-nums">{compactNumber(total.total)}</span>}
      </button>
      {views.map((v) => (
        <span key={v.id} className={cn("group/view flex items-center rounded-md", view === v.id ? "bg-background shadow-xs" : "text-muted-foreground hover:text-foreground")}>
          <button type="button" aria-pressed={view === v.id} onClick={() => onPick(v)} className={tab}>
            {v.name}
            {counts[v.id] !== undefined && <span className="bg-muted rounded px-1 text-[10px] tabular-nums">{compactNumber(counts[v.id]!)}</span>}
          </button>
          {view === v.id && (
            <button type="button" onClick={() => onRemove(v.id)} className="text-muted-foreground hover:text-foreground mr-1 rounded p-0.5" title="Remove view">
              <XIcon className="size-3" />
              <span className="sr-only">Remove view {v.name}</span>
            </button>
          )}
        </span>
      ))}
    </div>
  )
}
