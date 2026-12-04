"use client"

import { GitMergeIcon, GitPullRequestClosedIcon, GitPullRequestDraftIcon, GitPullRequestIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import type { PullState } from "@/lib/pulls-api"
import { cn } from "@/lib/utils"

/** A pull request's state as a coloured icon. */
export function PullStateIcon({ state, draft, className }: { state: PullState; draft?: boolean; className?: string }) {
  if (state === "merged") return <GitMergeIcon className={cn("text-ucch-active", className)} aria-label="Merged" />
  if (state === "closed") return <GitPullRequestClosedIcon className={cn("text-danger", className)} aria-label="Closed" />
  if (draft) return <GitPullRequestDraftIcon className={cn("text-muted-foreground", className)} aria-label="Draft" />
  return <GitPullRequestIcon className={cn("text-success", className)} aria-label="Open" />
}

export function PullStateBadge({ state, draft }: { state: PullState; draft?: boolean }) {
  const tone = state === "merged" ? "active" : state === "closed" ? "danger" : draft ? "neutral" : "success"
  const label = state === "open" && draft ? "Draft" : state[0]!.toUpperCase() + state.slice(1)
  return (
    <Badge tone={tone}>
      <PullStateIcon state={state} draft={draft} className="text-current" />
      {label}
    </Badge>
  )
}

