"use client"

import * as React from "react"
import {
  AlertTriangleIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  CircleSlashIcon,
  ClockIcon,
  Loader2Icon,
  MessageCircleQuestionIcon,
  SignalHighIcon,
  SignalLowIcon,
  SignalMediumIcon,
  CircleAlertIcon,
  MinusIcon,
  UserRoundIcon,
} from "lucide-react"
import { TASK_PRIORITY_LABELS, TASK_STAGE_LABELS, describeSchedule } from "@ucch/protocol/plain"
import type { Task, TaskPriority, TaskStage } from "@ucch/protocol"

import { HarnessIcon } from "@/components/harness-icon"
import { getHarness } from "@/lib/harnesses"
import { cn } from "@/lib/utils"

export { TASK_STAGE_LABELS }

const STAGE_ICONS: Record<TaskStage, { icon: React.ComponentType<{ className?: string }>; className: string }> = {
  inbox: { icon: CircleDashedIcon, className: "text-muted-foreground" },
  planned: { icon: CircleIcon, className: "text-muted-foreground" },
  in_progress: { icon: CircleDotIcon, className: "text-warning" },
  in_review: { icon: CircleDotIcon, className: "text-ucch-active" },
  done: { icon: CircleCheckIcon, className: "text-success" },
  canceled: { icon: CircleSlashIcon, className: "text-muted-foreground" },
}

/** A stage as Linear draws a status: a circle that fills as the task moves on. */
export function StageIcon({ stage, className }: { stage: TaskStage; className?: string }) {
  const { icon: Icon, className: tone } = STAGE_ICONS[stage]
  return <Icon className={cn("size-3.5 shrink-0", tone, className)} aria-hidden />
}

const PRIORITY_ICONS: Record<TaskPriority, React.ComponentType<{ className?: string }>> = {
  0: MinusIcon,
  1: CircleAlertIcon,
  2: SignalHighIcon,
  3: SignalMediumIcon,
  4: SignalLowIcon,
}

export function PriorityIcon({ priority, className }: { priority: TaskPriority; className?: string }) {
  const Icon = PRIORITY_ICONS[priority]
  return (
    <Icon
      className={cn("size-3.5 shrink-0", priority === 1 ? "text-danger" : "text-muted-foreground", className)}
      aria-label={TASK_PRIORITY_LABELS[priority]}
    />
  )
}

/** Who does the task, as a small mark: a person's avatar, or the agent's harness. */
export function AssigneeMark({ task, className }: { task: Task; className?: string }) {
  if (task.assignee?.kind === "agent") {
    const name = `${getHarness(task.assignee.provider).name}${task.assignee.model ? ` · ${task.assignee.model}` : ""}`
    return (
      <span title={`AI agent: ${name}`} className={cn("inline-flex shrink-0", className)}>
        <HarnessIcon harness={task.assignee.provider} size={16} />
      </span>
    )
  }
  if (task.assigneeUser) {
    const person = task.assigneeUser
    const label = person.name ?? person.login ?? "Someone"
    return person.avatarUrl ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={person.avatarUrl} alt={label} title={label} className={cn("size-5 shrink-0 rounded-full", className)} />
    ) : (
      <span
        title={label}
        className={cn("bg-muted text-muted-foreground grid size-5 shrink-0 place-items-center rounded-full text-[10px] font-medium uppercase", className)}
      >
        {label.slice(0, 1)}
      </span>
    )
  }
  return (
    <span title="Unassigned" className={cn("text-muted-foreground grid size-5 shrink-0 place-items-center rounded-full border border-dashed", className)}>
      <UserRoundIcon className="size-3" />
    </span>
  )
}

/** ISO times in the server's words, shown in the reader's own clock. */
export function readableReason(reason: string): string {
  return reason.replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/g, (iso) => {
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
  })
}

/** "Starts Dec 29, 6:00 PM" for a task held only by its start time: short, so a narrow card does not cut the time off. */
function startsAt(task: Task): string | null {
  if (task.runSchedule?.kind !== "at") return null
  const at = new Date(task.runSchedule.at)
  if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) return null
  const year = at.getFullYear() === new Date().getFullYear() ? undefined : "numeric"
  return `Starts ${at.toLocaleString(undefined, { month: "short", day: "numeric", year, hour: "numeric", minute: "2-digit" })}`
}

/** What is happening to a task now, in a few words, or null when there is nothing to say. */
export function TaskStatusLine({ task, className }: { task: Task; className?: string }) {
  const base = cn("inline-flex min-w-0 items-center gap-1 text-xs", className)
  switch (task.status) {
    case "running":
      return (
        <span className={cn(base, "text-ucch-active")}>
          <Loader2Icon className="size-3 shrink-0 animate-spin" />
          <span className="truncate">{task.stage === "in_review" ? "Verifying" : task.stage === "in_progress" ? "Working" : "Drafting a plan"}</span>
        </span>
      )
    case "waiting":
      return (
        <span className={cn(base, "text-muted-foreground")} title={task.waitingReason ? readableReason(task.waitingReason) : undefined}>
          <ClockIcon className="size-3 shrink-0" />
          <span className="truncate">{startsAt(task) ?? (task.waitingReason ? readableReason(task.waitingReason) : "Waiting")}</span>
        </span>
      )
    case "needs_input":
      return (
        <span className={cn(base, "text-warning")}>
          <MessageCircleQuestionIcon className="size-3 shrink-0" />
          <span className="truncate">Needs your input</span>
        </span>
      )
    case "failed":
      return (
        <span className={cn(base, "text-danger")} title={task.lastError ?? undefined}>
          <AlertTriangleIcon className="size-3 shrink-0" />
          <span className="truncate">Failed</span>
        </span>
      )
    default:
      if (task.stage === "planned" && task.assignee?.kind === "agent") {
        return (
          <span className={cn(base, "text-muted-foreground")}>
            <ClockIcon className="size-3 shrink-0" />
            <span className="truncate">{describeSchedule(task.runSchedule)}</span>
          </span>
        )
      }
      if (task.stage === "in_review" && task.verification?.passed) {
        return (
          <span className={cn(base, "text-success")}>
            <CircleCheckIcon className="size-3 shrink-0" />
            <span className="truncate">Verified, mark it Done</span>
          </span>
        )
      }
      return null
  }
}

/** The workspace and project a task is filed under, as small chips. */
export function PlaceChips({ task, showWorkspace = true }: { task: Task; showWorkspace?: boolean }) {
  if (!task.workspace && !task.project) return null
  return (
    <span className="text-muted-foreground inline-flex min-w-0 items-center gap-1 text-xs">
      {showWorkspace && task.workspace && <span className="bg-muted truncate rounded px-1.5 py-0.5">{task.workspace.name}</span>}
      {task.project && <span className="bg-muted truncate rounded px-1.5 py-0.5">{task.project.name}</span>}
    </span>
  )
}
