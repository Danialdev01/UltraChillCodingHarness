"use client"

import * as React from "react"
import { BookOpenIcon, EraserIcon, EyeIcon, ListTreeIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, PrinterIcon, StarIcon, TableIcon, Trash2Icon } from "lucide-react"
import type { MaintenanceAction, TableDetail, TableSummary } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { CreateTableDialog } from "@/components/database/create-table-dialog"
import { useDb } from "@/components/database/db-context"
import { ActionNote, FilterBox, Outcome, TabPage, useAction } from "@/components/database/parts"
import { RenameTableDialog } from "@/components/database/rename-table-dialog"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { dropTable, exportUrl, fetchTable, truncateTable } from "@/lib/database-api"
import { maintainTable } from "@/lib/database-tools-api"
import { databaseHref } from "@/lib/sections"
import { compactNumber, formatBytes } from "@/lib/stats-format"
import { printTables } from "@/lib/table-file"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { TransitionLink } from "@/lib/view-transitions"
import { cn } from "@/lib/utils"

const sum = (tables: TableSummary[], of: (t: TableSummary) => number | null) => tables.reduce((n, t) => n + (of(t) ?? 0), 0)

/** Tables starred in this browser; they are listed first. */
function useFavourites(scope: string): [ReadonlySet<string>, (name: string) => void] {
  const key = `ucch:db-favourites:${scope}`
  const [names, setNames] = React.useState<ReadonlySet<string>>(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
      return new Set(Array.isArray(stored) ? stored.filter((n): n is string => typeof n === "string") : [])
    } catch {
      return new Set()
    }
  })
  const toggle = (name: string) => {
    const next = new Set(names)
    if (!next.delete(name)) next.add(name)
    setNames(next)
    try {
      localStorage.setItem(key, JSON.stringify([...next]))
    } catch {
      /* private mode: starred until the page closes */
    }
  }
  return [names, toggle]
}

/**
 * The database's tables as a table: what phpMyAdmin's Structure tab shows
 * for a database. The same list the column at the right draws, with room
 * here for what each weighs, for the actions a row offers, and for doing
 * one thing to many of them.
 */
export function StructureTab() {
  const ws = useWorkspaceHash()
  const { ref, connection, db, engine, tables, reloadTables } = useDb()
  const [filter, setFilter] = React.useState("")
  const [ticked, setTicked] = React.useState<ReadonlySet<string>>(new Set())
  const [starred, star] = useFavourites(`${connection.id}/${db}`)
  const [creating, setCreating] = React.useState(false)
  const [renaming, setRenaming] = React.useState<string | null>(null)
  const [asking, setAsking] = React.useState<{ what: "drop" | "empty"; names: string[] } | null>(null)
  const action = useAction()
  const mysql = engine === "mysql"

  const all = tables.state === "loaded" ? tables.data : null
  const needle = filter.trim().toLowerCase()
  const shown = (all ?? [])
    .filter((t) => t.name.toLowerCase().includes(needle))
    .sort((a, b) => Number(starred.has(b.name)) - Number(starred.has(a.name)))
  const chosen = shown.filter((t) => ticked.has(t.name))
  const realChosen = chosen.filter((t) => t.tableType === "table").map((t) => t.name)
  const tick = (names: string[], on: boolean) =>
    setTicked((before) => {
      const next = new Set(before)
      for (const name of names) if (on) next.add(name)
      else next.delete(name)
      return next
    })

  /** One table after another, so the first refusal stops it and says where it got to. */
  async function each(names: string[], work: (name: string) => Promise<unknown>) {
    for (const [i, name] of names.entries()) {
      try {
        await work(name)
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : "failed"}${i > 0 ? ` (${i} done before it)` : ""}`)
      } finally {
        if (i === names.length - 1) await reloadTables()
      }
    }
    await reloadTables()
  }
  const maintain = (what: MaintenanceAction, done: string) =>
    void action.run(async () => {
      await each(realChosen, (name) => maintainTable(ref, name, what))
      return `${done} ${realChosen.length} table${realChosen.length === 1 ? "" : "s"}.`
    })

  const dictionary = () =>
    void action.run(async () => {
      const details: TableDetail[] = []
      for (const table of chosen.length > 0 ? chosen : shown) details.push(await fetchTable(ref, table.name))
      printTables(
        `${db}: data dictionary`,
        details.map((d) => ({
          title: d.name,
          note: d.indexes.length > 0 ? `Indexes: ${d.indexes.map((i) => `${i.name} (${i.columns.join(", ")})`).join("; ")}` : undefined,
          columns: ["Column", "Type", "Null", "Default", "Links to", "Comment"],
          rows: d.columns.map((c) => {
            const fk = d.foreignKeys.find((k) => k.columns.includes(c.name))
            return [`${c.name}${c.primary ? " (primary)" : ""}`, c.type, c.nullable ? "Yes" : "No", c.default ?? "", fk ? `${fk.refTable}.${fk.refColumns[fk.columns.indexOf(c.name)]}` : "", c.comment ?? ""]
          }),
        })),
      )
    })
  const print = () =>
    printTables(db, [
      {
        title: "",
        columns: ["Table", "Rows", "Type", "Collation", "Size", "Comment"],
        rows: shown.map((t) => [t.name, t.rowEstimate === null ? "" : `~${t.rowEstimate.toLocaleString()}`, t.engine ?? t.tableType, t.collation ?? "", t.sizeBytes === null ? "" : formatBytes(t.sizeBytes), t.comment ?? ""]),
      },
    ])

  const dash = <span className="text-muted-foreground">—</span>
  return (
    <TabPage
      title="Tables"
      note={all && `${all.length} · ~${compactNumber(sum(all, (t) => t.rowEstimate))} rows · ${formatBytes(sum(all, (t) => t.sizeBytes))}`}
      onRefresh={() => void reloadTables()}
      actions={
        <>
          <FilterBox value={filter} onChange={setFilter} label="Filter tables" />
          <Button size="sm" variant="outline" onClick={dictionary} disabled={!all?.length || action.pending}>
            <BookOpenIcon />
            Data dictionary
          </Button>
          <Button size="icon-sm" variant="outline" onClick={print} disabled={!all?.length} title="Print this list">
            <PrinterIcon />
            <span className="sr-only">Print this list</span>
          </Button>
          <Button size="sm" onClick={() => setCreating(true)}>
            <PlusIcon />
            New table
          </Button>
        </>
      }
    >
      <ActionNote of={action} />
      <Outcome of={{ data: all, error: tables.state === "failed" ? tables.error : null, busy: tables.state === "loading", reload: reloadTables }}>
        {(list) =>
          list.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border p-6 text-center text-sm">This database has no tables yet.</p>
          ) : shown.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border p-6 text-center text-sm">No table matches.</p>
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8">
                      <input
                        type="checkbox"
                        aria-label="Select every table"
                        className="accent-ucch-active size-3.5 align-middle"
                        checked={chosen.length === shown.length}
                        ref={(el) => {
                          if (el) el.indeterminate = chosen.length > 0 && chosen.length < shown.length
                        }}
                        onChange={(e) => tick(shown.map((t) => t.name), e.target.checked)}
                      />
                    </TableHead>
                    <TableHead>Table</TableHead>
                    <TableHead className="w-36">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                    <TableHead className="text-right">Rows</TableHead>
                    {mysql && <TableHead>Type</TableHead>}
                    {mysql && <TableHead>Collation</TableHead>}
                    <TableHead className="text-right">Size</TableHead>
                    {mysql && <TableHead className="text-right">Overhead</TableHead>}
                    <TableHead>Comment</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.map((table) => {
                    const href = databaseHref(ws, connection.id, db, table.name)
                    const isView = table.tableType === "view"
                    const Icon = isView ? EyeIcon : TableIcon
                    return (
                      <TableRow key={table.name} data-state={ticked.has(table.name) ? "selected" : undefined}>
                        <TableCell>
                          <input type="checkbox" aria-label={`Select ${table.name}`} className="accent-ucch-active size-3.5 align-middle" checked={ticked.has(table.name)} onChange={(e) => tick([table.name], e.target.checked)} />
                        </TableCell>
                        <TableCell className="font-medium">
                          <span className="flex items-center gap-2">
                            <button
                              type="button"
                              aria-pressed={starred.has(table.name)}
                              onClick={() => star(table.name)}
                              title={starred.has(table.name) ? "Remove from favourites" : "Add to favourites"}
                              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded outline-none focus-visible:ring-2"
                            >
                              <StarIcon className={cn("size-3.5", starred.has(table.name) && "fill-warning text-warning")} />
                              <span className="sr-only">Favourite {table.name}</span>
                            </button>
                            <TransitionLink href={href} className="flex items-center gap-2 hover:underline">
                              <Icon className="text-muted-foreground size-3.5" />
                              {table.name}
                              {isView && <span className="text-muted-foreground text-xs font-normal">view</span>}
                            </TransitionLink>
                          </span>
                        </TableCell>
                        <TableCell className="py-1">
                          <span className="flex items-center">
                            {(
                              [
                                ["browse", "Browse", TableIcon],
                                ["structure", "Structure", ListTreeIcon],
                                ...(isView ? [] : [["insert", "Insert", PlusIcon] as const]),
                              ] as const
                            ).map(([tab, label, TabIcon]) => (
                              <Button key={tab} variant="ghost" size="icon-xs" title={label} nativeButton={false} render={<TransitionLink href={`${href}?tab=${tab}`} />}>
                                <TabIcon />
                                <span className="sr-only">
                                  {label} {table.name}
                                </span>
                              </Button>
                            ))}
                            <DropdownMenu>
                              <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" />}>
                                <MoreHorizontalIcon />
                                <span className="sr-only">More for {table.name}</span>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent className="w-44" align="end">
                                <DropdownMenuItem render={<TransitionLink href={`${href}?tab=search`} />}>Search</DropdownMenuItem>
                                <DropdownMenuItem render={<TransitionLink href={`${href}?tab=operations`} />}>Operations</DropdownMenuItem>
                                <DropdownMenuSeparator />
                                {!isView && (
                                  <>
                                    <DropdownMenuItem onClick={() => setRenaming(table.name)}>
                                      <PencilIcon className="text-muted-foreground" />
                                      Rename…
                                    </DropdownMenuItem>
                                    <DropdownMenuItem onClick={() => setAsking({ what: "empty", names: [table.name] })}>
                                      <EraserIcon className="text-muted-foreground" />
                                      Empty…
                                    </DropdownMenuItem>
                                  </>
                                )}
                                <DropdownMenuItem variant="destructive" onClick={() => setAsking({ what: "drop", names: [table.name] })}>
                                  <Trash2Icon />
                                  Drop…
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </span>
                        </TableCell>
                        <TableCell className="text-right whitespace-nowrap tabular-nums">{table.rowEstimate === null ? dash : `~${compactNumber(table.rowEstimate)}`}</TableCell>
                        {mysql && <TableCell className="text-xs">{table.engine ?? dash}</TableCell>}
                        {mysql && <TableCell className="text-muted-foreground text-xs">{table.collation ?? dash}</TableCell>}
                        <TableCell className="text-right whitespace-nowrap tabular-nums">{table.sizeBytes === null ? dash : formatBytes(table.sizeBytes)}</TableCell>
                        {mysql && <TableCell className="text-right whitespace-nowrap tabular-nums">{table.overheadBytes ? formatBytes(table.overheadBytes) : dash}</TableCell>}
                        <TableCell className="text-muted-foreground max-w-64 truncate">{table.comment}</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
                <TableFooter>
                  <TableRow>
                    <TableCell />
                    <TableCell colSpan={2}>
                      {shown.length} {shown.length === 1 ? "table" : "tables"}
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap tabular-nums">~{compactNumber(sum(shown, (t) => t.rowEstimate))}</TableCell>
                    {mysql && <TableCell colSpan={2} />}
                    <TableCell className="text-right whitespace-nowrap tabular-nums">{formatBytes(sum(shown, (t) => t.sizeBytes))}</TableCell>
                    {mysql && <TableCell className="text-right whitespace-nowrap tabular-nums">{formatBytes(sum(shown, (t) => t.overheadBytes))}</TableCell>}
                    <TableCell />
                  </TableRow>
                </TableFooter>
              </Table>
            </div>
          )
        }
      </Outcome>

      {chosen.length > 0 && (
        <div role="toolbar" aria-label="With selected" className="bg-popover sticky bottom-4 z-10 flex max-w-full items-center gap-1 self-center overflow-x-auto rounded-lg p-1.5 text-xs shadow-lg ring-1 ring-foreground/10">
          <span className="px-2 whitespace-nowrap">
            <span className="font-medium tabular-nums">{chosen.length}</span> selected
          </span>
          <Button size="sm" variant="ghost" nativeButton={false} render={<a href={exportUrl(ref, { format: "sql", tables: chosen.map((t) => t.name) })} download />}>
            Export
          </Button>
          <Button size="sm" variant="ghost" disabled={action.pending || realChosen.length === 0} onClick={() => maintain("analyze", "Analyzed")}>
            Analyze
          </Button>
          <Button size="sm" variant="ghost" disabled={action.pending || realChosen.length === 0} onClick={() => maintain(mysql ? "optimize" : "vacuum", mysql ? "Optimized" : "Vacuumed")}>
            {mysql ? "Optimize" : "Vacuum"}
          </Button>
          <Button size="sm" variant="ghost" disabled={realChosen.length === 0} onClick={() => setAsking({ what: "empty", names: realChosen })}>
            Empty…
          </Button>
          <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setAsking({ what: "drop", names: chosen.map((t) => t.name) })}>
            Drop…
          </Button>
        </div>
      )}

      <CreateTableDialog open={creating} onOpenChange={setCreating} />
      {renaming && <RenameTableDialog table={renaming} open onOpenChange={(open) => !open && setRenaming(null)} />}
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={`${asking?.what === "empty" ? "Empty" : "Drop"} ${asking?.names.length === 1 ? asking.names[0] : `${asking?.names.length ?? 0} tables`}?`}
        description={asking?.what === "empty" ? "Every row is deleted; the tables and their columns stay." : `Gone for good, with every row: ${asking?.names.slice(0, 10).join(", ") ?? ""}${(asking?.names.length ?? 0) > 10 ? " and more" : ""}.`}
        confirmLabel={asking?.what === "empty" ? "Empty" : "Drop"}
        typeToConfirm={asking?.what === "drop" ? (asking.names.length === 1 ? asking.names[0] : db) : undefined}
        onConfirm={async () => {
          if (!asking) return
          await each(asking.names, (name) => (asking.what === "drop" ? dropTable(ref, name) : truncateTable(ref, name)))
          tick(asking.names, false)
        }}
      />
    </TabPage>
  )
}
