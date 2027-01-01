"use client"

import * as React from "react"
import { useSearchParams } from "next/navigation"
import { ROW_PAGE_SIZES, SEARCH_MODES } from "@ucch/protocol/plain"
import type { Cell, TableDetail } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { BrowseFooter } from "@/components/database/browse-footer"
import { BrowseMenu } from "@/components/database/browse-menu"
import { BrowseToolbar } from "@/components/database/browse-toolbar"
import { errorText, useDb } from "@/components/database/db-context"
import { usePending } from "@/components/database/pending-store"
import { RowDetail } from "@/components/database/row-detail"
import { RowFormDialog } from "@/components/database/row-form-dialog"
import { SelectionToolbar } from "@/components/database/selection-toolbar"
import { SqlBar } from "@/components/database/sql-bar"
import { useTableRows } from "@/components/database/use-table-rows"
import { DataGrid } from "@/components/data-grid/data-grid"
import { defaultLayout, readStored, reconcile, writeStored, type GridLayout } from "@/components/data-grid/layout"
import { applyEdits, countPending, forgetPending, record, type Pending } from "@/components/data-grid/pending"
import { clearedAsk, type FilterPanel } from "@/components/data-grid/panels"
import { EVERYTHING, isFiltered, keepKnown, readViews, scopeOf, toggleSort, type GridAsk, type SavedView } from "@/components/data-grid/query"
import type { CellEdit, GridRow } from "@/components/data-grid/types"
import { TableRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { deleteRows, insertRow, RowConflict, updateRow } from "@/lib/database-api"
import { BatchConflictError, fetchTotals, lookupRows, saveRows } from "@/lib/database-tools-api"
import { cn } from "@/lib/utils"

/** The server takes this many edits in one transaction, and this many keys in one delete. */
const SAVE_MAX = 1000
const DELETE_MAX = 500
const PINNED_MAX = 20

/** An edit somebody else got in ahead of: what was meant, and the row as it is now (null when it is gone). */
interface Clash {
  rowId: string
  columns: string[]
  row: Cell[] | null
}

const keyFrom = (rowId: string) => JSON.parse(rowId) as Record<string, Cell>

/** Filters a link asked for: a search hit, or a record another row points to. */
function askFromUrl(params: URLSearchParams, detail: TableDetail, sorts: unknown): GridAsk {
  let filters: unknown = []
  try {
    filters = JSON.parse(params.get("filter") ?? "[]")
  } catch {
    /* a mangled link opens the table unfiltered */
  }
  const ask = { ...EVERYTHING, filters: Array.isArray(filters) ? filters : [], sorts: Array.isArray(sorts) ? sorts : [] } as GridAsk
  const q = params.get("q")
  const qMode = SEARCH_MODES.find((m) => m === params.get("match") && m !== "phrase")
  return keepKnown(q ? { ...ask, q, ...(qMode ? { qMode } : {}) } : ask, detail.columns)
}

/**
 * The rows of a table: the data grid, and everything around it that a
 * table's rows need -- filters, views, edits, conflicts, totals.
 *
 * One cell typed into is saved at once; anything that writes many is held,
 * marked, until Save, and then goes as one transaction. A row is named by
 * its primary key, so a table without one, or a view, is read-only here.
 */
export function BrowseTab({ table, detail, onOpenSql }: { table: string; detail: TableDetail; onOpenSql: (sql: string) => void }) {
  const { ref, db, change } = useDb()
  const params = useSearchParams()
  const scope = `${ref.connectionId}/${db}/${table}`
  const columns = detail.columns
  const stored = React.useMemo(() => (readStored(scope) ?? {}) as { layout?: unknown; sorts?: unknown; views?: unknown; pageSize?: unknown }, [scope])

  const [layoutState, setLayout] = React.useState<GridLayout>(() => reconcile(stored.layout, columns))
  const layout = React.useMemo(() => reconcile(layoutState, columns), [layoutState, columns])
  const [ask, setAsk] = React.useState<GridAsk>(() => askFromUrl(params, detail, stored.sorts))
  const [views, setViews] = React.useState<SavedView[]>(() => readViews(stored.views))
  const [view, setView] = React.useState<string | null>(null)
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState<number>(() => ROW_PAGE_SIZES.find((n) => n === stored.pageSize) ?? 100)
  const [version, setVersion] = React.useState(0)
  const reload = React.useCallback(() => setVersion((v) => v + 1), [])
  React.useEffect(() => writeStored(scope, { layout, sorts: ask.sorts, views, pageSize }), [scope, layout, ask.sorts, views, pageSize])

  const data = useTableRows({ ref, table, detail, ask, mode: layout.mode, groupBy: layout.groupBy, page, pageSize, version })
  const readOnly = detail.tableType === "view" || detail.primaryKey.length === 0
  const rows = React.useMemo(() => data.items.flatMap((i) => (i.kind === "row" ? [i.row] : [])), [data.items])

  const [{ pending, history }, setDraft] = usePending(scope)
  const [selected, setSelected] = React.useState<Set<string>>(new Set())
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set())
  const [pinned, setPinned] = React.useState<GridRow[]>([])
  const [clashes, setClashes] = React.useState<Clash[]>([])
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [inserting, setInserting] = React.useState<{ template?: Cell[] } | null>(null)
  const [editing, setEditing] = React.useState<GridRow | null>(null)
  const [deleting, setDeleting] = React.useState<string[] | null>(null)
  const [opened, setOpened] = React.useState<GridRow | null>(null)
  const [filterFor, setFilterFor] = React.useState<React.ComponentProps<typeof FilterPanel>["start"] | null>(null)
  const [full, setFull] = React.useState(false)
  const [notice, setNotice] = React.useState("")

  /** A new question starts at its first page, with nothing ticked from the last one. */
  const askFor = React.useCallback((next: GridAsk | ((ask: GridAsk) => GridAsk)) => {
    setAsk(next)
    setPage(1)
    setSelected(new Set())
  }, [])

  // Rows changed in another tab. Held while something here is unfinished --
  // a refetch would pull the row out from under it -- and taken afterwards.
  const busyHere = editing !== null || deleting !== null || inserting !== null || clashes.length > 0 || selected.size > 0 || pending.size > 0
  const [behind, setBehind] = React.useState(false)
  React.useEffect(() => {
    if (change && (change.table === table || change.table === "")) setBehind(true)
  }, [change, table])
  React.useEffect(() => {
    if (!behind || busyHere) return
    setBehind(false)
    reload()
  }, [behind, busyHere, reload])

  // Pinned rows are read by key: they may not be on the page shown.
  const pinnedIds = pinned.map((r) => r.id).join("\n")
  React.useEffect(() => {
    if (!pinnedIds || version === 0) return
    let cancelled = false
    const ids = pinnedIds.split("\n")
    lookupRows(ref, table, ids.map(keyFrom))
      .then((found) => !cancelled && setPinned(ids.flatMap((id, i) => (found[i] ? [{ id, cells: found[i] }] : []))))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [ref, table, version, pinnedIds])

  // --- totals ----------------------------------------------------------------------

  const wanted = Object.entries(layout.totals)
  const totalsKey = JSON.stringify([wanted, scopeOf(ask)])
  const [totals, setTotals] = React.useState<{ key: string; values: Map<string, Cell | undefined> } | null>(null)
  React.useEffect(() => {
    const [list, where] = JSON.parse(totalsKey) as [typeof wanted, ReturnType<typeof scopeOf>]
    if (list.length === 0) return setTotals(null)
    const controller = new AbortController()
    setTotals({ key: totalsKey, values: new Map(list.map(([name]) => [name, undefined])) })
    fetchTotals(ref, table, list.map(([column, fn]) => ({ column, fn })), where, controller.signal)
      .then((values) => setTotals({ key: totalsKey, values: new Map(list.map(([name], i) => [name, values[i] ?? null])) }))
      .catch((caught) => {
        if (!controller.signal.aborted) setError(errorText(caught, "Could not add up the columns."))
      })
    return () => controller.abort()
  }, [ref, table, totalsKey, version])

  // --- edits -------------------------------------------------------------------------

  const cellOf = React.useCallback(
    (rowId: string, column: string): Cell | undefined => {
      const row = rows.find((r) => r.id === rowId)
      const index = columns.findIndex((c) => c.name === column)
      return row && index !== -1 ? (row.cells[index] ?? null) : undefined
    },
    [rows, columns],
  )
  const setPending = (next: Pending) => setDraft((d) => ({ pending: next, history: record(d.history, { kind: "pending", before: d.pending, after: next }) }))

  function editRange(edits: CellEdit[], what: string) {
    if (readOnly) return
    const next = applyEdits(pending, edits, cellOf)
    setPending(next)
    setNotice(`${what} ${edits.length} cell${edits.length === 1 ? "" : "s"}. Save to write them to the database.`)
  }

  async function editCell(edit: CellEdit): Promise<boolean> {
    // A cell already waiting stays with the others: saving it alone would split the batch.
    if (pending.get(edit.rowId)?.has(edit.column)) {
      setPending(applyEdits(pending, [edit], cellOf))
      return true
    }
    const before = cellOf(edit.rowId, edit.column)
    if (before === undefined) return true
    const key = keyFrom(edit.rowId)
    setError(null)
    try {
      // With what the cell showed: if somebody changed it since, this is a conflict, not an overwrite.
      await updateRow(ref, table, key, { [edit.column]: edit.value }, { [edit.column]: before })
      setDraft((d) => ({ ...d, history: record(d.history, { kind: "saved", rowId: edit.rowId, key, column: edit.column, before, after: edit.value }) }))
      reload()
      return true
    } catch (caught) {
      if (caught instanceof RowConflict) {
        setPending(applyEdits(pending, [edit], cellOf))
        setClashes([{ rowId: edit.rowId, columns: [edit.column], row: caught.row }])
        return true
      }
      setError(errorText(caught))
      return false
    }
  }

  async function travel(back: boolean) {
    const from = back ? history.done : history.undone
    const last = from.at(-1)
    if (!last || saving) return
    const moved = back
      ? { done: history.done.slice(0, -1), undone: [...history.undone, last] }
      : { done: [...history.done, last], undone: history.undone.slice(0, -1) }
    if (last.kind === "pending") {
      setDraft(() => ({ pending: back ? last.before : last.after, history: moved }))
      return
    }
    const [now, then] = back ? [last.after, last.before] : [last.before, last.after]
    setSaving(true)
    setError(null)
    try {
      // Changing a key column renamed the row, so it is found by what the key is now.
      const key = last.column in last.key ? { ...last.key, [last.column]: now } : last.key
      await updateRow(ref, table, key, { [last.column]: then }, { [last.column]: now })
      setDraft((d) => ({ ...d, history: moved }))
      reload()
    } catch (caught) {
      setError(caught instanceof RowConflict ? `Cannot ${back ? "undo" : "redo"}: ${last.column} has been changed since.` : errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  async function save() {
    setSaving(true)
    setError(null)
    setClashes([])
    const entries = [...pending].slice(0, SAVE_MAX)
    try {
      await saveRows(
        ref,
        table,
        entries.map(([rowId, cells]) => ({
          key: keyFrom(rowId),
          values: Object.fromEntries([...cells].map(([name, c]) => [name, c.value])),
          original: Object.fromEntries([...cells].map(([name, c]) => [name, c.original])),
        })),
      )
      const saved = new Set(entries.map(([id]) => id))
      setDraft((d) => ({ pending: new Map([...d.pending].filter(([id]) => !saved.has(id))), history: forgetPending(d.history) }))
      setNotice(`Saved ${entries.length} row${entries.length === 1 ? "" : "s"}.`)
      reload()
    } catch (caught) {
      if (caught instanceof BatchConflictError) {
        setClashes(caught.conflicts.map((c) => ({ rowId: entries[c.index]![0], columns: [...entries[c.index]![1].keys()], row: c.row })))
      } else setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  /** Settles every conflict one way: their values stay, or mine are checked against theirs and kept waiting. */
  function settle(mine: boolean) {
    const next = new Map(pending)
    for (const clash of clashes) {
      const cells = new Map(next.get(clash.rowId) ?? [])
      for (const name of clash.columns) {
        const cell = cells.get(name)
        const theirs = clash.row?.[columns.findIndex((c) => c.name === name)] ?? null
        if (mine && cell && clash.row) cells.set(name, { value: cell.value, original: theirs })
        else cells.delete(name)
      }
      if (cells.size > 0) next.set(clash.rowId, cells)
      else next.delete(clash.rowId)
      if (clash.row) data.replaceRow(clash.rowId, clash.row)
    }
    setDraft((d) => ({ pending: next, history: forgetPending(d.history) }))
    setClashes([])
  }

  function togglePin(row: GridRow) {
    if (pinned.some((r) => r.id === row.id)) setPinned(pinned.filter((r) => r.id !== row.id))
    else if (pinned.length >= PINNED_MAX) setError(`Up to ${PINNED_MAX} rows can be pinned.`)
    else setPinned([...pinned, row])
  }
  const toggleExpanded = React.useCallback(
    (row: GridRow) =>
      setExpanded((all) => {
        const next = new Set(all)
        if (!next.delete(row.id)) next.add(row.id)
        return next
      }),
    [],
  )
  const unpin = React.useCallback((row: GridRow) => setPinned((all) => all.filter((r) => r.id !== row.id)), [])
  const actions = React.useMemo(
    () =>
      readOnly
        ? undefined
        : { onEdit: setEditing, onDuplicate: (row: GridRow) => setInserting({ template: row.cells }), onDelete: (row: GridRow) => setDeleting([row.id]) },
    [readOnly],
  )

  const items = React.useMemo(() => data.items.flatMap((item) => (item.kind === "row" && expanded.has(item.row.id) ? [item, { kind: "detail" as const, row: item.row }] : [item])), [data.items, expanded])
  const waiting = countPending(pending)
  const total = data.page?.total ?? 0

  return (
    <div className={cn("bg-background flex min-h-0 flex-1 flex-col", full && "fixed inset-0 z-40")}>
      <BrowseToolbar
        table={table}
        detail={detail}
        ask={ask}
        onAsk={askFor}
        layout={layout}
        onLayout={setLayout}
        views={views}
        onViews={setViews}
        view={view}
        onView={setView}
        total={data.page && !data.loading ? { total, exact: data.page.exact } : null}
        version={version}
        rows={rows}
        filterFor={filterFor}
        onFilterFor={setFilterFor}
        full={full}
        onFull={setFull}
        loading={data.loading}
        onRefresh={reload}
        onReset={() => {
          setLayout(defaultLayout(columns))
          setView(null)
          askFor(EVERYTHING)
        }}
        onInsert={detail.tableType === "table" ? () => setInserting({}) : undefined}
      />

      {layout.showSql && data.page && <SqlBar page={data.page} onEdit={onOpenSql} />}

      {clashes.length > 0 && (
        <div role="alert" className="bg-warning/10 flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
          <p className="min-w-0 flex-1">
            Someone else changed{" "}
            {clashes.length === 1 ? (
              <>
                <span className="font-medium">{clashes[0]!.columns.join(", ")}</span> in a row you edited{clashes[0]!.row ? "" : ", or deleted the row"}
              </>
            ) : (
              `${clashes.length} of the rows you edited`
            )}
            . Nothing was saved.
          </p>
          <Button variant="outline" size="xs" onClick={() => settle(false)}>
            Use theirs
          </Button>
          <Button variant="outline" size="xs" onClick={() => settle(true)}>
            Keep mine
          </Button>
        </div>
      )}
      {(error ?? data.error ?? (readOnly || null)) !== null && (
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs">
          {error || data.error ? (
            <>
              <p role="alert" className="text-destructive min-w-0 flex-1">
                {error ?? data.error}
              </p>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setError(null)
                  if (data.error) reload()
                }}
              >
                {data.error ? "Retry" : "Dismiss"}
              </Button>
            </>
          ) : (
            <p className="text-muted-foreground">{detail.tableType === "view" ? "A view: rows can be read but not edited." : "No primary key, so rows cannot be edited or deleted in place."}</p>
          )}
        </div>
      )}

      {data.page === null && !data.error ? (
        <TableRowsSkeleton rows={12} />
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <DataGrid
            key={`${layout.mode}/${layout.groupBy ?? ""}`}
            label={table}
            columns={columns}
            items={items}
            layout={layout}
            onLayout={setLayout}
            sorts={ask.sorts}
            onSort={(column, add) => askFor((a) => ({ ...a, sorts: toggleSort(a.sorts, column, add) }))}
            onSortTo={(column, dir) => askFor((a) => ({ ...a, sorts: [{ column, dir }] }))}
            onFilterColumn={setFilterFor}
            canAggregate
            onEditCell={readOnly ? undefined : editCell}
            onEditRange={readOnly ? undefined : editRange}
            onUndo={() => void travel(true)}
            onRedo={() => void travel(false)}
            pending={pending}
            selected={selected}
            onSelected={setSelected}
            pinnedRows={pinned}
            onUnpin={unpin}
            expanded={expanded}
            onExpand={toggleExpanded}
            renderDetail={(row) => <RowDetail detail={detail} cells={row.cells} />}
            actions={actions}
            onOpenRow={setOpened}
            onGroup={data.toggleGroup}
            onMore={(id) => data.readGroup(Number(id))}
            onEnd={data.canScroll ? data.loadMore : undefined}
            totals={totals?.values}
            dim={data.loading}
            menu={(target) => (
              <BrowseMenu
                target={target}
                readOnly={readOnly}
                pinned={pinned.some((r) => r.id === target.row.id)}
                onFilter={(filter) => askFor((a) => ({ ...a, filters: [...a.filters, filter].slice(-10) }))}
                onSetNull={() => editRange(target.cells.filter((c) => columns.find((x) => x.name === c.column)?.nullable).map((c) => ({ ...c, value: null })), "Cleared")}
                onEdit={() => setEditing(target.row)}
                onDuplicate={() => setInserting({ template: target.row.cells })}
                onPin={() => togglePin(target.row)}
                onExpand={() => toggleExpanded(target.row)}
                onDelete={() => setDeleting([target.row.id])}
              />
            )}
          />
          {items.length === 0 && !data.loading && !data.error && (
            <div className="pointer-events-none absolute inset-x-0 top-20 flex flex-col items-center gap-2 text-sm">
              <p className="text-muted-foreground">{isFiltered(ask) ? "No rows match." : "This table is empty."}</p>
              {isFiltered(ask) && (
                <Button variant="outline" size="sm" className="pointer-events-auto" onClick={() => askFor(clearedAsk)}>
                  Clear filters
                </Button>
              )}
            </div>
          )}
          {waiting === 0 && selected.size > 0 && (
            <SelectionToolbar
              table={table}
              detail={detail}
              rows={rows.filter((r) => selected.has(r.id))}
              readOnly={readOnly}
              onSet={(column, value) => editRange([...selected].map((rowId) => ({ rowId, column, value })), "Changed")}
              onDelete={() => setDeleting([...selected])}
              onClear={() => setSelected(new Set())}
            />
          )}
          {waiting > 0 && (
            <div role="status" className="bg-popover animate-in fade-in-0 slide-in-from-bottom-2 absolute bottom-4 left-1/2 z-30 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-2 rounded-lg p-1.5 pl-3 text-xs shadow-lg ring-1 ring-foreground/10 motion-reduce:animate-none">
              <span className="min-w-0">
                <span className="font-medium tabular-nums">{waiting}</span> unsaved cell{waiting === 1 ? "" : "s"} in {pending.size} row{pending.size === 1 ? "" : "s"}
                {!detail.transactional && <span className="text-warning block">This table’s engine cannot undo a batch that fails partway.</span>}
                {pending.size > SAVE_MAX && <span className="text-muted-foreground block">Saved {SAVE_MAX.toLocaleString()} rows at a time.</span>}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setPending(new Map())
                  setClashes([])
                }}
              >
                Discard
              </Button>
              <Button size="sm" disabled={saving || clashes.length > 0} onClick={() => void save()}>
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          )}
        </div>
      )}
      <span role="status" className="sr-only">
        {notice}
      </span>

      <BrowseFooter data={data} layout={layout} onLayout={setLayout} page={page} onPage={setPage} pageSize={pageSize} onPageSize={(n) => (setPageSize(n), setPage(1))} shown={rows.length} />

      <RowFormDialog
        open={inserting !== null}
        onOpenChange={(open) => !open && setInserting(null)}
        detail={detail}
        template={inserting?.template}
        title={inserting?.template ? `Copy a row in ${table}` : `Insert into ${table}`}
        submitLabel="Insert"
        onSubmit={async (values) => {
          await insertRow(ref, table, values)
          reload()
        }}
      />
      {editing && (
        <RowFormDialog
          open
          onOpenChange={(open) => !open && setEditing(null)}
          detail={detail}
          row={editing.cells}
          title="Edit row"
          submitLabel="Save"
          onSubmit={async (values) => {
            const original = Object.fromEntries(Object.keys(values).map((name) => [name, editing.cells[columns.findIndex((c) => c.name === name)] ?? null]))
            await updateRow(ref, table, keyFrom(editing.id), values, original)
            reload()
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={deleting && deleting.length > 1 ? `Delete ${deleting.length.toLocaleString()} rows?` : "Delete this row?"}
        description="Deleted rows cannot be brought back."
        confirmLabel="Delete"
        onConfirm={async () => {
          const ids = deleting ?? []
          for (let i = 0; i < ids.length; i += DELETE_MAX) await deleteRows(ref, table, ids.slice(i, i + DELETE_MAX).map(keyFrom))
          const gone = new Set(ids)
          setSelected((all) => new Set([...all].filter((id) => !gone.has(id))))
          setPinned((all) => all.filter((r) => !gone.has(r.id)))
          setDraft((d) => ({ pending: new Map([...d.pending].filter(([id]) => !gone.has(id))), history: forgetPending(d.history) }))
          reload()
        }}
      />
      <Sheet open={opened !== null} onOpenChange={(open) => !open && setOpened(null)}>
        <SheetContent side="bottom" className="max-h-[85svh] overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Row</SheetTitle>
          </SheetHeader>
          {opened && (
            <div className="flex flex-col gap-4 px-4 pb-6">
              <RowDetail detail={detail} cells={opened.cells} single />
              {!readOnly && (
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => (setEditing(opened), setOpened(null))}>
                    Edit
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => (setInserting({ template: opened.cells }), setOpened(null))}>
                    Copy
                  </Button>
                  <Button size="sm" variant="destructive" className="ml-auto" onClick={() => (setDeleting([opened.id]), setOpened(null))}>
                    Delete
                  </Button>
                </div>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
