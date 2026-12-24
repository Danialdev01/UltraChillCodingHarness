"use client"

import * as React from "react"
import { SETTLED_SESSION_RETENTION_DAYS } from "@ucch/protocol/plain"
import { ArchiveIcon, ChevronRightIcon, CircleCheckIcon, SquarePenIcon } from "lucide-react"

import { DeleteProjectDialog, NewProjectDialog, NewSessionDialog } from "@/components/on-demand"
import { SessionCard } from "@/components/session-sidebar/session-card"
import { useSessionActions } from "@/components/session-sidebar/use-session-actions"
import { FilterPopover } from "@/components/session-sidebar/filter-popover"
import { PeerProjects, SideHeading } from "@/components/session-sidebar/peer-projects"
import { ProjectGroupHeader } from "@/components/session-sidebar/project-group"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useRealtime } from "@/lib/realtime"
import { useQueryClient } from "@tanstack/react-query"
import { prefetchSessions } from "@/lib/preload"
import { startSessionReplay } from "@/lib/session-replay"
import { isKeptSession, stageKey } from "@/lib/session-stage"
import { sessionModelLabel } from "@/lib/harnesses"
import {
  useCollapsedProjects,
  useLiveTurns,
  useSidebarMode,
  useWorkspaceSessions,
} from "@/lib/queries/workspace-sessions"
import { qk } from "@/lib/query-keys"
import {
  projectHref,
  projectPageHref,
} from "@/lib/sections"
import type { Project, Workspace } from "@/lib/session"
import {
  dayGroupLabel,
  filterReducer,
  filtersActive,
  groupByProject,
  NO_FILTERS,
  passesFilters,
  relativeTime,
  sortSessions,
  freshLive,
  statusOf,
  type SessionStatus,
  type SidebarMode,
  type SidebarSession,
} from "@/lib/session-sidebar"
import { useDesktopSide } from "@/lib/native-client"
import { useInvalidate } from "@/lib/use-invalidate"
import { useNewSession } from "@/lib/use-new-session"
import { useMinuteClock } from "@/lib/uptime"
import { cn } from "@/lib/utils"
import { TransitionLink, useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { useMe } from "@/lib/workspace-context"
import { useAccountAccess } from "@/lib/account-access"

/** Past this many cards the list lets the browser skip laying out what is off screen. */
const VIRTUALIZE_AFTER = 100

/**
 * The sidebar's list of coding sessions: every session in the workspace,
 * either newest first (Sessions) or under their projects (Projects).
 *
 * Session workspaces always show the sessions list; project workspaces
 * remember the chosen grouping per account. The cards come from
 * `GET /api/workspaces/:id/sessions`, refreshed by the cache bridge as
 * sessions come, go, are renamed or end a turn; what a turn is doing right
 * now comes straight off the socket (`useLiveTurns`).
 */
export function SessionSidebar({
  workspace,
  projects,
  activeProjectHash,
  onNavigate,
}: {
  workspace: Workspace
  /** The shell's project list, for the new-session dialog. */
  projects: readonly Project[]
  activeProjectHash?: string
  onNavigate?: () => void
}) {
  const sessionWorkspace = workspace.kind === "session"
  /** Inside UCCH Native, the Projects tab lists the cloud's and this computer's together. */
  const desktopSide = useDesktopSide()
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const invalidate = useInvalidate()
  const me = useMe()
  const now = useMinuteClock()

  const [savedMode, setMode] = useSidebarMode(sessionWorkspace ? "sessions" : "projects")
  const mode = sessionWorkspace ? "sessions" : savedMode
  const [filters, dispatchFilter] = React.useReducer(filterReducer, NO_FILTERS)
  const [collapsed, toggleCollapsed] = useCollapsedProjects(workspace.id)

  /** The Settled and Archived dropdowns at the foot, each opening its list under its row. */
  const [settledOpen, setSettledOpen] = React.useState(false)
  const [archivedOpen, setArchivedOpen] = React.useState(false)
  React.useEffect(() => {
    setSettledOpen(false)
    setArchivedOpen(false)
  }, [workspace.id])

  const { data, dataUpdatedAt, isPending } = useWorkspaceSessions(workspace.id, true)
  const { client } = useRealtime()
  const queryClient = useQueryClient()
  const live = useLiveTurns()

  const permissions = workspace.permissions
  // Chat access (Settings → Admin → Users) covers starting sessions as well as writing in them.
  const chat = useAccountAccess().chat
  const canStart = chat && permissions.includes("session.create") && (!sessionWorkspace || permissions.includes("project.create"))
  const canCreateProject = permissions.includes("project.create")
  const newQuickSession = useNewSession(workspace.id)

  const [newSessionFor, setNewSessionFor] = React.useState<Project | null>(null)
  const [creatingProject, setCreatingProject] = React.useState(false)
  const [deleteTarget, setDeleteTarget] = React.useState<Project | null>(null)
  const { actionsFor, dialogs, isActive } = useSessionActions({ workspace, projects, activeProjectHash })

  const listRef = React.useRef<HTMLDivElement>(null)

  // -- What each card shows -----------------------------------------------------

  /** A session's status: what the socket said since the list was read, else the row. */
  const statusFor = React.useCallback(
    (session: SidebarSession): SessionStatus => {
      return statusOf(session, freshLive(live.get(session.id), dataUpdatedAt))
    },
    [live, dataUpdatedAt],
  )

  const matching = React.useMemo(() => {
    const sessions = data?.sessions ?? []
    return sessions.filter(
      (s) =>
        passesFilters(s, { ...filters, showArchived: true }, { userId: me?.userId ?? null, status: statusFor(s) }),
    )
  }, [data, filters, me?.userId, statusFor])

  // A session with a turn going is always in the main list, even one that was
  // settled or archived before it was picked up again: it never drops out of
  // sight while it works. The rest go to the Settled and Archived dropdowns.
  const working = (s: SidebarSession) => {
    const status = statusFor({ ...s, archivedAt: null })
    return status === "queued" || status === "running" || status === "waiting_input"
  }
  const visible = matching.filter((s) => working(s) || (!s.archivedAt && s.settleState !== "settled"))
  const settled = sortSessions(matching.filter((s) => !working(s) && !s.archivedAt && s.settleState === "settled"))
  const archived = sortSessions(matching.filter((s) => !working(s) && Boolean(s.archivedAt)))
  const navigable = [...visible, ...(settledOpen ? settled : []), ...(archivedOpen ? archived : [])]

  const narrowed = filtersActive(filters)

  const hrefOf = React.useCallback(
    (s: SidebarSession) =>
      sessionWorkspace ? projectHref(ws, "session", s.project.hash) : projectHref(ws, "project", s.project.hash, s.hash),
    [sessionWorkspace, ws],
  )
  const projectOf = (projectId: string) => projects.find((p) => p.id === projectId) ?? null

  // -- New session ------------------------------------------------------------

  const startNew = React.useCallback(
    (project?: Project | null) => {
      if (!canStart) return
      if (sessionWorkspace) {
        newQuickSession.start()
        return
      }
      const target = project ?? projects.find((p) => p.hash === activeProjectHash) ?? projects[0] ?? null
      if (target) setNewSessionFor(target)
      else if (canCreateProject) setCreatingProject(true)
    },
    [canStart, sessionWorkspace, newQuickSession, projects, activeProjectHash, canCreateProject],
  )

  // ⇧⌘O starts a session (a session workspace's is handled by the quick
  // menu, which owned the shortcut first). ⌥K is the command palette's.
  React.useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "o") {
        if (sessionWorkspace) return
        event.preventDefault()
        startNew()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [sessionWorkspace, startNew])

  // -- Keyboard: ↑/↓ between cards, Enter follows the focused one ---------------

  const [focusedId, setFocusedId] = React.useState<string | null>(null)
  function onListKeyDown(event: React.KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const links = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-session-link]") ?? [])]
    if (links.length === 0) return
    event.preventDefault()
    const at = links.indexOf(document.activeElement as HTMLElement)
    const next = at === -1 ? 0 : Math.min(links.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))
    links[next]!.focus()
  }

  // -- Rendering ----------------------------------------------------------------

  const total = visible.length
  const lazy = navigable.length > VIRTUALIZE_AFTER
  const tabStop = navigable.find((s) => s.id === focusedId)?.id ?? navigable.find(isActive)?.id ?? navigable[0]?.id

  function card(session: SidebarSession, hideProject: boolean) {
    const status = statusFor(session)
    return (
      <li
        key={session.id}
        // Off-screen cards are skipped by layout and paint once the list is long.
        className={cn(lazy && "[content-visibility:auto] [contain-intrinsic-size:auto_4rem]")}
      >
        <SessionCard
          session={session}
          status={status}
          href={hrefOf(session)}
          isActive={isActive(session)}
          hideProject={hideProject}
          time={relativeTime(session.lastActivityAt, now)}
          modelLabel={sessionModelLabel(session.provider, session.model)}
          hostName={data?.workspaceName ?? workspace.name}
          actions={actionsFor(session, status)}
          onNavigate={(event) => {
            onNavigate?.()
            if (
              client && !sessionWorkspace && !isActive(session) &&
              // A session still mounted has its conversation already.
              !isKeptSession(stageKey(session.project.hash, session.hash)) &&
              event.button === 0 && !event.defaultPrevented &&
              !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
            ) startSessionReplay(client, session.id)
          }}
          onIntent={sessionWorkspace ? undefined : () => prefetchSessions(queryClient, session.project.hash)}
          rovingTabIndex={session.id === tabStop ? 0 : -1}
          onFocusCard={() => setFocusedId(session.id)}
        />
      </li>
    )
  }

  /** Sessions under day headings, newest first: Today, Yesterday, Monday, 12 Nov. */
  function byDay(sessions: readonly SidebarSession[]) {
    const today = now === null ? null : new Date(now)
    const groups: { label: string; sessions: SidebarSession[] }[] = []
    for (const s of sortSessions(sessions)) {
      const label = today ? dayGroupLabel(s, today) : ""
      const last = groups.at(-1)
      if (last && last.label === label) last.sessions.push(s)
      else groups.push({ label, sessions: [s] })
    }
    return groups.map((group, i) => (
      <section key={group.label || "all"} aria-label={group.label || undefined} className={cn(i > 0 && "mt-3")}>
        {group.label && <h3 className="text-text-subtle px-1.5 pb-1 text-2xs">{group.label}</h3>}
        <ul className="flex flex-col gap-1">{group.sessions.map((s) => card(s, false))}</ul>
      </section>
    ))
  }

  let body: React.ReactNode
  if (isPending) {
    body = <ListRowsSkeleton rows={6} />
  } else if (mode === "sessions") {
    if (total === 0) {
      body = (
        <EmptyState
          narrowed={narrowed}
          canStart={canStart}
          onStart={() => startNew()}
          onClear={() => {
            dispatchFilter({ type: "clear" })
          }}
        />
      )
    } else {
      body = byDay(visible)
    }
  } else {
    // Projects: every project, the empty ones too, unless a filter narrows
    // the list -- then only the groups with a match.
    const groups = groupByProject(visible, narrowed ? [] : (data?.projects ?? [])).filter(
      (g) => filters.projects.length === 0 || filters.projects.includes(g.project.id),
    )
    if (groups.length === 0) {
      body = (
        <EmptyState
          narrowed={narrowed}
          canStart={canStart}
          onStart={() => startNew()}
          onClear={() => {
            dispatchFilter({ type: "clear" })
          }}
        />
      )
    } else {
      body = groups.map((group) => {
        // A filter opens every group it found something in.
        const open = narrowed || !collapsed.has(group.project.id)
        const project = projectOf(group.project.id)
        return (
          <section key={group.project.id} aria-label={group.project.name} className="flex flex-col">
            <ProjectGroupHeader
              project={group.project}
              count={group.sessions.length}
              open={open}
              onToggle={() => toggleCollapsed(group.project.id)}
              onNewSession={canStart && project ? () => startNew(project) : undefined}
              onManage={!sessionWorkspace ? () => { router.push(projectPageHref(ws, group.project.hash, "manage")); onNavigate?.() } : undefined}
              onDelete={!sessionWorkspace && permissions.includes("workspace.manage") && project ? () => setDeleteTarget(project) : undefined}
              href={sessionWorkspace ? projectHref(ws, "session", group.project.hash) : projectHref(ws, "project", group.project.hash)}
              isActive={group.project.hash === activeProjectHash}
              onNavigate={onNavigate}
            />
            {open &&
              (group.sessions.length === 0 ? (
                <p className="text-muted-foreground py-1 pr-2 pl-8 text-xs">No active sessions</p>
              ) : (
                <ul className="flex flex-col gap-1 pl-3">{group.sessions.map((s) => card(s, true))}</ul>
              ))}
          </section>
        )
      })
    }
  }

  const tabs: { value: SidebarMode; label: string; count: number }[] = sessionWorkspace
    ? [{ value: "sessions", label: "Sessions", count: visible.length }]
    : [
        { value: "sessions", label: "Sessions", count: visible.length },
        { value: "projects", label: "Projects", count: data?.projects.length ?? projects.length },
      ]

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="border-sidebar-border flex shrink-0 items-center gap-4 border-b px-3">
        <div role="tablist" aria-label="List sessions by" className="flex min-w-0 items-center gap-4">
          {tabs.map((tab) => {
            const selected = mode === tab.value
            return (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  if (!sessionWorkspace) setMode(tab.value)
                }}
                className={cn(
                  "focus-visible:ring-focus-ring -mb-px flex shrink-0 items-baseline border-b-2 py-2 text-[13px] transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset",
                  selected
                    ? "border-sidebar-foreground text-sidebar-foreground light:font-semibold"
                    : "text-muted-foreground hover:text-sidebar-foreground border-transparent",
                )}
              >
                {tab.label}
                <span className="text-text-subtle ml-0.5 pl-0.5 text-2xs tabular-nums">{tab.count}</span>
              </button>
            )
          })}
        </div>
        <span className="flex-1" />
        <FilterPopover
          filters={filters}
          dispatch={dispatchFilter}
          projects={data?.projects ?? []}
          sessionWorkspace={sessionWorkspace}
        />
      </div>

      <div
        ref={listRef}
        role="navigation"
        aria-label="Sessions"
        onKeyDown={onListKeyDown}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2.5 [scrollbar-width:thin]">
          {desktopSide && (mode === "projects" || sessionWorkspace) ? (
            <div className="flex flex-col gap-4">
              {desktopSide === "local" && <PeerProjects side="cloud" />}
              <section className="flex flex-col">
                <SideHeading side={desktopSide} />
                {body}
              </section>
              {desktopSide === "cloud" && <PeerProjects side="local" />}
            </div>
          ) : (
            <div className="flex flex-col">{body}</div>
          )}
        </div>
        {!isPending && (
          // Dropdowns stacked at the foot. An open one lists its sessions
          // under its row, capped so the main list above keeps its room.
          <div className="border-sidebar-border flex shrink-0 flex-col gap-0.5 border-t px-2 pt-1.5 pb-2">
            {[
              {
                label: "Settled",
                sessions: settled,
                open: settledOpen,
                setOpen: setSettledOpen,
                icon: CircleCheckIcon,
                // The server deletes a project workspace's settled sessions after this (`sweepSettledSessions`).
                note: sessionWorkspace
                  ? null
                  : `Deleted ${SETTLED_SESSION_RETENTION_DAYS} days after settling, with their screenshots and attachments. Pinned ones are kept.`,
              },
              { label: "Archived", sessions: archived, open: archivedOpen, setOpen: setArchivedOpen, icon: ArchiveIcon, note: null },
            ].map(({ label, sessions, open, setOpen, icon: Icon, note }) => (
              <Collapsible key={label} open={open} onOpenChange={setOpen}>
                <CollapsibleTrigger className="text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-hover aria-expanded:text-sidebar-foreground focus-visible:ring-focus-ring flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs transition-colors duration-150 outline-none focus-visible:ring-2">
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("size-3.5 shrink-0 transition-transform duration-150", open && "rotate-90")}
                  />
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="text-text-subtle tabular-nums">{sessions.length}</span>
                </CollapsibleTrigger>
                <CollapsibleContent className="max-h-[25vh] overflow-y-auto [scrollbar-width:thin]">
                  {open && note && <p className="text-text-subtle px-2 pt-1 text-2xs leading-snug">{note}</p>}
                  {open &&
                    (sessions.length > 0 ? (
                      <ul className="mt-1 mb-1 flex flex-col gap-1">{sessions.map((s) => card(s, false))}</ul>
                    ) : (
                      <p className="text-muted-foreground px-2 py-2 text-xs">No {label.toLowerCase()} sessions.</p>
                    ))}
                </CollapsibleContent>
              </Collapsible>
            ))}
          </div>
        )}
      </div>

      {newSessionFor && (
        <NewSessionDialog
          project={newSessionFor}
          projects={projects}
          open
          onOpenChange={(open) => !open && setNewSessionFor(null)}
        />
      )}
      {deleteTarget && (
        <DeleteProjectDialog
          project={deleteTarget}
          open
          onOpenChange={(open) => !open && setDeleteTarget(null)}
          onDeleted={(deleted) => {
            setDeleteTarget(null)
            invalidate(qk.projects.all, qk.sessions.all, qk.bootstrap())
            if (deleted.hash === activeProjectHash) router.push(`/${ws}`)
          }}
        />
      )}
      {creatingProject && (
        <NewProjectDialog open workspaceId={workspace.id} onOpenChange={(open) => !open && setCreatingProject(false)} />
      )}
      {dialogs}
    </div>
  )
}

function EmptyState({
  narrowed,
  canStart,
  onStart,
  onClear,
}: {
  narrowed: boolean
  canStart: boolean
  onStart: () => void
  onClear: () => void
}) {
  return (
    <div className="flex flex-col items-center gap-1 px-2 py-10 text-center">
      <p className="text-muted-foreground text-[13px]">{narrowed ? "No sessions match" : "Start your first session"}</p>
      <p className="text-text-subtle mb-2 text-xs">
        {narrowed ? "Try a different filter." : "Pick a project and give the agent a task."}
      </p>
      {narrowed ? (
        <Button size="sm" variant="outline" onClick={onClear}>
          Clear filters
        </Button>
      ) : (
        canStart && (
          <Button size="sm" variant="outline" onClick={onStart}>
            <SquarePenIcon />
            New session
          </Button>
        )
      )}
    </div>
  )
}

export function IconAction({
  label,
  onClick,
  disabled,
  children,
  className,
}: {
  label: string
  onClick?: () => void
  disabled?: boolean
  children: React.ReactNode
  className?: string
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClick}
            disabled={disabled}
            aria-label={label}
            className={className}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}
