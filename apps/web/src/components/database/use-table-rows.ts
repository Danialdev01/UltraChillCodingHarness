"use client"

import * as React from "react"
import type { Cell, ColumnInfo, GridQuery, RowPage, TableDetail } from "@ucch/protocol"

import { errorText } from "@/components/database/db-context"
import { groupFilter, scopeOf, type GridAsk } from "@/components/data-grid/query"
import type { GridItem, GridRow } from "@/components/data-grid/types"
import type { DbRef } from "@/lib/database-api"
import { fetchGroups, fetchRows } from "@/lib/database-tools-api"
import { rowId } from "@/lib/db-cells"

const SCROLL_PAGE = 200
/** Past this an endless scroll holds more than a person reads and a phone keeps; a filter finds faster. */
const SCROLL_MAX = 20_000
const GROUP_PAGE = 50

interface Group {
  value: Cell
  count: number
  open: boolean
  rows: GridRow[]
  busy: boolean
}

interface State {
  page: RowPage | null
  rows: GridRow[]
  groups: Group[] | null
  groupsCut: boolean
  loading: boolean
  /** More is being added to rows already shown. */
  adding: boolean
  error: string | null
}

const START: State = { page: null, rows: [], groups: null, groupsCut: false, loading: true, adding: false, error: null }
const aborted = (error: unknown) => error instanceof DOMException && error.name === "AbortError"

const gridRows = (rows: Cell[][], columns: ColumnInfo[], key: string[], from = 0): GridRow[] => rows.map((cells, i) => ({ id: rowId(cells, columns, key, from + i), cells }))

/**
 * The rows the Browse grid shows, however it is set to show them: one page,
 * pages joined end to end as they are scrolled to, or groups opened one at
 * a time. A reply to a question no longer being asked is dropped.
 */
export function useTableRows({
  ref,
  table,
  detail,
  ask,
  mode,
  groupBy,
  page,
  pageSize,
  version,
}: {
  ref: DbRef
  table: string
  detail: TableDetail
  ask: GridAsk
  mode: "pages" | "scroll"
  groupBy: string | null
  page: number
  pageSize: number
  version: number
}) {
  const [state, setState] = React.useState<State>(START)
  const columns = detail.columns
  const current = React.useRef<AbortController | null>(null)
  const shape = `${groupBy ?? ""}/${mode}`
  const shown = React.useRef(shape)
  const scrolled = React.useRef(0)

  React.useEffect(() => {
    const controller = new AbortController()
    current.current = controller
    const fresh = shown.current !== shape
    shown.current = shape
    setState((s) => (fresh ? { ...START, page: s.page } : { ...s, loading: true, adding: false, error: null }))
    const failed = (error: unknown) => {
      if (!aborted(error) && !controller.signal.aborted) setState((s) => ({ ...s, loading: false, adding: false, error: errorText(error, "Could not read the rows.") }))
    }

    if (groupBy) {
      // One row is read beside the groups: it brings the total and the SQL.
      Promise.all([fetchGroups(ref, table, groupBy, scopeOf(ask), controller.signal), fetchRows(ref, table, { ...ask, pageSize: 1 }, controller.signal)])
        .then(([found, first]) => {
          if (controller.signal.aborted) return
          // Groups open before a refresh are read again when reopened, rather than shown stale.
          setState({ ...START, page: first, groups: found.groups.map((g) => ({ ...g, open: false, rows: [], busy: false })), groupsCut: found.truncated, loading: false })
        })
        .catch(failed)
    } else {
      const query: Partial<GridQuery> = mode === "scroll" ? { ...ask, page: 1, pageSize: SCROLL_PAGE } : { ...ask, page, pageSize }
      fetchRows(ref, table, query, controller.signal)
        .then((next) => {
          if (controller.signal.aborted) return
          scrolled.current = 1
          setState({ ...START, page: next, rows: gridRows(next.rows, next.columns, next.primaryKey, (next.page - 1) * next.pageSize), loading: false })
        })
        .catch(failed)
    }
    return () => controller.abort()
  }, [ref, table, ask, mode, groupBy, page, pageSize, version, shape])

  const more = React.useRef(false)
  const canScroll = mode === "scroll" && !groupBy && !state.loading && state.page !== null && !state.error && state.rows.length < Math.min(state.page.total, SCROLL_MAX)
  const loadMore = React.useCallback(() => {
    const controller = current.current
    if (!canScroll || more.current || !controller) return
    more.current = true
    setState((s) => ({ ...s, adding: true }))
    const next = scrolled.current + 1
    fetchRows(ref, table, { ...ask, page: next, pageSize: SCROLL_PAGE }, controller.signal)
      .then((got) => {
        if (controller.signal.aborted) return
        scrolled.current = next
        setState((s) => {
          // A row inserted above pushes one already shown onto the next page.
          const have = new Set(s.rows.map((r) => r.id))
          const added = gridRows(got.rows, got.columns, got.primaryKey, (next - 1) * SCROLL_PAGE).filter((r) => !have.has(r.id))
          // An estimated total can overshoot; an empty page is the real end.
          const total = got.rows.length < SCROLL_PAGE ? s.rows.length + added.length : s.page!.total
          return { ...s, adding: false, rows: [...s.rows, ...added], page: { ...s.page!, total, exact: s.page!.exact || got.rows.length < SCROLL_PAGE } }
        })
      })
      .catch((error) => {
        if (!aborted(error)) setState((s) => ({ ...s, adding: false, error: errorText(error, "Could not read more rows.") }))
      })
      .finally(() => {
        more.current = false
      })
  }, [canScroll, ref, table, ask])

  const groups = state.groups
  const readGroup = React.useCallback(
    (index: number) => {
      const group = groups?.[index]
      const column = columns.find((c) => c.name === groupBy)
      const controller = current.current
      if (!group || !column || !controller || group.busy) return
      const change = (next: (g: Group) => Group) => setState((s) => ({ ...s, groups: s.groups?.map((g, i) => (i === index ? next(g) : g)) ?? null }))
      change((g) => ({ ...g, open: true, busy: true }))
      const page = Math.floor(group.rows.length / GROUP_PAGE) + 1
      const scope = groupAsk(ask, groupFilter(column, group.value))
      if (!scope) {
        change((g) => ({ ...g, busy: false }))
        setState((s) => ({ ...s, error: "Groups cannot be opened while conditions are joined with “or”. Switch them to “and”." }))
        return
      }
      fetchRows(ref, table, { ...scope, page, pageSize: GROUP_PAGE }, controller.signal)
        .then((got) => !controller.signal.aborted && change((g) => ({ ...g, busy: false, rows: [...g.rows, ...inGroup(index, gridRows(got.rows, got.columns, got.primaryKey, g.rows.length))] })))
        .catch((error) => {
          if (aborted(error)) return
          change((g) => ({ ...g, busy: false }))
          setState((s) => ({ ...s, error: errorText(error, "Could not read the group.") }))
        })
    },
    [groups, columns, groupBy, ask, ref, table],
  )

  const toggleGroup = (id: string) => {
    const index = Number(id)
    const group = groups?.[index]
    if (!group) return
    if (!group.open && group.rows.length === 0) return readGroup(index)
    setState((s) => ({ ...s, groups: s.groups!.map((g, i) => (i === index ? { ...g, open: !g.open } : g)) }))
  }

  const items = React.useMemo<GridItem[]>(() => {
    if (!groups) return state.rows.map((row) => ({ kind: "row", row }))
    return groups.flatMap((g, i): GridItem[] => [
      { kind: "group", id: String(i), value: g.value, count: g.count, open: g.open },
      ...(g.open ? g.rows.map((row): GridItem => ({ kind: "row", row })) : []),
      ...(g.open && g.rows.length < g.count ? [{ kind: "more" as const, id: String(i), label: g.busy ? "Loading…" : `Show ${Math.min(GROUP_PAGE, g.count - g.rows.length)} more`, busy: g.busy }] : []),
    ])
  }, [groups, state.rows])

  /** Puts a row as it is now in place of the one shown, when somebody else changed it. */
  const replaceRow = React.useCallback((id: string, cells: Cell[]) => {
    const swap = (rows: GridRow[]) => rows.map((r) => (r.id === id ? { ...r, cells } : r))
    setState((s) => ({ ...s, rows: swap(s.rows), groups: s.groups?.map((g) => ({ ...g, rows: swap(g.rows) })) ?? null }))
  }, [])

  return { ...state, items, loadMore, canScroll, toggleGroup, readGroup, replaceRow, atMax: mode === "scroll" && state.rows.length >= SCROLL_MAX }
}

/** Without a key a row is named by its place, which every group counts from the start. */
const inGroup = (group: number, rows: GridRow[]) => rows.map((r) => (r.id.startsWith("#") ? { ...r, id: `#${group}.${r.id.slice(1)}` } : r))

/** The ask narrowed to one group; null when its "or" would widen it instead. */
function groupAsk(ask: GridAsk, filter: GridAsk["filters"][number]): GridAsk | null {
  if (ask.match === "any" && ask.filters.length > 1) return null
  return { ...ask, match: "all", filters: [...ask.filters, filter] }
}
