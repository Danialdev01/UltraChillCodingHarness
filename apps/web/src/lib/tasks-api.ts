/**
 * Tasks (`/task`), over the API.
 *
 * Mirrors the server's `TasksService`: a person's ideas in their Inbox,
 * planned with a workspace, a project, a plan and an assignee, then worked
 * on -- by a person in a session, or by an agent on its schedule.
 */

import type {
  ProjectTask,
  Task,
  TaskAssignee,
  TaskPriority,
  TaskReference,
  TaskRunSchedule,
  TaskStage,
} from "@ucch/protocol"

import { planForAgent } from "@ucch/protocol/plain"

import { FieldConflictError } from "./field-edit"
import { qk } from "./query-keys"

export type { ProjectTask, Task, TaskAssignee, TaskPriority, TaskReference, TaskRunSchedule, TaskStage }

/** Inbox, or Planned: the board of every task past the Inbox. */
export type TaskView = "inbox" | "planned"

export interface TaskInput {
  title: string
  description?: string
  references?: TaskReference[]
  priority?: TaskPriority
  labels?: string[]
  dueDate?: string | null
  workspaceId?: string | null
  projectId?: string | null
  assignee?: TaskAssignee | null
}

/** What a person may change about a task, besides where it is. */
export interface TaskPatch {
  title?: string
  description?: string
  references?: TaskReference[]
  priority?: TaskPriority
  labels?: string[]
  dueDate?: string | null
  workspaceId?: string | null
  projectId?: string | null
  assignee?: TaskAssignee | null
  runSchedule?: TaskRunSchedule | null
  research?: string | null
}

/** The server's message, or a fallback, as one throwable thing. */
async function fail(response: Response, fallback: string): Promise<never> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  throw new Error(body.error ?? fallback)
}

const json = { "content-type": "application/json" }

async function send<T>(url: string, method: string, body: unknown, fallback: string): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "include",
    headers: json,
    body: JSON.stringify(body ?? {}),
  })
  if (!response.ok) await fail(response, fallback)
  return (await response.json()) as T
}

async function list(query: string): Promise<Task[]> {
  const response = await fetch(`/api/tasks?${query}`, { credentials: "include" })
  if (!response.ok) await fail(response, "Could not load the tasks.")
  return ((await response.json()) as { tasks: Task[] }).tasks
}

/** One of the person's own lists. */
export function listMyTasks(view: TaskView): Promise<Task[]> {
  return list(`view=${view}`)
}

/** A workspace's tasks, optionally one project's. */
export function listWorkspaceTasks(workspaceHash: string, projectHash?: string | null): Promise<Task[]> {
  const query = new URLSearchParams({ workspace: workspaceHash })
  if (projectHash) query.set("project", projectHash)
  return list(query.toString())
}

/** A project's tasks waiting to be started (`/list`): the Planned column, top to bottom. */
export function plannedTasks(tasks: readonly Task[]): Task[] {
  return tasks.filter((task) => task.stage === "planned").sort((a, b) => a.position - b.position)
}

export async function fetchTask(id: string): Promise<Task> {
  const response = await fetch(`/api/tasks/${id}`, { credentials: "include" })
  if (!response.ok) await fail(response, "Could not load the task.")
  return ((await response.json()) as { task: Task }).task
}

export async function fetchTaskCounts(): Promise<{ inbox: number }> {
  const response = await fetch(`/api/tasks/counts`, { credentials: "include" })
  if (!response.ok) await fail(response, "Could not count the tasks.")
  return (await response.json()) as { inbox: number }
}

export async function createTask(input: TaskInput): Promise<Task> {
  return (await send<{ task: Task }>(`/api/tasks`, "POST", input, "Could not add the task.")).task
}

/**
 * Writes the fields in `patch`. With `base` -- what those fields held when
 * the edit began -- a field somebody else changed meanwhile is refused as a
 * `FieldConflictError` carrying their version (`lib/field-edit.ts`).
 */
export async function updateTask(id: string, patch: TaskPatch, base?: Partial<TaskPatch>): Promise<Task> {
  const response = await fetch(`/api/tasks/${id}`, {
    method: "PATCH",
    credentials: "include",
    headers: json,
    body: JSON.stringify(base ? { ...patch, base } : patch),
  })
  if (response.status === 409) {
    const body = (await response.json().catch(() => ({}))) as { task?: Task; error?: string }
    if (body.task) {
      throw new FieldConflictError(body.error ?? "Someone else changed this task meanwhile; it now shows their version.", body.task)
    }
  }
  if (!response.ok) await fail(response, "Could not save the task.")
  return ((await response.json()) as { task: Task }).task
}

export async function moveTask(id: string, stage: TaskStage, position?: number): Promise<Task> {
  return (
    await send<{ task: Task }>(
      `/api/tasks/${id}/move`,
      "POST",
      { stage, ...(position !== undefined ? { position } : {}) },
      "Could not move the task.",
    )
  ).task
}

/** Links a session the person just opened to their task, and puts it In progress. */
export async function startTask(id: string, threadId: string): Promise<Task> {
  return (await send<{ task: Task }>(`/api/tasks/${id}/start`, "POST", { threadId }, "Could not start the task.")).task
}

/** Asks the AI for a draft plan; it arrives on the task as `research`. */
export async function draftTaskPlan(id: string): Promise<Task> {
  return (await send<{ task: Task }>(`/api/tasks/${id}/draft-plan`, "POST", {}, "Could not ask for a draft plan.")).task
}

export async function answerTask(id: string, answer: string): Promise<Task> {
  return (await send<{ task: Task }>(`/api/tasks/${id}/feedback`, "POST", { answer }, "Could not send the answer.")).task
}

export async function retryTask(id: string): Promise<Task> {
  return (await send<{ task: Task }>(`/api/tasks/${id}/retry`, "POST", {}, "Could not retry the task.")).task
}

export async function deleteTask(id: string): Promise<void> {
  const response = await fetch(`/api/tasks/${id}`, { method: "DELETE", credentials: "include" })
  if (!response.ok) await fail(response, "Could not delete the task.")
}

/** The cached lists, keyed for `useCachedState`. */
export const taskQueries = {
  mine: (view: TaskView) => ({ queryKey: qk.tasks.mine(view), queryFn: () => listMyTasks(view), persist: true }),
  workspace: (workspaceHash: string, projectHash?: string | null) => ({
    queryKey: qk.tasks.workspace(workspaceHash, projectHash ?? null),
    queryFn: () => listWorkspaceTasks(workspaceHash, projectHash),
    persist: true,
  }),
  counts: () => ({ queryKey: qk.tasks.counts(), queryFn: fetchTaskCounts, persist: false }),
}

/**
 * Whether a chat thread is one the Tasks pipeline opened -- titled
 * `Task: …` or `Verify: …` by the server -- rather than a conversation.
 */
export function isTaskThreadTitle(title: string | null | undefined): boolean {
  return !!title && (title.startsWith("Task: ") || title.startsWith("Verify: "))
}

/**
 * Where a task's thread can be watched: the project's address, which
 * redirects to the session that thread is -- the task knows a thread by its
 * id, the address by its hash.
 */
export function taskThreadHref(ws: string, hash: string, threadId: string): string {
  return `/${ws}/p/${hash}?thread=${threadId}`
}

/** The first message of a session opened to work on a task: its plan, and what it points at. */
export function taskPrompt(task: Task): string {
  return taskSection(task, `# Task: ${task.title}`, "##")
}

function taskSection(task: Task, heading: string, sub: string): string {
  const parts = [heading]
  if (task.description.trim()) parts.push(planForAgent(task.description))
  if (task.research?.trim()) parts.push(`${sub} Draft plan from research\n${task.research.trim()}`)
  const refs = task.references.map((ref) =>
    ref.kind === "url" ? `- ${ref.url}` : ref.kind === "file" ? `- @${ref.path}` : `- Attached: ${ref.name}`,
  )
  if (refs.length > 0) parts.push(`${sub} References\n${refs.join("\n")}`)
  return parts.join("\n\n")
}

/**
 * The first message of one session opened on several tasks (the Planned
 * board's multi-select): each task's plan, numbered, to be done in order.
 * One task is the same message `taskPrompt` writes.
 */
export function tasksPrompt(tasks: readonly Task[]): string {
  if (tasks.length === 1) return taskPrompt(tasks[0]!)
  const intro = `# Tasks (${tasks.length})\n\nWork through these tasks in this one session, in order. Finish each before starting the next.`
  return [intro, ...tasks.map((task, i) => taskSection(task, `## ${i + 1}. ${task.title}`, "###"))].join("\n\n")
}

/** The name of a session opened on these tasks. */
export function tasksSessionTitle(tasks: readonly Task[]): string {
  const first = tasks[0]?.title ?? ""
  const title = tasks.length > 1 ? `${first} (+${tasks.length - 1} more)` : first
  return title.slice(0, 200)
}

/** A workspace's projects, for the task's Project picker: any workspace, not only the open one. */
export async function fetchWorkspaceProjects(workspaceId: string): Promise<{ id: string; hash: string; name: string; defaultBranch?: string }[]> {
  const response = await fetch(`/api/workspaces/${workspaceId}/projects`, { credentials: "include" })
  if (!response.ok) await fail(response, "Could not list the workspace's projects.")
  return ((await response.json()) as { projects: { id: string; hash: string; name: string; defaultBranch?: string }[] }).projects
}
