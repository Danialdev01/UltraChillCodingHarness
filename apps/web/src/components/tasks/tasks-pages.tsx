"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useSearchParams } from "next/navigation"
import {
  CalendarClockIcon,
  FolderIcon,
  InboxIcon,
  KanbanSquareIcon,
  LayersIcon,
  ListIcon,
  PlusIcon,
  SquareKanbanIcon,
} from "lucide-react"
import { TASK_TITLE_MAX } from "@ucch/protocol/plain"
import type { Task, TaskStage } from "@ucch/protocol"

import { NewSessionDialog } from "@/components/on-demand"
import { TaskColumnsSkeleton, TaskRowsSkeleton } from "@/components/page-skeletons"
import { PopoverSelect } from "@/components/form-dialog"
import { Button } from "@/components/ui/button"
import { useCachedState } from "@/lib/queries/cached-state"
import { qk } from "@/lib/query-keys"
import type { Project } from "@/lib/session"
import { createTask, fetchWorkspaceProjects, moveTask, taskQueries, type TaskView } from "@/lib/tasks-api"
import { useInvalidate } from "@/lib/use-invalidate"
import { cn } from "@/lib/utils"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useShell } from "@/lib/workspace-context"
import { TaskList } from "./task-list"
import { TaskPanel } from "./task-panel"
import { TasksBoard } from "./tasks-board"

const VIEWS: Record<TaskView, { title: string; icon: React.ComponentType<{ className?: string }>; empty: string }> = {
  inbox: {
    title: "Inbox",
    icon: InboxIcon,
    empty: "No ideas waiting. Write one above: give it a workspace, a project, a plan and someone to do it, and mark it planned.",
  },
  planned: {
    title: "Planned",
    icon: CalendarClockIcon,
    empty: "Nothing planned. Plan an idea from your Inbox and it shows here until work on it starts.",
  },
  ongoing: {
    title: "Ongoing",
    icon: SquareKanbanIcon,
    empty: "",
  },
}

/** A Tasks page's header: its name, how many, and what can be done here. */
function TasksHeader({
  icon: Icon,
  title,
  count,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>
  title: string
  count: number | null
  children?: React.ReactNode
}) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b pr-2 pl-4">
      <Icon className="text-muted-foreground size-4" />
      <h1 className="truncate text-sm font-medium">{title}</h1>
      {count !== null && <span className="text-muted-foreground text-xs">{count}</span>}
      <div className="flex-1" />
      {children}
    </div>
  )
}

/** The task a `?task=` link names, opened beside the page; and a way to open others. */
function useOpenTask(): [string | null, (task: Task | null) => void] {
  const params = useSearchParams()
  const [open, setOpen] = React.useState<string | null>(() => params.get("task"))
  React.useEffect(() => {
    const id = params.get("task")
    if (id) setOpen(id)
  }, [params])
  const set = React.useCallback((task: Task | null) => {
    setOpen(task?.id ?? null)
    // Shareable, without a navigation: the panel is not a page of its own.
    const url = new URL(window.location.href)
    if (task) url.searchParams.set("task", task.id)
    else url.searchParams.delete("task")
    window.history.replaceState(window.history.state, "", url)
  }, [])
  return [open, set]
}

/**
 * Writes an idea into the Inbox: a title is all it takes. With `?new=1` the
 * box has the focus; `?workspace=` and `?project=` (ids) file the idea
 * there from the start.
 */
function TaskCapture({
  workspaceId,
  projectId,
  onCreated,
}: {
  workspaceId?: string | null
  projectId?: string | null
  onCreated: (task: Task) => void
}) {
  const params = useSearchParams()
  const input = React.useRef<HTMLInputElement>(null)
  const [title, setTitle] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const wsParam = params.get("workspace")
  const projectParam = params.get("project")

  React.useEffect(() => {
    if (params.get("new")) input.current?.focus()
  }, [params])

  // `c` writes a new task, as in Linear.
  React.useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "c" || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest("input, textarea, select, [contenteditable=true], [role=dialog]")) return
      event.preventDefault()
      input.current?.focus()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const name = title.trim()
    if (!name || busy) return
    setBusy(true)
    setError(null)
    try {
      const ws = workspaceId ?? wsParam
      const project = ws ? (projectId ?? (wsParam ? projectParam : null)) : null
      onCreated(await createTask({ title: name, ...(ws ? { workspaceId: ws } : {}), ...(project ? { projectId: project } : {}) }))
      setTitle("")
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="flex items-center gap-2 border-b px-4 py-2">
      <PlusIcon className="text-muted-foreground size-4 shrink-0" />
      <input
        ref={input}
        aria-label="New task"
        value={title}
        maxLength={TASK_TITLE_MAX}
        disabled={busy}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="New idea… (press C anywhere, Enter to add)"
        className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none focus-visible:outline-none"
      />
      {error && <span className="text-danger shrink-0 text-xs">{error}</span>}
    </form>
  )
}

/** The project a task names, as the session dialog takes one. */
function sessionProject(task: Task): Project | null {
  if (!task.project || !task.workspace) return null
  return {
    id: task.project.id,
    hash: task.project.hash,
    name: task.project.name,
    stack: "",
    containerState: "",
    workspaceId: task.workspace.id,
    workspaceHash: task.workspace.hash,
    workspaceKind: "project",
  }
}

/** Moving a task, shown at once, put back if refused. */
function useMover(setTasks: (update: (current: Task[] | null) => Task[]) => void, onError: (message: string) => void) {
  const invalidate = useInvalidate()
  return React.useCallback(
    (task: Task, stage: TaskStage, position: number) => {
      const before = { stage: task.stage, position: task.position }
      setTasks((current) => (current ?? []).map((t) => (t.id === task.id ? { ...t, stage, position } : t)))
      moveTask(task.id, stage, position).then(
        () => invalidate(qk.tasks.all),
        (e: unknown) => {
          setTasks((current) => (current ?? []).map((t) => (t.id === task.id ? { ...t, ...before } : t)))
          onError(e instanceof Error ? e.message : String(e))
        },
      )
    },
    [setTasks, onError, invalidate],
  )
}

function ErrorBar({ error, onDismiss }: { error: string | null; onDismiss: () => void }) {
  if (!error) return null
  return (
    <div role="alert" className="border-danger bg-danger-soft text-danger flex items-center gap-2 border-b px-4 py-2 text-sm">
      <span className="flex-1">{error}</span>
      <button type="button" className="underline" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  )
}

/** Inbox, Planned or Ongoing: the person's own tasks, in every workspace. */
export function MyTasksPage({ view }: { view: TaskView }) {
  const query = taskQueries.mine(view)
  const [tasks, setTasks, , state] = useCachedState(query.queryKey, query.queryFn, { persist: query.persist })
  const invalidate = useInvalidate()
  const [openId, setOpen] = useOpenTask()
  const [error, setError] = React.useState<string | null>(null)
  const [starting, setStarting] = React.useState<Task | null>(null)
  const move = useMover(setTasks, setError)
  const meta = VIEWS[view]
  const loading = tasks === null && !state.error

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TasksHeader icon={meta.icon} title={meta.title} count={tasks?.length ?? null} />
      {view === "inbox" && (
        <TaskCapture
          onCreated={(task) => {
            setTasks((current) => [...(current ?? []), task])
            invalidate(qk.tasks.counts())
          }}
        />
      )}
      <ErrorBar error={error ?? state.error?.message ?? null} onDismiss={() => setError(null)} />
      {view === "ongoing" ? (
        loading ? (
          <TaskColumnsSkeleton />
        ) : (
          <TasksBoard tasks={tasks} onOpen={setOpen} onMove={move} onStart={setStarting} />
        )
      ) : loading ? (
        <TaskRowsSkeleton />
      ) : tasks && tasks.length > 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TaskList
            tasks={tasks}
            grouping={view === "planned" ? "assignee" : "stage"}
            onOpen={setOpen}
            showReadiness={view === "inbox"}
          />
        </div>
      ) : (
        <p className="text-muted-foreground mx-auto max-w-md px-6 py-16 text-center text-sm">{meta.empty}</p>
      )}
      <TaskPanel taskId={openId} seed={tasks?.find((t) => t.id === openId) ?? null} onClose={() => setOpen(null)} />
      {starting && sessionProject(starting) && (
        <NewSessionDialog
          project={sessionProject(starting)!}
          open
          onOpenChange={(open) => !open && setStarting(null)}
          task={starting}
        />
      )}
    </div>
  )
}

/**
 * A workspace's tasks, everyone's: a list grouped by status, or the board.
 * `?project=` narrows it to one project.
 */
export function WorkspaceTasksPage({ workspaceHash }: { workspaceHash: string }) {
  const params = useSearchParams()
  const router = useTransitionRouter()
  const { workspaces } = useShell()
  const workspace = workspaces.find((w) => w.hash === workspaceHash)
  const projectHash = params.get("project")
  const layout = params.get("layout") === "board" ? "board" : "list"
  const query = taskQueries.workspace(workspaceHash, projectHash)
  const [tasks, setTasks, , state] = useCachedState(query.queryKey, query.queryFn, { persist: query.persist })
  const invalidate = useInvalidate()
  const [openId, setOpen] = useOpenTask()
  const [error, setError] = React.useState<string | null>(null)
  const [starting, setStarting] = React.useState<Task | null>(null)
  const move = useMover(setTasks, setError)
  const projects = useQuery({
    queryKey: qk.projects.list(workspace?.id ?? ""),
    queryFn: () => fetchWorkspaceProjects(workspace!.id),
    enabled: !!workspace,
  })
  const project = projects.data?.find((p) => p.hash === projectHash) ?? null
  const loading = tasks === null && !state.error

  const go = (next: { project?: string | null; layout?: string }) => {
    const search = new URLSearchParams()
    const p = next.project === undefined ? projectHash : next.project
    const l = next.layout ?? layout
    if (p) search.set("project", p)
    if (l === "board") search.set("layout", "board")
    const q = search.toString()
    router.replace(`/task/${workspaceHash}${q ? `?${q}` : ""}`)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TasksHeader icon={LayersIcon} title={workspace?.name ?? "Workspace"} count={tasks?.length ?? null}>
        <span id="task-filter-project" className="sr-only">
          Project
        </span>
        <PopoverSelect
          value={projectHash ?? ""}
          options={[
            { value: "", label: "All projects" },
            ...(projects.data ?? []).map((p) => ({ value: p.hash, label: p.name })),
          ]}
          onChange={(hash) => go({ project: hash || null })}
          icon={FolderIcon}
          heading="Projects"
          searchable={(projects.data?.length ?? 0) > 6}
          labelledBy="task-filter-project"
          triggerClassName="h-7 w-44 text-xs"
          popoverClassName="w-56"
        />
        <div role="group" aria-label="Layout" className="flex rounded-md border">
          {(["list", "board"] as const).map((l) => (
            <button
              key={l}
              type="button"
              aria-pressed={layout === l}
              onClick={() => go({ layout: l })}
              className={cn(
                "focus-visible:ring-ring inline-flex h-7 items-center gap-1 px-2 text-xs outline-none focus-visible:ring-2",
                layout === l ? "bg-muted text-foreground" : "text-muted-foreground",
              )}
            >
              {l === "list" ? <ListIcon className="size-3.5" /> : <KanbanSquareIcon className="size-3.5" />}
              {l === "list" ? "List" : "Board"}
            </button>
          ))}
        </div>
      </TasksHeader>
      {workspace && (
        <TaskCapture
          workspaceId={workspace.id}
          projectId={project?.id ?? null}
          onCreated={(task) => {
            setTasks((current) => [...(current ?? []), task])
            invalidate(qk.tasks.all)
          }}
        />
      )}
      {project && (
        <div className="text-muted-foreground flex h-8 items-center gap-1.5 border-b px-4 text-xs">
          <FolderIcon className="size-3.5" /> {project.name}
          <button type="button" className="ml-1 underline" onClick={() => go({ project: null })}>
            Show all projects
          </button>
        </div>
      )}
      <ErrorBar error={error ?? state.error?.message ?? null} onDismiss={() => setError(null)} />
      {layout === "board" ? (
        loading ? (
          <TaskColumnsSkeleton />
        ) : (
          <TasksBoard tasks={tasks} onOpen={setOpen} onMove={move} onStart={setStarting} showWorkspace={false} />
        )
      ) : loading ? (
        <TaskRowsSkeleton />
      ) : tasks && tasks.length > 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TaskList tasks={tasks} grouping="stage" onOpen={setOpen} showWorkspace={false} showReadiness />
        </div>
      ) : (
        <div className="text-muted-foreground mx-auto grid max-w-md gap-3 px-6 py-16 text-center text-sm">
          <p>No tasks in {project ? project.name : "this workspace"} yet.</p>
          <Button variant="outline" size="sm" className="mx-auto" onClick={() => document.querySelector<HTMLInputElement>('input[aria-label="New task"]')?.focus()}>
            <PlusIcon /> New task
          </Button>
        </div>
      )}
      <TaskPanel taskId={openId} seed={tasks?.find((t) => t.id === openId) ?? null} onClose={() => setOpen(null)} />
      {starting && sessionProject(starting) && (
        <NewSessionDialog
          project={sessionProject(starting)!}
          open
          onOpenChange={(open) => !open && setStarting(null)}
          task={starting}
        />
      )}
    </div>
  )
}
