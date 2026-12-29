/**
 * Settings → Admin → Servers over the API (plan10 C2, C8, I6): the nodes,
 * join tokens, the actions on one node and the console ticket.
 */

import { ApiError } from "@/lib/connect-api"

export { needsReauth } from "@/lib/connect-api"

export interface NodeCapacity {
  diskTotal: number
  diskFree: number
  memTotal: number
  memFree: number
  cpus: number
  load1: number
  runs: number
}

export interface CapacityPoint {
  at: number
  diskFree: number
  memFree: number
  load1: number
}

/** How UCCH counts a server when it chooses one itself; `manual`: never. */
export type PlacementWeight = "prefer" | "normal" | "less" | "manual"

export interface ServerSummary {
  id: string
  name: string
  hostname: string | null
  os: string | null
  arch: string | null
  status: "pending" | "active" | "draining" | "disabled" | "revoked"
  availability: "always_on" | "intermittent"
  placementWeight?: PlacementWeight
  labels: string[]
  version: string | null
  capacity: NodeCapacity | null
  online: boolean
  lastSeenAt: string | null
  workspaces: number
  local: boolean
  history: CapacityPoint[]
}

export interface ServerList {
  /** What to run on a new server that has no token: it asks, and an admin approves it. Absent from an older server. */
  approvalCommand?: string
  nodes: ServerSummary[]
  mainUrl: string
  mainVersion: string | null
  insecure: boolean
}

export interface ServerDetail {
  node: Omit<ServerSummary, "history">
  mainVersion: string | null
  history: CapacityPoint[]
  info: {
    os: string
    release: string
    arch: string
    cpus: number
    memTotal: number
    uptime: number
    version: string | null
    docker: string | null
  } | null
  infoError: string | null
  workspaces: { workspaceId: string; name: string; role: "primary" | "secondary"; placementState: string }[]
  /** Projects and sessions put on this server by themselves. */
  hosted?: { projects: { id: string; name: string; hash: string }[]; sessions: { id: string; title: string; hash: string; projectId: string }[] }
  directUrl: string | null
  capabilities: string[]
  since: string | null
  /** Round trip to the server in ms; null while offline, or from an older server. */
  rttMs?: number | null
  /** How its last connection ended, since main started. */
  lastDrop?: { at: string; reason: "lost" | "silent" | "replaced" | "revoked" | "disabled" | "restarted" | "other"; detail: string } | null
}

export interface JoinInstructions {
  token: string
  expiresAt: string
  command: string
  powershell: string
  compose: string
  env: string
  dokploy: string[]
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "include",
    cache: "no-store",
    ...init,
    headers: init.body ? { "content-type": "application/json", ...init.headers } : init.headers,
  })
  const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!response.ok) throw new ApiError(body.error ?? `request failed (${response.status})`, response.status, body.code)
  return body as T
}

export function listServers(): Promise<ServerList> {
  return call<ServerList>("/api/admin/nodes")
}

export function getServer(id: string): Promise<ServerDetail> {
  return call<ServerDetail>(`/api/admin/nodes/${encodeURIComponent(id)}`)
}

export function createJoinToken(input: {
  name: string
  availability: "always_on" | "intermittent"
  labels: string[]
}): Promise<JoinInstructions> {
  return call<JoinInstructions>("/api/admin/nodes/join-tokens", { method: "POST", body: JSON.stringify(input) })
}

export function updateServer(
  id: string,
  patch: Partial<{ name: string; availability: "always_on" | "intermittent"; labels: string[]; directUrl: string | null; placementWeight: PlacementWeight }>,
): Promise<unknown> {
  return call(`/api/admin/nodes/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) })
}

export type ServerAction = "drain" | "disable" | "enable" | "revoke" | "update" | "restart"

export function serverAction(id: string, action: ServerAction, body?: { confirmHosted: true }): Promise<{ started?: boolean; command?: string }> {
  return call(`/api/admin/nodes/${encodeURIComponent(id)}/${action}`, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) })
}

export function consoleTicket(id: string): Promise<{ ticket: string; expiresInMs: number }> {
  return call(`/api/admin/nodes/${encodeURIComponent(id)}/console`, { method: "POST" })
}

/** Bytes as the page shows them: one decimal under 10 of the unit. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`
}

/** Whether a node runs another release than main: it is offered an update (plan10 B8). */
export function versionSkew(node: { version: string | null; local: boolean }, mainVersion: string | null): boolean {
  return !node.local && Boolean(node.version && mainVersion && node.version !== mainVersion)
}
