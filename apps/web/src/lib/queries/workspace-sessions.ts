"use client"

import * as React from "react"
import { useQuery, type QueryClient } from "@tanstack/react-query"

import type { ClientEvent } from "../client"
import { fetchEnquiries, fetchOrchestrators } from "../projects-api"
import { qk } from "../query-keys"
import { useRealtime } from "../realtime"
import { freshLive, statusOf, type LiveTurnState, type SidebarMode, type SidebarSession, type WorkspaceSessions } from "../session-sidebar"
import { resumeSessionNow } from "../workspace-api"

export const SESSIONS_POLL_MS = 60_000
/**
 * A list request with no answer in this long is given up on. The poll waits
 * for the one under way, so a request that hangs would otherwise leave the
 * sidebar as it was until the page is reloaded.
 */
const SESSIONS_TIMEOUT_MS = 20_000

/** Every session in a workspace, with its projects, as the sidebar lists them. */
export async function fetchWorkspaceSessions(workspaceId: string, archived = false): Promise<WorkspaceSessions> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), SESSIONS_TIMEOUT_MS)
  try {
    const response = await fetch(`/api/workspaces/${workspaceId}/sessions${archived ? "?archived=1" : ""}`, {
      credentials: "include",
      signal: abort.signal,
    })
    if (!response.ok) throw new Error("Could not list the workspace's sessions.")
    return (await response.json()) as WorkspaceSessions
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The sidebar's list. Kept fresh by the cache bridge: a session made,
 * renamed, pinned, archived or removed, and every turn's end, invalidate
 * `sessions.all` (`realtime-cache.ts`). Polls slowly as well, as a backstop
 * for a socket that dropped without the tab noticing.
 */
export function useWorkspaceSessions(workspaceId: string, archived: boolean) {
  return useQuery({
    queryKey: qk.sessions.workspace(workspaceId, archived),
    queryFn: () => fetchWorkspaceSessions(workspaceId, archived),
    enabled: Boolean(workspaceId),
    refetchInterval: SESSIONS_POLL_MS,
    refetchIntervalInBackground: false,
  })
}

/** The Orchestrator tab: each project's Orchestrator, its staff, and how many questions wait. Kept fresh as the sessions are. */
export function useOrchestrators(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: qk.sessions.orchestrators(workspaceId),
    queryFn: () => fetchOrchestrators(workspaceId),
    enabled: enabled && Boolean(workspaceId),
    refetchInterval: SESSIONS_POLL_MS,
    refetchIntervalInBackground: false,
  })
}

/** What sessions wait on a person for: a project's, or with null every one of theirs. */
export function useEnquiries(projectHash: string | null) {
  return useQuery({
    queryKey: qk.sessions.enquiries(projectHash),
    queryFn: () => fetchEnquiries(projectHash),
    refetchInterval: SESSIONS_POLL_MS,
    refetchIntervalInBackground: false,
  })
}

/**
 * The tokens a session has spent, its subagents' included. Asked for when its
 * preview opens; under `sessions.all`, so a turn's end has it read again.
 */
export function useSessionTokens(workspaceId: string, threadId: string) {
  return useQuery({
    queryKey: qk.sessions.usage(threadId),
    queryFn: async (): Promise<number> => {
      const response = await fetch(`/api/workspaces/${workspaceId}/sessions/${threadId}/usage`, { credentials: "include" })
      if (!response.ok) throw new Error("Could not read the session's usage.")
      return ((await response.json()) as { tokens: number }).tokens
    },
    staleTime: 10_000,
  })
}

/**
 * What an event says about a session's turn, dated by this computer's clock:
 * it is weighed against when the list was read (`freshLive`), which is too.
 * The event's own time is the server's, and a clock a few minutes apart
 * would hold a finished turn's last state over every newer list.
 */
export function heardTurn({ event }: ClientEvent): { threadId: string; state: LiveTurnState; at: number } | null {
  return event.type === "project.activity" ? { threadId: event.threadId, state: event.state, at: Date.now() } : null
}

/**
 * What the socket has said about each session's turn, read off the
 * workspace topic the shell already holds (`project.activity`). Entries
 * heard before the list was last read are dropped by the caller: the row is
 * newer than they are.
 */
export function useLiveTurns(): ReadonlyMap<string, { state: LiveTurnState; at: number }> {
  const { client } = useRealtime()
  const [states, setStates] = React.useState<ReadonlyMap<string, { state: LiveTurnState; at: number }>>(
    () => new Map(),
  )
  React.useEffect(() => {
    if (!client) return
    return client.onEvent((row) => {
      const heard = heardTurn(row)
      if (!heard) return
      setStates((current) => new Map(current).set(heard.threadId, { state: heard.state, at: heard.at }))
    })
  }, [client])
  return states
}

/**
 * Counts for the sidebar's header and rail: how many sessions are running
 * right now, how many are paused for the server's limits (counted apart:
 * they are not using it), and how many are listed. Reads the same query as the session
 * list (`useWorkspaceSessions(id, true)`), so it costs no extra request.
 * A live turn heard on the socket wins over the row, as it does on the cards.
 */
export function useWorkspaceSessionStats(workspaceId: string): { running: number; paused: number; sessions: number } {
  const { data, dataUpdatedAt } = useWorkspaceSessions(workspaceId, true)
  const live = useLiveTurns()
  return React.useMemo(() => {
    let running = 0
    let paused = 0
    let sessions = 0
    for (const session of data?.sessions ?? []) {
      if (session.archivedAt || session.settleState === "settled") continue
      sessions++
      const status = statusOf(session, freshLive(live.get(session.id), dataUpdatedAt))
      if (status === "running") running++
      else if (status === "paused") paused++
    }
    return { running, paused, sessions }
  }, [data, dataUpdatedAt, live])
}

/**
 * A session's row when the sidebar shows it as paused, else null: the same
 * list and the same rule as its card, so the chat cannot say otherwise.
 */
export function usePausedSession(workspaceId: string, threadId: string): SidebarSession | null {
  const { data, dataUpdatedAt } = useWorkspaceSessions(workspaceId, true)
  const live = useLiveTurns()
  const session = data?.sessions.find((s) => s.id === threadId)
  if (!session) return null
  return statusOf(session, freshLive(live.get(threadId), dataUpdatedAt)) === "paused" ? session : null
}

/**
 * "Resume now". The page can be behind: when the server has nothing paused,
 * the list is read again, and `over` says the pause is gone. One that is
 * still there is another person's turn, which only they can resume.
 */
export async function resumeOrRefresh(
  client: QueryClient,
  { projectHash, threadId, workspaceId }: { projectHash: string; threadId: string; workspaceId: string | null | undefined },
): Promise<"resumed" | "over"> {
  try {
    await resumeSessionNow(projectHash, threadId)
    return "resumed"
  } catch (error) {
    if ((error as { status?: number }).status !== 409 || !workspaceId) throw error
    const fresh = await client.fetchQuery({
      queryKey: qk.sessions.workspace(workspaceId, true),
      queryFn: () => fetchWorkspaceSessions(workspaceId, true),
      staleTime: 0,
    })
    const session = fresh.sessions.find((s) => s.id === threadId)
    if (session && statusOf(session) === "paused") throw new Error("Only the person who started this turn can resume it.")
    return "over"
  }
}

// -- Preferences --------------------------------------------------------------

const MODE_KEY = "ucch:sidebar-mode"

function readStored(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch {
    return null
  }
}

function store(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value)
  } catch {
    /* not remembered in this browser; the server copy still is */
  }
}

/** A saved tab: "projects", the one Orchestrator replaced, is read as Sessions. Null for anything else. */
export function savedMode(value: unknown): SidebarMode | null {
  if (value === "projects") return "sessions"
  return value === "sessions" || value === "orchestrator" ? value : null
}

/**
 * Sessions or Orchestrator, per person. "projects", the tab Orchestrator replaced, is read as Sessions. This browser's copy paints first; the
 * account's (`users.sidebar_mode`) is read once and wins when this browser
 * has none, so a second device opens the same way. A change goes to both.
 */
export function useSidebarMode(fallback: SidebarMode): [SidebarMode, (mode: SidebarMode) => void] {
  const [mode, setMode] = React.useState<SidebarMode>(fallback)
  React.useEffect(() => {
    const local = savedMode(readStored(MODE_KEY))
    if (local) {
      setMode(local)
      return
    }
    let cancelled = false
    void fetch("/api/account/sidebar-mode", { credentials: "include" })
      .then((r) => (r.ok ? (r.json() as Promise<{ mode: unknown }>) : null))
      .then((body) => {
        const mode = savedMode(body?.mode)
        if (!cancelled && mode) setMode(mode)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])
  const change = React.useCallback((next: SidebarMode) => {
    setMode(next)
    store(MODE_KEY, next)
    void fetch("/api/account/sidebar-mode", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ mode: next }),
    }).catch(() => {})
  }, [])
  return [mode, change]
}

/** The project groups folded away in a workspace, remembered in this browser. */
export function useCollapsedProjects(workspaceId: string): [ReadonlySet<string>, (projectId: string) => void] {
  const key = `ucch:sidebar-collapsed:${workspaceId}`
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(() => new Set())
  React.useEffect(() => {
    try {
      const parsed = JSON.parse(readStored(key) ?? "[]") as unknown
      setCollapsed(new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []))
    } catch {
      setCollapsed(new Set())
    }
  }, [key])
  const toggle = React.useCallback(
    (projectId: string) => {
      setCollapsed((current) => {
        const next = new Set(current)
        if (next.has(projectId)) next.delete(projectId)
        else next.add(projectId)
        store(key, JSON.stringify([...next]))
        return next
      })
    },
    [key],
  )
  return [collapsed, toggle]
}
