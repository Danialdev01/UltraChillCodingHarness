import { useQuery } from "@tanstack/react-query"

import { ApiError } from "@/lib/connect-api"
import { qk } from "@/lib/query-keys"
import { useConnected } from "@/lib/realtime"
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
  /** People's own computers with projects or sessions of the workspace, and which ones. Absent from an older server. */
  computers?: HostServer[]
  onComputers?: Record<string, string>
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
  return serverOf(useWorkspaceServers(), projectId, threadId)
}

/** Where a project or session runs, as its item in a list shows it. */
export interface WorkPlace {
  kind: "cloud" | "computer"
  /** The name of the server or computer, as Admin → Servers has it; "Cloud" until the server has said. */
  label: string
  /** Null until it is known. */
  online: boolean | null
  /** Offline, and its agent goes on there. */
  reconnecting: boolean
  /** This window does not hear from the lead server, so its state there is not known. */
  unreachable?: true
  /** Its files are also kept in the cloud or on a computer. */
  synced: boolean
}

type PlacedProject = { id: string; mode?: string | null; homeNodeId?: string | null; homeNodeName?: string | null }

/** The person's computer a project or session is on; null when it is on a server. */
export function computerOf(servers: WorkspaceServers | undefined, project: PlacedProject, threadId?: string): HostServer | null {
  const id = (threadId && servers?.onComputers?.[threadId]) || servers?.onComputers?.[project.id] || (project.mode === "native" ? (project.homeNodeId ?? "") : null)
  if (id === null) return null
  return servers?.computers?.find((c) => c.id === id) ?? { id, name: project.homeNodeName?.trim() || "Your computer", local: false, online: false }
}

/** `connected`: whether this window hears from the lead server, without which nothing in the cloud can be used. */
export function workPlace(servers: WorkspaceServers | undefined, project: PlacedProject, threadId: string | undefined, connected: boolean): WorkPlace {
  const synced = project.mode === "sync"
  const computer = computerOf(servers, project, threadId)
  if (computer) return { kind: "computer", label: computer.name, online: servers ? connected && computer.online : null, reconnecting: false, synced }
  const several = serverOf(servers, project.id, threadId)
  const server = several ?? servers?.servers.find((s) => s.id === servers.home)
  return {
    kind: "cloud",
    label: server?.name.trim() || "Cloud",
    online: !connected ? false : servers ? (server?.online ?? true) : null,
    reconnecting: connected && several?.reconnecting === true,
    ...(connected ? {} : { unreachable: true as const }),
    synced,
  }
}

export function describePlace(place: WorkPlace): string {
  const { label, online } = place
  const cloud = place.kind === "cloud" && label === "Cloud"
  const where = cloud ? "Runs in the cloud" : `Runs on ${label}`
  const state = place.reconnecting
    ? `Reconnecting to ${label}. The agent is still running there.`
    : online === null
      ? null
      : online
        ? cloud ? "Online." : `${label} is online.`
        : cloud || place.unreachable
          ? "Offline: this window cannot reach the lead server."
          : place.kind === "computer"
            ? `${label} is offline. Messages you send wait until it is back.`
            : `${label} is offline. Work here waits until it is back.`
  return [`${where}.`, place.synced ? "Files are synced between the cloud and your computer." : null, state].filter(Boolean).join(" ")
}

/** Where the open workspace's projects and sessions run, live. */
export function useWorkspaceServers() {
  const workspaceId = useActiveWorkspace()?.id ?? ""
  return useQuery({
    queryKey: qk.placement.servers(workspaceId),
    queryFn: () => getWorkspaceServers(workspaceId),
    enabled: Boolean(workspaceId),
    // Placement changes and computers coming and going are pushed; a server going offline is noticed here.
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: false,
  }).data
}

export function useWorkPlace(project: PlacedProject, threadId?: string): WorkPlace {
  return workPlace(useWorkspaceServers(), project, threadId, useConnected())
}

/** The person's computer a project or session is on; null when it is on a server. */
export function useComputerOf(project: PlacedProject | null | undefined, threadId?: string): HostServer | null {
  const servers = useWorkspaceServers()
  return project ? computerOf(servers, project, threadId) : null
}
