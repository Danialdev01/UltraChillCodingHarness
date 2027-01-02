"use client"

import { CheckIcon, ChevronRightIcon, CrownIcon, Loader2Icon } from "lucide-react"
import type { OrchestratorRow } from "@ucch/protocol/plain"

import { HarnessIcon } from "@/components/harness-icon"
import { InlineError } from "@/components/layout/inline-error"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { useCollapsedProjects } from "@/lib/queries/workspace-sessions"
import { projectHref, projectSessionHashFromPath, sectionById, sectionHref } from "@/lib/sections"
import { relativeTime } from "@/lib/session-sidebar"
import { useOpenOrchestrator } from "@/lib/use-orchestrator"
import { cn } from "@/lib/utils"
import { TransitionLink, useShellPathname } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

const ROW = "focus-visible:ring-focus-ring flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
const ACTIVE = "bg-sidebar-accent text-sidebar-accent-foreground"
const BUSY = ["queued", "running", "paused", "cancelling"]

/**
 * The sidebar's Orchestrator tab: every project's Orchestrator, and under it
 * the sessions it started. Those are ordinary sessions, kept off the Sessions
 * tab, which is the person's own.
 */
export function OrchestratorList({
  workspaceId,
  rows,
  failed,
  now,
  canOpen,
  onNavigate,
}: {
  workspaceId: string
  rows: readonly OrchestratorRow[] | undefined
  failed: boolean
  now: number | null
  /** Starting one is starting a session: not for an account without chat. */
  canOpen: boolean
  onNavigate?: () => void
}) {
  const ws = useWorkspaceHash()
  const at = projectSessionHashFromPath(useShellPathname())
  const [folded, toggle] = useCollapsedProjects(workspaceId)
  const { open, opening } = useOpenOrchestrator()

  if (!rows) return failed ? <InlineError title="The Orchestrators could not be loaded" /> : <ListRowsSkeleton rows={6} />
  if (rows.length === 0) {
    return (
      <p className="text-muted-foreground px-2 py-10 text-center text-[13px] text-pretty">
        Each project has an Orchestrator. Create one on the{" "}
        <TransitionLink href={sectionHref(sectionById("projects"), ws)} className="text-sidebar-foreground underline underline-offset-2">
          Projects page
        </TransitionLink>
        .
      </p>
    )
  }

  return (
    <ul className="flex flex-col gap-1">
      {rows.map(({ project, orchestrator, waiting, staff }) => {
        const shown = staff.length > 0 && !folded.has(project.id)
        const label = (
          <>
            <CrownIcon className={cn("size-3.5 shrink-0", orchestrator ? "text-warning" : "text-text-subtle")} aria-hidden />
            <span className="min-w-0 flex-1">
              <span className={cn("block truncate text-[13px]", project.unavailable && "text-muted-foreground")}>{project.name}</span>
              {project.unavailable && <span className="text-text-subtle block text-2xs">{project.unavailable}</span>}
            </span>
            {opening === project.hash && <Loader2Icon className="text-muted-foreground size-3.5 shrink-0 animate-spin" />}
            {orchestrator?.working && <Working />}
            {waiting > 0 && (
              <span className="bg-warning-soft text-warning shrink-0 rounded-full px-1.5 text-2xs leading-4.5 font-medium tabular-nums" title="Questions waiting for you">
                {waiting}
                <span className="sr-only"> waiting for you</span>
              </span>
            )}
          </>
        )
        return (
          <li key={project.id}>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => toggle(project.id)}
                aria-expanded={shown}
                aria-label={`${shown ? "Fold" : "Unfold"} the sessions of ${project.name}`}
                className={cn("text-muted-foreground hover:text-sidebar-foreground focus-visible:ring-focus-ring grid size-6 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2", staff.length === 0 && "invisible")}
              >
                <ChevronRightIcon className={cn("size-3.5 transition-transform duration-150", shown && "rotate-90")} />
              </button>
              {orchestrator ? (
                <TransitionLink
                  href={projectHref(ws, "project", project.hash, orchestrator.hash)}
                  onClick={onNavigate}
                  data-session-link=""
                  aria-current={at === orchestrator.hash ? "page" : undefined}
                  className={cn(ROW, "min-h-9", at === orchestrator.hash ? ACTIVE : "hover:bg-sidebar-hover")}
                >
                  {label}
                </TransitionLink>
              ) : (
                <button
                  type="button"
                  disabled={Boolean(project.unavailable) || !canOpen || opening !== null}
                  onClick={() => {
                    open(project.hash)
                    onNavigate?.()
                  }}
                  data-session-link=""
                  className={cn(ROW, "min-h-9 py-1 enabled:hover:bg-sidebar-hover")}
                >
                  {label}
                </button>
              )}
            </div>
            {shown && (
              <ul className="border-sidebar-border ml-3 flex flex-col border-l pl-3" aria-label={`Sessions of ${project.name}'s Orchestrator`}>
                {staff.map((session) => (
                  <li key={session.id} className="flex">
                    <TransitionLink
                      href={projectHref(ws, "project", project.hash, session.hash)}
                      onClick={onNavigate}
                      data-session-link=""
                      aria-current={at === session.hash ? "page" : undefined}
                      className={cn(ROW, "min-h-8", at === session.hash ? ACTIVE : "hover:bg-sidebar-hover")}
                    >
                      <HarnessIcon harness={session.provider} size={13} />
                      <span className="min-w-0 flex-1 truncate text-xs">{session.title}</span>
                      <StaffMark session={session} time={relativeTime(session.lastActivityAt, now)} />
                    </TransitionLink>
                  </li>
                ))}
              </ul>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function Working() {
  return (
    <span className="text-success flex shrink-0 items-center" title="Working">
      <span className="ucch-status-dot bg-success size-1.5! motion-safe:animate-pulse" aria-hidden />
      <span className="sr-only">Working</span>
    </span>
  )
}

/** The one thing to know of a staff session: it asks, it works, how its work ended, or when it last did something. */
function StaffMark({ session, time }: { session: OrchestratorRow["staff"][number]; time: string }) {
  if (session.awaiting) return <span className="text-warning shrink-0 text-2xs">Waiting</span>
  if (BUSY.includes(session.status)) return <Working />
  switch (session.state) {
    case "reported":
    case "checking":
      return <span className="text-muted-foreground shrink-0 text-2xs">Checking</span>
    case "merging":
      return <span className="text-muted-foreground shrink-0 text-2xs">Merging</span>
    case "merged":
      return (
        <span className="text-success flex shrink-0 items-center gap-0.5 text-2xs">
          <CheckIcon className="size-3" aria-hidden />
          Merged
        </span>
      )
    case "blocked":
      return <span className="text-danger shrink-0 text-2xs">Not merged</span>
    default:
      return <span className="text-text-subtle shrink-0 text-2xs tabular-nums">{time}</span>
  }
}
