"use client"

import * as React from "react"
import { PlayIcon, XIcon } from "lucide-react"
import { BOARD_STAGES, TASK_STAGE_LABELS } from "@ucch/protocol/plain"
import type { Task, TaskStage } from "@ucch/protocol"

import { cn } from "@/lib/utils"
import { useMe } from "@/lib/workspace-context"
import { AssigneeMark, PlaceChips, PriorityIcon, StageIcon, TaskStatusLine } from "./task-meta"

type BoardStage = (typeof BOARD_STAGES)[number]

const HINTS: Record<BoardStage, string> = {
  planned: "Ready to be worked on",
  in_progress: "Being worked on",
  in_review: "Waiting for a person to check",
  done: "Marked done by a person. Archived after a week",
}

/** The stages only an agent's pipeline puts its task in. */
const AGENT_ONLY: ReadonlySet<TaskStage> = new Set(["in_progress", "in_review"])

/** The board's cards in the order it draws them, for the panel's Previous / Next. */
export function boardOrder(tasks: readonly Task[] | null): string[] {
  return BOARD_STAGES.flatMap((stage) =>
    (tasks ?? [])
      .filter((t) => t.stage === stage)
      .sort((a, b) => a.position - b.position)
      .map((t) => t.id),
  )
}

/**
 * The Planned board: Planned, In progress, In review and Done, as Linear's
 * board view. A person drags their own tasks along -- into Done is how a
 * task is finished -- and starts a session on a planned one from its card.
 * An agent's task moves through In progress and In review by itself.
 */
export function TasksBoard({
  tasks,
  onOpen,
  onMove,
  onStart,
  onStartMany,
  showWorkspace = true,
}: {
  tasks: readonly Task[] | null
  onOpen: (task: Task) => void
  onMove: (task: Task, stage: TaskStage, position: number) => void
  onStart: (task: Task) => void
  /** Several planned tasks of one project, picked with their checkboxes, run in one session. */
  onStartMany?: (tasks: Task[]) => void
  showWorkspace?: boolean
}) {
  const me = useMe()
  const [picked, setPicked] = React.useState<readonly string[]>([])
  const [dragId, setDragId] = React.useState<string | null>(null)
  const [dropAt, setDropAt] = React.useState<{ stage: TaskStage; index: number } | null>(null)

  const columns = React.useMemo(() => {
    const byStage = new Map<TaskStage, Task[]>(BOARD_STAGES.map((s) => [s, []]))
    for (const task of tasks ?? []) byStage.get(task.stage)?.push(task)
    for (const list of byStage.values()) list.sort((a, b) => a.position - b.position)
    return byStage
  }, [tasks])

  const dragged = tasks?.find((t) => t.id === dragId) ?? null

  /** A card a session can be started on from here: the person's own, planned, filed under a project. */
  const startable = React.useCallback(
    (task: Task) =>
      task.stage === "planned" &&
      task.project !== null &&
      task.assignee?.kind === "user" &&
      task.assignee.userId === me?.userId,
    [me?.userId],
  )

  // In the Planned column's order; a card that moved on, or went, drops out.
  const selection = React.useMemo(
    () => (columns.get("planned") ?? []).filter((t) => picked.includes(t.id) && startable(t)),
    [columns, picked, startable],
  )
  // One session is in one project: the first pick decides which.
  const selectionProject = selection[0]?.project?.id ?? null

  function togglePick(task: Task, on: boolean) {
    setPicked((current) => (on ? [...current.filter((id) => id !== task.id), task.id] : current.filter((id) => id !== task.id)))
  }

  const refuses = (task: Task | null, stage: TaskStage) =>
    task !== null && task.stage !== stage && task.assignee?.kind === "agent" && AGENT_ONLY.has(stage)

  /** Where a dragged card would land, as a position the server sorts by. */
  function positionAt(stage: TaskStage, index: number, movingId: string): number {
    const list = (columns.get(stage) ?? []).filter((t) => t.id !== movingId)
    const before = list[index - 1]
    const after = list[index]
    if (!before && !after) return 0
    if (!before) return after!.position - 1
    if (!after) return before.position + 1
    return (before.position + after.position) / 2
  }

  function indexFromPointer(event: React.DragEvent, stage: TaskStage): number {
    const cards = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>("[data-task-id]")).filter(
      (el) => el.dataset.taskId !== dragId,
    )
    const index = cards.findIndex((el) => {
      const box = el.getBoundingClientRect()
      return event.clientY < box.top + box.height / 2
    })
    return index === -1 ? (columns.get(stage) ?? []).filter((t) => t.id !== dragId).length : index
  }

  function drop(stage: TaskStage, index: number) {
    const task = dragged
    setDragId(null)
    setDropAt(null)
    if (!task || refuses(task, stage)) return
    onMove(task, stage, positionAt(stage, index, task.id))
  }

  return (
    <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
      {BOARD_STAGES.map((stage) => {
        const list = columns.get(stage) ?? []
        const refused = refuses(dragged, stage)
        return (
          <section
            key={stage}
            aria-label={TASK_STAGE_LABELS[stage]}
            className={cn(
              "bg-muted/30 flex min-w-64 flex-1 basis-0 flex-col rounded-xl border",
              dropAt?.stage === stage && !refused && "ring-ucch-active ring-2",
              refused && "bg-muted border-dashed",
            )}
            onDragOver={(event) => {
              if (!dragId || refused) return
              event.preventDefault()
              event.dataTransfer.dropEffect = "move"
              const index = indexFromPointer(event, stage)
              if (dropAt?.stage !== stage || dropAt.index !== index) setDropAt({ stage, index })
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropAt(null)
            }}
            onDrop={(event) => {
              event.preventDefault()
              drop(stage, indexFromPointer(event, stage))
            }}
          >
            <header className="flex items-center gap-2 px-3 pt-3 pb-2">
              <StageIcon stage={stage} />
              <h2 className="shrink-0 text-sm font-medium whitespace-nowrap">{TASK_STAGE_LABELS[stage]}</h2>
              <span className="text-muted-foreground text-xs">{list.length}</span>
              <span className="text-muted-foreground ml-auto min-w-0 truncate text-[11px]">{HINTS[stage]}</span>
            </header>
            {stage === "planned" && onStartMany && selection.length > 0 && (
              <div
                role="toolbar"
                aria-label="Selected tasks"
                className="bg-ucch-active-bg mx-2 mb-2 flex items-center gap-1.5 rounded-lg px-2 py-1.5"
              >
                <span className="text-ucch-active min-w-0 flex-1 truncate text-xs font-medium">
                  {selection.length} selected · {selection[0]!.project!.name}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onStartMany(selection)
                    setPicked([])
                  }}
                  className="bg-ucch-active text-background hover:bg-ucch-active/90 focus-visible:ring-ring inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none focus-visible:ring-2"
                >
                  <PlayIcon className="size-3" /> {selection.length > 1 ? "Run in one session" : "Start session"}
                </button>
                <button
                  type="button"
                  aria-label="Clear the selection"
                  onClick={() => setPicked([])}
                  className="text-ucch-active hover:bg-ucch-active/10 focus-visible:ring-ring inline-flex size-7 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            )}
            <div className="flex min-h-24 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
              {list.map((task) => {
                const mine = task.assignee?.kind === "user" && task.assignee.userId === me?.userId
                const pickable = Boolean(onStartMany) && startable(task)
                const isPicked = pickable && selection.some((t) => t.id === task.id)
                const otherProject = pickable && selectionProject !== null && task.project?.id !== selectionProject
                const draggable = task.status !== "running"
                return (
                  <div
                    key={task.id}
                    data-task-id={task.id}
                    draggable={draggable}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move"
                      event.dataTransfer.setData("text/plain", task.id)
                      setDragId(task.id)
                    }}
                    onDragEnd={() => {
                      setDragId(null)
                      setDropAt(null)
                    }}
                    className={cn(
                      "bg-card hover:border-foreground/30 grid gap-2 rounded-lg border p-3 shadow-xs transition-colors",
                      draggable && "cursor-grab active:cursor-grabbing",
                      task.id === dragId && "bg-muted border-dashed shadow-none",
                      isPicked && "border-ucch-active ring-ucch-active ring-1",
                      task.status === "needs_input" && "border-warning",
                      task.status === "failed" && "border-danger",
                    )}
                  >
                    <div className="flex items-start gap-2">
                      {pickable && (
                        <input
                          type="checkbox"
                          checked={isPicked}
                          disabled={otherProject}
                          onChange={(event) => togglePick(task, event.target.checked)}
                          aria-label={`Select “${task.title}” to run in one session`}
                          title={
                            otherProject
                              ? "Only tasks of the same project run in one session"
                              : "Select to run several tasks in one session"
                          }
                          className="accent-ucch-active mt-0.5 size-3.5 shrink-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => onOpen(task)}
                        className="focus-visible:ring-ring grid min-w-0 flex-1 gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2"
                      >
                        <span className="flex items-start gap-2">
                          <PriorityIcon priority={task.priority} className="mt-0.5" />
                          <span className="line-clamp-3 min-w-0 flex-1 text-sm font-medium break-words">{task.title}</span>
                          <AssigneeMark task={task} />
                        </span>
                        <PlaceChips task={task} showWorkspace={showWorkspace} />
                        <TaskStatusLine task={task} />
                      </button>
                    </div>
                    {mine && task.stage === "planned" && (
                      <button
                        type="button"
                        onClick={() => onStart(task)}
                        className="bg-ucch-active-bg text-ucch-active hover:bg-ucch-active-bg/80 focus-visible:ring-ring inline-flex h-7 items-center justify-center gap-1.5 rounded-md text-xs font-medium outline-none focus-visible:ring-2"
                      >
                        <PlayIcon className="size-3" /> Start session
                      </button>
                    )}
                  </div>
                )
              })}
              {tasks !== null && list.length === 0 && (
                <p className="text-muted-foreground rounded-lg border border-dashed p-4 text-center text-xs">Nothing here</p>
              )}
            </div>
          </section>
        )
      })}
    </div>
  )
}
