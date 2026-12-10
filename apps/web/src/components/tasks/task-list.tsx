"use client"

import * as React from "react"
import { CheckIcon, ChevronDownIcon, MinusIcon } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { TASK_STAGES, TASK_STAGE_LABELS, TASK_TITLE_MAX, getMissingForPlanned } from "@ucch/protocol/plain"
import type { Task, TaskStage } from "@ucch/protocol"

import { qk } from "@/lib/query-keys"
import { useToast } from "@/lib/realtime"
import { patchTaskIn, replaceTaskIn, resolveTitleEdit } from "@/lib/task-edit"
import { updateTask } from "@/lib/tasks-api"
import { useInvalidate } from "@/lib/use-invalidate"
import { useMe } from "@/lib/workspace-context"
import { cn } from "@/lib/utils"
import { AssigneeMark, PlaceChips, PriorityIcon, StageIcon, TaskStatusLine } from "./task-meta"

export type TaskGrouping = "stage" | "assignee"

interface Group {
  key: string
  label: string
  icon?: React.ReactNode
  tasks: Task[]
}

/** Urgent first, no priority last, then the order the person left them in. */
function byPriority(a: Task, b: Task): number {
  const rank = (t: Task) => (t.priority === 0 ? 5 : t.priority)
  return rank(a) - rank(b) || a.position - b.position
}

function groupsOf(tasks: readonly Task[], grouping: TaskGrouping, meId: string | undefined): Group[] {
  if (grouping === "stage") {
    return TASK_STAGES.map((stage: TaskStage) => ({
      key: stage,
      label: TASK_STAGE_LABELS[stage],
      icon: <StageIcon stage={stage} />,
      tasks: tasks.filter((t) => t.stage === stage).sort(byPriority),
    })).filter((g) => g.tasks.length > 0)
  }
  const mine = tasks.filter((t) => t.assignee?.kind === "user" && t.assignee.userId === meId)
  const agents = tasks.filter((t) => t.assignee?.kind === "agent")
  const others = tasks.filter((t) => t.assignee?.kind === "user" && t.assignee.userId !== meId)
  const nobody = tasks.filter((t) => !t.assignee)
  return [
    { key: "me", label: "Assigned to me", tasks: mine },
    { key: "agents", label: "AI agents", tasks: agents },
    { key: "others", label: "Other people", tasks: others },
    { key: "none", label: "Unassigned", tasks: nobody },
  ]
    .map((g) => ({ ...g, tasks: g.tasks.sort(byPriority) }))
    .filter((g) => g.tasks.length > 0)
}

/** The ids in the order the list draws them, for the panel's Previous / Next. */
export function listOrder(tasks: readonly Task[] | null, grouping: TaskGrouping, meId?: string): string[] {
  return groupsOf(tasks ?? [], grouping, meId).flatMap((g) => g.tasks.map((t) => t.id))
}

/**
 * A new title, shown at once in every list that holds the task, saved
 * behind it, and put back with a toast when refused.
 */
function useRenameTask() {
  const client = useQueryClient()
  const invalidate = useInvalidate()
  const toast = useToast()
  return React.useCallback(
    async (task: Task, title: string): Promise<boolean> => {
      client.setQueriesData({ queryKey: qk.tasks.all }, (cached: unknown) => patchTaskIn(cached, task.id, { title }))
      try {
        const saved = await updateTask(task.id, { title })
        client.setQueriesData({ queryKey: qk.tasks.all }, (cached: unknown) => replaceTaskIn(cached, saved))
        invalidate(qk.tasks.all)
        return true
      } catch (e) {
        client.setQueriesData({ queryKey: qk.tasks.all }, (cached: unknown) => patchTaskIn(cached, task.id, { title: task.title }))
        toast({ title: "Could not rename the task", description: e instanceof Error ? e.message : String(e), tone: "error" })
        return false
      }
    },
    [client, invalidate, toast],
  )
}

/**
 * Tasks as Linear lists issues: rows under collapsible group headers, each
 * row its priority, status, title, where it is filed and who does it.
 */
export function TaskList({
  tasks,
  grouping,
  onOpen,
  showWorkspace = true,
  showReadiness = false,
  selected,
  onSelect,
  onSelectGroup,
}: {
  tasks: readonly Task[]
  grouping: TaskGrouping
  onOpen: (task: Task) => void
  showWorkspace?: boolean
  /** The Inbox: say what each idea still needs before it can be planned. */
  showReadiness?: boolean
  /** With `onSelect`, rows carry a checkbox; these are the ones ticked. */
  selected?: ReadonlySet<string>
  /** A row picked: `toggle` flips it, `range` extends from the last one picked. */
  onSelect?: (task: Task, how: "toggle" | "range") => void
  /** A group header's select button: every row in it on, or all off. */
  onSelectGroup?: (tasks: readonly Task[], on: boolean) => void
}) {
  const me = useMe()
  const groups = React.useMemo(() => groupsOf(tasks, grouping, me?.userId), [tasks, grouping, me?.userId])
  const [folded, setFolded] = React.useState<ReadonlySet<string>>(new Set())
  const rename = useRenameTask()

  return (
    <div role="list" className="flex flex-col">
      {groups.map((group) => {
        const closed = folded.has(group.key)
        return (
          <section key={group.key} aria-label={group.label}>
            <div className="group/head bg-muted/40 hover:bg-muted/70 sticky top-0 z-10 flex h-8 w-full items-center border-b text-xs font-medium">
              {onSelectGroup && (
                <SelectButton
                  state={groupState(group.tasks, selected)}
                  label={`Select every task in ${group.label}`}
                  // Shown with the rows' buttons; out of the way otherwise.
                  quiet={(selected?.size ?? 0) === 0}
                  className="ml-4"
                  onPress={() => onSelectGroup(group.tasks, groupState(group.tasks, selected) !== "on")}
                />
              )}
              <button
                type="button"
                aria-expanded={!closed}
                onClick={() =>
                  setFolded((current) => {
                    const next = new Set(current)
                    if (next.has(group.key)) next.delete(group.key)
                    else next.add(group.key)
                    return next
                  })
                }
                className={cn(
                  "focus-visible:ring-ring flex h-full min-w-0 flex-1 items-center gap-2 pr-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset",
                  onSelectGroup ? "pl-3" : "pl-4",
                )}
              >
                <ChevronDownIcon className={cn("text-muted-foreground size-3.5 transition-transform", closed && "-rotate-90")} />
                {group.icon}
                <span>{group.label}</span>
                <span className="text-muted-foreground">{group.tasks.length}</span>
              </button>
            </div>
            {!closed &&
              group.tasks.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  onOpen={() => onOpen(task)}
                  onRename={(title) => rename(task, title)}
                  showWorkspace={showWorkspace}
                  showReadiness={showReadiness}
                  selecting={(selected?.size ?? 0) > 0}
                  isSelected={selected?.has(task.id) ?? false}
                  onSelect={onSelect && ((how) => onSelect(task, how))}
                />
              ))}
          </section>
        )
      })}
    </div>
  )
}

function TaskRow({
  task,
  onOpen,
  onRename,
  showWorkspace,
  showReadiness,
  selecting,
  isSelected,
  onSelect,
}: {
  task: Task
  onOpen: () => void
  onRename: (title: string) => Promise<boolean>
  showWorkspace: boolean
  showReadiness: boolean
  /** Some row is ticked: a plain click picks rather than opens. */
  selecting: boolean
  isSelected: boolean
  onSelect?: (how: "toggle" | "range") => void
}) {
  const missing = showReadiness && task.stage === "inbox" ? getMissingForPlanned(task) : []
  const [editing, setEditing] = React.useState(false)
  const row = React.useRef<HTMLDivElement>(null)
  return (
    <div
      ref={row}
      role="listitem"
      tabIndex={0}
      aria-label={task.title}
      data-task-id={task.id}
      onClick={(e) => {
        if (editing) return
        if (onSelect && e.shiftKey) {
          e.preventDefault()
          onSelect("range")
        } else if (onSelect && (e.metaKey || e.ctrlKey || selecting)) {
          onSelect("toggle")
        } else {
          onOpen()
        }
      }}
      onMouseDown={(e) => {
        // Shift-click picks a range; keep the browser from selecting text.
        if (onSelect && e.shiftKey) e.preventDefault()
      }}
      onKeyDown={(e) => {
        if (editing || e.target !== e.currentTarget) return
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          onOpen()
        } else if (onSelect && e.key.toLowerCase() === "x" && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault()
          onSelect(e.shiftKey ? "range" : "toggle")
        } else if (e.key === "F2") {
          e.preventDefault()
          setEditing(true)
        }
      }}
      className={cn(
        "group/row hover:bg-muted/50 focus-visible:ring-ring flex h-10 w-full min-w-0 cursor-default items-center gap-3 border-b px-4 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset",
        isSelected && "bg-ucch-active-bg hover:bg-ucch-active-bg/80",
      )}
    >
      {onSelect && (
        <SelectButton
          state={isSelected ? "on" : "off"}
          label={`Select “${task.title}”`}
          title="Select (X); Shift-click selects a range"
          quiet={false}
          onPress={(shift) => onSelect(shift ? "range" : "toggle")}
        />
      )}
      <PriorityIcon priority={task.priority} />
      <StageIcon stage={task.stage} />
      {editing ? (
        <RowTitleInput
          task={task}
          onSave={onRename}
          onDone={() => {
            setEditing(false)
            row.current?.focus()
          }}
        />
      ) : (
        <span
          className="min-w-0 truncate font-medium"
          title="Double-click or F2 to rename"
          onDoubleClick={(e) => {
            e.stopPropagation()
            setEditing(true)
          }}
        >
          {task.title}
        </span>
      )}
      {missing.length > 0 ? (
        <span className="text-muted-foreground hidden shrink-0 truncate text-xs sm:inline">needs {missing.join(" · ")}</span>
      ) : (
        <TaskStatusLine task={task} className="hidden shrink truncate sm:inline-flex" />
      )}
      <span className="flex-1" />
      <span className="hidden shrink-0 md:inline-flex">
        <PlaceChips task={task} showWorkspace={showWorkspace} />
      </span>
      <AssigneeMark task={task} />
      <span className="text-muted-foreground hidden w-14 shrink-0 text-right text-xs tabular-nums sm:inline">
        {new Date(task.updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
      </span>
    </div>
  )
}

type SelectState = "on" | "off" | "some"

function groupState(tasks: readonly Task[], selected: ReadonlySet<string> | undefined): SelectState {
  const count = tasks.filter((t) => selected?.has(t.id)).length
  return count === 0 ? "off" : count === tasks.length ? "on" : "some"
}

/**
 * The select button in front of a row or a group, as Linear draws it: a
 * small square that fills with a tick when picked, a dash when a group is
 * partly picked. Clicking it never opens the task.
 */
function SelectButton({
  state,
  label,
  title,
  quiet,
  className,
  onPress,
}: {
  state: SelectState
  label: string
  title?: string
  /** Faint until the row or header is hovered or focused. */
  quiet: boolean
  className?: string
  onPress: (shift: boolean) => void
}) {
  const filled = state !== "off"
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "some" ? "mixed" : state === "on"}
      aria-label={label}
      title={title ?? label}
      tabIndex={-1}
      onMouseDown={(e) => {
        // Shift picks a range; keep the browser from selecting text.
        if (e.shiftKey) e.preventDefault()
      }}
      onClick={(e) => {
        e.stopPropagation()
        onPress(e.shiftKey)
      }}
      onKeyDown={(e) => e.stopPropagation()}
      className={cn(
        // A 28px target around a 16px box.
        "group/select -mx-1.5 grid size-7 shrink-0 cursor-pointer place-items-center rounded-md outline-none",
        "focus-visible:ring-ring focus-visible:ring-2",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "grid size-4 place-items-center rounded-[4px] border transition-[background-color,border-color,opacity] duration-100",
          filled
            ? "border-ucch-active bg-ucch-active text-background"
            : "border-muted-foreground/40 group-hover/select:border-muted-foreground bg-background",
          quiet &&
            !filled &&
            "opacity-0 group-hover/head:opacity-100 group-focus-within/head:opacity-100 pointer-coarse:opacity-100",
        )}
      >
        {state === "on" && <CheckIcon className="size-3" strokeWidth={3} />}
        {state === "some" && <MinusIcon className="size-3" strokeWidth={3} />}
      </span>
    </button>
  )
}

/** The row's title, edited in place: Enter or leaving saves, Esc puts it back, empty is refused. */
function RowTitleInput({
  task,
  onSave,
  onDone,
}: {
  task: Task
  onSave: (title: string) => Promise<boolean>
  onDone: () => void
}) {
  const [value, setValue] = React.useState(task.title)
  const finished = React.useRef(false)
  const commit = () => {
    if (finished.current) return
    finished.current = true
    const edit = resolveTitleEdit(value, task.title)
    if (edit.kind === "save") void onSave(edit.title)
    onDone()
  }
  return (
    <input
      autoFocus
      aria-label="Task title"
      value={value}
      maxLength={TASK_TITLE_MAX}
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault()
          commit()
        } else if (e.key === "Escape") {
          e.preventDefault()
          finished.current = true
          onDone()
        }
      }}
      className="bg-background focus-visible:ring-ring h-7 min-w-0 flex-1 rounded-md border px-1.5 text-sm font-medium outline-none focus-visible:ring-2"
    />
  )
}
