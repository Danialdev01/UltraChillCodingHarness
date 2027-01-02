"use client"

import * as React from "react"
import { ListIcon, SearchIcon, SquareKanbanIcon } from "lucide-react"
import { PROJECT_STAGES, type ProjectCard, type ProjectStage } from "@ucch/protocol/plain"

import { PopoverSelect } from "@/components/form-dialog"
import { InlineError } from "@/components/layout/inline-error"
import { DeleteProjectDialog, NewProjectDialog, NewSessionDialog } from "@/components/on-demand"
import { ProjectColumnsSkeleton } from "@/components/page-skeletons"
import { useAccountAccess } from "@/lib/account-access"
import { cardsByStage, fetchProjectBoard, filterCards, moveCard, updateProjectCard } from "@/lib/projects-api"
import { useCachedState } from "@/lib/queries/cached-state"
import { qk } from "@/lib/query-keys"
import { projectPageHref } from "@/lib/sections"
import { useInvalidate } from "@/lib/use-invalidate"
import { useOpenOrchestrator } from "@/lib/use-orchestrator"
import { cn } from "@/lib/utils"
import { useTransitionRouter } from "@/lib/view-transitions"
import { useShell, useWorkspaceHash } from "@/lib/workspace-context"
import type { ProjectCardActions } from "./project-card"
import { ProjectDetailsDialog } from "./project-details-dialog"
import { ProjectsBoard } from "./projects-board"
import { ProjectsList } from "./projects-list"

const VIEWS = [
  { id: "board", label: "Board", icon: SquareKanbanIcon },
  { id: "list", label: "List view", icon: ListIcon },
] as const
type View = (typeof VIEWS)[number]["id"]

/** A choice this browser remembers; its first paint is the server's. */
function useRemembered<T>(key: string, initial: T, parse: (stored: string) => T | null): [T, (value: T, stored: string) => void] {
  const [value, setValue] = React.useState(initial)
  React.useEffect(() => {
    try {
      const stored = localStorage.getItem(key)
      const parsed = stored === null ? null : parse(stored)
      if (parsed !== null) setValue(parsed)
    } catch {
      /* A private window: not remembered. */
    }
    // `parse` is a constant of the caller's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const set = React.useCallback(
    (next: T, stored: string) => {
      setValue(next)
      try {
        localStorage.setItem(key, stored)
      } catch {
        /* As above. */
      }
    },
    [key],
  )
  return [value, set]
}

const parseView = (stored: string): View | null => VIEWS.find((view) => view.id === stored)?.id ?? null
const parseFolded = (stored: string): ReadonlySet<ProjectStage> => new Set(PROJECT_STAGES.filter((stage) => stored.split(",").includes(stage)))

/** The workspace's projects by stage, as a board or a list. */
export function ProjectsPage({ workspaceId }: { workspaceId: string }) {
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const invalidate = useInvalidate()
  const { workspaces, projects } = useShell()
  const permissions = workspaces.find((w) => w.id === workspaceId)?.permissions ?? []
  const chat = useAccountAccess().chat
  const [cards, setCards, reload, { error: loadError }] = useCachedState(qk.projects.board(workspaceId), () => fetchProjectBoard(workspaceId), { refetchInterval: 60_000 })
  const orchestrator = useOpenOrchestrator()

  const [view, setView] = useRemembered<View>("ucch:projects-view", "board", parseView)
  const [folded, setFolded] = useRemembered<ReadonlySet<ProjectStage>>("ucch:projects-folded", new Set(), parseFolded)
  const [query, setQuery] = React.useState("")
  const [type, setType] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [creatingIn, setCreatingIn] = React.useState<ProjectStage | null>(null)
  const [editing, setEditing] = React.useState<ProjectCard | null>(null)
  const [sessionFor, setSessionFor] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<string | null>(null)

  const types = React.useMemo(() => [...new Set((cards ?? []).flatMap((card) => card.type ?? []))].sort((a, b) => a.localeCompare(b)), [cards])
  // A type whose last project changed is no longer a choice.
  const kept = types.includes(type) ? type : ""
  const shown = React.useMemo(() => filterCards(cards ?? [], query, kept), [cards, query, kept])
  const stages = React.useMemo(() => cardsByStage(shown), [shown])

  const canWrite = permissions.includes("project.write")
  const move = React.useCallback(
    (card: ProjectCard, stage: ProjectStage, before?: string | null) => {
      setError(null)
      setCards((current) => moveCard(current ?? [], card.id, stage, before))
      updateProjectCard(card.hash, { stage, ...(before !== undefined ? { before } : {}) })
        .catch((e: unknown) => setError(`${card.name} was not moved. ${e instanceof Error ? e.message : ""}`))
        .finally(() => invalidate(qk.projects.all, qk.sessions.all))
    },
    [setCards, invalidate],
  )

  const shellProject = (hash: string | null) => projects.find((project) => project.hash === hash)
  const sessionProject = shellProject(sessionFor)
  const deleteProject = shellProject(deleting)
  const actions: ProjectCardActions = {
    ...(chat ? { openOrchestrator: (card) => orchestrator.open(card.hash) } : {}),
    ...(chat && permissions.includes("session.create") ? { newSession: (card) => setSessionFor(card.hash) } : {}),
    ...(canWrite ? { edit: setEditing, move: (card, stage) => move(card, stage) } : {}),
    manage: (card) => router.push(projectPageHref(ws, card.hash, "manage")),
    ...(permissions.includes("workspace.manage") ? { remove: (card) => setDeleting(card.hash) } : {}),
  }
  const props = {
    stages,
    actions,
    folded,
    onFold: (stage: ProjectStage) => {
      const next = new Set(folded)
      if (!next.delete(stage)) next.add(stage)
      setFolded(next, [...next].join(","))
    },
    ...(permissions.includes("project.create") ? { onCreate: setCreatingIn } : {}),
  }
  const count = `${shown.length} ${shown.length === 1 ? "project" : "projects"}`

  return (
    <div data-page-column="" className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">Projects</h1>
      <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2 sm:py-0">
        <div role="tablist" aria-label="Show projects as" className="flex h-8 items-stretch gap-4 self-end sm:h-12">
          {VIEWS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={view === id}
              onClick={() => setView(id, id)}
              className={cn(
                "focus-visible:ring-focus-ring -mb-px flex items-center gap-1.5 border-b-2 text-sm font-medium whitespace-nowrap transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset",
                view === id ? "border-ucch-active text-ucch-active" : "text-muted-foreground hover:text-foreground border-transparent",
              )}
            >
              <Icon className="size-4" />
              {label}
            </button>
          ))}
        </div>
        {cards && <span className="text-muted-foreground text-xs tabular-nums" aria-live="polite">{count}</span>}
        <span className="hidden flex-1 sm:block" />
        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
          <label className="border-input focus-within:border-border-strong flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border px-2.5 sm:w-56 sm:flex-none">
            <SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
            <input
              type="search"
              aria-label="Search projects"
              placeholder="Search projects"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none focus-visible:outline-none"
            />
          </label>
          <span id="project-type-filter" className="sr-only">Show type</span>
          <PopoverSelect
            value={kept}
            options={[{ value: "", label: "All types" }, ...types.map((name) => ({ value: name, label: name }))]}
            onChange={setType}
            labelledBy="project-type-filter"
            triggerClassName="h-8 w-32 shrink-0 text-sm"
          />
        </div>
      </div>
      {error && (
        <InlineError className="mx-4 mt-3" onDismiss={() => setError(null)}>
          {error}
        </InlineError>
      )}
      {cards === null ? (
        loadError ? (
          <InlineError className="m-4" title="The projects could not be loaded" onRetry={() => void reload()}>
            {loadError.message}
          </InlineError>
        ) : (
          <ProjectColumnsSkeleton />
        )
      ) : view === "board" ? (
        <ProjectsBoard {...props} onDrop={canWrite ? move : undefined} />
      ) : (
        <ProjectsList {...props} />
      )}

      {creatingIn && <NewProjectDialog open workspaceId={workspaceId} stage={creatingIn} onOpenChange={(open) => !open && setCreatingIn(null)} />}
      {editing && (
        <ProjectDetailsDialog card={editing} types={types} onClose={() => setEditing(null)} onSaved={() => invalidate(qk.projects.all)} />
      )}
      {sessionProject && <NewSessionDialog open project={sessionProject} projects={projects} onOpenChange={(open) => !open && setSessionFor(null)} />}
      {deleteProject && (
        <DeleteProjectDialog
          open
          project={deleteProject}
          onOpenChange={(open) => !open && setDeleting(null)}
          onDeleted={() => {
            setDeleting(null)
            invalidate(qk.projects.all, qk.sessions.all, qk.bootstrap())
          }}
        />
      )}
    </div>
  )
}
