"use client"

import { useQuery } from "@tanstack/react-query"
import { bareModelId } from "@/lib/model-keys"
import * as React from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsRightIcon,
  CrosshairIcon,
  FileDiffIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  Loader2Icon,
  PaletteIcon,
  PanelRightOpenIcon,
  SearchIcon,
  SquareKanbanIcon,
  SquareTerminalIcon,
} from "lucide-react"
import type { GitChanges, GitStatus } from "@ucch/protocol"

import { ContextMeter } from "@/components/context-meter"
import { useFilesPanel } from "@/components/files-panel"
import { HarnessIcon } from "@/components/harness-icon"
import { HarnessLimit } from "@/components/harness-limit"
import { SessionContainers } from "@/components/session-containers"
import { SessionProgressChip } from "@/components/session-progress-chip"
import { formatDuration } from "@/lib/chat-messages"
import { requestHandover, useContextReading, useProjectThread } from "@/lib/context-meter-store"
import { fetchGitChanges, fetchGitStatus } from "@/lib/git-api"
import { fetchHostLoad, HOST_POLL_MS } from "@/components/host-rail"
import { qk } from "@/lib/query-keys"
import { meterTone } from "@/lib/host-load"
import { formatBytes } from "@/lib/stats-format"
import { formatUsd } from "@/lib/stats-format"
import {
  lineageKey,
  subagentAnchor,
  subagentHref,
  toolAnchor,
  useLineage,
  useLineagePartition,
  useShellCalls,
  type LineageEntry,
} from "@/lib/subagent-lineage"
import { targetOf } from "@/lib/project-target"
import { projectPageHref } from "@/lib/sections"
import type { Project, ProjectSession } from "@/lib/session"
import { useSessionActivity, type SessionTone } from "@/lib/session-activity"
import { cn } from "@/lib/utils"
import { TransitionLink, useTransitionRouter } from "@/lib/view-transitions"
import { useProjectEvents, useRealtime } from "@/lib/realtime"
import { designFiles } from "@/lib/design-files"
import { projectQueries } from "@/lib/queries/project-data"
import { useActiveWorkspace, useWorkspaceHash } from "@/lib/workspace-context"

const COLLAPSED_KEY = "ucch:context-card-collapsed"
const DONE_OPEN_KEY = "ucch:context-card-done-open"

/**
 * The card beside the conversation: where this session's work lives, what
 * has changed, and who the agent has sent off -- each a click from the view
 * that handles it.
 *
 * Floats at the top right once the chat panel is 84rem wide -- the reading
 * column plus a card's width of margin on each side, so it never covers a
 * line of the thread; narrower, it is one button that opens the same card as a
 * persistent card when opened. Collapsible to that button on wide screens
 * too, remembered per browser. Reopening restores the same card.
 */
export function SessionContextCard({
  project,
  session,
}: {
  project: Project & { sessionHash?: string | null }
  session?: ProjectSession | null
}) {
  const [collapsed, setCollapsed] = React.useState(false)
  const [openedOnNarrow, setOpenedOnNarrow] = React.useState(false)
  React.useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(COLLAPSED_KEY) === "1")
    } catch {}
  }, [])
  function toggle(next: boolean) {
    setCollapsed(next)
    try {
      localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0")
    } catch {}
  }
  const lineage = useLineage()
  const shells = useShellCalls()
  const live = useSessionActivity()?.status.live ?? false
  const running = lineage.filter((entry) => entry.run.status === "running").length + shells.length + (live ? 1 : 0)

  return (
    <>
      <button
        type="button"
        title="Session details"
        aria-label="Session details"
        aria-expanded={false}
        onClick={() => {
          toggle(false)
          setOpenedOnNarrow(true)
        }}
        className={cn(
          "bg-popover/90 text-muted-foreground hover:text-foreground absolute top-3 right-3 z-10 grid size-8 place-items-center rounded-lg border shadow-sm backdrop-blur",
          !collapsed && (openedOnNarrow ? "hidden" : "@[84rem]/session:hidden"),
        )}
      >
        <PanelRightOpenIcon className="size-4" />
        {running > 0 && (
          <span className="bg-ucch-active absolute -top-0.5 -right-0.5 size-2 rounded-full" aria-hidden />
        )}
      </button>

      {!collapsed && (
        <aside
          aria-label="Session details"
          className={cn(
            // Never taller than the chat it floats over: a long lineage
            // scrolls inside the card, and the wheel stops at its ends
            // rather than moving the thread behind it.
            "bg-popover/90 absolute top-3 right-3 z-10 max-h-[calc(100%-1.5rem)] w-64 flex-col overflow-y-auto overscroll-contain rounded-xl border text-sm shadow-sm backdrop-blur [scrollbar-width:thin]",
            openedOnNarrow ? "flex" : "hidden @[84rem]/session:flex",
          )}
        >
          <CardBody project={project} session={session} onHide={() => {
              toggle(true)
              setOpenedOnNarrow(false)
            }} />
        </aside>
      )}
    </>
  )
}

function CardBody({
  project,
  session,
  onHide,
}: {
  project: Project & { sessionHash?: string | null }
  session?: ProjectSession | null
  onHide?: () => void
}) {
  const { setMode } = useFilesPanel()
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const read = useGitStatus(project)
  const noRepo = read === "none"
  const status = read === "none" ? null : read
  const lineage = useLineage()
  const shells = useShellCalls()
  // A session workspace's page has no session row: the chat says which thread is open.
  const openThread = useProjectThread(project.id)
  const threadId = session?.id ?? openThread
  const context = useContextReading(threadId)
  const branch = status?.branch ?? session?.branch ?? project.defaultBranch ?? null
  const manageable = project.workspaceKind !== "session"
  const running = lineage.filter((entry) => entry.run.status === "running").length
  const { active, done, lingering } = useLineagePartition(lineage)
  const kind = useActiveWorkspace()?.kind ?? "project"
  const hrefOf = (entry: LineageEntry) =>
    subagentHref(entry, { ws, projectHash: project.hash, parentHash: session?.hash ?? null, kind })
  /** Opens a call's row in the thread and scrolls to it. */
  function reveal(anchor: string) {
    setMode("chat")
    const row = document.getElementById(anchor)
    if (row instanceof HTMLDetailsElement) row.open = true
    row?.scrollIntoView({ behavior: "smooth", block: "start" })
  }

  return (
    <div className="flex shrink-0 flex-col text-sm">
      {/* Where: the tree this session works in, and its doors. */}
      <div className="flex flex-col px-1.5 py-1.5">
        <div className="flex h-8 items-center gap-2 px-1.5">
          <FolderIcon className="text-muted-foreground size-4 shrink-0" />
          <span className="truncate font-medium">{project.name}</span>
          {onHide && (
            <button
              type="button"
              onClick={onHide}
              title="Hide"
              className="text-muted-foreground hover:text-foreground hover:bg-muted ml-auto -mr-1 grid size-6 shrink-0 place-items-center rounded-md"
            >
              <ChevronsRightIcon className="size-3.5" />
              <span className="sr-only">Hide session details</span>
            </button>
          )}
        </div>
        <SessionStatusRow />
        <Row
          icon={GlobeIcon}
          href={project.previewUrl ?? undefined}
          title={project.previewPort ? "Open the preview" : "Set up a preview from the globe in the header"}
        >
          <span>Preview</span>
          <span className="text-muted-foreground ml-auto shrink-0 text-2xs tabular-nums">
            {project.previewPort ? `:${project.previewPort}` : "off"}
          </span>
        </Row>
        <DesignRow project={project} session={session} onOpen={() => setMode("design")} />
        {manageable && (
          <>
            <Row
              icon={SquareKanbanIcon}
              onClick={() => router.push(`/task/${ws}?project=${project.hash}`)}
              title="This project's tasks"
            >
              <span>Tasks</span>
            </Row>
          </>
        )}
      </div>

      {/* Git: a session without a repository has nothing to say here. */}
      {!noRepo && (
        <div className="flex flex-col border-t px-1.5 py-1.5">
          <ChangesRow project={project} onOpen={() => setMode("git")} />
          <Row icon={GitBranchIcon} onClick={() => setMode("git")} title="Open Git">
            <span className="truncate font-medium">{branch ?? "…"}</span>
            {status && (status.ahead > 0 || status.behind > 0) && (
              <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-1.5 text-2xs tabular-nums">
                {status.ahead > 0 && (
                  <span className="flex items-center">
                    <ArrowUpIcon className="size-3" />
                    {status.ahead}
                  </span>
                )}
                {status.behind > 0 && (
                  <span className="flex items-center">
                    <ArrowDownIcon className="size-3" />
                    {status.behind}
                  </span>
                )}
              </span>
            )}
          </Row>
          <GitOwnership project={project} session={session} />

        </div>
      )}

      {/* Context: how full the window is, the composer's ring as a bar. */}
      {context && (
        <div className="flex flex-col border-t px-1.5 py-1.5" data-testid="session-context">
          <ContextMeter
            variant="bar"
            tokens={context.tokens}
            limit={context.limit}
            threshold={context.threshold}
            forceRatio={context.forceRatio}
            live={context.live}
            unknown={context.unknown}
            cacheExpiresAt={context.cacheExpiresAt}
            onHandover={() => threadId && requestHandover(threadId)}
            handingOver={context.handingOver}
            disabled={context.disabled}
            disabledReason={context.disabledReason}
          />
          {/* The harness's own limit: a subscription's session window, or a key's credits. */}
          <HarnessLimit
            provider={context.provider}
            modelKeyId={context.modelKeyId}
            threadId={threadId}
            profileId={context.profileId}
          />
        </div>
      )}

      {/* The server this workspace runs on: CPU, memory and disk, as the icon rail's gauge reads them. */}
      <HostMeters />

      {/* The session's progress file, ticked steps of total: under the server's resources. */}
      {threadId && (
        <div className="flex flex-col border-t px-1.5 py-1.5 empty:hidden">
          <SessionProgressChip projectHash={project.hash} threadId={threadId} running={context?.running ?? false} />
        </div>
      )}

      {/* Docker containers this project's sessions and terminals started: below the limit, as it is spend of its own. */}
      <SessionContainers projectHash={project.hash} threadId={threadId ?? null} />

      {/* Agents: the subagents out now, those back a moment ago, and everyone before them, folded. */}
      {(active.length > 0 || done.length > 0) && (
        <div className="flex flex-col border-t px-1.5 py-1.5" data-testid="session-lineage">
          <p className="text-muted-foreground flex h-7 items-center px-1.5 text-xs">
            Agents
            {running > 0 && <span className="text-ucch-active">&nbsp;· {running} running</span>}
          </p>
          <div className="flex flex-col">
            {active.map((entry) => (
              <LineageRow
                key={lineageKey(entry)}
                entry={entry}
                href={hrefOf(entry)}
                fading={lingering(entry)}
                onReveal={() => reveal(subagentAnchor(entry.callId))}
              />
            ))}
          </div>
          {done.length > 0 && (
            <DoneLineage entries={done} hrefOf={hrefOf} onReveal={(entry) => reveal(subagentAnchor(entry.callId))} />
          )}
        </div>
      )}

      {/* Terminal: the shell commands the agent is running right now. */}
      {shells.length > 0 && (
        <div className="flex flex-col border-t px-1.5 py-1.5" data-testid="session-terminal">
          <p className="text-muted-foreground flex h-7 items-center px-1.5 text-2xs">
            Terminal
            <span className="text-ucch-active">&nbsp;· {shells.length} running</span>
          </p>
          <div className="flex flex-col">
            {shells.map((entry) => (
              <button
                key={entry.callId}
                type="button"
                onClick={() => reveal(toolAnchor(entry.callId))}
                title={entry.command}
                className="hover:bg-muted focus-visible:ring-ring flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left outline-none focus-visible:ring-2"
              >
                <SquareTerminalIcon className="text-ucch-active size-4 shrink-0" />
                <span className="truncate font-mono text-xs">{entry.command}</span>
                <span className="text-muted-foreground ml-auto flex shrink-0 items-center text-2xs tabular-nums">
                  {entry.status === "approval" ? (
                    <span className="text-ucch-active">needs approval</span>
                  ) : (
                    <Loader2Icon className="size-3 animate-spin" aria-label="running" />
                  )}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * The Design board, under the preview: only once there is something to
 * design -- Designer mode on for this session (`/design`), or a design
 * already in its tree. Otherwise the row would be a door to an empty room.
 */
function DesignRow({
  project,
  session,
  onOpen,
}: {
  project: Project & { sessionHash?: string | null }
  session?: ProjectSession | null
  onOpen: () => void
}) {
  const designOn = useDesignMode(session)
  // The tree the files panel shares. It follows file events only while the
  // Files view is open, so the card rereads it when a minute stale -- a
  // design made in a design turn shows anyway, Designer mode being on.
  const { queryKey, queryFn } = projectQueries.filesTree(targetOf(project))
  const { data } = useQuery({ queryKey, queryFn, staleTime: 60_000, meta: { persist: true } })
  const count = data ? designFiles(data.tree).length : 0
  if (!designOn && count === 0) return null
  return (
    <Row icon={PaletteIcon} onClick={onOpen} title="Open the Design board">
      <span>View design</span>
      <span className="text-muted-foreground ml-auto shrink-0 text-2xs tabular-nums" data-testid="design-count">
        {count > 0 ? `${count} ${count === 1 ? "design" : "designs"}` : "on"}
      </span>
    </Row>
  )
}

/** Whether Designer mode is on for the session, following changes from any window. */
function useDesignMode(session?: ProjectSession | null): boolean {
  const threadId = session?.id ?? null
  const [on, setOn] = React.useState(session?.design ?? false)
  React.useEffect(() => setOn(session?.design ?? false), [threadId, session?.design])
  const { client } = useRealtime()
  React.useEffect(() => {
    if (!client || !threadId) return
    return client.onEvent(({ event }) => {
      if (event.type === "thread.updated" && event.threadId === threadId && event.design !== undefined) setOn(event.design)
    })
  }, [client, threadId])
  return on
}

/**
 * The finished subagents, folded under one line until asked for: the list
 * a long session builds up would otherwise push everything else off the
 * card. Open, a search over what each was asked and ran as.
 */
/** Finished subagents per page of the Done list. */
const DONE_PAGE_SIZE = 5

function DoneLineage({
  entries,
  hrefOf,
  onReveal,
}: {
  entries: readonly LineageEntry[]
  hrefOf: (entry: LineageEntry) => string | null
  onReveal: (entry: LineageEntry) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  React.useEffect(() => {
    try {
      setOpen(localStorage.getItem(DONE_OPEN_KEY) === "1")
    } catch {}
  }, [])
  function toggle() {
    const next = !open
    setOpen(next)
    try {
      localStorage.setItem(DONE_OPEN_KEY, next ? "1" : "0")
    } catch {}
  }
  const failed = entries.filter(({ run }) => run.status === "failed").length
  const needle = query.trim().toLowerCase()
  const shown = needle
    ? entries.filter(({ run }) =>
        [run.description, run.agent, run.model, run.prompt, run.provider].some((field) =>
          field?.toLowerCase().includes(needle),
        ),
      )
    : entries
  // A page at a time: a long session's finished subagents would bury the card.
  const [page, setPage] = React.useState(0)
  const pages = Math.max(1, Math.ceil(shown.length / DONE_PAGE_SIZE))
  // A search, or entries ageing out, can leave the page past the end.
  const current = Math.min(page, pages - 1)
  const visible = shown.slice(current * DONE_PAGE_SIZE, (current + 1) * DONE_PAGE_SIZE)

  return (
    <div className="flex flex-col" data-testid="session-lineage-done">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        title={open ? "Hide previous agents" : "Show previous agents"}
        className="hover:bg-muted focus-visible:ring-ring flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left outline-none focus-visible:ring-2"
      >
        <BotIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="truncate">Previous agents</span>
        {failed > 0 && <span className="text-destructive ml-auto shrink-0 text-2xs tabular-nums">{failed} failed</span>}
        <span className={cn("text-muted-foreground shrink-0 text-2xs tabular-nums", failed === 0 && "ml-auto")}>{entries.length}</span>
        <ChevronRightIcon className={cn("text-muted-foreground size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
      </button>
      {open && (
        <>
          <label className="bg-muted/50 focus-within:ring-ring mx-1 mb-1 flex h-7 items-center gap-1.5 rounded-md border px-1.5 focus-within:ring-2">
            <SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
            <input
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(0)
              }}
              placeholder="Find a subagent"
              aria-label="Find a finished subagent"
              className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xs outline-none"
            />
          </label>
          <div className="flex flex-col">
            {shown.length === 0 ? (
              <p className="text-muted-foreground px-1.5 py-1.5 text-2xs">No match</p>
            ) : (
              visible.map((entry) => (
                <LineageRow
                  key={lineageKey(entry)}
                  entry={entry}
                  href={hrefOf(entry)}
                  onReveal={() => onReveal(entry)}
                />
              ))
            )}
          </div>
          {pages > 1 && (
            <nav
              aria-label="Finished subagents pages"
              className="text-muted-foreground mt-1 flex items-center gap-1 px-1.5 text-2xs"
              data-testid="session-lineage-pages"
            >
              <span className="tabular-nums">
                {current * DONE_PAGE_SIZE + 1}–{Math.min((current + 1) * DONE_PAGE_SIZE, shown.length)} of {shown.length}
              </span>
              <button
                type="button"
                onClick={() => setPage(current - 1)}
                disabled={current === 0}
                aria-label="Previous page"
                className="hover:text-foreground hover:bg-muted ml-auto grid size-6 place-items-center rounded-md disabled:pointer-events-none disabled:opacity-40"
              >
                <ChevronLeftIcon className="size-3.5" />
              </button>
              <span className="tabular-nums">
                {current + 1} / {pages}
              </span>
              <button
                type="button"
                onClick={() => setPage(current + 1)}
                disabled={current === pages - 1}
                aria-label="Next page"
                className="hover:text-foreground hover:bg-muted grid size-6 place-items-center rounded-md disabled:pointer-events-none disabled:opacity-40"
              >
                <ChevronRightIcon className="size-3.5" />
              </button>
            </nav>
          )}
        </>
      )}
    </div>
  )
}

/**
 * One subagent: its harness's mark, what it is on, how it is getting on.
 * The row opens its own page where it has one, and its card in the thread
 * otherwise; the crosshair always finds the card.
 */
function LineageRow({
  entry,
  href,
  fading = false,
  onReveal,
}: {
  entry: LineageEntry
  href: string | null
  /** Back a moment ago, and about to fold into Done. */
  fading?: boolean
  onReveal: () => void
}) {
  const { run } = entry
  const progress = run.status === "running" ? run.summary : null
  const className =
    "hover:bg-muted focus-visible:ring-ring flex min-h-8 w-full min-w-0 flex-col justify-center rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-2"
  const body = (
    <>
      <span className="flex w-full min-w-0 items-center gap-2">
        {/* Its harness's mark: its own, or the one it ran inside. */}
        <HarnessIcon
          harness={run.provider ?? entry.harness ?? "native"}
          size={16}
          pulse={run.status === "running"}
          className={run.status === "failed" ? "text-destructive" : undefined}
        />
        <span className="truncate">{run.description ?? run.agent}</span>
        {run.model && run.provider && (
          <span className="text-muted-foreground min-w-0 truncate font-mono text-2xs">{bareModelId(run.model)}</span>
        )}
        <span
          className={cn(
            "text-muted-foreground ml-auto shrink-0 text-2xs tabular-nums",
            // The crosshair takes this corner on hover.
            href && "group-focus-within/lineage:invisible group-hover/lineage:invisible",
          )}
        >
          {run.status === "running"
            ? run.toolCalls
              ? `${run.toolCalls} ${run.toolCalls === 1 ? "call" : "calls"}`
              : "running"
            : run.status === "failed"
              ? "failed"
              : run.status === "aborted"
                ? "stopped"
                : (formatDuration(run.durationMs) ?? "done")}
        </span>
      </span>
      {progress && <span className="text-muted-foreground w-full truncate pl-6 text-2xs">{progress}</span>}
    </>
  )
  return (
    <div
      className={cn("group/lineage relative", fading && "bg-muted/40 rounded transition-colors")}
      data-testid="lineage-row"
      data-status={run.status}
    >
      {href ? (
        <TransitionLink href={href} title={lineageTitle(run)} className={className}>
          {body}
        </TransitionLink>
      ) : (
        <button type="button" onClick={onReveal} title={lineageTitle(run)} className={className}>
          {body}
        </button>
      )}
      {href && (
        <button
          type="button"
          onClick={onReveal}
          title="Show in the thread"
          className="text-muted-foreground hover:text-foreground hover:bg-background absolute top-1.5 right-1 hidden size-5 place-items-center rounded group-focus-within/lineage:grid group-hover/lineage:grid"
        >
          <CrosshairIcon className="size-3" />
          <span className="sr-only">Show in the thread</span>
        </button>
      )}
    </div>
  )
}

/** The hover line for a subagent: what it ran as, and what it cost. */
function lineageTitle(run: LineageEntry["run"]): string {
  return [
    run.agent,
    run.model,
    run.toolCalls !== null ? `${run.toolCalls} ${run.toolCalls === 1 ? "call" : "calls"}` : null,
    formatDuration(run.durationMs),
    run.costUsd ? formatUsd(run.costUsd) : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

const STATUS_DOT: Record<SessionTone, string> = {
  active: "bg-ucch-active",
  waiting: "bg-warning",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  muted: "bg-muted-foreground",
}

/**
 * Where the session stands, said once at the top of the card: working,
 * waiting on its subagents or on the person, done, or done with something
 * left unanswered. "Done" only when nothing is still out.
 */
function SessionStatusRow() {
  const activity = useSessionActivity()
  if (!activity) return null
  const { label, detail, tone, live } = activity.status
  return (
    <div className="flex min-w-0 items-start gap-2 px-1.5 py-1.5" role="status" aria-live="polite" data-testid="session-status">
      <span className="grid h-5 w-4 shrink-0 place-items-center" aria-hidden>
        <span className={cn("size-2 rounded-full", STATUS_DOT[tone], live && "motion-safe:animate-pulse")} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span
          className={cn(
            "leading-5 font-medium",
            tone === "danger" && "text-destructive",
            (tone === "warning" || tone === "waiting") && "text-warning",
          )}
        >
          {label}
        </span>
        {detail && (
          <span className="text-muted-foreground line-clamp-2 text-xs" title={detail}>
            {detail}
          </span>
        )}
      </span>
    </div>
  )
}

function Row({
  icon: Icon,
  onClick,
  href,
  to,
  title,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>
  onClick?: () => void
  /** An address outside the app, opened in a new tab. */
  href?: string
  /** A page of the app. */
  to?: string
  title?: string
  children: React.ReactNode
}) {
  const className =
    "hover:bg-muted focus-visible:ring-ring flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left outline-none focus-visible:ring-2"
  const body = (
    <>
      <Icon className="text-muted-foreground size-4 shrink-0" />
      {children}
    </>
  )
  if (to)
    return (
      <TransitionLink href={to} title={title} className={className}>
        {body}
      </TransitionLink>
    )
  if (href)
    return (
      <a href={href} target="_blank" rel="noreferrer" title={title} className={className}>
        {body}
      </a>
    )
  return (
    <button type="button" onClick={onClick} title={title} className={className} disabled={!onClick}>
      {body}
    </button>
  )
}

/**
 * The working tree's status, read when the card mounts, every 20 seconds
 * while the tab is visible, and when the window regains focus -- enough to
 * follow an agent's edits without a socket of its own.
 */
function useGitStatus(project: { id: string; hash: string; sessionHash?: string | null }): GitStatus | null | "none" {
  // "none": the tree has no repository to read (or the server said no).
  const [status, setStatus] = React.useState<GitStatus | null | "none">(null)
  const [revision, refresh] = React.useReducer((value: number) => value + 1, 0)
  useProjectEvents(project.id, (event) => {
    if (event.type === "resource.changed" && event.resource === "git") refresh()
  })
  const target = targetOf(project)
  const key = typeof target === "string" ? target : `${target.hash}:${target.session ?? ""}`

  React.useEffect(() => {
    let cancelled = false
    setStatus(null)
    const load = () => {
      if (document.visibilityState !== "visible") return
      fetchGitStatus(target)
        .then((next) => !cancelled && setStatus(next))
        .catch(() => !cancelled && setStatus("none"))
    }
    load()
    const timer = window.setInterval(load, 20_000)
    window.addEventListener("focus", load)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener("focus", load)
    }
    // `target` is rebuilt every render; `key` is what it says.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revision])

  return status
}

/**
 * Whose repository this is and where the session's work goes:
 * `ucch/x → main` while it works, `merged into main @ abc1234` once
 * settled, and the files that conflicted when a settle failed.
 */
function GitOwnership({ project, session }: { project: Project; session?: ProjectSession | null }) {
  const base = session?.settleBaseBranch ?? project.defaultBranch ?? session?.baseBranch ?? null
  const repo = project.repoUrl ? repoLabel(project.repoUrl) : "local repository"
  return (
    <div className="text-muted-foreground -mt-0.5 flex min-w-0 flex-col gap-0.5 pb-1 pl-8 text-2xs">
      <span className="truncate" title={project.repoUrl ?? undefined}>
        {project.name} · {repo}
      </span>
      {session?.settleState === "settled" ? (
        <span className="truncate font-mono">
          merged into {base}
          {session.mergeCommitSha ? ` @ ${session.mergeCommitSha.slice(0, 7)}` : ""}
        </span>
      ) : session?.branch ? (
        <span className="truncate font-mono" title={`Settling merges ${session.branch} into ${base ?? "the base branch"}`}>
          {session.branch} → {base ?? "base"}
        </span>
      ) : base ? (
        <span className="truncate font-mono">on {base}</span>
      ) : null}
      {session?.settleState === "failed" && (
        <span className="text-destructive flex flex-col gap-0.5" role="status">
          <span>Settle failed{session.settleConflicts?.length ? " – conflicts" : ""}</span>
          {session.settleConflicts?.slice(0, 10).map((path) => (
            <span key={path} className="truncate font-mono">
              {path}
            </span>
          ))}
        </span>
      )}
    </div>
  )
}

/** `host/owner/name` from a repository URL, with no scheme, credentials or `.git`. */
function repoLabel(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.host}${parsed.pathname}`.replace(/\.git$/, "").replace(/\/$/, "")
  } catch {
    return url.replace(/^[^@]*@/, "").replace(":", "/").replace(/\.git$/, "")
  }
}

/**
 * "Changes vs origin/main +7,525 −77": lines added and removed since the
 * branch left its base, committed and not. Read with the status -- on the
 * same events and the same 20 s beat -- and opens Git.
 */
function ChangesRow({ project, onOpen }: { project: Project & { sessionHash?: string | null }; onOpen: () => void }) {
  const changes = useGitChanges(project)
  return (
    <Row
      icon={FileDiffIcon}
      onClick={onOpen}
      title={changes ? `${changes.files} ${changes.files === 1 ? "file" : "files"} changed since ${changes.base}` : "Changes since the base branch"}
    >
      <span className="shrink-0 font-medium">Changes</span>
      {changes && <span className="text-muted-foreground min-w-0 truncate text-xs">vs {changes.base}</span>}
      <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums" aria-live="polite">
        {!changes ? (
          <span className="text-muted-foreground">…</span>
        ) : (
          <>
            <span className="text-success">+{changes.added.toLocaleString()}</span>
            <span className="text-danger">−{changes.removed.toLocaleString()}</span>
          </>
        )}
      </span>
    </Row>
  )
}

function useGitChanges(project: { id: string; hash: string; sessionHash?: string | null }): GitChanges | null {
  const [changes, setChanges] = React.useState<GitChanges | null>(null)
  const [revision, refresh] = React.useReducer((value: number) => value + 1, 0)
  useProjectEvents(project.id, (event) => {
    if (event.type === "resource.changed" && event.resource === "git") refresh()
  })
  const target = targetOf(project)
  const key = typeof target === "string" ? target : `${target.hash}:${target.session ?? ""}`

  React.useEffect(() => {
    let cancelled = false
    const load = () => {
      if (document.visibilityState !== "visible") return
      fetchGitChanges(target)
        .then((next) => !cancelled && setChanges(next))
        .catch(() => {})
    }
    load()
    const timer = window.setInterval(load, 20_000)
    window.addEventListener("focus", load)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener("focus", load)
    }
    // `target` is rebuilt every render; `key` is what it says.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revision])

  return changes
}

/**
 * CPU, memory and disk of the server this workspace runs on: the icon
 * rail's reading (one query for both), as label, bar and figure rows.
 */
function HostMeters() {
  const workspaceId = useActiveWorkspace()?.id ?? ""
  const { data } = useQuery({
    queryKey: qk.hostLoad.workspace(workspaceId),
    queryFn: ({ signal }) => fetchHostLoad(workspaceId, signal),
    enabled: Boolean(workspaceId),
    refetchInterval: HOST_POLL_MS,
    staleTime: HOST_POLL_MS,
    retry: false,
  })
  if (!data || !data.server.online) return null
  const share = (a: { usedBytes: number; totalBytes: number } | null) => (a && a.totalBytes > 0 ? (a.usedBytes / a.totalBytes) * 100 : null)
  const amount = (a: { usedBytes: number; totalBytes: number } | null) => (a ? `${formatBytes(a.usedBytes)} / ${formatBytes(a.totalBytes)}` : "—")
  return (
    <div className="flex flex-col border-t px-1.5 py-1.5" data-testid="session-host" title={`Server: ${data.server.name}`}>
      <MeterRow label="CPU" percent={data.cpuPercent} limit={data.limits?.cpuPercent} value={data.cpuPercent === null ? "—" : `${Math.round(data.cpuPercent)}%`} />
      <MeterRow label="Memory" percent={share(data.memory)} limit={data.limits?.memoryPercent} value={amount(data.memory)} />
      <MeterRow label="Disk" percent={share(data.disk)} value={amount(data.disk)} />
    </div>
  )
}

/**
 * Label, a thin bar, the figure: orange from the limit an admin set, red
 * once all of it is in use (`meterTone`).
 */
function MeterRow({ label, percent, limit, value }: { label: string; percent: number | null; limit?: number | null; value: string }) {
  const clamped = percent === null ? 0 : Math.min(100, Math.max(0, percent))
  const tone = meterTone(percent === null ? null : Math.round(percent), limit)
  const fill = tone === "full" ? "bg-destructive" : tone === "limit" ? "bg-warning" : "bg-muted-foreground"
  return (
    <div className="flex h-7 min-w-0 items-center gap-3 px-1.5">
      <span className="text-muted-foreground w-16 shrink-0 text-xs">{label}</span>
      <span
        className="bg-muted relative block h-1 min-w-6 flex-1 overflow-hidden rounded-full"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clamped)}
      >
        <span className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-500", fill)} style={{ width: `${clamped}%` }} />
      </span>
      <span className="shrink-0 text-right font-mono text-xs tabular-nums">{value}</span>
    </div>
  )
}
