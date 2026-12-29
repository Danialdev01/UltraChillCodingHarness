import { useQuery } from "@tanstack/react-query"

import { ApiError } from "@/lib/connect-api"
import { qk } from "@/lib/query-keys"
import { useActiveWorkspace } from "@/lib/workspace-context"

/** Which server projects and sessions are on, and moving a project to another. */

export interface HostServer {
  id: string
  name: string
  local: boolean
  online: boolean
  /** Offline, and an agent of this placement goes on there: it is picked up again when the server is back. */
  reconnecting?: boolean
}

export interface WorkspaceServers {
  /** The workspace's own server: where everything not listed below is. */
  home: string
  servers: HostServer[]
  projects: Record<string, string>
  sessions: Record<string, string>
  /** Placements (the workspace, a project or a session) whose agents go on on a server that is away. */
  waiting?: string[]
}

export interface ProjectServer {
  projectId: string
  server: HostServer
  canMove: boolean
  /** Why this project cannot move at all, or null. */
  refusal: string | null
  progress: { phase: "copy" | "drain" | "final" | "swap" | "done" | "failed"; message: string; targetNodeId: string } | null
}

export interface ServerChoice {
  id: string
  name: string
  local: boolean
  online: boolean
  status: string
  availability: "always_on" | "intermittent"
  capacity: { diskTotal: number; diskFree: number; memTotal: number; memFree: number; cpus?: number; load1?: number } | null
  reasons: string[]
  blocked: string | null
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { credentials: "include", cache: "no-store", ...init, headers: init.body ? { "content-type": "application/json" } : undefined })
  const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!response.ok) throw new ApiError(body.error ?? `request failed (${response.status})`, response.status, body.code)
  return body as T
}

export const getWorkspaceServers = (workspaceId: string) => call<WorkspaceServers>(`/api/workspaces/${encodeURIComponent(workspaceId)}/servers`)
export const getProjectServer = (hash: string) => call<ProjectServer>(`/api/projects/${encodeURIComponent(hash)}/server`)
export const moveProject = (hash: string, targetNodeId: string) =>
  call<{ started: true }>(`/api/projects/${encodeURIComponent(hash)}/server/move`, { method: "POST", body: JSON.stringify({ targetNodeId }) })

/** Servers a new project of a workspace, or a new session of a project, could go on, best first. */
export function getWorkChoices(of: { workspaceId: string } | { projectId: string }): Promise<{ current: string | null; choices: ServerChoice[] }> {
  const query = new URLSearchParams("workspaceId" in of ? { for: "project", workspaceId: of.workspaceId } : { for: "session", projectId: of.projectId })
  return call(`/api/nodes/choices?${query}`)
}

/** The server that work is on, of those `servers` names; null while everything of the workspace is on one server, unless it is reconnecting. */
export function serverOf(servers: WorkspaceServers | undefined, projectId: string | undefined, threadId?: string): HostServer | null {
  if (!servers) return null
  const own = threadId && servers.sessions[threadId] ? threadId : projectId && servers.projects[projectId] ? projectId : null
  const id = own ? (servers.sessions[own] ?? servers.projects[own]) : servers.home
  const server = servers.servers.find((s) => s.id === id) ?? null
  // The workspace's own placement is not named by an id the page has: whatever is in `waiting` and is no project or session.
  const waiting = servers.waiting?.some((scope) => (own ? scope === own : !servers.projects[scope] && !servers.sessions[scope]))
  if (server && !server.online && waiting) return { ...server, reconnecting: true }
  return servers.servers.length < 2 ? null : server
}

/** `serverOf` in the open workspace, live. */
export function useServerOf(projectId: string | undefined, threadId?: string): HostServer | null {
  const workspaceId = useActiveWorkspace()?.id ?? ""
  const { data } = useQuery({
    queryKey: qk.placement.servers(workspaceId),
    queryFn: () => getWorkspaceServers(workspaceId),
    enabled: Boolean(workspaceId),
    // Placement changes are pushed; a server going offline is noticed here.
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: false,
  })
  return serverOf(data, projectId, threadId)
}
