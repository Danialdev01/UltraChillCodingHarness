"use client"

import * as React from "react"
import { ListChecksIcon } from "lucide-react"

import { fetchSessionProgress } from "@/lib/workspace-api"

/**
 * How far the agent is through a long task (plan6 §5): the ticked steps of
 * the session's progress file, read again whenever a turn ends. Nothing
 * when the session keeps no file -- short tasks don't.
 */
export function SessionProgressChip({ projectHash, threadId, running }: { projectHash: string; threadId: string; running: boolean }) {
  const [progress, setProgress] = React.useState<{ path: string; done: number; total: number; next: string | null } | null>(null)
  React.useEffect(() => {
    if (running) return
    let live = true
    fetchSessionProgress(projectHash, threadId).then(
      (found) => live && setProgress(found.progress && found.progress.total > 0 ? { path: found.path, ...found.progress } : null),
      () => live && setProgress(null),
    )
    return () => {
      live = false
    }
  }, [projectHash, threadId, running])
  if (!progress) return null
  const finished = progress.done === progress.total
  return (
    <p
      className="text-muted-foreground flex h-7 min-w-0 items-center gap-1.5 px-1.5 text-xs"
      data-testid="session-progress"
      title={`${progress.path}${progress.next ? `\nNext: ${progress.next}` : ""}`}
    >
      <ListChecksIcon className="size-3.5 shrink-0" />
      <span className="tabular-nums">
        Progress {progress.done}/{progress.total}
      </span>
      {!finished && progress.next && <span className="truncate">· next: {progress.next}</span>}
    </p>
  )
}
