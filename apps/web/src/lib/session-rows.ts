import type { QueryClient, QueryKey } from "@tanstack/react-query"

import { qk } from "./query-keys"

/**
 * Settled and deleted sessions, put straight into the cached session lists.
 *
 * The lists are read again as well, but that read can be slow on a busy
 * server, and every turn that ends elsewhere restarts it. Until it lands, a
 * session just settled would sit in the sidebar's main list as if nothing
 * had happened.
 */

type Row = { id: string }

/** Applies `change` to the rows of either list: a project's (an array) or a workspace's (`{ sessions }`). */
function changeRows(data: unknown, change: (rows: Row[]) => Row[]): unknown {
  if (Array.isArray(data)) return change(data as Row[])
  const sessions = (data as { sessions?: unknown } | null | undefined)?.sessions
  if (!Array.isArray(sessions)) return data
  const next = change(sessions as Row[])
  return next === sessions ? data : { ...(data as object), sessions: next }
}

export interface SettledOutcome {
  state: "settled" | "failed"
  baseBranch: string | null
  mergeCommitSha: string | null
  conflicts?: string[]
  error?: string | null
}

export function settleRow(match: (row: Row) => boolean, outcome: SettledOutcome, now = new Date().toISOString()) {
  const settled = outcome.state === "settled"
  const fields = {
    settleState: outcome.state,
    settleError: outcome.error ?? null,
    settleConflicts: settled ? null : (outcome.conflicts ?? []),
    settleBaseBranch: outcome.baseBranch,
    mergeCommitSha: outcome.mergeCommitSha,
    settledAt: settled ? now : null,
  }
  return (data: unknown): unknown =>
    changeRows(data, (rows) => (rows.some(match) ? rows.map((row) => (match(row) ? { ...row, ...fields } : row)) : rows))
}

export function dropRow(match: (row: Row) => boolean) {
  return (data: unknown): unknown =>
    changeRows(data, (rows) => (rows.some(match) ? rows.filter((row) => !match(row)) : rows))
}

/**
 * Updates every cached copy under `key` in place, keeping when each was
 * read: a patched row does not make the others any newer, and the sidebar
 * weighs what the socket said about them against that time (`freshLive`).
 */
export function patchCached(client: QueryClient, key: QueryKey, update: (data: unknown) => unknown): void {
  for (const query of client.getQueryCache().findAll({ queryKey: key })) {
    const next = update(query.state.data)
    if (next === undefined || next === query.state.data) continue
    client.setQueryData(query.queryKey, next, { updatedAt: query.state.dataUpdatedAt })
  }
}

export const patchSessions = (client: QueryClient, update: (data: unknown) => unknown) =>
  patchCached(client, qk.sessions.all, update)
