"use client"

import * as React from "react"
import {
  CheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  ListOrderedIcon,
  Loader2Icon,
  PlayIcon,
  SquareIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  moveItem,
  queueActive,
  reorderQueue,
  startQueue,
  stopQueue,
  type QueueAgent,
  type QueueItem,
  type SessionQueueView,
} from "@/lib/session-queue"
import { listWorkspaceTasks, plannedTasks, type Task } from "@/lib/tasks-api"
import { TaskOrderList, type OrderRow } from "./task-order-list"

/**
 * `/queue` in a chat: the project's planned tasks, to put in order and run
 * one after the other in this session. Once started it shows how far the
 * queue has got, lets the waiting tasks be moved or taken off, and stops
 * after the task that is running.
 */
export function TaskQueueCard({
  threadId,
  workspaceHash,
  projectHash,
  queue,
  onQueue,
  setup,
  onClose,
  agent,
  turnRunning,
}: {
  threadId: string
  workspaceHash: string
  projectHash: string
  /** The session's queue on the server, if it has one. */
  queue: SessionQueueView | null
  onQueue: (queue: SessionQueueView | null) => void
  /** Picking and ordering the tasks, before a queue starts. */
  setup: boolean
  onClose: () => void
  /** What the tasks run on: the composer's harness, model and effort. */
  agent: QueueAgent
  /** A turn is running now: a queue cannot start until it ends. */
  turnRunning: boolean
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function act(fn: () => Promise<SessionQueueView | null>) {
    setBusy(true)
    setError(null)
    try {
      onQueue(await fn())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const showQueue = queue && (!setup || queueActive(queue))

  return (
    <div className="composer-glass relative rounded-xl border px-3 py-2 text-sm" data-testid="queue-card">
      <div className="text-muted-foreground flex items-center gap-1.5 pr-6 text-xs">
        <ListOrderedIcon className="size-3.5 shrink-0" />
        <span className="font-medium">Queue</span>
        {showQueue ? <span>· {summary(queue)}</span> : <span>· run planned tasks one after the other in this session</span>}
      </div>
      {!(showQueue && queueActive(queue)) && (
        <button
          type="button"
          onClick={() => {
            if (showQueue) void act(() => stopQueue(threadId))
            onClose()
          }}
          className="text-muted-foreground hover:text-foreground absolute top-1.5 right-1.5 rounded p-0.5"
          title="Dismiss"
        >
          <XIcon className="size-3.5" />
          <span className="sr-only">Dismiss</span>
        </button>
      )}
      {showQueue ? (
        <RunningQueue queue={queue} busy={busy} onReorder={(order) => void act(() => reorderQueue(threadId, order))} onStop={() => void act(() => stopQueue(threadId))} />
      ) : (
        <QueueSetup
          workspaceHash={workspaceHash}
          projectHash={projectHash}
          busy={busy}
          blocked={turnRunning ? "Wait for the agent to finish, then start the queue" : null}
          onStart={(tasks) => void act(() => startQueue(threadId, projectHash, tasks, agent))}
        />
      )}
      {error && (
        <p role="alert" className="text-danger mt-1 text-xs">
          {error}
        </p>
      )}
    </div>
  )
}

function summary(queue: SessionQueueView): string {
  const done = queue.items.filter((i) => i.state === "done").length
  const total = queue.items.length
  switch (queue.status) {
    case "running":
      return `${done} of ${total} done`
    case "stopping":
      return `stopping after the current task · ${done} of ${total} done`
    case "stopped":
      return `stopped · ${done} of ${total} done`
    case "failed":
      return `stopped on a failed task · ${done} of ${total} done`
    case "done":
      return `all ${total} done`
  }
}

/** The project's planned tasks, all picked, in the board's order, to reorder before starting. */
function QueueSetup({
  workspaceHash,
  projectHash,
  busy,
  blocked,
  onStart,
}: {
  workspaceHash: string
  projectHash: string
  busy: boolean
  blocked: string | null
  onStart: (tasks: Task[]) => void
}) {
  const [tasks, setTasks] = React.useState<Task[] | null>(null)
  const [skipped, setSkipped] = React.useState<ReadonlySet<string>>(() => new Set())
  const [loadError, setLoadError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    listWorkspaceTasks(workspaceHash, projectHash).then(
      (all) => {
        if (cancelled) return
        // An agent's task runs on its own pipeline, not in a person's session.
        setTasks(plannedTasks(all).filter((t) => t.assignee?.kind !== "agent"))
      },
      (e: unknown) => !cancelled && setLoadError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      cancelled = true
    }
  }, [workspaceHash, projectHash])

  if (loadError) {
    return (
      <p role="alert" className="text-danger mt-1 text-xs">
        {loadError}
      </p>
    )
  }
  if (!tasks) {
    return (
      <p className="text-muted-foreground mt-1 flex items-center gap-1.5 text-xs">
        <Loader2Icon className="size-3 animate-spin" />
        Loading the planned tasks…
      </p>
    )
  }
  if (tasks.length === 0) return <p className="text-muted-foreground mt-1 text-xs">Nothing planned for this project.</p>

  const picked = tasks.filter((t) => !skipped.has(t.id))
  return (
    <div className="mt-1 flex flex-col gap-2">
      <div className="max-h-72 overflow-y-auto">
        <TaskOrderList
          rows={tasks.map((t) => ({ id: t.id, title: t.title, detail: detailOf(t), checked: !skipped.has(t.id) }))}
          onMove={(index, delta) => setTasks((list) => (list ? moveItem(list, index, delta) : list))}
          onToggle={(id, checked) =>
            setSkipped((current) => {
              const next = new Set(current)
              if (checked) next.delete(id)
              else next.add(id)
              return next
            })
          }
          disabled={busy}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-muted-foreground min-w-0 flex-1 text-xs">
          {blocked ??
            "Each task is sent as its own message once the one before it is answered. Runs on the server, so you can close the tab."}
        </p>
        <Button size="sm" disabled={busy || picked.length === 0 || blocked !== null} onClick={() => onStart(picked)}>
          {busy ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
          Start {picked.length === 1 ? "1 task" : `${picked.length} tasks`}
        </Button>
      </div>
    </div>
  )
}

function detailOf(task: Task): string | undefined {
  const text = task.description.trim()
  return text && text !== "." ? text : undefined
}

/** A started queue: where each task is, the waiting ones movable, and Stop. */
function RunningQueue({
  queue,
  busy,
  onReorder,
  onStop,
}: {
  queue: SessionQueueView
  busy: boolean
  onReorder: (order: string[]) => void
  onStop: () => void
}) {
  const active = queueActive(queue)
  const settled = queue.items.filter((i) => i.state !== "waiting")
  const waiting = queue.items.filter((i) => i.state === "waiting")
  const rows: OrderRow[] = queue.items.map((item) => ({
    id: item.taskId,
    title: item.title,
    detail: item.error,
    fixed: !active || item.state !== "waiting",
    trailing: <StateIcon item={item} />,
  }))

  return (
    <div className="mt-1 flex flex-col gap-2">
      <div className="max-h-72 overflow-y-auto">
        <TaskOrderList
          rows={rows}
          onMove={(index, delta) => onReorder(moveItem(waiting, index - settled.length, delta).map((i) => i.taskId))}
          disabled={busy || queue.status !== "running"}
        />
      </div>
      {active && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground min-w-0 flex-1 text-xs">
            {queue.status === "stopping"
              ? "The task running now finishes; the rest stay Planned."
              : "Stopping lets the task running now finish. The stop button under the box cancels it, which stops the queue too."}
          </p>
          <Button size="sm" variant="outline" disabled={busy || queue.status === "stopping"} onClick={onStop}>
            <SquareIcon />
            Stop queue
          </Button>
        </div>
      )}
    </div>
  )
}

function StateIcon({ item }: { item: QueueItem }) {
  const common = "size-3.5 shrink-0"
  switch (item.state) {
    case "running":
      return <Loader2Icon className={`${common} text-ucch-active animate-spin`} aria-label="Running" />
    case "done":
      return <CheckIcon className={`${common} text-ucch-active`} aria-label="Done" />
    case "failed":
      return <TriangleAlertIcon className={`${common} text-danger`} aria-label="Failed" />
    case "cancelled":
      return <CircleSlashIcon className={`${common} text-muted-foreground`} aria-label="Cancelled" />
    case "skipped":
      return <CircleSlashIcon className={`${common} text-muted-foreground`} aria-label="Not run" />
    default:
      return <CircleDashedIcon className={`${common} text-muted-foreground`} aria-label="Waiting" />
  }
}
