import type { WorkspaceHostLoad } from "@ucch/protocol"

import { formatBytes } from "@/lib/stats-format"

export type { WorkspaceHostLoad }

/** The server samples every few seconds; a gauge glanced at needs no more than this. */
export const HOST_POLL_MS = 15_000

export async function fetchHostLoad(workspaceId: string, signal: AbortSignal, threadId?: string): Promise<WorkspaceHostLoad> {
  const response = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/host${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`, { credentials: "include", signal })
  if (!response.ok) throw new Error(`host load: ${response.status}`)
  return (await response.json()) as WorkspaceHostLoad
}

export type HostResource = "cpu" | "memory" | "disk"

export interface HostReading {
  id: HostResource
  label: string
  /** Percent in use, 0-100; null where the server could not say. */
  percent: number | null
  /** What the card says beside it: "42%", or "Unknown". */
  text: string
  /** The capacity behind the percent, such as "6.1 GB of 16 GB". */
  detail: string
}

const LABELS: Record<HostResource, string> = { cpu: "CPU", memory: "RAM", disk: "Storage" }

function percentOf(used: number, total: number): number {
  return Math.min(100, Math.max(0, (used / total) * 100))
}

/** The three readings, in the order the rail draws them. Null `load`: not measured yet. */
export function hostReadings(load: WorkspaceHostLoad | null, failed = false): HostReading[] {
  const amounts = (a: { usedBytes: number; totalBytes: number } | null) =>
    a && a.totalBytes > 0 ? { percent: percentOf(a.usedBytes, a.totalBytes), detail: `${formatBytes(a.usedBytes)} of ${formatBytes(a.totalBytes)}` } : null
  const cores = load?.cpuCores
  const values: Record<HostResource, { percent: number; detail: string } | null> = {
    cpu: load?.cpuPercent == null ? null : {
      percent: percentOf(load.cpuPercent, 100),
      detail: [load.cpuEstimated && "1-min load estimate", cores && `${cores} ${cores === 1 ? "core" : "cores"}`].filter(Boolean).join(" · "),
    },
    memory: amounts(load?.memory ?? null),
    disk: amounts(load?.disk ?? null),
  }
  return (["cpu", "memory", "disk"] as const).map((id) => {
    const v = values[id]
    return {
      id,
      label: LABELS[id],
      percent: v?.percent ?? null,
      text: !load ? (failed ? "Unavailable" : "Checking") : v ? `${Math.round(v.percent)}%` : "Unknown",
      detail: v?.detail ?? "",
    }
  })
}

/** Where a bar warns when no admin limit applies: the disk, or the governor off. */
export const METER_WARN_PERCENT = 90

/**
 * A resource bar's colour: `limit` (orange) from the limit an admin set in
 * Settings, else from `METER_WARN_PERCENT`; `full` (red) once all of it is in use.
 */
export function meterTone(percent: number | null, limit?: number | null): "ok" | "limit" | "full" {
  if (percent === null) return "ok"
  if (percent >= 100) return "full"
  if (percent >= (limit ?? METER_WARN_PERCENT)) return "limit"
  return "ok"
}
