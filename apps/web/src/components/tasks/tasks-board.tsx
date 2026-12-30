"use client"

import * as React from "react"
import { CalendarClockIcon, PlayIcon, XIcon } from "lucide-react"
import { BOARD_STAGES, TASK_STAGE_LABELS } from "@ucch/protocol/plain"
import type { Task, TaskStage } from "@ucch/protocol"

import { Button } from "@/components/ui/button"
import { canSchedule, oneSessionProblem } from "@/lib/task-schedule"
import { selectRange, setSelected, toggleSelected } from "@/lib/task-selection"
import { cn } from "@/lib/utils"
import { useMe } from "@/lib/workspace-context"
import { ScheduleTasksDialog } from "./schedule-tasks-dialog"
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
 * Several planned ones can be picked with their checkboxes, to schedule for
 * an agent or to run together in one session.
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
  onStartMany: (tasks: Task[]) => void
  showWorkspace?: boolean
}) {
  const me = useMe()
  const [picked, setPicked] = React.useState<ReadonlySet<string>>(() => new Set())
  const anchor = React.useRef<string | null>(null)
  // As it was when the dialog opened: a task that moves on meanwhile stays listed until it closes.
  const [scheduling, setScheduling] = React.useState<readonly Task[] | null>(null)
  const [dragId, setDragId] = React.useState<string | null>(null)
  const [dropAt, setDropAt] = React.useState<{ stage: TaskStage; index: number } | null>(null)

  const columns = React.useMemo(() => {
    const byStage = new Map<TaskStage, Task[]>(BOARD_STAGES.map((s) => [s, []]))
    for (const task of tasks ?? []) byStage.get(task.stage)?.push(task)
    for (const list of byStage.values()) list.sort((a, b) => a.position - b.position)
    return byStage
  }, [tasks])

  const dragged = tasks?.find((t) => t.id === dragId) ?? null

  // In the Planned column's order; a card that moved on, or went, drops out.
  const pickable = React.useMemo(
    () => (columns.get("planned") ?? []).filter((t) => canSchedule(t, me?.userId)),
    [columns, me?.userId],
  )
  const selection = React.useMemo(() => pickable.filter((t) => picked.has(t.id)), [pickable, picked])
  const allPicked = selection.length > 0 && selection.length === pickable.length
  const sessionProblem = oneSessionProblem(selection)

  function togglePick(task: Task, on: boolean, range: boolean) {
    // Read now: the update below runs after the anchor has moved here.
    const from = anchor.current
    setPicked((current) =>
      range
        ? selectRange(current, pickable.map((t) => t.id), from, task.id)
        : toggleSelected(current, task.id, on),
    )
    anchor.current = task.id
  }

  function clearPicked() {
    anchor.current = null
    setPicked(new Set())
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
    <>
      {selection.length > 0 && (
        <div
          role="toolbar"
          aria-label="Selected tasks"
          className="bg-ucch-active-bg flex min-h-10 shrink-0 flex-wrap items-center gap-1.5 border-b py-1.5 pr-2 pl-4"
        >
          <span className="text-ucch-active min-w-0 flex-1 truncate text-xs font-medium" aria-live="polite">
            {selection.length} selected
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs pointer-coarse:h-11"
            disabled={sessionProblem !== null}
            title={sessionProblem ?? undefined}
            onClick={() => {
              onStartMany(selection)
              clearPicked()
            }}
          >
            <PlayIcon /> {selection.length > 1 ? "Run in one session" : "Start session"}
          </Button>
          <Button size="sm" className="h-7 text-xs pointer-coarse:h-11" onClick={() => setScheduling(selection)}>
            <CalendarClockIcon /> Schedule
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="pointer-coarse:size-11"
            aria-label="Clear the selection (Esc)"
            title="Clear the selection (Esc)"
            onClick={clearPicked}
          >
            <XIcon />
          </Button>
        </div>
      )}
      <div
        className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4"
        onKeyDown={(event) => {
          if (event.key === "Escape" && selection.length > 0) clearPicked()
        }}
      >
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
                {stage === "planned" && pickable.length > 0 && (
                  <input
                    type="checkbox"
                    checked={allPicked}
                    ref={(el) => {
                      if (el) el.indeterminate = selection.length > 0 && !allPicked
                    }}
                    onChange={() => setPicked((current) => setSelected(current, pickable.map((t) => t.id), !allPicked))}
                    aria-label="Select all planned tasks"
                    title="Select all planned tasks"
                    className="accent-ucch-active size-3.5 shrink-0 cursor-pointer pointer-coarse:size-5"
                  />
                )}
                <StageIcon stage={stage} />
                <h2 className="shrink-0 text-sm font-medium whitespace-nowrap">{TASK_STAGE_LABELS[stage]}</h2>
                <span className="text-muted-foreground text-xs">{list.length}</span>
                <span className="text-muted-foreground ml-auto min-w-0 truncate text-[11px]">{HINTS[stage]}</span>
              </header>
              <div className="flex min-h-24 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                {list.map((task) => {
                  const mine = task.assignee?.kind === "user" && task.assignee.userId === me?.userId
                  const canPick = canSchedule(task, me?.userId)
                  const isPicked = canPick && picked.has(task.id)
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
                        {canPick && (
                          <input
                            type="checkbox"
                            checked={isPicked}
                            onChange={(event) =>
                              togglePick(task, event.target.checked, (event.nativeEvent as MouseEvent).shiftKey === true)
                            }
                            aria-label={`Select “${task.title}”`}
                            title="Select to schedule or run several tasks (Shift for a range)"
                            className="accent-ucch-active mt-0.5 size-3.5 shrink-0 cursor-pointer pointer-coarse:size-5"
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
      {scheduling && (
        <ScheduleTasksDialog
          tasks={scheduling}
          onClose={() => setScheduling(null)}
          onScheduled={(ids) => {
            setPicked((current) => setSelected(current, ids, false))
            // What is left in the dialog is what the server refused.
            setScheduling((current) => current?.filter((t) => !ids.includes(t.id)) ?? null)
          }}
        />
      )}
    </>
  )
}
