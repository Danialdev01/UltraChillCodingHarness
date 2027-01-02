"use client"

import * as React from "react"
import {
  FileTextIcon,
  HouseIcon,
  KeyRoundIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ShapesIcon,
  SquarePenIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import { DIAGRAM_ICONS } from "@/components/diagrams/diagram-icons"
import { useFilesPanel } from "@/components/files-panel"
import { NoteSearchDialog } from "@/components/notes/note-search-dialog"
import { NoteSettingsDialog } from "@/components/notes/note-settings-dialog"
import { NotePageRows } from "@/components/notes/note-tree-sidebar"
import { NotesProvider, type NotesContextValue } from "@/components/notes/notes-context"
import { useNoteTree } from "@/components/notes/use-note-tree"
import { TreeRowsSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { buildNoteTree, isUnder } from "@/lib/note-tree"
import type { DocLocation } from "@/lib/panel-state"
import { useCachedState } from "@/lib/queries/cached-state"
import { projectQueries } from "@/lib/queries/project-data"
import { isOwnChange, useProjectEvents, useToast } from "@/lib/realtime"
import { DIAGRAM_KINDS, type DiagramKindId } from "@/lib/sections"
import type { Project } from "@/lib/session"
import { cn } from "@/lib/utils"

/**
 * A project's documentation in the right-hand column: its pages, its diagrams
 * and its environment variables. The column, its width and its slide belong
 * to `RightSidebar`, which shows the file tree in the same place. Picking
 * anything shows it where the chat was, with this still beside it. On a phone
 * it covers the page until something is picked.
 */
export function DocsSidebar({ project }: { project: Project }) {
  const { mode, setMode, doc, setDoc, closeDocs } = useFilesPanel()
  /** What is open, or null while another view is on screen. */
  const location = mode === "docs" ? doc : null
  const onOpen = (next: DocLocation) => {
    setDoc(next)
    setMode("docs")
  }
  const { notes, rootId, error, refresh, createPage, movePage, deletePage } = useNoteTree(project.hash)
  const tree = React.useMemo(() => buildNoteTree(notes), [notes])
  const envQuery = projectQueries.env(project.hash)
  const [env] = useCachedState(envQuery.queryKey, envQuery.queryFn, { persist: envQuery.persist })
  const diagramsQuery = projectQueries.diagrams(project.hash)
  const [drawn, , refreshDiagrams, diagramsState] = useCachedState(diagramsQuery.queryKey, diagramsQuery.queryFn, { persist: diagramsQuery.persist })
  // One just added has no file until something is drawn in it: listed while it is the one open.
  const openKind = doc.view === "diagrams" ? (doc.diagram ?? "database") : null
  const listed = DIAGRAM_KINDS.filter(({ id }) => drawn?.includes(id) || id === openKind)
  const missing = DIAGRAM_KINDS.filter((kind) => !listed.includes(kind))
  const openDiagram = (diagram: DiagramKindId) => onOpen({ noteId: doc.noteId, view: "diagrams", diagram })
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const toast = useToast()

  // Beside an open page, that page keeps the shared tree current.
  const followed = location !== null
  useProjectEvents(project.id, (event) => {
    if (!followed && event.type === "note.changed" && !isOwnChange(event.origin)) void refresh()
    // Drawn here, by an agent or by someone else: this tab's own saves count too.
    if (event.type === "file.changed" && event.path.startsWith(".agent/diagrams/") && event.change !== "modified") void refreshDiagrams()
  }, { files: true })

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
          <Button variant="ghost" size="icon-sm" title="Close" aria-label="Close documentation" onClick={closeDocs}>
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

      <nav aria-label="Documentation" className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 pt-1 pb-4 [scrollbar-width:thin]">
        <Section icon={FileTextIcon} title="Pages" action={<AddButton label="Add page" disabled={!rootId || creating} onClick={() => void newPage()} />}>
          {error ? (
            <p role="alert" className={NOTHING}>{error}</p>
          ) : !tree ? (
            <TreeRowsSkeleton />
          ) : tree.children.length === 0 ? (
            <p className={NOTHING}>No pages yet besides Home.</p>
          ) : (
            <NotePageRows tree={tree} onCreate={createPage} onDelete={removePage} onMove={movePage} />
          )}
        </Section>

        <Section
          icon={ShapesIcon}
          title="Diagrams"
          action={
            drawn && missing.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<AddButton label="Add diagram" />} />
                <DropdownMenuContent align="end" className="w-44">
                  {missing.map(({ id, label }) => {
                    const Icon = DIAGRAM_ICONS[id]
                    return (
                      <DropdownMenuItem key={id} onClick={() => openDiagram(id)}>
                        <Icon /> {label}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )
          }
        >
          {listed.map(({ id, label }) => (
            <SidebarRow
              key={id}
              icon={DIAGRAM_ICONS[id]}
              label={label}
              nested
              active={location?.view === "diagrams" && openKind === id}
              onClick={() => openDiagram(id)}
            />
          ))}
          {!drawn && (diagramsState.error ? <p role="alert" className={NOTHING}>{diagramsState.error.message}</p> : <TreeRowsSkeleton rows={2} />)}
          {drawn && listed.length === 0 && <p className={NOTHING}>No diagrams yet.</p>}
        </Section>

        {/* One thing, so it needs no title over it. */}
        <SidebarRow
          icon={KeyRoundIcon}
          label="Environment variables"
          count={env?.configured ? env.vars.length : undefined}
          active={location?.view === "env"}
          onClick={() => onOpen({ noteId: doc.noteId, view: "env" })}
        />
      </nav>
      <NoteSearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
      <NoteSettingsDialog hash={project.hash} open={settingsOpen} onOpenChange={setSettingsOpen} />
    </NotesProvider>
  )
}

const ROW =
  "focus-visible:ring-ring flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 max-md:h-10"
const ACTIVE = "bg-muted text-foreground"
/** Items start to the right of their section's title, in line with the pages' icons. */
const NESTED = "pl-[30px]"
const NOTHING = "text-muted-foreground py-1 pr-2 pl-[30px] text-xs"

/** A titled group. The title has the accent and `action` shows on hover, so neither reads as one of the items. */
function Section({
  icon: Icon,
  title,
  action,
  children,
}: {
  icon: LucideIcon
  title: string
  action: React.ReactNode
  children: React.ReactNode
}) {
  const id = React.useId()
  return (
    <section aria-labelledby={id}>
      <div className="group/title text-ucch-active flex h-7 items-center gap-1.5 pr-1 pl-2 text-xs font-semibold max-md:h-9">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <h3 id={id} className="min-w-0 flex-1 truncate">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  )
}

/** A section's plus: there on hover or focus, and always where nothing can hover. */
function AddButton({ label, ...props }: { label: string } & React.ComponentProps<typeof Button>) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      title={label}
      aria-label={label}
      {...props}
      className="opacity-0 group-hover/title:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100 max-md:size-8 max-md:opacity-100"
    >
      <PlusIcon />
    </Button>
  )
}

function SidebarRow({
  icon: Icon,
  label,
  count,
  nested = false,
  active = false,
  disabled,
  onClick,
}: {
  icon: LucideIcon
  label: string
  count?: number
  /** Under a section's title. */
  nested?: boolean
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
      className={cn(ROW, nested && NESTED, active ? ACTIVE : "text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50")}
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
      {count !== undefined && <span className="ml-auto shrink-0 text-2xs tabular-nums">{count}</span>}
    </button>
  )
}
