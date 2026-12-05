"use client"

import * as React from "react"
import { ChevronDownIcon } from "lucide-react"
import { TASK_STAGES, TASK_STAGE_LABELS, taskReadiness } from "@ucch/protocol/plain"
import type { Task, TaskStage } from "@ucch/protocol"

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
}: {
  tasks: readonly Task[]
  grouping: TaskGrouping
  onOpen: (task: Task) => void
  showWorkspace?: boolean
  /** The Inbox: say what each idea still needs before it can be planned. */
  showReadiness?: boolean
}) {
  const me = useMe()
  const groups = React.useMemo(() => groupsOf(tasks, grouping, me?.userId), [tasks, grouping, me?.userId])
  const [folded, setFolded] = React.useState<ReadonlySet<string>>(new Set())

  return (
    <div role="list" className="flex flex-col">
      {groups.map((group) => {
        const closed = folded.has(group.key)
        return (
          <section key={group.key} aria-label={group.label}>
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
              className="bg-muted/40 hover:bg-muted/70 focus-visible:ring-ring sticky top-0 z-10 flex h-8 w-full items-center gap-2 border-b px-4 text-left text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset"
            >
              <ChevronDownIcon className={cn("text-muted-foreground size-3.5 transition-transform", closed && "-rotate-90")} />
              {group.icon}
              <span>{group.label}</span>
              <span className="text-muted-foreground">{group.tasks.length}</span>
            </button>
            {!closed &&
              group.tasks.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  onOpen={() => onOpen(task)}
                  showWorkspace={showWorkspace}
                  showReadiness={showReadiness}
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
  showWorkspace,
  showReadiness,
}: {
  task: Task
  onOpen: () => void
  showWorkspace: boolean
  showReadiness: boolean
}) {
  const missing = showReadiness && task.stage === "inbox" ? taskReadiness(task) : []
  return (
    <button
      type="button"
      role="listitem"
      data-task-id={task.id}
      onClick={onOpen}
      className="hover:bg-muted/50 focus-visible:ring-ring flex h-10 w-full min-w-0 items-center gap-3 border-b px-4 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset"
    >
      <PriorityIcon priority={task.priority} />
      <StageIcon stage={task.stage} />
      <span className="min-w-0 truncate font-medium">{task.title}</span>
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
    </button>
  )
}
