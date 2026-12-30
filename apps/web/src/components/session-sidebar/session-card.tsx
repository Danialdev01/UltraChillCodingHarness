"use client"

import * as React from "react"
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip"
import {
  CheckIcon,
  ClockIcon,
  CloudIcon,
  CoinsIcon,
  FolderIcon,
  GitBranchIcon,
  LaptopIcon,
  MonitorCloudIcon,
  HourglassIcon,
  MoreHorizontalIcon,
  PauseIcon,
  PinIcon,
} from "lucide-react"

import { HarnessIcon } from "@/components/harness-icon"
import { ServerBadge } from "@/components/server-badge"
import { ProjectStackIcon } from "@/components/project-stack-icon"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Skeleton } from "@/components/ui/skeleton"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSessionTokens } from "@/lib/queries/workspace-sessions"
import { activeFor, branchLine, describePause, deviceChip, highlightRanges, type SessionStatus, type SidebarSession } from "@/lib/session-sidebar"
import { compactNumber } from "@/lib/stats-format"
import { cn } from "@/lib/utils"
import { saveData } from "@/components/prefetch"
import { TransitionLink } from "@/lib/view-transitions"

/** The device chip's mark: Cloud, Hybrid (cloud plus devices), or a Native project's device. */
const DEVICE_ICONS = { cloud: CloudIcon, hybrid: MonitorCloudIcon, native: LaptopIcon } as const

export type SessionAction = {
  label: string
  icon?: React.ComponentType<{ className?: string }>
  onSelect: () => void
  disabled?: boolean
  destructive?: boolean
}

/** How long the pointer rests on a card before its details open beside it. */
export const HOVER_DELAY_MS = 300

/**
 * One session in the sidebar.
 *
 * Three lines: its project (left out inside a project's group, where it
 * would repeat the header) with the status at the right, the title as the
 * one bright line, then where it runs (Cloud, Hybrid or the device's name)
 * and the harness's mark. The open session's card is raised: a
 * tint and an edge. The others only tint on hover.
 *
 * Its details -- project, branch, how long it has been active, tokens spent,
 * model -- open beside it
 * after a short rest, or at once on keyboard focus (`role="tooltip"`). Its
 * actions are behind ⋯ and on right-click, the same list in both.
 */
export function SessionCard({
  session,
  status,
  href,
  isActive,
  hideProject = false,
  query = "",
  time,
  modelLabel,
  workspaceId,
  now,
  actions,
  onNavigate,
  onIntent,
  rovingTabIndex,
  onFocusCard,
}: {
  session: SidebarSession
  status: SessionStatus
  href: string
  isActive?: boolean
  hideProject?: boolean
  /** The search, for highlighting what it matched. */
  query?: string
  /** "6h": since its last activity. */
  time: string
  modelLabel: string
  workspaceId: string
  /** The sidebar's clock; null until mounted. */
  now: number | null
  actions: readonly (SessionAction | "separator")[]
  onNavigate?: React.MouseEventHandler<HTMLAnchorElement>
  /** The pointer or focus has rested here: a click likely follows. */
  onIntent?: () => void
  /** 0 for the one card in the list that takes the Tab stop, -1 for the rest. */
  rovingTabIndex?: number
  onFocusCard?: () => void
}) {
  const tooltipId = React.useId()
  const [menuOpen, setMenuOpen] = React.useState(false)
  // A quick sweep across the list should only fetch the usual route shells.
  const [intent, setIntent] = React.useState(false)
  const [warmHref, setWarmHref] = React.useState<string | null>(null)
  React.useEffect(() => {
    if (!intent || isActive || warmHref === href || saveData()) return
    const timer = setTimeout(() => {
      setWarmHref(href)
      onIntent?.()
    }, 100)
    return () => clearTimeout(timer)
    // `onIntent` is new on every render of the list, and only reads a cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent, isActive, href, warmHref])
  const branch = branchLine(session).text
  const device = deviceChip(session.project)
  const DeviceIcon = DEVICE_ICONS[device.kind]
  const running = status === "running"
  // The ⋯ button takes the status's corner on hover; a touch screen, which
  // has no hover, keeps room for it instead.
  const hasActions = actions.length > 0

  return (
    <ContextMenu>
      <ContextMenuTrigger
        className="group/session relative"
        data-active={isActive || undefined}
        data-session-card={session.id}
      >
        <TooltipPrimitive.Root disabled={menuOpen}>
          <TooltipPrimitive.Trigger
            delay={HOVER_DELAY_MS}
            closeDelay={0}
            render={
              <TransitionLink
                href={href}
                onClick={onNavigate}
                prefetch={intent && warmHref === href && !isActive ? true : undefined}
                onMouseEnter={() => setIntent(true)}
                onMouseLeave={() => setIntent(false)}
                onFocus={() => {
                  setIntent(true)
                  onFocusCard?.()
                }}
                onBlur={() => setIntent(false)}
                tabIndex={rovingTabIndex}
                aria-current={isActive ? "page" : undefined}
                aria-describedby={tooltipId}
                data-session-link=""
              />
            }
            className={cn(
              "focus-visible:ring-focus-ring flex min-w-0 flex-col rounded-[10px] border px-2.5 py-2 text-left transition-colors duration-150 outline-none focus-visible:ring-2",
              isActive
                ? "bg-sidebar-accent border-border text-sidebar-accent-foreground"
                : "hover:bg-sidebar-hover text-sidebar-foreground border-transparent",
            )}
          >
            {!hideProject && (
              <span
                className={cn(
                  "text-muted-foreground flex min-w-0 items-center gap-1.5 text-2xs",
                  hasActions && "[@media(hover:none)]:pr-6",
                )}
              >
                <span className="grid size-3.5 shrink-0 place-items-center [&_svg]:size-3.5" aria-hidden>
                  <ProjectStackIcon stack={session.project.stack} />
                </span>
                <span className="min-w-0 flex-1 truncate">
                  <Highlighted text={session.project.name} query={query} />
                </span>
                <StatusColumn status={status} time={time} hideOnHover={hasActions} />
              </span>
            )}
            <span
              className={cn(
                "mt-0.5 mb-1.5 flex min-w-0 items-center gap-1.5",
                hideProject && hasActions && "[@media(hover:none)]:pr-6",
              )}
            >
              {session.pinned && <PinIcon className="text-muted-foreground size-3 shrink-0" aria-label="Pinned" />}
              <span className={cn("min-w-0 flex-1 truncate text-sm leading-snug", isActive ? "font-medium" : "font-normal")}>
                <Highlighted text={session.title} query={query} />
              </span>
              {hideProject && <StatusColumn status={status} time={time} hideOnHover={hasActions} />}
            </span>
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className="text-muted-foreground inline-flex min-w-0 items-center gap-1 text-2xs"
                title={device.kind === "cloud" ? "Runs in the cloud" : device.kind === "hybrid" ? "Runs in the cloud, synced to your devices" : `Runs on ${device.label}`}
              >
                <DeviceIcon className="size-3 shrink-0" aria-hidden />
                <span className="min-w-0 truncate">{device.label}</span>
              </span>
              <ServerBadge projectId={session.project.id} threadId={session.id} />
              <span className="min-w-0 flex-1" />
              <span className="text-muted-foreground shrink-0">
                <HarnessIcon harness={session.provider} size={14} pulse={running} />
              </span>
            </span>
          </TooltipPrimitive.Trigger>
          <TooltipPrimitive.Portal>
            <TooltipPrimitive.Positioner side="right" align="start" sideOffset={8} className="isolate z-50">
              <TooltipPrimitive.Popup
                id={tooltipId}
                role="tooltip"
                className="bg-popover text-popover-foreground ring-foreground/10 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 z-50 flex w-64 flex-col gap-1.5 rounded-lg p-3 text-xs shadow-md ring-1"
              >
                <SessionDetails session={session} status={status} branch={branch} modelLabel={modelLabel} workspaceId={workspaceId} now={now} />
              </TooltipPrimitive.Popup>
            </TooltipPrimitive.Positioner>
          </TooltipPrimitive.Portal>
        </TooltipPrimitive.Root>

        {actions.length > 0 && (
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger
              className={cn(
                "text-muted-foreground hover:text-foreground hover:bg-background/70 focus-visible:ring-focus-ring absolute top-1 right-1.5 grid size-6 place-items-center rounded-md transition-opacity outline-none focus-visible:ring-2",
                // Revealed on hover where there is hover; always there where
                // there is none (touch, and pointer-less devices), which is
                // exactly when the status keeps room for it. Keyed to the same
                // media query as that padding, so the two can never overlap.
                "opacity-0 group-hover/session:opacity-100 [@media(hover:hover)]:group-focus-within/session:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100",
              )}
              tabIndex={-1}
            >
              <MoreHorizontalIcon className="size-4" />
              <span className="sr-only">Actions for {session.title}</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <ActionItems actions={actions} />
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </ContextMenuTrigger>
      {actions.length > 0 && (
        <ContextMenuContent>
          <ActionItems actions={actions} />
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

function ActionItems({ actions }: { actions: readonly (SessionAction | "separator")[] }) {
  return actions.map((action, i) =>
    action === "separator" ? (
      <DropdownMenuSeparator key={`sep-${i}`} />
    ) : (
      <DropdownMenuItem
        key={action.label}
        disabled={action.disabled}
        variant={action.destructive ? "destructive" : "default"}
        onClick={action.onSelect}
      >
        {action.icon && <action.icon />}
        {action.label}
      </DropdownMenuItem>
    ),
  )
}

/**
 * The card's right-hand status. A live state is spelled out (running,
 * enquiry -- it waits for a person's answer -- failed); a session at rest shows how long ago it last did
 * anything, with a tick when its last turn finished. On hover the ⋯ button
 * takes this corner, so the status steps aside rather than sitting under it.
 */
function StatusColumn({ status, time, hideOnHover }: { status: SessionStatus; time: string; hideOnHover: boolean }) {
  const live = status === "queued" || status === "running" || status === "paused" || status === "waiting_input" || status === "error"
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 text-2xs tabular-nums",
        hideOnHover &&
          "group-hover/session:invisible [@media(hover:hover)]:group-focus-within/session:invisible [@media(hover:hover)]:group-has-[[aria-expanded=true]]/session:invisible",
      )}
    >
      {live ? (
        <StatusBadge status={status} />
      ) : (
        <span className="text-text-subtle flex items-center gap-1" aria-hidden={status === "settled" ? undefined : true}>
          {status === "settled" && <CheckIcon className="text-success size-3" aria-label="Done" />}
          {status === "archived" ? "Archived" : time}
        </span>
      )}
      {live && <span className="sr-only">{STATUS_TEXT[status]}</span>}
    </span>
  )
}

const STATUS_TEXT: Record<SessionStatus, string> = {
  idle: "",
  queued: "Queued",
  running: "Running",
  paused: "Paused",
  waiting_input: "Enquiry",
  settled: "Settled",
  error: "Failed",
  archived: "Archived",
}

export function StatusBadge({ status }: { status: SessionStatus }) {
  if (status === "idle" || status === "archived") return null
  if (status === "settled") {
    return (
      <span className="text-success flex items-center gap-0.5" aria-hidden>
        <CheckIcon className="size-3" />
        Settled
      </span>
    )
  }
  return (
    <span
      className={cn(
        "flex items-center gap-1",
        status === "running" && "text-success",
        (status === "queued" || status === "paused" || status === "waiting_input") && "text-warning",
        status === "error" && "text-destructive",
      )}
      aria-hidden
    >
      {status === "paused" ? (
        <PauseIcon className="size-3" />
      ) : status === "queued" ? (
        <HourglassIcon className="size-3" />
      ) : (
        <StatusDot status={status} />
      )}
      {STATUS_TEXT[status]}
    </span>
  )
}

function StatusDot({ status }: { status: SessionStatus }) {
  return (
    <span
      className={cn(
        "ucch-status-dot size-1.5!",
        status === "running" && "bg-success motion-safe:animate-pulse",
        status === "waiting_input" && "bg-warning",
        status === "error" && "bg-danger",
      )}
      aria-hidden
    />
  )
}

/** The hover card: title, then a row per fact, the model with its harness's mark. */
export function SessionDetails({
  session,
  branch,
  modelLabel,
  workspaceId,
  now,
  status,
}: {
  session: SidebarSession
  status: SessionStatus
  branch: string
  modelLabel: string
  workspaceId: string
  now: number | null
}) {
  const agentsOut = session.activeAgents ?? 0
  const active = activeFor(session, status, now)
  const { data: tokens, isError } = useSessionTokens(workspaceId, session.id)
  const row = "text-muted-foreground flex min-w-0 items-center gap-2"
  return (
    <>
      <span className="text-sm font-semibold leading-snug break-words">{session.title}</span>
      <span className={row}>
        <span className="grid size-3.5 shrink-0 place-items-center [&_svg]:size-3.5" aria-hidden>
          {session.project.stack ? <ProjectStackIcon stack={session.project.stack} /> : <FolderIcon />}
        </span>
        <span className="truncate">
          {session.project.name} · {session.project.repo ?? "local repository"}
        </span>
      </span>
      {branch && (
        <span className={row}>
          <GitBranchIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate font-mono">{branch}</span>
        </span>
      )}
      {active && (
        <span className={row}>
          <ClockIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">Active for {active}</span>
        </span>
      )}
      <span className={row}>
        <CoinsIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="flex min-w-0 items-center gap-1 tabular-nums">
          Tokens spent
          {tokens !== undefined ? (
            <span>{compactNumber(tokens)}</span>
          ) : isError ? (
            <span>unavailable</span>
          ) : (
            <Skeleton className="h-3 w-10" />
          )}
        </span>
      </span>
      {status === "paused" && <span className="text-warning">{describePause(session.pausedFor, session.status === "paused")}</span>}
      {agentsOut > 0 && (
        <span className="text-success">
          {agentsOut} {agentsOut === 1 ? "subagent" : "subagents"} still working
        </span>
      )}
      {session.settleState === "failed" && (
        <span className="text-destructive flex flex-col gap-0.5">
          <span>Settle failed{session.settleConflicts?.length ? " – conflicts" : ""}: {session.settleError}</span>
          {session.settleConflicts?.slice(0, 8).map((path) => (
            <span key={path} className="truncate font-mono text-2xs">
              {path}
            </span>
          ))}
          {(session.settleConflicts?.length ?? 0) > 8 && (
            <span className="text-2xs">and {(session.settleConflicts?.length ?? 0) - 8} more</span>
          )}
        </span>
      )}
      {session.settleState === "settled" && session.settleError && (
        <span className="text-muted-foreground">{session.settleError}</span>
      )}
      <span className={row}>
        <HarnessIcon harness={session.provider} size={14} />
        <span className="truncate">{modelLabel}</span>
      </span>
    </>
  )
}

/** `text` with the spans the search matched marked. */
export function Highlighted({ text, query }: { text: string; query: string }) {
  const ranges = highlightRanges(text, query)
  if (ranges.length === 0) return <>{text}</>
  const parts: React.ReactNode[] = []
  let at = 0
  for (const [start, end] of ranges) {
    if (start > at) parts.push(text.slice(at, start))
    parts.push(
      <mark key={start} className="bg-warning-soft text-foreground rounded-xs">
        {text.slice(start, end)}
      </mark>,
    )
    at = end
  }
  if (at < text.length) parts.push(text.slice(at))
  return <>{parts}</>
}
