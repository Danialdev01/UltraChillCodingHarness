"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import {
  BotIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  CpuIcon,
  ExternalLinkIcon,
  FolderIcon,
  LayersIcon,
  Loader2Icon,
  MessageSquareIcon,
  PlayIcon,
  RotateCcwIcon,
  SparklesIcon,
  Trash2Icon,
  UserRoundIcon,
  XCircleIcon,
} from "lucide-react"
import {
  BOARD_STAGES,
  TASK_AUTO_RUN_USAGE_LIMIT,
  TASK_DESCRIPTION_MAX,
  TASK_FEEDBACK_MAX,
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_STAGE_LABELS,
  TASK_TITLE_MAX,
  taskReadiness,
} from "@ucch/protocol/plain"
import type { Task, TaskAssignee, TaskPriority, TaskRunSchedule, TaskStage } from "@ucch/protocol"

import { FIELD, PopoverSelect, TEXTAREA } from "@/components/form-dialog"
import { HarnessLimit } from "@/components/harness-limit"
import { Markdown } from "@/components/markdown"
import { HarnessCards, HARNESS_CHOICES } from "@/components/new-session-dialog"
import { NewSessionDialog } from "@/components/on-demand"
import { useProviders } from "@/components/provider-picker"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { FieldConflictError } from "@/lib/field-edit"
import { providerBlocker, type ProviderId } from "@/lib/providers-api"
import { useCachedState } from "@/lib/queries/cached-state"
import { qk } from "@/lib/query-keys"
import type { Project } from "@/lib/session"
import {
  answerTask,
  deleteTask,
  draftTaskPlan,
  fetchTask,
  fetchWorkspaceProjects,
  moveTask,
  retryTask,
  taskThreadHref,
  updateTask,
  type TaskPatch,
} from "@/lib/tasks-api"
import { useInvalidate } from "@/lib/use-invalidate"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { listMembers } from "@/lib/workspace-api"
import { useMe, useShell } from "@/lib/workspace-context"
import { PriorityIcon, StageIcon, TaskStatusLine, readableReason } from "./task-meta"
import { ReferencesEditor } from "./task-references"

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

/** A task, opened beside the list it was picked from, as Linear opens an issue. */
export function TaskPanel({ taskId, seed, onClose }: { taskId: string | null; seed?: Task | null; onClose: () => void }) {
  return (
    <Sheet open={taskId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full gap-0 p-0 data-[side=right]:sm:max-w-4xl">
        {taskId && <TaskPanelBody key={taskId} taskId={taskId} seed={seed ?? null} onClose={onClose} />}
      </SheetContent>
    </Sheet>
  )
}

function TaskPanelBody({ taskId, seed, onClose }: { taskId: string; seed: Task | null; onClose: () => void }) {
  const [loaded, setTask] = useCachedState(qk.tasks.one(taskId), () => fetchTask(taskId))
  const task = loaded ?? seed
  const invalidate = useInvalidate()
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)

  const report = (e: unknown) => setError(e instanceof Error ? e.message : String(e))

  /** One field or a few at once: shown at once, saved behind it, and put back if refused. */
  const save = React.useCallback(
    async (patch: TaskPatch) => {
      if (!task) return
      setError(null)
      try {
        setTask(await updateTask(task.id, patch))
        invalidate(qk.tasks.all)
      } catch (e) {
        if (e instanceof FieldConflictError) setTask(e.current as Task)
        report(e)
      }
    },
    [task, setTask, invalidate],
  )

  async function run(action: () => Promise<Task | void>) {
    setPending(true)
    setError(null)
    try {
      const result = await action()
      if (result) setTask(result)
      invalidate(qk.tasks.all)
    } catch (e) {
      report(e)
    } finally {
      setPending(false)
    }
  }

  if (!task) return <PanelSkeleton />

  return (
    <div className="form-dialog flex min-h-0 flex-1 flex-col">
      <SheetHeader className="border-b px-5 py-3">
        <SheetTitle className="flex items-center gap-2 pr-8 text-sm font-normal">
          <StageIcon stage={task.stage} />
          <span className="text-muted-foreground">{TASK_STAGE_LABELS[task.stage]}</span>
          {task.workspace && <span className="text-muted-foreground">· {task.workspace.name}</span>}
          {task.project && <span className="text-muted-foreground">/ {task.project.name}</span>}
        </SheetTitle>
        <SheetDescription className="sr-only">The task&apos;s plan, where it is filed, and who does it.</SheetDescription>
      </SheetHeader>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden">
        <main className="flex min-w-0 flex-1 flex-col gap-5 px-6 py-5 md:overflow-y-auto">
          <TitleField task={task} onSave={(title) => void save({ title })} />
          <PlanField task={task} onSave={(description) => void save({ description })} />

          <section className="grid gap-2">
            <h3 className="text-muted-foreground text-xs font-medium">References</h3>
            <ReferencesEditor
              projectHash={task.project?.hash ?? null}
              references={task.references}
              onChange={(references) => void save({ references })}
            />
          </section>

          <DraftPlan task={task} pending={pending} onDraft={() => run(() => draftTaskPlan(task.id))} onUse={(text) => void save({ description: text, research: null })} />

          <Verification task={task} pending={pending} onAnswer={(answer) => run(() => answerTask(task.id, answer))} />

          {task.status === "failed" && task.lastError && (
            <p className="border-danger bg-danger-soft text-danger rounded-md border p-3 text-sm">{task.lastError}</p>
          )}
          {error && (
            <p role="alert" className="text-danger text-sm">
              {error}
            </p>
          )}
        </main>

        <aside className="bg-muted/20 flex w-full shrink-0 flex-col gap-4 border-t px-5 py-5 md:w-72 md:overflow-y-auto md:border-t-0 md:border-l">
          <Properties task={task} pending={pending} onSave={save} onRun={run} onError={report} />
          <div className="mt-auto flex flex-col gap-2 border-t pt-4">
            {task.status === "failed" && task.assignee?.kind === "agent" && (
              <Button variant="outline" size="sm" disabled={pending} onClick={() => void run(() => retryTask(task.id))}>
                <RotateCcwIcon /> Retry
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="text-danger justify-start"
              disabled={pending}
              onClick={() =>
                void run(async () => {
                  await deleteTask(task.id)
                  onClose()
                })
              }
            >
              <Trash2Icon /> Delete task
            </Button>
          </div>
        </aside>
      </div>
    </div>
  )
}

function PanelSkeleton() {
  return (
    <div className="flex flex-1 flex-col">
      <div className="border-b px-5 py-4">
        <Skeleton className="h-4 w-40" />
      </div>
      <div className="flex flex-1">
        <div className="flex flex-1 flex-col gap-3 px-6 py-5">
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-40 w-full" />
        </div>
        <div className="hidden w-72 flex-col gap-3 border-l px-5 py-5 md:flex">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      </div>
    </div>
  )
}

function TitleField({ task, onSave }: { task: Task; onSave: (title: string) => void }) {
  const [value, setValue] = React.useState(task.title)
  React.useEffect(() => setValue(task.title), [task.title])
  const commit = () => {
    const title = value.trim()
    if (!title) return setValue(task.title)
    if (title !== task.title) onSave(title)
  }
  return (
    <input
      aria-label="Title"
      value={value}
      maxLength={TASK_TITLE_MAX}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur()
      }}
      className="focus-visible:ring-ring w-full rounded-md bg-transparent px-1 text-xl font-semibold outline-none focus-visible:ring-2"
    />
  )
}

function PlanField({ task, onSave }: { task: Task; onSave: (description: string) => void }) {
  const [value, setValue] = React.useState(task.description)
  React.useEffect(() => setValue(task.description), [task.description])
  return (
    <section className="grid gap-1.5">
      <label htmlFor="task-plan" className="text-muted-foreground text-xs font-medium">
        Plan
      </label>
      <textarea
        id="task-plan"
        value={value}
        maxLength={TASK_DESCRIPTION_MAX}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          if (value !== task.description) onSave(value)
        }}
        placeholder="What to do, the context it needs, and how to tell it is done. This is what the person or the agent works from."
        className={cn(TEXTAREA, "min-h-56")}
      />
    </section>
  )
}

function DraftPlan({
  task,
  pending,
  onDraft,
  onUse,
}: {
  task: Task
  pending: boolean
  onDraft: () => void
  onUse: (text: string) => void
}) {
  const drafting = task.status === "running" && (task.stage === "inbox" || task.stage === "planned")
  if (!task.project || (task.stage !== "inbox" && task.stage !== "planned" && !task.research)) return null
  return (
    <section className="grid gap-2 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <SparklesIcon className="text-muted-foreground size-4" />
        <h3 className="text-sm font-medium">Draft plan from the AI</h3>
        {(task.stage === "inbox" || task.stage === "planned") && (
          <Button variant="outline" size="sm" className="ml-auto" disabled={pending || drafting} onClick={onDraft}>
            {drafting ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
            {drafting ? "Drafting…" : task.research ? "Draft again" : "Draft a plan"}
          </Button>
        )}
      </div>
      {!task.research && !drafting && (
        <p className="text-muted-foreground text-xs">
          The AI reads the project and writes a plan you can use. It changes nothing in the project.
        </p>
      )}
      {task.research && (
        <>
          <div className="bg-muted/30 max-h-72 overflow-y-auto rounded-md border p-3 text-sm">
            <Markdown>{task.research}</Markdown>
          </div>
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              onClick={() => onUse(task.description.trim() ? `${task.description.trim()}\n\n${task.research}` : task.research!)}
            >
              Add to the plan
            </Button>
          </div>
        </>
      )}
    </section>
  )
}

function Verification({ task, pending, onAnswer }: { task: Task; pending: boolean; onAnswer: (answer: string) => void }) {
  const [answer, setAnswer] = React.useState("")
  const verification = task.verification
  if (!verification && task.feedback.length === 0) return null
  return (
    <section className="grid gap-3">
      {verification && (
        <div
          className={cn(
            "rounded-md border p-3",
            verification.passed ? "border-success bg-success-soft" : "border-warning bg-warning-soft",
          )}
        >
          <h3 className="mb-1 flex items-center gap-2 text-sm font-medium">
            {verification.passed ? (
              <CheckCircle2Icon className="text-success size-4" />
            ) : (
              <XCircleIcon className="text-warning size-4" />
            )}
            {verification.passed ? "The verifier says it is done" : "Verification did not pass"}
          </h3>
          <p className="text-sm whitespace-pre-wrap">{verification.reason}</p>
          {verification.findings && verification.findings.length > 0 && (
            <ul className="mt-2 grid gap-1.5 text-sm" data-testid="task-findings">
              {verification.findings.map((finding, i) => (
                <li key={i} className="grid gap-0.5">
                  <span className="text-muted-foreground font-mono text-xs">
                    {finding.file}
                    {finding.line ? `:${finding.line}` : ""}
                  </span>
                  <span className="whitespace-pre-wrap">{finding.note}</span>
                </li>
              ))}
            </ul>
          )}
          {verification.threadId && task.workspace && task.project && (
            <TransitionLink
              href={taskThreadHref(task.workspace.hash, task.project.hash, verification.threadId)}
              className="text-muted-foreground mt-2 inline-flex items-center gap-1 text-xs underline"
            >
              <ExternalLinkIcon className="size-3" /> Open the verifier&apos;s session
            </TransitionLink>
          )}
        </div>
      )}

      {task.status === "needs_input" && (
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (answer.trim()) onAnswer(answer.trim())
          }}
        >
          <label htmlFor="task-answer" className="text-sm font-medium">
            What is missing or wrong?
          </label>
          <textarea
            id="task-answer"
            value={answer}
            maxLength={TASK_FEEDBACK_MAX}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="The agent works on it again with this, then it is verified again."
            className={cn(TEXTAREA, "min-h-20")}
          />
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={pending || !answer.trim()}>
              Send back to the agent
            </Button>
          </div>
        </form>
      )}

      {task.feedback.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-muted-foreground text-xs font-medium">Earlier rounds</h3>
          {task.feedback.map((round, i) => (
            <div key={round.at} className="rounded-md border p-3 text-sm">
              <p className="text-muted-foreground mb-1 text-xs">Round {i + 1}</p>
              <p>
                <span className="font-medium">Verifier:</span> {round.reason}
              </p>
              <p>
                <span className="font-medium">You:</span> {round.answer}
              </p>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** A label and its control, as Linear's issue sidebar lays them out. */
function Property({ label, id, children }: { label: string; id: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1">
      <span id={id} className="text-muted-foreground text-xs">
        {label}
      </span>
      {children}
    </div>
  )
}

function Properties({
  task,
  pending,
  onSave,
  onRun,
  onError,
}: {
  task: Task
  pending: boolean
  onSave: (patch: TaskPatch) => Promise<void>
  onRun: (action: () => Promise<Task | void>) => Promise<void>
  onError: (error: unknown) => void
}) {
  const { workspaces } = useShell()
  const me = useMe()
  const { cards } = useProviders()
  const [sessionOpen, setSessionOpen] = React.useState(false)
  const workspaceId = task.workspace?.id ?? null
  const running = task.status === "running"

  const filable = workspaces.filter((w) => w.kind === "project" && w.permissions.includes("project.write"))
  const projects = useQuery({
    queryKey: qk.projects.list(workspaceId ?? ""),
    queryFn: () => fetchWorkspaceProjects(workspaceId!),
    enabled: workspaceId !== null,
  })
  const members = useQuery({
    queryKey: qk.members.list(workspaceId ?? ""),
    queryFn: () => listMembers(workspaceId!),
    enabled: workspaceId !== null,
  })

  const missing = taskReadiness(task)
  const agent = task.assignee?.kind === "agent" ? task.assignee : null
  const mine = task.assignee?.kind === "user" && task.assignee.userId === me?.userId

  const assigneeValue = !task.assignee ? "none" : task.assignee.kind === "agent" ? "agent" : `user:${task.assignee.userId}`
  const people = members.data ?? []
  const assigneeOptions = [
    { value: "none", label: "Unassigned" },
    ...(me && !people.some((m) => m.userId === me.userId) ? [{ value: `user:${me.userId}`, label: "Me" }] : []),
    ...people.map((m) => ({
      value: `user:${m.userId}`,
      label: m.userId === me?.userId ? `${m.name ?? m.login} (me)` : (m.name ?? m.login),
    })),
    // Shown while the list loads, so the picked person has a name.
    ...(task.assigneeUser && !people.some((m) => m.userId === task.assigneeUser!.id) && task.assigneeUser.id !== me?.userId
      ? [{ value: `user:${task.assigneeUser.id}`, label: task.assigneeUser.name ?? task.assigneeUser.login ?? "Someone" }]
      : []),
    { value: "agent", label: "AI agent" },
  ]

  function firstUsableProvider(): ProviderId {
    const usable = HARNESS_CHOICES.find((id) => cards?.[id] && !providerBlocker(cards[id]))
    return usable ?? "claude"
  }

  function assign(value: string) {
    if (value === assigneeValue) return
    let assignee: TaskAssignee | null = null
    if (value === "agent") assignee = { kind: "agent", provider: firstUsableProvider(), model: null }
    else if (value.startsWith("user:")) assignee = { kind: "user", userId: value.slice(5) }
    void onSave({
      assignee,
      // An agent needs to know when; "when usage allows" is the safe default.
      ...(assignee?.kind === "agent" && !task.runSchedule ? { runSchedule: { kind: "when_available" } } : {}),
    })
  }

  // Where a person may put the task by hand: an agent's is moved along by the pipeline.
  const stageOptions: TaskStage[] =
    task.stage === "inbox"
      ? ["inbox", "canceled"]
      : agent
        ? ["inbox", "planned", ...(task.stage === "in_progress" || task.stage === "in_review" ? [task.stage] : []), "done", "canceled"]
        : ["inbox", ...BOARD_STAGES, "canceled"]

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
          defaultBranch: projects.data?.find((p) => p.id === task.project!.id)?.defaultBranch,
        }
      : null

  return (
    <div className="flex flex-col gap-4">
      {task.stage === "inbox" ? (
        <div className="grid gap-2">
          <Button disabled={pending || running || missing.length > 0} onClick={() => void onRun(() => moveTask(task.id, "planned"))}>
            <CalendarClockIcon /> Mark as planned
          </Button>
          {missing.length > 0 && (
            <p className="text-muted-foreground text-xs" data-testid="task-missing">
              Still needs: {missing.join(", ")}.
            </p>
          )}
        </div>
      ) : (
        <Property label="Status" id="task-status-label">
          <PopoverSelect
            value={task.stage}
            options={stageOptions.map((stage) => ({ value: stage, label: TASK_STAGE_LABELS[stage] }))}
            onChange={(stage) => void onRun(() => moveTask(task.id, stage))}
            icon={() => <StageIcon stage={task.stage} />}
            disabled={pending}
            labelledBy="task-status-label"
          />
          <TaskStatusLine task={task} className="mt-1" />
        </Property>
      )}

      {mine && projectForSession && (task.stage === "planned" || task.stage === "in_progress") && (
        <Button variant={task.stage === "planned" ? "default" : "outline"} onClick={() => setSessionOpen(true)}>
          <PlayIcon /> {task.threadId ? "Start another session" : "Start session"}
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

      <Property label="Priority" id="task-priority-label">
        <PopoverSelect
          value={String(task.priority)}
          options={TASK_PRIORITIES.map((p) => ({ value: String(p), label: TASK_PRIORITY_LABELS[p] }))}
          onChange={(value) => void onSave({ priority: Number(value) as TaskPriority })}
          icon={() => <PriorityIcon priority={task.priority} />}
          disabled={pending}
          labelledBy="task-priority-label"
        />
      </Property>

      <Property label="Workspace" id="task-workspace-label">
        <PopoverSelect
          value={workspaceId ?? ""}
          options={filable.map((w) => ({ value: w.id, label: w.name }))}
          onChange={(id) => id !== workspaceId && void onSave({ workspaceId: id, projectId: null })}
          icon={LayersIcon}
          placeholder="Choose a workspace"
          heading="Workspaces"
          searchable={filable.length > 6}
          disabled={pending || running}
          labelledBy="task-workspace-label"
        />
      </Property>

      <Property label="Project" id="task-project-label">
        <PopoverSelect
          value={task.project?.id ?? ""}
          options={(projects.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
          onChange={(id) => id !== task.project?.id && void onSave({ projectId: id })}
          icon={FolderIcon}
          placeholder={workspaceId ? (projects.isPending ? "Loading projects…" : "Choose a project") : "Choose a workspace first"}
          heading="Projects"
          searchable={(projects.data?.length ?? 0) > 6}
          disabled={pending || running || !workspaceId}
          labelledBy="task-project-label"
        />
      </Property>

      <Property label="Assignee" id="task-assignee-label">
        <PopoverSelect
          value={assigneeValue}
          options={assigneeOptions}
          onChange={assign}
          icon={agent ? BotIcon : UserRoundIcon}
          heading="Assign to"
          searchable={assigneeOptions.length > 8}
          disabled={pending || running}
          labelledBy="task-assignee-label"
        />
        {!workspaceId && (
          <span className="text-muted-foreground text-[11px]">Choose a workspace to assign it to one of its members.</span>
        )}
      </Property>

      {agent && (
        <AgentSettings
          task={task}
          agent={agent}
          disabled={pending || running}
          onSave={onSave}
          onError={onError}
        />
      )}

      {sessionOpen && projectForSession && (
        <NewSessionDialog project={projectForSession} open={sessionOpen} onOpenChange={setSessionOpen} task={task} />
      )}
    </div>
  )
}

/** Which harness and model the agent runs on, and when it may start. */
function AgentSettings({
  task,
  agent,
  disabled,
  onSave,
}: {
  task: Task
  agent: Extract<TaskAssignee, { kind: "agent" }>
  disabled: boolean
  onSave: (patch: TaskPatch) => Promise<void>
  onError: (error: unknown) => void
}) {
  const { cards } = useProviders()
  const provider = agent.provider === "omp" ? "native" : agent.provider
  const models = cards?.[provider as ProviderId]?.models ?? []
  const schedule = task.runSchedule

  const setAgent = (next: Partial<Extract<TaskAssignee, { kind: "agent" }>>) =>
    void onSave({ assignee: { ...agent, ...next } })
  const setSchedule = (next: TaskRunSchedule) => void onSave({ runSchedule: next })

  return (
    <div className="grid gap-4 rounded-lg border p-3">
      <Property label="Harness" id="task-harness-label">
        <HarnessCards
          cards={cards}
          value={provider as ProviderId}
          onChange={(id) => id !== provider && setAgent({ provider: id, model: null, effort: null })}
          disabled={disabled}
          labelledBy="task-harness-label"
        />
      </Property>

      <Property label="Model" id="task-model-label">
        <PopoverSelect
          value={agent.model ?? ""}
          options={[{ value: "", label: "Harness default" }, ...models.map((m) => ({ value: m.id, label: m.name }))]}
          onChange={(model) => setAgent({ model: model || null })}
          icon={CpuIcon}
          heading="Models"
          searchable={models.length > 8}
          disabled={disabled}
          labelledBy="task-model-label"
        />
      </Property>

      <Property label="When to run" id="task-when-label">
        <PopoverSelect
          value={schedule?.kind ?? ""}
          options={[
            { value: "now", label: "Now" },
            { value: "at", label: "At a date and time" },
            { value: "when_available", label: "Whenever usage allows" },
            { value: "window", label: "In a recurring window" },
          ]}
          onChange={(kind) => {
            if (kind === schedule?.kind) return
            if (kind === "now" || kind === "when_available") setSchedule({ kind })
            else if (kind === "at") setSchedule({ kind, at: new Date(Date.now() + 60 * 60_000).toISOString() })
            else
              setSchedule({
                kind: "window",
                days: [1, 2, 3, 4, 5],
                from: "22:00",
                to: "06:00",
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
              })
          }}
          icon={CalendarClockIcon}
          placeholder="Choose when"
          disabled={disabled}
          labelledBy="task-when-label"
        />
        {schedule?.kind === "at" && (
          <input
            type="datetime-local"
            aria-label="Run at"
            defaultValue={toLocalInput(schedule.at)}
            disabled={disabled}
            onBlur={(e) => {
              const at = new Date(e.target.value)
              if (!Number.isNaN(at.getTime()) && at.toISOString() !== schedule.at) setSchedule({ kind: "at", at: at.toISOString() })
            }}
            className={cn(FIELD, "mt-1.5 text-xs")}
          />
        )}
        {schedule?.kind === "window" && <WindowEditor schedule={schedule} disabled={disabled} onChange={setSchedule} />}
      </Property>

      <div className="grid gap-1">
        <span className="text-muted-foreground text-xs">Usage of this harness</span>
        <div className="bg-background rounded-md border">
          <HarnessLimit provider={agent.provider} modelKeyId={null} />
        </div>
        <p className="text-muted-foreground text-[11px]">
          The agent waits while any usage window is at {TASK_AUTO_RUN_USAGE_LIMIT}% or more, and starts when it resets.
          {task.assignedBy ? " Runs on the subscription of whoever assigned the agent." : ""}
        </p>
        {task.status === "waiting" && task.waitingReason && (
          <p className="text-xs">Waiting: {readableReason(task.waitingReason)}</p>
        )}
      </div>
    </div>
  )
}

function WindowEditor({
  schedule,
  disabled,
  onChange,
}: {
  schedule: Extract<TaskRunSchedule, { kind: "window" }>
  disabled: boolean
  onChange: (schedule: TaskRunSchedule) => void
}) {
  return (
    <div className="mt-1.5 grid gap-2">
      <div className="flex gap-1" role="group" aria-label="Days">
        {WEEKDAYS.map((name, day) => {
          const on = schedule.days.includes(day)
          return (
            <button
              key={name}
              type="button"
              aria-pressed={on}
              disabled={disabled || (on && schedule.days.length === 1)}
              onClick={() =>
                onChange({
                  ...schedule,
                  days: on ? schedule.days.filter((d) => d !== day) : [...schedule.days, day].sort(),
                })
              }
              className={cn(
                "focus-visible:ring-ring h-7 flex-1 rounded-md border text-[11px] outline-none focus-visible:ring-2",
                on ? "bg-ucch-active-bg text-ucch-active border-ucch-active" : "text-muted-foreground",
              )}
            >
              {name.slice(0, 2)}
            </button>
          )
        })}
      </div>
      <div className="flex items-center gap-1.5 text-xs">
        <input
          type="time"
          aria-label="From"
          defaultValue={schedule.from}
          disabled={disabled}
          onBlur={(e) => e.target.value && e.target.value !== schedule.from && onChange({ ...schedule, from: e.target.value })}
          className={cn(FIELD, "text-xs")}
        />
        <span className="text-muted-foreground">to</span>
        <input
          type="time"
          aria-label="To"
          defaultValue={schedule.to}
          disabled={disabled}
          onBlur={(e) => e.target.value && e.target.value !== schedule.to && onChange({ ...schedule, to: e.target.value })}
          className={cn(FIELD, "text-xs")}
        />
      </div>
      <span className="text-muted-foreground text-[11px]">In {schedule.timezone}. A window that ends before it starts runs overnight.</span>
    </div>
  )
}

/** An ISO time as a `datetime-local` input's value, in the reader's zone. */
function toLocalInput(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}
