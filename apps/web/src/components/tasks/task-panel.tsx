"use client"

import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  HashIcon,
  LinkIcon,
  Loader2Icon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { TASK_DESCRIPTION_MAX, TASK_STAGE_LABELS, TASK_TITLE_MAX, getMissingForPlanned } from "@ucch/protocol/plain"
import type { Task, TaskStage } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { NewSessionDialog } from "@/components/on-demand"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { copyText } from "@/lib/clipboard"
import { FieldConflictError } from "@/lib/field-edit"
import { useCachedState } from "@/lib/queries/cached-state"
import { qk } from "@/lib/query-keys"
import { useToast } from "@/lib/realtime"
import type { Project } from "@/lib/session"
import { isTypingTarget, patchTaskIn, replaceTaskIn, resolveTitleEdit } from "@/lib/task-edit"
import {
  answerTask,
  createTask,
  deleteTask,
  draftTaskPlan,
  fetchTask,
  moveTask,
  retryTask,
  taskThreadHref,
  updateTask,
  type TaskPatch,
} from "@/lib/tasks-api"
import { useInvalidate } from "@/lib/use-invalidate"
import { useIsMac } from "@/lib/use-is-mac"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { useMe } from "@/lib/workspace-context"
import {
  PropertyPicker,
  PropertyRow,
  ROW_ORDER,
  fieldValuesOf,
  isSubmitChord,
  nextToFill,
  useLetterShortcuts,
  useTaskProperties,
  type PropertyKey,
  type TaskFieldsPatch,
} from "./properties"
import { StageIcon, TaskStatusLine } from "./task-meta"
import { ReferencesEditor } from "./task-references"
import { TaskPlanEditor, type TaskPlanEditorHandle } from "./task-plan-editor"
import { AgentSettings, DraftPlan, Verification } from "./task-work"

type SaveState = "idle" | "saving" | "saved" | "error"

/**
 * A task, opened beside the list it was picked from, as Linear opens an
 * issue: the title and plan on the left, its properties on the right.
 * `order` is the list as shown, for Previous / Next (K / J).
 */
export function TaskPanel({
  taskId,
  seed,
  onClose,
  order = [],
  onNavigate,
}: {
  taskId: string | null
  seed?: Task | null
  onClose: () => void
  order?: readonly string[]
  onNavigate?: (id: string) => void
}) {
  return (
    <Sheet
      open={taskId !== null}
      onOpenChange={(open, details) => {
        if (open) return
        // Esc in the title or plan puts the text back and leaves the field; a second Esc closes.
        // (The key's own target: the plan editor has already let go of the focus by now.)
        if (details.reason === "escape-key" && isTypingTarget(details.event?.target ?? document.activeElement)) {
          details.cancel()
          return
        }
        onClose()
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        className="w-full gap-0 p-0 data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:sm:w-[min(720px,100vw)] data-[side=right]:sm:max-w-none data-[side=right]:sm:rounded-l-xl"
      >
        {taskId && (
          <TaskPanelBody key={taskId} taskId={taskId} seed={seed ?? null} onClose={onClose} order={order} onNavigate={onNavigate} />
        )}
      </SheetContent>
    </Sheet>
  )
}

function TaskPanelBody({
  taskId,
  seed,
  onClose,
  order,
  onNavigate,
}: {
  taskId: string
  seed: Task | null
  onClose: () => void
  order: readonly string[]
  onNavigate?: (id: string) => void
}) {
  const [loaded, setTask] = useCachedState(qk.tasks.one(taskId), () => fetchTask(taskId))
  const task = loaded ?? seed
  const client = useQueryClient()
  const invalidate = useInvalidate()
  const toast = useToast()
  const me = useMe()
  const mac = useIsMac()
  const root = React.useRef<HTMLDivElement>(null)
  const titleRef = React.useRef<HTMLTextAreaElement>(null)
  const planRef = React.useRef<TaskPlanEditorHandle>(null)
  const [saveState, setSaveState] = React.useState<SaveState>("idle")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [openKey, setOpenKey] = React.useState<PropertyKey | null>(null)
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [crumbOpen, setCrumbOpen] = React.useState(false)
  const [sessionOpen, setSessionOpen] = React.useState(false)
  const inFlight = React.useRef(0)

  /** Shown at once here and in every list that holds the task. */
  const show = React.useCallback(
    (id: string, fields: Partial<Task>) => {
      setTask((current) => (current ? { ...current, ...fields } : (current as unknown as Task)))
      client.setQueriesData({ queryKey: qk.tasks.all }, (cached: unknown) => patchTaskIn(cached, id, fields))
    },
    [client, setTask],
  )
  const settle = React.useCallback(
    (saved: Task) => {
      setTask(saved)
      client.setQueriesData({ queryKey: qk.tasks.all }, (cached: unknown) => replaceTaskIn(cached, saved))
    },
    [client, setTask],
  )

  /**
   * One field or a few: shown at once, saved behind it, and put back with a
   * toast if refused.
   */
  const save = React.useCallback(
    async (patch: TaskPatch, optimistic: Partial<Task>): Promise<boolean> => {
      if (!task) return false
      const before = Object.fromEntries(Object.keys(optimistic).map((k) => [k, task[k as keyof Task]])) as Partial<Task>
      show(task.id, optimistic)
      inFlight.current++
      setSaveState("saving")
      try {
        settle(await updateTask(task.id, patch))
        invalidate(qk.tasks.all)
        if (--inFlight.current === 0) setSaveState("saved")
        return true
      } catch (e) {
        inFlight.current--
        setSaveState("error")
        if (e instanceof FieldConflictError) settle(e.current as Task)
        else show(task.id, before)
        toast({ title: "Could not save the task", description: e instanceof Error ? e.message : String(e), tone: "error" })
        return false
      }
    },
    [task, show, settle, invalidate, toast],
  )

  async function run(action: () => Promise<Task | void>, success?: string) {
    setPending(true)
    setError(null)
    try {
      const result = await action()
      if (result) settle(result)
      invalidate(qk.tasks.all)
      if (success) toast({ title: success })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(false)
    }
  }

  const missing = task ? getMissingForPlanned(task) : []
  const values = task ? fieldValuesOf(task) : null
  const agent = task?.assignee?.kind === "agent"
  const running = task?.status === "running"

  const onFieldsChange = (patch: TaskFieldsPatch) => {
    if (!task) return
    if (patch.stage !== undefined) {
      const stage = patch.stage
      show(task.id, { stage })
      void run(() => moveTask(task.id, stage), stage === "planned" ? "Moved to Planned" : undefined)
      return
    }
    const body: TaskPatch = {}
    const optimistic: Partial<Task> = {}
    if (patch.priority !== undefined) body.priority = optimistic.priority = patch.priority
    if (patch.labels !== undefined) body.labels = optimistic.labels = patch.labels
    if (patch.dueDate !== undefined) body.dueDate = optimistic.dueDate = patch.dueDate
    if (patch.workspace !== undefined) {
      body.workspaceId = patch.workspace?.id ?? null
      optimistic.workspace = patch.workspace
    }
    if (patch.project !== undefined) {
      body.projectId = patch.project?.id ?? null
      optimistic.project = patch.project
    }
    if (patch.assignee !== undefined) {
      body.assignee = optimistic.assignee = patch.assignee
      optimistic.assigneeUser = patch.assigneeUser ?? null
      // An agent needs to know when; "when usage allows" is the safe default.
      if (patch.assignee?.kind === "agent" && !task.runSchedule) {
        body.runSchedule = optimistic.runSchedule = { kind: "when_available" }
      }
    }
    void save(body, optimistic)
  }

  const fields = useTaskProperties({
    values: values ?? {
      stage: "inbox",
      priority: 0,
      workspace: null,
      project: null,
      assignee: null,
      assigneeUser: null,
      labels: [],
      dueDate: null,
    },
    onChange: onFieldsChange,
    missing,
    locked: running ? "The agent is working on this task" : undefined,
    stageChoices: (stage: TaskStage) =>
      agent && (stage === "in_progress" || stage === "in_review")
        ? "An agent's task moves here by itself"
        : undefined,
  })

  const index = order.indexOf(taskId)
  const prevId = index > 0 ? order[index - 1] : undefined
  const nextId = index >= 0 && index < order.length - 1 ? order[index + 1] : undefined

  const canPlan = task?.stage === "inbox" && missing.length === 0 && !running && !pending
  const markPlanned = () => {
    if (!task || !canPlan) return
    show(task.id, { stage: "planned" })
    void run(() => moveTask(task.id, "planned"), "Moved to Planned")
  }

  /**
   * Filling in the last thing an Inbox idea lacked plans it: once the save
   * of that field has landed, so the server sees it ready too. Only on that
   * change -- a task opened ready, or put back in the Inbox on purpose,
   * stays where it is.
   */
  const lacked = React.useRef(false)
  const ready = task?.stage === "inbox" && missing.length === 0
  React.useEffect(() => {
    if (!task || task.stage !== "inbox" || running) {
      lacked.current = false
      return
    }
    if (!ready) {
      lacked.current = true
      return
    }
    if (!lacked.current || pending || saveState === "saving" || saveState === "error" || inFlight.current > 0) return
    lacked.current = false
    const id = task.id
    show(id, { stage: "planned" })
    setPending(true)
    moveTask(id, "planned").then(
      (saved) => {
        settle(saved)
        invalidate(qk.tasks.all)
        toast({
          title: "Moved to Planned",
          description: "It has everything it needs.",
          action: {
            label: "Undo",
            onClick: () => {
              show(id, { stage: "inbox" })
              moveTask(id, "inbox").then(
                (back) => {
                  settle(back)
                  invalidate(qk.tasks.all)
                },
                (e: unknown) => toast({ title: "Could not move it back", description: e instanceof Error ? e.message : String(e), tone: "error" }),
              )
            },
          },
        })
      },
      (e: unknown) => {
        show(id, { stage: "inbox" })
        setError(e instanceof Error ? e.message : String(e))
      },
    ).finally(() => setPending(false))
    // `task` is read for its id and stage, which the other values follow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id, task?.stage, ready, running, pending, saveState])

  useLetterShortcuts(
    !!task && !confirmDelete && !sessionOpen && openKey === null && !crumbOpen,
    {
      e: () => titleRef.current?.focus(),
      j: () => nextId && onNavigate?.(nextId),
      k: () => prevId && onNavigate?.(prevId),
      ...Object.fromEntries(
        Object.values(fields).map((f) => [f.shortcut, () => !f.disabledReason && setOpenKey(f.key)]),
      ),
    },
    root,
  )

  React.useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!isSubmitChord(event) || !root.current?.contains(event.target as Node)) return
      event.preventDefault()
      markPlanned()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })

  if (!task || !values) return <PanelSkeleton />

  const link = () => {
    const url = new URL(window.location.href)
    url.searchParams.set("task", task.id)
    return url.toString()
  }
  const copy = async (text: string, what: string) => {
    toast(await copyText(text) ? { title: `${what} copied` } : { title: `Could not copy the ${what.toLowerCase()}`, tone: "error" })
  }
  const duplicate = () =>
    run(async () => {
      const copyOf = await createTask({
        title: `${task.title} (copy)`.slice(0, TASK_TITLE_MAX),
        description: task.description,
        references: task.references,
        priority: task.priority,
        labels: task.labels,
        dueDate: task.dueDate,
        workspaceId: task.workspace?.id ?? null,
        projectId: task.project?.id ?? null,
        assignee: task.assignee,
      })
      onNavigate?.(copyOf.id)
    }, "Task duplicated")

  const next = nextToFill(missing)
  const mine = task.assignee?.kind === "user" && task.assignee.userId === me?.userId
  const projectForSession: Project | null =
    task.project && task.workspace
      ? {
          id: task.project.id,
          hash: task.project.hash,
          name: task.project.name,
          stack: "",
          containerState: "",
          workspaceId: task.workspace.id,
          workspaceHash: task.workspace.hash,
          workspaceKind: "project",
        }
      : null
  const shortId = task.id.slice(0, 8).toUpperCase()
  const submitHint = mac ? "⌘↵" : "Ctrl+↵"

  const planButton =
    task.stage === "inbox" ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              aria-disabled={!canPlan}
              aria-describedby="plan-missing"
              onClick={markPlanned}
              size="sm" className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 pointer-coarse:h-11"
            />
          }
        >
          {pending ? <Loader2Icon className="animate-spin" /> : <CalendarClockIcon />}
          Mark as planned
          <kbd className="ml-1 font-mono text-2xs text-current opacity-80 pointer-coarse:hidden max-sm:hidden">{submitHint}</kbd>
        </TooltipTrigger>
        <TooltipContent>{missing.length > 0 ? `Still needs: ${missing.join(", ")}` : `Mark as planned (${submitHint})`}</TooltipContent>
      </Tooltip>
    ) : null

  const footer = (
    <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t px-4 py-3 sm:px-8">
      <Button
        variant="ghost"
        size="sm"
        className="text-muted-foreground hover:text-danger pointer-coarse:h-11"
        disabled={pending}
        onClick={() => setConfirmDelete(true)}
      >
        <Trash2Icon /> Delete task
      </Button>
      <div className="flex-1" />
      {task.status === "failed" && agent && (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => void run(() => retryTask(task.id))}>
          <RotateCcwIcon /> Retry
        </Button>
      )}
      {task.threadId && task.workspace && task.project && (
        <Button
          variant="outline"
          size="sm"
          nativeButton={false}
          render={<TransitionLink href={taskThreadHref(task.workspace.hash, task.project.hash, task.threadId)} />}
        >
          <MessageSquareIcon /> Open session
        </Button>
      )}
      {mine && projectForSession && (task.stage === "planned" || task.stage === "in_progress") && (
        <Button size="sm" variant={task.stage === "planned" ? "default" : "outline"} onClick={() => setSessionOpen(true)}>
          <PlayIcon /> {task.threadId ? "Start another session" : "Start session"}
        </Button>
      )}
      {planButton}
      <span id="plan-missing" className="sr-only">
        {missing.length > 0 ? `Still needs: ${missing.join(", ")}` : ""}
      </span>
    </footer>
  )

  return (
    <div ref={root} className="bg-popover flex min-h-0 flex-1 flex-col">
      <SheetTitle className="sr-only">{task.title}</SheetTitle>
      <SheetDescription className="sr-only">The task&apos;s plan, where it is filed, and who does it.</SheetDescription>

      {/* Header */}
      <header className="flex h-12 shrink-0 items-center gap-2 border-b pr-2 pl-4">
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-[13px]">
          <StageIcon stage={task.stage} />
          <span className="text-muted-foreground shrink-0">{TASK_STAGE_LABELS[task.stage]}</span>
          <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
          {fields.workspace.disabledReason ? (
            <span className="text-muted-foreground truncate">{task.workspace?.name ?? "No workspace"}</span>
          ) : (
            <PropertyPicker
              field={fields.workspace}
              open={crumbOpen}
              onOpenChange={setCrumbOpen}
              trigger={
                <button
                  type="button"
                  aria-label={`Workspace: ${task.workspace?.name ?? "No workspace"}`}
                  className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring min-w-0 truncate rounded-md px-1 outline-none focus-visible:ring-2"
                >
                  {task.workspace?.name ?? "No workspace"}
                </button>
              }
            />
          )}
          <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0 max-sm:hidden" aria-hidden />
          <span className="text-muted-foreground shrink-0 font-mono text-xs max-sm:hidden">{shortId}</span>
        </nav>
        <span className="text-muted-foreground ml-2 shrink-0 text-xs" aria-live="polite">
          {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved" : saveState === "error" ? "Not saved" : ""}
        </span>
        <div className="flex-1" />
        <IconButton label="Copy link" onClick={() => void copy(link(), "Link")}>
          <LinkIcon />
        </IconButton>
        <IconButton label="Previous task" keys="K" disabled={!prevId} onClick={() => prevId && onNavigate?.(prevId)}>
          <ChevronUpIcon />
        </IconButton>
        <IconButton label="Next task" keys="J" disabled={!nextId} onClick={() => nextId && onNavigate?.(nextId)}>
          <ChevronDownIcon />
        </IconButton>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={<DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="More actions" />} />}
            >
              <MoreHorizontalIcon />
            </TooltipTrigger>
            <TooltipContent>More actions</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onClick={() => void duplicate()}>
              <CopyIcon /> Duplicate
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void copy(task.id, "ID")}>
              <HashIcon /> Copy ID
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)}>
              <Trash2Icon /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="bg-border mx-1 h-5 w-px" aria-hidden />
        <IconButton label="Close" keys="Esc" onClick={onClose}>
          <XIcon />
        </IconButton>
      </header>

      {/* Body: the task's name, then everything about it, then its plan. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-5 px-5 pt-6 pb-10 sm:px-8">
          <TitleField
            ref={titleRef}
            task={task}
            onSave={(title) => save({ title }, { title })}
            onNext={() => planRef.current?.focus()}
          />

          <section aria-label="Properties" className="grid gap-x-6 gap-y-0.5 sm:grid-cols-2">
            {ROW_ORDER.filter((k): k is PropertyKey => k !== "divider").map((key) => (
              <PropertyRow
                key={key}
                field={fields[key]}
                open={openKey === key}
                onOpenChange={(open) => setOpenKey(open ? key : null)}
                highlight={task.stage === "inbox" && key === next}
              />
            ))}
          </section>
          <TaskStatusLine task={task} className="px-2 empty:hidden" />
          {agent && task.assignee?.kind === "agent" && (
            <AgentSettings
              task={task}
              agent={task.assignee}
              disabled={pending || running}
              onSave={async (patch) => void (await save(patch, patch as Partial<Task>))}
              onError={() => {}}
            />
          )}

          <div className="border-t pt-5 [&_.ucch-note-editor]:min-h-[9rem]">
            <PlanField
              ref={planRef}
              task={task}
              onSave={(description) => save({ description }, { description })}
              onExitTop={() => titleRef.current?.focus()}
            />
          </div>

          <DraftPlan
            task={task}
            pending={pending}
            onDraft={() => run(() => draftTaskPlan(task.id))}
            onUse={(text) => void save({ description: text, research: null }, { description: text, research: null })}
          />
          <Verification task={task} pending={pending} onAnswer={(answer) => run(() => answerTask(task.id, answer))} />
          {task.status === "failed" && task.lastError && (
            <p className="border-danger bg-danger-soft text-danger rounded-md border p-3 text-sm">{task.lastError}</p>
          )}
          {error && (
            <p role="alert" className="text-danger text-sm">
              {error}
            </p>
          )}

          <ReferencesEditor
            projectHash={task.project?.hash ?? null}
            references={task.references}
            onChange={(references) => void save({ references }, { references })}
          />
        </div>
      </div>
      {footer}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this task?"
        description={`“${task.title}” and its plan and references are deleted. This cannot be undone.`}
        onConfirm={async () => {
          await deleteTask(task.id)
          client.setQueriesData({ queryKey: qk.tasks.all }, (cached: unknown) =>
            Array.isArray(cached) ? cached.filter((t: Task) => t.id !== task.id) : cached,
          )
          invalidate(qk.tasks.all)
          toast({ title: "Task deleted" })
          onClose()
        }}
      />
      {sessionOpen && projectForSession && (
        <NewSessionDialog project={projectForSession} open={sessionOpen} onOpenChange={setSessionOpen} task={task} />
      )}
    </div>
  )
}

/** An icon-only header button with its name as a tooltip. */
function IconButton({
  label,
  keys,
  disabled,
  onClick,
  children,
}: {
  label: string
  keys?: string
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={label} disabled={disabled} onClick={onClick} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {keys && <kbd className="ml-1 font-mono text-2xs">{keys}</kbd>}
      </TooltipContent>
    </Tooltip>
  )
}

function PanelSkeleton() {
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex h-12 items-center border-b px-4">
        <Skeleton className="h-4 w-56" />
      </div>
      <div className="flex flex-1">
        <div className="flex flex-1 flex-col gap-4 px-12 py-8">
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-36 w-full" />
        </div>
        <div className="hidden w-[300px] flex-col gap-2 border-l px-3 py-4 min-[900px]:flex">
          {Array.from({ length: 7 }, (_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      </div>
    </div>
  )
}

/**
 * The title, edited where it is: saved on Enter and on leaving, put back by
 * Esc. Empty is not a title: the saved one comes back with a hint.
 */
const TitleField = React.forwardRef<
  HTMLTextAreaElement,
  { task: Task; onSave: (title: string) => Promise<boolean>; onNext: () => void }
>(function TitleField({ task, onSave, onNext }, ref) {
    const [value, setValue] = React.useState(task.title)
    const [hint, setHint] = React.useState<string | null>(null)
    const editing = React.useRef(false)
    /** Esc is leaving the field: what was typed is dropped, not saved. */
    const reverting = React.useRef(false)
    // Someone else's change arrives while the field is not being edited.
    React.useEffect(() => {
      if (!editing.current) setValue(task.title)
    }, [task.title])

    const commit = async () => {
      editing.current = false
      if (reverting.current) {
        reverting.current = false
        return
      }
      const edit = resolveTitleEdit(value, task.title)
      if (edit.kind === "empty") {
        setValue(task.title)
        setHint("A task needs a title; the last one is back.")
        return
      }
      if (edit.kind === "unchanged") return setValue(task.title)
      setValue(edit.title)
      // Refused: the field shows the saved title again.
      if (!(await onSave(edit.title))) setValue(task.title)
    }

    return (
      <div className="grid gap-1">
        <textarea
          ref={ref}
          aria-label="Title"
          data-own-text-size
          rows={1}
          value={value}
          maxLength={TASK_TITLE_MAX}
          onFocus={() => {
            editing.current = true
            setHint(null)
          }}
          onChange={(e) => setValue(e.target.value.replace(/[\r\n]+/g, " "))}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            // Enter saves and goes on to the plan, as a documentation page's title does.
            if ((e.key === "Enter" && !e.nativeEvent.isComposing) || (e.key === "ArrowDown" && !e.shiftKey && atEnd(e.currentTarget))) {
              e.preventDefault()
              e.currentTarget.blur()
              onNext()
            } else if (e.key === "Escape") {
              // Back to what is saved; the panel stays open.
              e.preventDefault()
              e.stopPropagation()
              editing.current = false
              reverting.current = true
              setValue(task.title)
              e.currentTarget.blur()
            }
          }}
          placeholder="Untitled"
          className="placeholder:text-text-subtle field-sizing-content w-full resize-none rounded-sm bg-transparent text-3xl leading-tight font-semibold outline-none focus-visible:shadow-[inset_0_-2px_0_var(--focus-ring)]"
        />
        {hint && (
          <p role="status" className="text-warning text-xs">
            {hint}
          </p>
        )}
      </div>
    )
})

/** Whether the caret is on the last line's end: ArrowDown there leaves the title. */
function atEnd(el: HTMLTextAreaElement): boolean {
  return el.selectionStart === el.value.length && el.selectionEnd === el.value.length
}

/**
 * The plan, in the documentation editor: `/` for skills and blocks, `@` for
 * the project's files, Markdown in and out. Saved 800 ms after the last change and on leaving; a change still
 * waiting goes out when the panel closes.
 */
const PlanField = React.forwardRef<
  TaskPlanEditorHandle,
  { task: Task; onSave: (description: string) => Promise<boolean>; onExitTop: () => void }
>(function PlanField({ task, onSave, onExitTop }, ref) {
  const timer = React.useRef<number | null>(null)
  const latest = React.useRef(task.description)
  const lastSent = React.useRef(task.description)
  React.useEffect(() => {
    if (timer.current === null) lastSent.current = task.description
  }, [task.description])

  const flush = React.useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = null
    const text = latest.current.slice(0, TASK_DESCRIPTION_MAX)
    if (text === lastSent.current) return
    lastSent.current = text
    void onSave(text)
  }, [onSave])
  const flushRef = React.useRef(flush)
  flushRef.current = flush
  React.useEffect(() => () => {
    if (timer.current) flushRef.current()
  }, [])

  return (
    <div className="grid gap-2">
      <TaskPlanEditor
        ref={ref}
        value={task.description}
        skills
        filesOf={task.project?.hash ?? null}
        placeholder="Add a plan — what to do, the context it needs, and how to tell it is done…"
        onChange={(markdown) => {
          latest.current = markdown
          if (timer.current) window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => flushRef.current(), 800)
        }}
        onBlur={() => flushRef.current()}
        onExitTop={onExitTop}
      />
    </div>
  )
})
