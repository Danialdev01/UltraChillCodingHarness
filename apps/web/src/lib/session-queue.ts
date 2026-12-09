"use client"

import { useQuery, useQueryClient } from "@tanstack/react-query"

import { taskMessages } from "@/lib/task-draft"
import type { Task } from "@/lib/tasks-api"

/**
 * A session's task queue (`/api/threads/:id/queue`): planned tasks the
 * server sends one after the other in that session, each once the turn
 * before it has ended. Kept on the server, so it carries on with the tab
 * closed; a server restart ends it.
 */
export type QueueItemState = "waiting" | "running" | "done" | "failed" | "cancelled" | "skipped"
export type QueueStatus = "running" | "stopping" | "stopped" | "done" | "failed"

export interface QueueItem {
  taskId: string
  title: string
  state: QueueItemState
  error?: string
}

export interface SessionQueueView {
  threadId: string
  status: QueueStatus
  items: QueueItem[]
  startedBy: string
  startedAt: string
  endedAt: string | null
}

export interface QueueAgent {
  provider: string
  model?: string
  effort?: string
}

export const queueKey = (threadId: string) => ["session-queue", threadId] as const

export function queueActive(queue: SessionQueueView | null | undefined): boolean {
  return queue?.status === "running" || queue?.status === "stopping"
}

async function call(threadId: string, method: string, body?: unknown): Promise<SessionQueueView | null> {
  const response = await fetch(`/api/threads/${threadId}/queue`, {
    method,
    credentials: "include",
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  })
  const json = (await response.json().catch(() => ({}))) as { queue?: SessionQueueView | null; error?: string }
  if (!response.ok) throw new Error(json.error ?? `The queue request failed (${response.status}).`)
  return json.queue ?? null
}

export const fetchQueue = (threadId: string) => call(threadId, "GET")

/**
 * Starts the queue: `tasks` in the order they run, each sent as its own
 * message with the task's attachments (`taskMessage`).
 */
export async function startQueue(
  threadId: string,
  projectHash: string,
  tasks: readonly Task[],
  agent: QueueAgent,
): Promise<SessionQueueView | null> {
  const messages = await taskMessages(projectHash, tasks)
  return call(threadId, "PUT", {
    tasks: tasks.map((task, i) => {
      const { text, images } = messages[i]!
      return { taskId: task.id, text, ...(images.length ? { images } : {}) }
    }),
    provider: agent.provider,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
  })
}

/** The waiting tasks in a new order; those left out come off the queue. */
export const reorderQueue = (threadId: string, order: readonly string[]) => call(threadId, "PATCH", { order })

/** Stops after the running task; on a finished queue, clears it. */
export const stopQueue = (threadId: string) => call(threadId, "DELETE")

/** The session's queue, polled while it runs. */
export function useSessionQueue(threadId: string | null) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: queueKey(threadId ?? ""),
    queryFn: () => fetchQueue(threadId!),
    enabled: threadId !== null,
    refetchInterval: (q) => (queueActive(q.state.data) ? 2_500 : false),
  })
  const set = (queue: SessionQueueView | null) => {
    if (threadId) client.setQueryData(queueKey(threadId), queue)
  }
  return { queue: query.data ?? null, set, refetch: query.refetch }
}

/** `list` with the item at `index` moved by `delta` places, clamped to the ends. */
export function moveItem<T>(list: readonly T[], index: number, delta: number): T[] {
  const to = Math.max(0, Math.min(list.length - 1, index + delta))
  if (index < 0 || index >= list.length || to === index) return [...list]
  const next = [...list]
  const [item] = next.splice(index, 1)
  next.splice(to, 0, item!)
  return next
}
