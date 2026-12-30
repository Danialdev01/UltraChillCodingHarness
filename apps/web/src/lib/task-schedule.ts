/**
 * Scheduling several planned tasks at once: which can be, and what each one
 * is sent. The server's scheduler then opens a session per task and works on
 * it (`task-scheduler.ts`, `task-pipeline.ts`).
 */

import type { Task, TaskAssignee, TaskRunSchedule } from "@ucch/protocol"

import type { TaskPatch } from "./tasks-api"

export type TaskAgent = Extract<TaskAssignee, { kind: "agent" }>

/** A planned task this person can hand to an agent, or whose agent they can reschedule. */
export function canSchedule(task: Task, userId: string | undefined): boolean {
  if (task.stage !== "planned" || !task.project || task.status === "running") return false
  return task.assignee?.kind === "agent" || (task.assignee?.kind === "user" && task.assignee.userId === userId)
}

/** Why these cannot be started together in one session by hand, or null when they can. */
export function oneSessionProblem(tasks: readonly Task[]): string | null {
  if (tasks.some((t) => t.assignee?.kind !== "user")) return "An agent's task starts by itself, on its schedule"
  if (new Set(tasks.map((t) => t.project?.id)).size > 1) return "Only tasks of the same project run in one session"
  return null
}

/** What scheduling changes on a task: one that already has an agent keeps it. */
export function schedulePatch(task: Task, agent: TaskAgent | null, runSchedule: TaskRunSchedule): TaskPatch {
  if (task.assignee?.kind === "agent" || !agent) return { runSchedule }
  return { assignee: agent, runSchedule }
}

/** An ISO time as a `datetime-local` input's value, in the reader's zone. */
export function toLocalInput(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

/** The start offered first: the next full hour at least half an hour away. */
export function defaultStart(now = new Date()): string {
  const at = new Date(now.getTime() + 30 * 60_000)
  if (at.getMinutes() > 0 || at.getSeconds() > 0 || at.getMilliseconds() > 0) at.setHours(at.getHours() + 1, 0, 0, 0)
  return at.toISOString()
}

/** Weeknights, in the reader's own zone. */
export function defaultWindow(): Extract<TaskRunSchedule, { kind: "window" }> {
  return {
    kind: "window",
    days: [1, 2, 3, 4, 5],
    from: "22:00",
    to: "06:00",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  }
}
