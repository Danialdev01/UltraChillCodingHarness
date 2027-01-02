"use client"

import * as React from "react"
import {
  BookOpenIcon,
  FilePlusIcon,
  HouseIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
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
import { ChevronColumn, TREE_LABEL_CLASS, TREE_SCROLLER_CLASS, useTreeFontSize } from "@/components/tree-parts"
import { Button } from "@/components/ui/button"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { useIsMobile } from "@/hooks/use-mobile"
import { buildNoteTree, isUnder } from "@/lib/note-tree"
import type { DocLocation } from "@/lib/panel-state"
import { useCachedState } from "@/lib/queries/cached-state"
import { projectQueries } from "@/lib/queries/project-data"
import { isOwnChange, useProjectEvents, useToast } from "@/lib/realtime"
import { DIAGRAM_KINDS } from "@/lib/sections"
import type { Project } from "@/lib/session"
import { treeMetricsStyle } from "@/lib/tree-font-size"
import { cn } from "@/lib/utils"

/**
 * A project's documentation in the right-hand column: its pages, its diagrams
 * and its environment variables. The column, its width and its slide belong
 * to `RightSidebar`, and the rows are the file tree's (`tree-parts.tsx`), so
 * the two feel like one sidebar with different contents. Picking anything
 * shows it where the chat was, with this still beside it. On a phone it
 * covers the page until something is picked.
 */
export function DocsSidebar({ project }: { project: Project }) {
  const { mode, setMode, doc, setDoc, closeDocs } = useFilesPanel()
  /** What is open, or null while another view is on screen. */
  const location = mode === "docs" ? doc : null
  const onOpen = (next: DocLocation) => {
    setDoc(next)
    setMode("docs")
  }
  const isMobile = useIsMobile()
  const treeFontSize = useTreeFontSize()
  const [refreshing, setRefreshing] = React.useState(false)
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

  async function reload() {
    setRefreshing(true)
    try {
      await refresh()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <NotesProvider value={context}>
      {/* The same two bars as the file tree, so switching between them moves nothing. */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-4">
        <BookOpenIcon className="size-4 shrink-0" />
        <span className="flex-1 truncate text-sm font-medium">Documentation</span>
        <BarButton icon={RefreshCwIcon} label="Reload" spinning={refreshing} onClick={() => void reload()} />
        <BarButton icon={XIcon} label="Close documentation" onClick={closeDocs} />
      </div>
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5">
        <span className="text-muted-foreground flex-1 truncate px-2 text-xs">{project.name}</span>
        <BarButton icon={SearchIcon} label="Search pages" onClick={() => setSearchOpen(true)} />
        <BarButton icon={SettingsIcon} label="Documentation settings" onClick={() => setSettingsOpen(true)} />
        <BarButton icon={FilePlusIcon} label="New page" disabled={!rootId || creating} onClick={() => void newPage()} />
      </div>

      <nav
        aria-label="Documentation"
        className={TREE_SCROLLER_CLASS}
        style={{ ...treeMetricsStyle(treeFontSize), ...(isMobile && { "--tree-row-height": "40px" }) } as React.CSSProperties}
      >
        <Section title="Pages">
          <DocRow
            icon={HouseIcon}
            label="Home"
            active={activeId !== null && activeId === rootId}
            onClick={() => onOpen({ noteId: null, view: "notes" })}
          />
          {error ? (
            <p role="alert" className="text-destructive px-2 py-1 text-xs">{error}</p>
          ) : !tree ? (
            <TreeRowsSkeleton rows={6} dense />
          ) : (
            <NotePageRows tree={tree} onCreate={createPage} onDelete={removePage} onMove={movePage} />
          )}
        </Section>

        <Section title="Diagrams">
          {DIAGRAM_KINDS.map(({ id, label }) => (
            <DocRow
              key={id}
              icon={DIAGRAM_ICONS[id]}
              label={label}
              active={location?.view === "diagrams" && (location.diagram ?? "database") === id}
              onClick={() => onOpen({ noteId: doc.noteId, view: "diagrams", diagram: id })}
            />
          ))}
        </Section>

        <Section title="Environment">
          <DocRow
            icon={KeyRoundIcon}
            label="Environment variables"
            count={env?.configured ? env.vars.length : undefined}
            active={location?.view === "env"}
            onClick={() => onOpen({ noteId: doc.noteId, view: "env" })}
          />
        </Section>
      </nav>
      <NoteSearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
      <NoteSettingsDialog hash={project.hash} open={settingsOpen} onOpenChange={setSettingsOpen} />
    </NotesProvider>
  )
}

/** One of the bars' buttons, sized as the file tree's. */
function BarButton({
  icon: Icon,
  label,
  spinning = false,
  disabled,
  onClick,
}: {
  icon: LucideIcon
  label: string
  spinning?: boolean
  disabled?: boolean
  onClick(): void
}) {
  return (
    <Button variant="ghost" size="icon" className="size-6 shrink-0 max-md:size-9" title={label} disabled={disabled} onClick={onClick}>
      <Icon className={cn(spinning && "animate-spin")} />
      <span className="sr-only">{label}</span>
    </Button>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <SidebarGroup className="p-0 pb-2">
      <SidebarGroupLabel className={TREE_LABEL_CLASS}>{title}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>{children}</SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}

/** A row that is not a page of the tree: it has nothing to fold, but keeps the chevron's column. */
function DocRow({
  icon: Icon,
  label,
  count,
  active = false,
  onClick,
}: {
  icon: LucideIcon
  label: string
  count?: number
  active?: boolean
  onClick(): void
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} aria-current={active ? "page" : undefined} onClick={onClick}>
        <ChevronColumn />
        <Icon data-file-icon aria-hidden className={active ? undefined : "text-muted-foreground"} />
        <span className="truncate">{label}</span>
        {count !== undefined && <span className="text-muted-foreground ml-auto shrink-0 text-2xs tabular-nums">{count}</span>}
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}
