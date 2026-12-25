"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { ServerIcon } from "lucide-react"

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { hostReadings, type HostReading, type HostResource, type WorkspaceHostLoad } from "@/lib/host-load"
import { qk } from "@/lib/query-keys"
import { quotaTone } from "@/lib/quotas"
import { cn } from "@/lib/utils"

/** The server samples every few seconds; a gauge glanced at needs no more than this. */
export const HOST_POLL_MS = 15_000
const POLL_MS = HOST_POLL_MS

export async function fetchHostLoad(workspaceId: string, signal: AbortSignal, threadId?: string): Promise<WorkspaceHostLoad> {
  const response = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/host${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`, { credentials: "include", signal })
  if (!response.ok) throw new Error(`host load: ${response.status}`)
  return (await response.json()) as WorkspaceHostLoad
}

/**
 * The server gauge in the icon rail, above the quota one: how much of the
 * CPU, memory and storage of the server holding the open workspace is in
 * use, as three thin bars with the numbers on hover or activation.
 *
 * Polled while the tab is visible only (React Query pauses an interval in a
 * hidden tab). Nothing to show without a workspace.
 */
export function HostRail({ workspaceId }: { workspaceId: string }) {
  const { data, isError } = useQuery({
    queryKey: qk.hostLoad.workspace(workspaceId),
    queryFn: ({ signal }) => fetchHostLoad(workspaceId, signal),
    enabled: Boolean(workspaceId),
    refetchInterval: POLL_MS,
    staleTime: POLL_MS,
    retry: false,
  })
  if (!workspaceId) return null
  const load = data ?? null
  const readings = hostReadings(load, isError)
  const offline = load && !load.server.online

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={80}
        closeDelay={120}
        aria-label="Server load"
        className="border-sidebar-border hover:border-border focus-visible:ring-focus-ring mb-1.5 flex w-10 shrink-0 cursor-pointer flex-col items-center gap-1.5 rounded-[9px] border pt-1.5 pb-1 transition-colors duration-150 outline-none focus-visible:ring-2"
      >
        <span className="flex items-end gap-1" aria-hidden>
          {readings.map((reading) => (
            <HostBar key={reading.id} reading={reading} pending={!load && !isError} />
          ))}
        </span>
        <ServerIcon className={cn("size-3", offline ? "text-destructive" : "text-text-subtle")} aria-hidden />
      </PopoverTrigger>
      <PopoverContent side="right" align="end" sideOffset={8} aria-label="Server resources" className="w-52 p-2.5">
        <p className="text-text-subtle mb-1.5 truncate text-2xs">
          {load ? load.server.name : "This workspace's server"}
        </p>
        {offline && <p className="text-destructive mb-1.5 text-2xs">{load.sampledAt ? "Offline · last reading" : "Offline"}</p>}
        {!offline && isError && load && <p className="text-text-subtle mb-1.5 text-2xs">Refresh failed · last reading</p>}
        <ul className="flex flex-col">
          {readings.map((reading) => (
            <HostRow key={reading.id} reading={reading} />
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

/** Each resource's colour, from the note palette (same in both themes), as the quota bars do. */
const FILL: Record<HostResource, string> = {
  cpu: "bg-(--ucch-note-blue)",
  memory: "bg-(--ucch-note-pink)",
  disk: "bg-(--ucch-note-yellow)",
}

/** Nearly full wins over the resource's colour: amber, then red. */
function fillClass(id: HostResource, percent: number | null): string {
  const tone = quotaTone(percent)
  if (tone === "warn") return "bg-warning"
  if (tone === "full") return "bg-destructive"
  if (tone === "idle") return "bg-transparent"
  return FILL[id]
}

function HostBar({ reading, pending }: { reading: HostReading; pending: boolean }) {
  const { percent } = reading
  const tone = quotaTone(percent)
  return (
    <span
      className={cn(
        "flex h-9 w-[5px] items-end overflow-hidden rounded-full",
        percent === null ? "border-border-strong border border-dashed" : "bg-muted ring-border ring-1 ring-inset",
        pending && "motion-safe:animate-pulse",
      )}
    >
      <span
        className={cn(
          "block h-(--load) w-full rounded-full transition-[height] duration-500",
          fillClass(reading.id, percent),
          // Nearly full also gets a cap in the ink colour, not colour alone.
          (tone === "warn" || tone === "full") && "border-foreground border-t-2",
        )}
        style={{ "--load": `${Math.min(100, percent ?? 0)}%` } as React.CSSProperties}
      />
    </span>
  )
}

function HostRow({ reading }: { reading: HostReading }) {
  return (
    <li className="flex flex-col py-0.5 text-xs">
      <span className="flex items-center gap-2">
        <span className={cn("size-1.5 shrink-0 rounded-full", FILL[reading.id])} aria-hidden />
        <span className="min-w-0 flex-1 truncate">{reading.label}</span>
        <span className="text-muted-foreground tabular-nums">{reading.text}</span>
      </span>
      {reading.detail && <span className="text-text-subtle pl-3.5 text-2xs tabular-nums">{reading.detail}</span>}
    </li>
  )
}
