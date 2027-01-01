"use client"

import * as React from "react"
import {
  FileTextIcon,
  HouseIcon,
  KeyRoundIcon,
  SearchIcon,
  SettingsIcon,
  ShapesIcon,
  SquarePenIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import { DIAGRAM_ICONS } from "@/components/diagrams/diagram-icons"
import { NoteSearchDialog } from "@/components/notes/note-search-dialog"
import { NoteSettingsDialog } from "@/components/notes/note-settings-dialog"
import { NotePageRows } from "@/components/notes/note-tree-sidebar"
import { NotesProvider, type NotesContextValue } from "@/components/notes/notes-context"
import type { DocLocation } from "@/components/notes/notes-workspace"
import { useNoteTree } from "@/components/notes/use-note-tree"
import { TreeRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { buildNoteTree, isUnder } from "@/lib/note-tree"
import { useCachedState } from "@/lib/queries/cached-state"
import { projectQueries } from "@/lib/queries/project-data"
import { isOwnChange, useProjectEvents, useToast } from "@/lib/realtime"
import { DIAGRAM_KINDS } from "@/lib/sections"
import type { Project } from "@/lib/session"
import { cn } from "@/lib/utils"

/**
 * A project's documentation beside its session: search, the pages, the
 * diagrams and the environment variables, in one column at the right. Opened
 * from the session details card; picking anything shows it where the chat
 * was, with this still beside it. On a phone it covers the page.
 */
export function DocsSidebar({
  project,
  location,
  onOpen,
  onClose,
}: {
  project: Project
  /** What is open, or null while the chat is on screen. */
  location: DocLocation | null
  onOpen(next: DocLocation): void
  onClose(): void
}) {
  const { notes, rootId, error, refresh, createPage, movePage, deletePage } = useNoteTree(project.hash)
  const tree = React.useMemo(() => buildNoteTree(notes), [notes])
  const envQuery = projectQueries.env(project.hash)
  const [env] = useCachedState(envQuery.queryKey, envQuery.queryFn, { persist: envQuery.persist })
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const toast = useToast()

  // Beside an open page, that page keeps the shared tree current.
  const followed = location !== null
  useProjectEvents(project.id, (event) => {
    if (!followed && event.type === "note.changed" && !isOwnChange(event.origin)) void refresh()
  })

  const activeId = location?.view === "notes" ? (location.noteId ?? rootId) : null
  const onOpenRef = React.useRef(onOpen)
  onOpenRef.current = onOpen
  const openPage = React.useCallback((noteId: string) => onOpenRef.current({ noteId, view: "notes" }), [])
  const context = React.useMemo<NotesContextValue>(
    () => ({ scope: project.hash, notes, rootId, activeId, createPage, open: openPage, href: () => null }),
    [project.hash, notes, rootId, activeId, createPage, openPage],
  )

  async function newPage() {
    if (!rootId) return
    setCreating(true)
    try {
      openPage((await createPage(rootId)).id)
    } catch (e) {
      toast({ tone: "error", title: "Could not make the page", description: e instanceof Error ? e.message : String(e) })
    } finally {
      setCreating(false)
    }
  }

  async function removePage(id: string) {
    const open = activeId && isUnder(notes, activeId, id)
    await deletePage(id)
    if (open) onOpenRef.current({ noteId: null, view: "notes" })
  }

  return (
    <NotesProvider value={context}>
      <aside
        aria-label="Documentation"
        className="ucch-view-in bg-background flex w-64 shrink-0 flex-col border-l max-md:absolute max-md:inset-0 max-md:z-20 max-md:w-full"
      >
        <div className="flex shrink-0 flex-col gap-2 p-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="bg-muted/40 hover:bg-muted text-muted-foreground focus-visible:ring-ring flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border px-2.5 text-left text-sm outline-none focus-visible:ring-2"
            >
              <SearchIcon className="size-4 shrink-0" />
              Search pages
            </button>
            <Button variant="ghost" size="icon-sm" title="Close" aria-label="Close documentation" onClick={onClose}>
              <XIcon />
            </Button>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-current={activeId !== null && activeId === rootId ? "page" : undefined}
              onClick={() => onOpen({ noteId: null, view: "notes" })}
              className={cn(ROW, "w-auto px-2.5", activeId !== null && activeId === rootId ? ACTIVE : "text-foreground")}
            >
              <HouseIcon className="size-4 shrink-0" />
              <span className="font-medium">Home</span>
            </button>
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              title="Documentation settings"
              aria-label="Documentation settings"
              onClick={() => setSettingsOpen(true)}
            >
              <SettingsIcon />
            </Button>
          </div>
          <SidebarRow icon={SquarePenIcon} label="New page" disabled={!rootId || creating} onClick={() => void newPage()} />
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pt-1 pb-4 [scrollbar-width:thin]">
          <Section icon={FileTextIcon} title="Pages">
            {error ? (
              <p className="text-muted-foreground px-2 py-1 text-xs">{error}</p>
            ) : !tree ? (
              <TreeRowsSkeleton />
            ) : tree.children.length === 0 ? (
              <p className="text-muted-foreground px-2 py-1 text-xs">No pages yet besides Home.</p>
            ) : (
              <NotePageRows tree={tree} onCreate={createPage} onDelete={removePage} onMove={movePage} />
            )}
          </Section>

          <Section icon={ShapesIcon} title="Diagrams">
            {DIAGRAM_KINDS.map(({ id, label }) => (
              <SidebarRow
                key={id}
                icon={DIAGRAM_ICONS[id]}
                label={label}
                active={location?.view === "diagrams" && (location.diagram ?? "database") === id}
                onClick={() => onOpen({ noteId: location?.noteId ?? null, view: "diagrams", diagram: id })}
              />
            ))}
          </Section>

          <Section icon={KeyRoundIcon} title="Environment">
            <SidebarRow
              icon={KeyRoundIcon}
              label="Environment variables"
              count={env?.configured ? env.vars.length : undefined}
              active={location?.view === "env"}
              onClick={() => onOpen({ noteId: location?.noteId ?? null, view: "env" })}
            />
          </Section>
        </div>
      </aside>
      <NoteSearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
      <NoteSettingsDialog hash={project.hash} open={settingsOpen} onOpenChange={setSettingsOpen} />
    </NotesProvider>
  )
}

const ROW =
  "focus-visible:ring-ring flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 max-md:h-10"
const ACTIVE = "bg-ucch-active-bg text-ucch-active"

function Section({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: React.ReactNode }) {
  const id = React.useId()
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="text-muted-foreground flex h-7 items-center gap-1.5 px-2 text-xs font-medium">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        {title}
      </h3>
      {children}
    </section>
  )
}

function SidebarRow({
  icon: Icon,
  label,
  count,
  active = false,
  disabled,
  onClick,
}: {
  icon: LucideIcon
  label: string
  count?: number
  active?: boolean
  disabled?: boolean
  onClick(): void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(ROW, active ? ACTIVE : "text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50")}
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
      {count !== undefined && <span className="ml-auto shrink-0 text-2xs tabular-nums">{count}</span>}
    </button>
  )
}
