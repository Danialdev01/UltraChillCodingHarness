"use client"

import * as React from "react"
import { ArrowRightIcon, CheckCheckIcon, SignalIcon, Trash2Icon, XIcon } from "lucide-react"
import { TASK_PRIORITIES, TASK_PRIORITY_LABELS, getMissingForPlanned } from "@ucch/protocol/plain"
import type { Task, TaskPriority } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { qk } from "@/lib/query-keys"
import { useToast } from "@/lib/realtime"
import { deleteTask, moveTask, updateTask } from "@/lib/tasks-api"
import { useInvalidate } from "@/lib/use-invalidate"
import { PriorityIcon } from "./task-meta"

type SetTasks = (update: (current: Task[] | null) => Task[]) => void

/** How many of `results` failed, and the first reason, for one toast. */
function failures(results: PromiseSettledResult<unknown>[]): { count: number; reason: string } {
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
  const first = failed[0]?.reason
  return { count: failed.length, reason: first instanceof Error ? first.message : String(first ?? "") }
}

const plural = (n: number) => `${n} task${n === 1 ? "" : "s"}`

/**
 * What can be done to several Inbox tasks at once: set their priority,
 * move the ready ones to Planned, or delete them. Each change shows at once
 * and is put back, task by task, where the server refuses it.
 */
export function InboxSelectionBar({
  selection,
  total,
  setTasks,
  onSelectAll,
  onClear,
}: {
  selection: readonly Task[]
  total: number
  setTasks: SetTasks
  onSelectAll: () => void
  onClear: () => void
}) {
  const invalidate = useInvalidate()
  const toast = useToast()
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const ready = selection.filter((t) => t.stage === "inbox" && getMissingForPlanned(t).length === 0)

  async function each(
    tasks: readonly Task[],
    optimistic: (task: Task) => Partial<Task>,
    call: (task: Task) => Promise<unknown>,
    done: string,
    failed: string,
  ) {
    const before = new Map(tasks.map((t) => [t.id, t]))
    setTasks((current) => (current ?? []).map((t) => (before.has(t.id) ? { ...t, ...optimistic(t) } : t)))
    setBusy(true)
    const results = await Promise.allSettled(tasks.map(call))
    setBusy(false)
    // Put back only the ones refused.
    const refused = new Set(tasks.filter((_, i) => results[i]!.status === "rejected").map((t) => t.id))
    if (refused.size > 0) {
      setTasks((current) => (current ?? []).map((t) => (refused.has(t.id) ? before.get(t.id)! : t)))
    }
    invalidate(qk.tasks.all)
    const { count, reason } = failures(results)
    if (count === 0) toast({ title: done })
    else toast({ title: `${failed} ${plural(count)}`, description: reason, tone: "error" })
  }

  function setPriority(priority: TaskPriority) {
    void each(
      selection,
      () => ({ priority }),
      (t) => updateTask(t.id, { priority }),
      `${TASK_PRIORITY_LABELS[priority]} priority on ${plural(selection.length)}`,
      "Could not set the priority of",
    )
  }

  async function plan() {
    if (ready.length === 0) return
    await each(
      ready,
      () => ({ stage: "planned" }),
      (t) => moveTask(t.id, "planned"),
      `Moved ${plural(ready.length)} to Planned`,
      "Could not move",
    )
    // Moved on: no longer in the Inbox, nor in the selection.
    setTasks((current) => (current ?? []).filter((t) => !ready.some((r) => r.id === t.id && t.stage === "planned")))
  }

  async function remove() {
    const ids = selection.map((t) => t.id)
    const results = await Promise.allSettled(ids.map((id) => deleteTask(id)))
    const gone = new Set(ids.filter((_, i) => results[i]!.status === "fulfilled"))
    setTasks((current) => (current ?? []).filter((t) => !gone.has(t.id)))
    invalidate(qk.tasks.all)
    const { count, reason } = failures(results)
    if (count > 0) throw new Error(`Could not delete ${plural(count)}: ${reason}`)
    toast({ title: `Deleted ${plural(gone.size)}` })
    onClear()
  }

  const notReady = selection.length - ready.length

  return (
    <div
      role="toolbar"
      aria-label="Selected tasks"
      className="bg-ucch-active-bg flex h-10 shrink-0 items-center gap-1.5 border-b pr-2 pl-4"
    >
      <span className="text-ucch-active min-w-0 truncate text-xs font-medium" aria-live="polite">
        {selection.length} selected
      </span>
      {selection.length < total && (
        <Button variant="ghost" size="sm" className="text-ucch-active h-7 text-xs" onClick={onSelectAll}>
          <CheckCheckIcon /> Select all {total}
        </Button>
      )}
      <span className="flex-1" />
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="h-7 text-xs" disabled={busy} />}>
          <SignalIcon /> Priority
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          {TASK_PRIORITIES.map((p) => (
            <DropdownMenuItem key={p} onClick={() => setPriority(p)}>
              <PriorityIcon priority={p} /> {TASK_PRIORITY_LABELS[p]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        disabled={busy || ready.length === 0}
        onClick={() => void plan()}
        title={
          ready.length === 0
            ? "None of these has a workspace, project, plan and assignee yet"
            : notReady > 0
              ? `${plural(notReady)} still need details and stay in the Inbox`
              : undefined
        }
      >
        <ArrowRightIcon /> Move {ready.length > 0 && ready.length < selection.length ? `${ready.length} ` : ""}to Planned
      </Button>
      <Button
        variant="outline"
        size="sm"
        className="text-danger h-7 text-xs"
        disabled={busy}
        onClick={() => setConfirmDelete(true)}
      >
        <Trash2Icon /> Delete
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Clear the selection (Esc)" title="Clear the selection (Esc)" onClick={onClear}>
        <XIcon />
      </Button>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${plural(selection.length)}?`}
        description="They are deleted with their plans and references. This cannot be undone."
        onConfirm={remove}
      />
    </div>
  )
}
