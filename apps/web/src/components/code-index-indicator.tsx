"use client"

import { useQuery } from "@tanstack/react-query"
import { ScanIcon, ScanSearchIcon } from "lucide-react"
import type { CodeIndexState, CodeIndexWorkspaceStatus } from "@ucch/protocol"

import { Skeleton } from "@/components/ui/skeleton"
import { fetchCodeIndexStatus } from "@/lib/workspace-api"

export const codeIndexKey = (workspaceId: string) => ["code-index", workspaceId] as const

/** While a job runs, the list follows it. */
export const busyState = (state: CodeIndexState) => state === "queued" || state === "indexing"

export function useCodeIndexStatus(workspaceId: string) {
  return useQuery({
    queryKey: codeIndexKey(workspaceId),
    queryFn: () => fetchCodeIndexStatus(workspaceId),
    refetchInterval: (query) => {
      const data = query.state.data as CodeIndexWorkspaceStatus | undefined
      return data && (data.projects.some((p) => busyState(p.state)) || data.cross.state === "running" || data.cross.state === "queued") ? 3_000 : false
    },
  })
}

/**
 * The session header's quiet note of the project's code index: whether the
 * session's agent has the `code_*` tools to lean on.
 */
export function CodeIndexIndicator({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const status = useCodeIndexStatus(workspaceId)
  if (status.isPending) return <Skeleton className="size-3 shrink-0 rounded-full" aria-hidden />
  const data = status.data
  if (!data) return null
  const project = data.projects.find((p) => p.projectId === projectId)
  const off = !data.available || !data.enabled || !project || project.state === "disabled" || project.state === "none" || project.state === "error"
  const label = off ? "off" : project.state === "ready" || project.state === "stale" ? "ready" : project.indexedAt ? "ready, updating" : "building"
  return (
    <span className="text-text-subtle flex shrink-0 items-center" title={`Code index: ${label}`} data-testid="code-index-indicator" data-state={label}>
      {off ? <ScanIcon className="size-3" aria-hidden /> : <ScanSearchIcon className="size-3" aria-hidden />}
      <span className="sr-only">Code index: {label}</span>
    </span>
  )
}
