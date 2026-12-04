/**
 * Workspace settings → Placement over the API (plan10 D3, G2, G5).
 */

import { ApiError } from "@/lib/connect-api"

export interface PlacementServer {
  nodeId: string
  name: string
  online: boolean
  availability: "always_on" | "intermittent"
}

export interface PlacementReplica extends PlacementServer {
  role: "primary" | "secondary"
  state: "syncing" | "in_sync" | "stale" | "failed"
  lagBytes: number
  lastSyncedAt: string | null
  error: string | null
  /** A copy a move left behind, removed a day later. */
  retiring: boolean
}

export interface PlacementProgress {
  kind: "move" | "switchover" | "failover" | "demotion"
  phase: "backup" | "copy" | "drain" | "final" | "swap" | "done" | "failed"
  message: string
  targetNodeId?: string
}

export interface PlacementView {
  primary: PlacementServer
  secondary: PlacementServer | null
  redundancy: "none" | "mirror"
  generation: number
  placementState: "ok" | "moving" | "failing_over" | "degraded" | "offline"
  replicas: PlacementReplica[]
  servers: (PlacementServer & { primaryRefusal: string | null; secondaryRefusal: string | null })[]
  progress: PlacementProgress | null
  conflicts: { root: string; folder: string; files: number }[]
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    cache: "no-store",
    ...init,
    headers: init.body ? { "content-type": "application/json", ...init.headers } : init.headers,
  })
  const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!response.ok) throw new ApiError(body.error ?? `request failed (${response.status})`, response.status, body.code)
  return body as T
}

const base = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/placement`

export const getPlacement = (workspaceId: string) => call<PlacementView>(base(workspaceId))
export const moveWorkspace = (workspaceId: string, targetNodeId: string) =>
  call<{ started: true }>(`${base(workspaceId)}/move`, { method: "POST", body: JSON.stringify({ targetNodeId }) })
export const setSecondary = (workspaceId: string, nodeId: string | null) =>
  call<{ ok: true }>(`${base(workspaceId)}/secondary`, { method: "PUT", body: JSON.stringify({ nodeId }) })
export const switchOver = (workspaceId: string) => call<{ started: true }>(`${base(workspaceId)}/switchover`, { method: "POST", body: "{}" })
export const resync = (workspaceId: string) => call<{ started: true }>(`${base(workspaceId)}/resync`, { method: "POST", body: "{}" })
export const discardConflicts = (workspaceId: string, root: string, folder: string) =>
  call<{ ok: true }>(`${base(workspaceId)}/conflicts`, { method: "DELETE", body: JSON.stringify({ root, folder }) })

export const REPLICA_STATE_LABELS: Record<PlacementReplica["state"], string> = {
  syncing: "Copying",
  in_sync: "In sync",
  stale: "Behind",
  failed: "Failed",
}
