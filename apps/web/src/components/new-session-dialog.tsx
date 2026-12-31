"use client"

import * as React from "react"
import { CpuIcon, FolderIcon, GitBranchIcon, GitForkIcon } from "lucide-react"

import { FOCUS, FormDialog, FormDialogFooter, FormField, PopoverSelect, TEXTAREA } from "@/components/form-dialog"
import { HarnessIcon } from "@/components/harness-icon"
import { BranchPicker } from "@/components/new-project-dialog"
import { AUTO_SERVER } from "@ucch/protocol/plain"

import { ServerSelect } from "@/components/server-select"
import { ComputerHarnessFields, ComputerSelect, needsUpdate, pickOn, useComputers, type ComputerPick } from "@/components/computer-select"
import { OnlineDot } from "@/components/place-badge"
import { startComputerSession } from "@/lib/delegation-api"
import { computerOf, useWorkspaceServers } from "@/lib/project-server"
import { useProviders } from "@/components/provider-picker"
import { Segmented } from "@/components/ui/segmented"
import { Skeleton } from "@/components/ui/skeleton"
import { TaskOrderList } from "@/components/tasks/task-order-list"
import { moveItem, startQueue } from "@/lib/session-queue"
import { fetchGitBranches } from "@/lib/git-api"
import { getHarness } from "@/lib/harnesses"
import { readLastModel, readLastProvider, rememberLastModel, rememberLastProvider } from "@/lib/model-preference"
import { startProjectSession } from "@/lib/project-sessions"
import { addPendingTasks, taskDraft } from "@/lib/task-draft"
import { startTask, tasksPrompt, tasksSessionTitle, type Task } from "@/lib/tasks-api"
import { providerBlocker, type ProviderCard, type ProviderId } from "@/lib/providers-api"
import { useRealtime, useToast } from "@/lib/realtime"
import { projectHref, settingsPageHref } from "@/lib/sections"
import type { Project } from "@/lib/session"
import { cn } from "@/lib/utils"
import { TransitionLink, useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { useSessionBranches } from "@/lib/queries/session-branches"
import { defaultModelAmong, useWorkspaceSessionDefaults } from "@/lib/session-defaults"

type RunMode = "queue" | "together"
const RUN_MODES: { value: RunMode; label: string }[] = [
  { value: "queue", label: "One after another" },
  { value: "together", label: "All in one message" },
]

/** The harnesses a new session can start on, in the order the picker shows them. */
/** The harnesses a new session or a task picks from; the Antigravity pilot is picked in the chat. */
export type HarnessChoice = Exclude<ProviderId, "antigravity" | "omp">
export const HARNESS_CHOICES: HarnessChoice[] = ["claude", "codex", "native"]

/** Where the chat keeps the model a project last used with a harness (`project-chat.tsx`). */
const modelKey = (projectId: string, provider: ProviderId) => (provider === "native" ? projectId : `${projectId}:${provider}`)

/**
 * Starts a session in a project, forked from the branch picked here.
 *
 * Every session gets a branch and a worktree of its own (`ucch/{hash}`), so
 * picking the same base for two is fine: they run side by side, each on its
 * own copy. The project's current branch is picked to begin with.
 */
export function NewSessionDialog({
  project: initialProject,
  projects,
  open,
  onOpenChange,
  task,
  tasks: manyTasks,
}: {
  project: Project
  /** The workspace's projects, to pick another; absent, the session is in `project`. */
  projects?: readonly Project[]
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * A task to work on: the session is named after it, linked to it (which
   * puts it In progress), and its plan is the first message, sent on the
   * harness and model picked here.
   */
  task?: Task
  /**
   * Several tasks, all in `project`, worked on in this one session, in the
   * order picked here: by default one after the other, each its own message
   * sent once the one before it is answered (a queue the server runs); or
   * all together, their plans numbered in the first message.
   */
  tasks?: readonly Task[]
}) {
  const given = manyTasks && manyTasks.length > 0 ? manyTasks : task ? [task] : []
  const givenKey = given.map((t) => t.id).join(",")
  const [order, setOrder] = React.useState<Task[]>(() => [...given])
  const [runMode, setRunMode] = React.useState<RunMode>("queue")
  React.useEffect(() => {
    if (!open) return
    setOrder([...given])
    setRunMode("queue")
    // `given` is a new array each render; its ids are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, givenKey])
  const work = order.length === given.length ? order : given
  const several = work.length > 1
  const workKey = work.map((t) => t.id).join(",")
  const [projectId, setProjectId] = React.useState(initialProject.id)
  React.useEffect(() => {
    if (open) setProjectId(initialProject.id)
  }, [open, initialProject.id])
  const project = projects?.find((p) => p.id === projectId) ?? initialProject
  // Its folder is on a person's computer: a session can only run there.
  const servers = useWorkspaceServers()
  const home = computerOf(servers, project)
  // Computers have no queue of tasks: there they all go in one message.
  const queued = several && runMode === "queue" && !home
  // What the server's queue refuses: only Planned tasks, and not an agent's.
  const unqueueable = work.filter((t) => t.stage !== "planned" || t.assignee?.kind === "agent")
  const queueProblem =
    queued && unqueueable.length > 0
      ? `Only Planned tasks assigned to a person can run one after another: ${unqueueable.map((t) => `“${t.title}”`).join(", ")}.`
      : null
  const { cards } = useProviders()
  // What the workspace's new sessions open on (Workspace Settings -> General).
  const workspaceDefaults = useWorkspaceSessionDefaults(project.workspaceId)
  const [provider, setProvider] = React.useState<ProviderId | null>(null)
  const [model, setModel] = React.useState("")
  const { client } = useRealtime()
  const toast = useToast()
  const router = useTransitionRouter()
  const ws = useWorkspaceHash()
  // Off, the session works in the project's checkout and there is no base to pick.
  const branchSetting = useSessionBranches(open)
  const ownBranch = branchSetting.data === true
  const where = ownBranch ? "on its own branch" : "on the project's base branch"
  const [branches, setBranches] = React.useState<string[] | null>(null)
  const [branch, setBranch] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  /** The server it runs on; null leaves it on the project's. */
  const [serverId, setServerId] = React.useState<string | null>(null)
  /** One of the person's own computers, which runs the session instead of a server; and its first message. */
  const [computerId, setComputerId] = React.useState<string | null>(null)
  const [message, setMessage] = React.useState("")
  const homeId = home?.id ?? null
  React.useEffect(() => {
    if (open) setComputerId(homeId)
  }, [open, project.id, homeId])
  const computer = useComputers().data?.find((c) => c.id === computerId)
  /** Nothing can start there until it is updated, so nothing more is asked. */
  const outdated = computer !== undefined && needsUpdate(computer, home !== null)
  const [wanted, setWanted] = React.useState<Partial<ComputerPick>>({})
  const onComputer = pickOn(computer, wanted)
  // A task's plan is its first message there, to edit before it is sent.
  React.useEffect(() => {
    if (open && homeId && workKey) setMessage(tasksPrompt(work))
    // `work` is a new array each render; its ids are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, homeId, workKey])

  // Read afresh each time it opens: a branch made since is one to fork from.
  React.useEffect(() => {
    if (!open || !ownBranch || homeId) return
    let cancelled = false
    setBranches(null)
    setBranch("")
    setError(null)
    fetchGitBranches(project.hash).then(
      (list) => {
        if (cancelled) return
        const names = [...list.local, ...list.remote].map((b) => b.name)
        setBranches(names)
        // The project's base branch (Project Settings), not whatever the
        // checkout happens to be on.
        const base = project.defaultBranch
        setBranch(base && names.includes(base) ? base : (list.current ?? names[0] ?? ""))
      },
      (e: unknown) => {
        if (cancelled) return
        setBranches([])
        setError(e instanceof Error ? e.message : "Could not list the project's branches.")
      },
    )
    return () => {
      cancelled = true
    }
  }, [open, ownBranch, project.hash, project.defaultBranch, homeId])

  // The workspace's default harness for new sessions, else the one this
  // project was last used with, else the first one that can take a turn.
  // Its model likewise: the workspace's, else the remembered one, else the
  // harness's first.
  React.useEffect(() => {
    if (!open || !cards) return
    const last = readLastProvider(project.id) as ProviderId | null
    const usable = (id: ProviderId | null): id is ProviderId =>
      id !== null && (HARNESS_CHOICES as readonly ProviderId[]).includes(id) && Boolean(cards[id]) && !providerBlocker(cards[id])
    const preferred = workspaceDefaults.provider
    const pick = usable(preferred) ? preferred : usable(last) ? last : (HARNESS_CHOICES.find(usable) ?? null)
    setProvider(pick)
  }, [open, cards, project.id, workspaceDefaults.provider])
  const models = (provider && cards?.[provider]?.models) || []
  React.useEffect(() => {
    if (!provider) return setModel("")
    const preferred =
      workspaceDefaults.provider === provider ? defaultModelAmong(workspaceDefaults.model, models) : null
    const remembered = readLastModel(modelKey(project.id, provider))
    setModel(
      preferred ?? (remembered && models.some((m) => m.id === remembered) ? remembered : (models[0]?.id ?? "")),
    )
    // `models` is read off `provider` and `cards`, which are the deps.
  }, [provider, cards, project.id, workspaceDefaults.provider, workspaceDefaults.model])

  const ready = computerId ? message.trim().length > 0 && computer !== undefined && !outdated : Boolean(client) && (ownBranch ? Boolean(branch) : branchSetting.data === false) && !queueProblem

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // One on a computer is asked for over HTTP, so it can wait for its computer whatever this window hears.
    if ((!client && !computerId) || !ready || pending || queueProblem) return
    setPending(true)
    setError(null)
    try {
      if (computerId) {
        const session = await startComputerSession(project.hash, {
          nodeId: computerId,
          text: message.trim(),
          ...(work.length > 0 ? { title: tasksSessionTitle(work) } : {}),
          ...(onComputer ? { provider: onComputer.provider, ...(onComputer.model ? { model: onComputer.model } : {}) } : {}),
        })
        // Linked to the session, and In progress. The session runs without that too.
        await Promise.allSettled(work.map((t) => startTask(t.id, session.threadId)))
        setMessage("")
        onOpenChange(false)
        router.push(projectHref(project.workspaceHash ?? ws, "project", project.hash, session.hash))
        return
      }
      if (!client) return
      await client.whenReady()
      // The chat opens on these until its first message binds the thread.
      if (provider) {
        rememberLastProvider(project.id, provider)
        if (model) rememberLastModel(modelKey(project.id, provider), model)
      }
      const session = await startProjectSession(client, project, {
        ...(ownBranch ? { baseBranch: branch } : {}),
        ...(work.length > 0 ? { title: tasksSessionTitle(work) } : {}),
        // Away from the project's checkout it has a branch of its own whatever the setting.
        // On "Automatic" the server decides both, once it knows which one it is.
        ...(serverId ? { serverNodeId: serverId, ...(ownBranch || serverId === AUTO_SERVER || !project.defaultBranch ? {} : { baseBranch: project.defaultBranch }) } : {}),
      })
      if (queued) {
        // Sent by the server, one task per message, in this order; the
        // first waits for the session's worktree.
        if (!provider) throw new Error("Pick a harness to run the tasks on.")
        await startQueue(session.threadId, project.hash, work, { provider, ...(model ? { model } : {}) })
      } else if (work.length > 0) {
        // Not sent: the plan and the tasks' files wait in the new session's
        // box, to be edited or added to first. Sending it is what starts the
        // tasks (`takePendingTasks` in the chat); the harness and model
        // picked here are the ones the chat opens on (remembered above).
        const { text, attachments } = await taskDraft(project.hash, work)
        addPendingTasks(session.threadId, work)
        await client
          .updateComposer(session.threadId, 0, {
            text,
            attachments: attachments.map((a) => ({
              id: a.id,
              name: a.name,
              size: a.size,
              type: a.type,
              text: a.text,
              uploadId: a.uploadId,
              status: "staged" as const,
            })),
            reference: null,
          })
          .catch(() => {
            // Typed into already, somehow: the session still opens, the box as it is.
          })
      }
      onOpenChange(false)
      // A task's project may be in another workspace than the open one.
      router.push(projectHref(project.workspaceHash ?? ws, "project", project.hash, session.hash))
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message)
      toast({ title: "Could not start a session", description: message, tone: "error" })
    } finally {
      setPending(false)
    }
  }

  const anyBlocked = Boolean(cards) && HARNESS_CHOICES.some((id) => !cards![id] || providerBlocker(cards![id]))

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={pending}
      icon={GitBranchIcon}
      title={several ? `Start working on ${work.length} tasks` : work.length > 0 ? "Start working on the task" : "New session"}
      description={
        home
          ? `A conversation in ${project.name}, on ${home.name}. You can follow it and reply from anywhere.`
          : queued
          ? `One session in ${project.name}, ${where}. The tasks run one after the other in the order below, each sent once the one before it is answered.`
          : several
          ? `One session in ${project.name}, ${where}, with the ${work.length} tasks' plans and files in the message box. Edit them or add more, then send to start.`
          : work.length > 0
          ? `A session in ${project.name}, ${where}, with the task's plan and files in the message box. Edit it or add more, then send to start.`
          : ownBranch
            ? `A conversation of its own in ${project.name}, on its own branch and worktree, running alongside the others.`
            : `A conversation of its own in ${project.name}, on the project's base branch. Sessions there share the same files.`
      }
      onSubmit={(event) => void submit(event)}
      footer={
        <FormDialogFooter busy={pending} disabled={!ready} {...(ownBranch && !computerId ? { hint: "Forks a new branch from the base", hintIcon: GitForkIcon } : {})}>
          {pending ? "Opening…" : queued ? `Run ${work.length} tasks` : computerId ? "Start session" : several ? "Open with the plans" : work.length > 0 ? "Open with the plan" : "Start session"}
        </FormDialogFooter>
      }
    >
      {several && !home && (
        <FormField
          label="Run"
          labelId="new-session-run-label"
          helper={
            queued
              ? "Each task is its own message, sent when the one before it is answered. Runs on the server, so you can close the tab."
              : "All the plans go in the first message, numbered, for you to edit before sending."
          }
        >
          <Segmented
            aria-labelledby="new-session-run-label"
            options={RUN_MODES}
            value={runMode}
            onChange={setRunMode}
            disabled={pending}
          />
        </FormField>
      )}

      {several && (
        <FormField label="Order" labelId="new-session-order-label" error={queueProblem}>
          <div aria-labelledby="new-session-order-label" role="group" className="max-h-56 overflow-y-auto rounded-[8px] border border-(--fd-border) bg-(--fd-field) p-1">
            <TaskOrderList
              rows={work.map((t) => ({ id: t.id, title: t.title }))}
              onMove={(index, delta) => setOrder(moveItem(work, index, delta))}
              disabled={pending}
            />
          </div>
        </FormField>
      )}

      {projects && projects.length > 1 && (
        <FormField label="Project" labelId="new-session-project-label">
          <PopoverSelect
            value={project.id}
            options={projects.map((p) => {
              const on = computerOf(servers, p)
              return { value: p.id, label: p.name, ...(on ? { hint: on.name, mark: <OnlineDot online={servers ? on.online : null} /> } : {}) }
            })}
            onChange={setProjectId}
            heading="Projects"
            icon={FolderIcon}
            disabled={pending}
            labelledBy="new-session-project-label"
            searchable
            searchPlaceholder="Search projects…"
            emptyText="No project matches that."
          />
        </FormField>
      )}

      {!computerId && <FormField
        label="Harness"
        labelId="new-session-harness-label"
        aside={
          anyBlocked && (
            <TransitionLink
              href={settingsPageHref("ai-provider")}
              className={cn("rounded-[4px] text-[11px] text-(--fd-text-muted) hover:text-(--fd-text)", FOCUS)}
            >
              Set up in Settings
            </TransitionLink>
          )
        }
      >
        <HarnessCards cards={cards} value={provider} onChange={setProvider} disabled={pending} />
      </FormField>}

      {!computerId && models.length > 0 && (
        <FormField label="Model" labelId="new-session-model-label">
          <PopoverSelect
            value={model}
            options={models.map((m) => ({ value: m.id, label: m.name }))}
            onChange={setModel}
            heading="Models"
            icon={CpuIcon}
            disabled={pending}
            labelledBy="new-session-model-label"
            searchable={models.length > 8}
          />
        </FormField>
      )}

      {ownBranch && !computerId && !home ? (
        <FormField
          label="Base branch"
          labelId="new-session-branch-label"
          helper="The session gets a new branch of its own, forked from this one. Sessions can share a base."
          error={error}
        >
          <BranchPicker
            branches={branches ?? []}
            value={branch}
            onChange={setBranch}
            disabled={pending}
            loading={branches === null}
            placeholder="This project has no branches yet"
            labelledBy="new-session-branch-label"
          />
        </FormField>
      ) : (
        (error ?? (computerId ? null : branchSetting.error)) && (
          <p role="alert" className="text-destructive text-[11.5px]">
            {error ?? branchSetting.error?.message}
          </p>
        )
      )}

      {open && (work.length === 0 || home) && (
        <ComputerSelect project={project.hash} value={computerId} onChange={setComputerId} only={home} disabled={pending} />
      )}
      {computerId && !outdated && <ComputerHarnessFields computer={computer} value={onComputer} onChange={setWanted} disabled={pending} />}
      {computerId && !outdated && (
        <FormField
          label="First message"
          labelId="new-session-message-label"
          helper={home ? undefined : `Starts from the last commit on ${project.defaultBranch ?? "the base branch"}. The agent there uses that computer's sign-ins.`}
        >
          <textarea aria-labelledby="new-session-message-label" className={TEXTAREA} value={message} maxLength={60_000} disabled={pending} onChange={(e) => setMessage(e.target.value)} placeholder="What should it do?" />
        </FormField>
      )}

      {open && !computerId && (
        <ServerSelect of={{ projectId: project.id }} prefer="current" value={serverId} onChange={setServerId} disabled={pending}>
          {(cards) => (
            <FormField label="Run on" labelId="new-session-server-label" helper="On another server the session works in its own copy of the repository. Settling brings its commits back.">
              {cards}
            </FormField>
          )}
        </ServerSelect>
      )}
    </FormDialog>
  )
}

/**
 * The harness to start on, as cards side by side in the new project dialog's
 * source-card style: each with its mark and whether it is ready. One that is
 * not says why rather than being left out.
 *
 * A radio group: arrow keys move the choice and the focus together among the
 * ready ones, with only the checked card in the tab order.
 */
export function HarnessCards({
  cards,
  value,
  onChange,
  disabled,
  labelledBy = "new-session-harness-label",
}: {
  cards: Record<ProviderId, ProviderCard> | null
  value: ProviderId | null
  onChange: (id: HarnessChoice) => void
  disabled?: boolean
  labelledBy?: string
}) {
  const refs = React.useRef<Partial<Record<ProviderId, HTMLButtonElement | null>>>({})
  const rows = HARNESS_CHOICES.map((id) => {
    const card = cards?.[id]
    const blocker = card ? providerBlocker(card) : cards ? "Not available on this server" : null
    return { id, card, blocker, ready: Boolean(card) && !blocker }
  })
  const usable = rows.filter((row) => row.ready).map((row) => row.id)
  // With nothing checked yet, the first usable card is the one Tab reaches.
  const tabStop = value && (usable as ProviderId[]).includes(value) ? (value as HarnessChoice) : usable[0]

  function onKeyDown(event: React.KeyboardEvent) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    if (!step || usable.length < 2 || disabled) return
    event.preventDefault()
    const at = Math.max(0, usable.indexOf(tabStop!))
    const next = usable[(at + step + usable.length) % usable.length]!
    onChange(next)
    refs.current[next]?.focus()
  }

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      className="grid gap-1.5"
      style={{ gridTemplateColumns: `repeat(${HARNESS_CHOICES.length}, minmax(0, 1fr))` }}
      onKeyDown={onKeyDown}
    >
      {rows.map(({ id, card, blocker, ready }) => {
        const checked = value === id
        const dim = cards !== null && !ready
        return (
          <button
            key={id}
            ref={(node) => {
              refs.current[id] = node
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={id === tabStop ? 0 : -1}
            disabled={disabled || !ready}
            onClick={() => onChange(id)}
            title={dim ? (blocker ?? undefined) : undefined}
            className={cn(
              "flex min-w-0 flex-col items-start gap-[3px] rounded-[8px] border px-2.5 py-2 text-left transition-[border-color,box-shadow,background-color] disabled:cursor-not-allowed",
              FOCUS,
              checked
                ? "border-(--fd-accent) bg-(--fd-accent-tint) ring-[3px] ring-(--fd-ring-soft)"
                : "border-(--fd-border) bg-(--fd-field) enabled:hover:border-(--fd-border-hover)",
              dim && "border-dashed bg-(--fd-field-muted)",
            )}
          >
            <span className="flex min-w-0 max-w-full items-center gap-1.5">
              <span className={cn("shrink-0", dim && "opacity-50")}>
                <HarnessIcon harness={id} size={14} />
              </span>
              <span className={cn("truncate text-[12px] font-medium", dim ? "text-(--fd-text-muted)" : "text-(--fd-text)")}>
                {getHarness(id).name}
              </span>
            </span>
            {cards === null ? (
              <Skeleton className="my-[2px] h-2.5 w-20" />
            ) : (
              <span className="max-w-full truncate text-[11px] text-(--fd-text-muted)">
                {ready ? readyLabel(card!) : blocker}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

function readyLabel(card: ProviderCard): string {
  if (card.id === "native") return "OpenRouter key connected"
  if (card.authMode === "subscription") return "Subscription connected"
  if (card.authMode === "api-key") return "API key connected"
  if (card.authMode === "token") return "Token connected"
  return "Ready"
}
