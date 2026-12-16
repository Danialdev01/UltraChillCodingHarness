"use client"

import * as React from "react"
import { usePathname } from "next/navigation"
import { useQueryClient } from "@tanstack/react-query"

import { PanelScope } from "@/components/files-panel"
import { DashboardPending } from "@/components/dashboard-pending"
import { ProjectSkeleton } from "@/components/page-skeletons"
import { ProjectWorkspace } from "@/components/project-workspace"
import { MAIN_CONTENT_ID } from "@/components/skip-link"
import { pageInFrom, playPageIn } from "@/lib/motion"
import { projectQueries } from "@/lib/queries/project-data"
import { qk } from "@/lib/query-keys"
import type { Bootstrap, Project, ProjectSession } from "@/lib/session"
import { keptSessions, registerStage, setKeptSessions, stageAddress, stageKey, trimStage } from "@/lib/session-stage"
import { usePendingPath } from "@/lib/view-transitions"
import { markNavigationCommit } from "@/lib/vitals"

/** One session on the stage. */
interface Pane {
  key: string
  project: Project
  session?: ProjectSession
  /** When it was last on screen, as a count of visits. */
  seen: number
  /** Opened over its route's skeleton, which the chat's own carries on from. */
  overSkeleton: boolean
}

type Show = (project: Project, session?: ProjectSession) => void
const StageContext = React.createContext<Show | null>(null)

let visits = 0

/**
 * The page inside the shell: the route's own, or a session on the stage.
 *
 * Sessions live here rather than in their routes, so leaving one hides it
 * (`Activity`: its state and elements stay, its effects stop) and coming back
 * shows it as it was, with nothing to load. `lib/session-stage.ts` says how
 * many are kept. A session's route still runs on the server -- that is where
 * access is checked -- and hands over what it read through `SessionPane`.
 *
 * A click shows its target before the route answers: a kept session, one
 * whose project and session rows are cached, or another workspace's
 * dashboard. The page being left is hidden rather than unmounted meanwhile,
 * so a navigation that fails brings it back.
 */
export function WorkspacePage({ children }: { children: React.ReactNode }) {
  const client = useQueryClient()
  const pathname = usePathname()
  const pending = usePendingPath()
  const shown = pending ?? pathname
  const key = stageAddress(shown)?.key ?? null

  const [panes, setPanes] = React.useState<readonly Pane[]>([])
  const latest = React.useRef(panes)
  latest.current = panes
  const active = panes.find((pane) => pane.key === key) ?? null
  const toDashboard = pending !== null && key === null

  const put = React.useCallback((project: Project, session: ProjectSession | undefined, overSkeleton: boolean) => {
    const paneKey = stageKey(project.hash, session?.hash)
    setPanes((current) => {
      const there = current.find((pane) => pane.key === paneKey)
      if (!there) return [...current, { key: paneKey, project, session, seen: ++visits, overSkeleton }]
      if (there.project === project && there.session === session) return current
      return current.map((pane) => (pane === there ? { ...pane, project, session } : pane))
    })
  }, [])
  const show = React.useCallback<Show>((project, session) => put(project, session, true), [put])

  // Asked by a click (`lib/view-transitions.tsx`), in the click's own task.
  React.useEffect(
    () =>
      registerStage((address) => {
        if (latest.current.some((pane) => pane.key === address.key)) return "kept"
        const project =
          client.getQueryData<Project>(qk.project(address.projectHash)) ??
          client
            .getQueryData<Bootstrap>(qk.bootstrap(address.workspaceHash))
            ?.projects.find((candidate) => candidate.hash === address.projectHash)
        // A project that has moved is sent on by its route.
        if (!project || (project.workspaceHash && project.workspaceHash !== address.workspaceHash)) return null
        if (address.sessionHash === null) {
          if (project.workspaceKind !== "session") return null
          put(project, undefined, false)
          return "cached"
        }
        const session = client
          .getQueryData<ProjectSession[]>(projectQueries.sessions(address.projectHash).queryKey)
          ?.find((candidate) => candidate.hash === address.sessionHash)
        if (!session) return null
        put(project, session, false)
        return "cached"
      }),
    [client, put],
  )

  // What a hidden session holds on to is let go with it.
  React.useLayoutEffect(() => setKeptSessions(panes.map((pane) => pane.key)), [panes])
  React.useEffect(() => () => setKeptSessions([]), [])

  // After paint: taking down an old session's page must not hold up this one.
  const activeKey = active?.key ?? null
  React.useEffect(() => {
    const limit = keptSessions({
      width: window.innerWidth,
      memory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
    })
    const visit = ++visits
    setPanes((current) =>
      trimStage(
        current.map((pane) => (pane.key === activeKey ? { ...pane, seen: visit } : pane)),
        activeKey,
        limit,
      ),
    )
  }, [activeKey])

  const last = React.useRef({ surface: shown, path: shown, seen: new Set<string>() })
  React.useLayoutEffect(() => {
    const before = last.current
    const surface = activeKey ?? shown
    const kept = activeKey !== null && before.seen.has(activeKey)
    last.current = { surface, path: shown, seen: new Set(panes.map((pane) => pane.key)) }
    if (surface === before.surface && shown === before.path) return
    markNavigationCommit(shown, kept)
    if (surface === before.surface) return
    const page = document.getElementById(MAIN_CONTENT_ID)
    if (!page) return
    // A session whose skeleton was here already only settles in; another
    // session has nothing in common with the last.
    playPageIn(page, shown === before.path ? 0.7 : activeKey ? 0 : pageInFrom(before.path, shown))
  }, [activeKey, shown, panes])

  return (
    <StageContext.Provider value={show}>
      <div className={active || toDashboard ? "hidden" : "ucch-page-content contents"}>{children}</div>
      {toDashboard && <DashboardPending />}
      <div
        data-session-stage={active ? "active" : "idle"}
        data-skeleton-continues={active?.overSkeleton ? "" : undefined}
        className={active ? "flex min-h-0 flex-1 flex-col" : "hidden"}
      >
        {panes.map((pane) => (
          <React.Activity key={pane.key} mode={pane === active ? "visible" : "hidden"}>
            <PanelScope panelKey={pane.key}>
              <ProjectWorkspace panelKey={pane.key} project={pane.project} session={pane.session} />
            </PanelScope>
          </React.Activity>
        ))}
      </div>
    </StageContext.Provider>
  )
}

/**
 * What a session's route renders: the project and session it has checked,
 * handed to the stage before the first paint. The skeleton is what the server
 * sends on a hard load, until then.
 */
export function SessionPane({ project, session }: { project: Project; session?: ProjectSession }) {
  const show = React.useContext(StageContext)
  if (!show) throw new Error("SessionPane must be rendered inside <WorkspacePage>.")
  React.useLayoutEffect(() => show(project, session), [show, project, session])
  return <ProjectSkeleton />
}
