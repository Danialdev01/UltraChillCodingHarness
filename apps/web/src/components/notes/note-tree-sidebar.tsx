"use client"

import * as React from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react"

import { useNotes } from "@/components/notes/notes-context"
import { TreeRowsSkeleton } from "@/components/page-skeletons"
import { ChevronColumn, GuideLines, ROW_MENU_CLASS, depthStyle } from "@/components/tree-parts"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SidebarMenuAction, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import type { NoteSummary } from "@/lib/notes-api"
import { dropZoneAt, resolveNoteDrop, type DropZone } from "@/lib/note-drop"
import { buildNoteTree, childrenOf, titleOrUntitled, type NoteTree } from "@/lib/note-tree"
import { cn } from "@/lib/utils"

interface TreeActions {
  onCreate(parentId: string, title?: string): Promise<NoteSummary>
  onDelete(id: string): Promise<void>
  onMove(id: string, to: { parentId: string; position: number }): Promise<void>
}

const DRAG_TYPE = "application/x-ucch-note"

/**
 * One drag, for the whole tree: which page is moving (the browser keeps the
 * transfer's data to itself until the drop), and which row it is over.
 */
interface DragState {
  draggingId: string | null
  setDraggingId(id: string | null): void
  over: { id: string; zone: DropZone } | null
  setOver(next: { id: string; zone: DropZone } | null): void
}
const DragContext = React.createContext<DragState>({
  draggingId: null,
  setDraggingId: () => {},
  over: null,
  setOver: () => {},
})

/**
 * The page tree, at the right of the page so the writing keeps the left.
 *
 * Every row is a link; the arrow folds its children and the trailing menu
 * holds what a row can do. New pages go under the row they were made from,
 * and open at once -- a page with no name yet is one you are about to name.
 * Rows drag: onto the edge of another to reorder, onto its middle to nest.
 */
export function NoteTreeSidebar({
  projectName,
  error,
  ...actions
}: TreeActions & { projectName: string; error: string | null }) {
  const { notes, rootId } = useNotes()
  const tree = React.useMemo(() => buildNoteTree(notes), [notes])

  return (
    <aside className="bg-sidebar/40 flex w-full shrink-0 flex-col md:w-60 md:border-l">
      <div className="flex h-10 items-center justify-between border-b px-3">
        <span className="text-muted-foreground truncate text-[11px] font-medium tracking-wide uppercase">
          Pages
        </span>
        {rootId && <NewPageButton parentId={rootId} {...actions} />}
      </div>
      <DragScope className="min-h-0 flex-1 overflow-y-auto py-1">
        {error ? (
          <p className="text-muted-foreground px-3 py-2 text-xs">{error}</p>
        ) : tree ? (
          <TreeRow node={{ ...tree, title: tree.title || projectName }} depth={0} {...actions} />
        ) : (
          <TreeRowsSkeleton />
        )}
      </DragScope>
    </aside>
  )
}

/** The pages under the root as rows of the right-hand column, which names the root itself. */
export function NotePageRows({ tree, ...actions }: TreeActions & { tree: NoteTree }) {
  return (
    <DragScope className="contents">
      {tree.children.map((node) => (
        <PageRow key={node.id} node={node} depth={0} {...actions} />
      ))}
    </DragScope>
  )
}

function DragScope({ className, children }: { className?: string; children: React.ReactNode }) {
  const [over, setOver] = React.useState<DragState["over"]>(null)
  const [draggingId, setDraggingId] = React.useState<string | null>(null)
  const drag = React.useMemo(() => ({ over, setOver, draggingId, setDraggingId }), [over, draggingId])
  return (
    <div
      className={className}
      onDragEnd={() => {
        setOver(null)
        setDraggingId(null)
      }}
    >
      <DragContext.Provider value={drag}>{children}</DragContext.Provider>
    </div>
  )
}

function holds(node: NoteTree, id: string | null): boolean {
  return node.children.some((child) => child.id === id || holds(child, id))
}

function NewPageButton({ parentId, onCreate }: { parentId: string } & Pick<TreeActions, "onCreate">) {
  const { open } = useNotes()
  const [busy, setBusy] = React.useState(false)
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      title="New page"
      disabled={busy}
      onClick={async (event) => {
        event.stopPropagation()
        setBusy(true)
        try {
          const page = await onCreate(parentId)
          open(page.id)
        } finally {
          setBusy(false)
        }
      }}
    >
      <PlusIcon />
    </Button>
  )
}

/** One row's state: folded or not, the page open or not, and the drag over it. */
function usePageRow(node: NoteTree, onMove: TreeActions["onMove"], startFolded = false) {
  const { activeId, notes } = useNotes()
  const { over, setOver, draggingId, setDraggingId } = React.useContext(DragContext)
  const [collapsed, setCollapsed] = React.useState(startFolded)
  // The open page is never hidden in a folded row it was not folded into by hand.
  const holdsActive = startFolded ? holds(node, activeId) : false
  React.useEffect(() => {
    if (holdsActive) setCollapsed(false)
  }, [holdsActive])
  const expandTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const isRoot = node.parentId === null
  const zone = over?.id === node.id ? over.zone : null

  const clearExpand = () => {
    if (expandTimer.current) clearTimeout(expandTimer.current)
    expandTimer.current = null
  }

  const drag: React.HTMLAttributes<HTMLElement> = {
    draggable: !isRoot,
    onDragStart: (event) => {
      event.dataTransfer.setData(DRAG_TYPE, node.id)
      event.dataTransfer.effectAllowed = "move"
      setDraggingId(node.id)
    },
    onDragOver: (event) => {
      if (!draggingId || !event.dataTransfer.types.includes(DRAG_TYPE)) return
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      const next = dropZoneAt(event.clientY - rect.top, rect.height, { canReorder: !isRoot })
      const allowed = resolveNoteDrop(notes, draggingId, node.id, next) !== null
      event.dataTransfer.dropEffect = allowed ? "move" : "none"
      if (!allowed) {
        setOver(null)
        return
      }
      if (zone !== next) setOver({ id: node.id, zone: next })
      // Hovering the middle of a folded row for a moment opens it.
      if (next === "inside" && collapsed && !expandTimer.current) {
        expandTimer.current = setTimeout(() => setCollapsed(false), 600)
      } else if (next !== "inside") clearExpand()
    },
    onDragLeave: (event) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      clearExpand()
      if (zone) setOver(null)
    },
    onDrop: (event) => {
      const draggedId = event.dataTransfer.getData(DRAG_TYPE) || draggingId
      clearExpand()
      setOver(null)
      setDraggingId(null)
      if (!draggedId) return
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      const dropZone = dropZoneAt(event.clientY - rect.top, rect.height, { canReorder: !isRoot })
      const to = resolveNoteDrop(notes, draggedId, node.id, dropZone)
      if (!to) return
      if (dropZone === "inside") setCollapsed(false)
      void onMove(draggedId, to)
    },
  }
  return { active: node.id === activeId, collapsed, setCollapsed, zone, drag }
}

/** What a page's menu does, the same in both trees. */
function PageMenuItems({ node, onExpand, ...actions }: TreeActions & { node: NoteTree; onExpand(): void }) {
  const { open, notes, rootId } = useNotes()
  const isRoot = node.parentId === null
  const siblings = node.parentId ? childrenOf(notes, node.parentId) : []
  const index = siblings.findIndex((s) => s.id === node.id)
  return (
    <>
      <DropdownMenuItem
        onClick={async () => {
          const page = await actions.onCreate(node.id)
          onExpand()
          open(page.id)
        }}
      >
        <PlusIcon /> Add sub-page
      </DropdownMenuItem>
      {!isRoot && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={index <= 0}
            onClick={() =>
              actions.onMove(node.id, { parentId: node.parentId!, position: index - 1 })
            }
          >
            <ArrowUpIcon /> Move up
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={index === -1 || index >= siblings.length - 1}
            onClick={() =>
              actions.onMove(node.id, { parentId: node.parentId!, position: index + 1 })
            }
          >
            <ArrowDownIcon /> Move down
          </DropdownMenuItem>
          {node.parentId !== rootId && rootId && (
            <DropdownMenuItem
              onClick={() =>
                actions.onMove(node.id, {
                  parentId: rootId,
                  position: childrenOf(notes, rootId).length,
                })
              }
            >
              <ArrowUpIcon className="-rotate-45" /> Move to top level
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => actions.onDelete(node.id)}>
            <Trash2Icon /> Delete page
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}

/** A page in the right-hand column: the file tree's row, holding a page. */
function PageRow({ node, depth, ...actions }: TreeActions & { node: NoteTree; depth: number }) {
  const { open } = useNotes()
  const { active, collapsed, setCollapsed, zone, drag } = usePageRow(node, actions.onMove, true)
  const title = titleOrUntitled(node.title)
  const nested = node.children.length > 0

  return (
    <>
      <SidebarMenuItem style={depthStyle(depth)}>
        <GuideLines depth={depth} />
        <div data-drop={zone ?? undefined} className="group/row ucch-tree-row relative">
          <SidebarMenuButton
            render={<div role="link" tabIndex={0} />}
            isActive={active}
            aria-current={active ? "page" : undefined}
            title={title}
            {...drag}
            className={cn("cursor-pointer", zone === "inside" && "ring-ucch-active bg-ucch-active-bg/60 ring-1 ring-inset")}
            // Like a folder: opening a page opens what is under it, and a second click folds it.
            onClick={() => {
              setCollapsed(active && !collapsed)
              open(node.id)
            }}
            onKeyDown={(event: React.KeyboardEvent) => {
              // Not for Enter on the row's own buttons.
              if (event.key === "Enter" && event.target === event.currentTarget) open(node.id)
            }}
          >
            <ChevronColumn>
              {nested && <ChevronRightIcon className={cn("transition-transform", !collapsed && "rotate-90")} />}
            </ChevronColumn>
            {node.icon ? (
              <span data-file-icon className="flex shrink-0 items-center justify-center">{node.icon}</span>
            ) : (
              <FileTextIcon data-file-icon className="text-muted-foreground" />
            )}
            <span className="truncate">{title}</span>
          </SidebarMenuButton>
          {/* Over the chevron, which is only drawn: folding without opening the page. */}
          {nested && (
            <button
              type="button"
              aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((c) => !c)}
              className="focus-visible:ring-ring absolute inset-y-0 left-[calc(var(--tree-pad-x)+var(--tree-indent)*var(--ucch-tree-depth,0))] w-(--tree-chevron-size) rounded-sm outline-none focus-visible:ring-2"
            />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger render={<SidebarMenuAction className={ROW_MENU_CLASS} aria-label={`${title} actions`} />}>
              <MoreHorizontalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <PageMenuItems node={node} onExpand={() => setCollapsed(false)} {...actions} />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </SidebarMenuItem>
      {!collapsed && node.children.map((child) => <PageRow key={child.id} node={child} depth={depth + 1} {...actions} />)}
    </>
  )
}

function TreeRow({ node, depth, ...actions }: TreeActions & { node: NoteTree; depth: number }) {
  const { open } = useNotes()
  const { active, collapsed, setCollapsed, zone, drag } = usePageRow(node, actions.onMove)

  return (
    <div>
      <div
        role="link"
        tabIndex={0}
        {...drag}
        onClick={() => open(node.id)}
        onKeyDown={(event) => {
          // Not for Enter on the row's own buttons.
          if (event.key === "Enter" && event.target === event.currentTarget) open(node.id)
        }}
        data-drop={zone ?? undefined}
        className={cn(
          "group/row ucch-tree-row relative flex h-7 max-md:h-10 cursor-pointer items-center gap-1 pr-1 text-sm",
          active
            ? "bg-ucch-active-bg text-ucch-active"
            : "text-muted-foreground hover:bg-muted hover:text-foreground",
          zone === "inside" && "ring-ucch-active bg-ucch-active-bg/60 ring-1 ring-inset",
        )}
        style={{ paddingLeft: 6 + depth * 14 }}
      >
        <button
          type="button"
          aria-label={collapsed ? "Expand" : "Collapse"}
          className={cn(
            "text-muted-foreground hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded",
            node.children.length === 0 && "invisible",
          )}
          onClick={(event) => {
            event.stopPropagation()
            setCollapsed((c) => !c)
          }}
        >
          <ChevronRightIcon
            className={cn("size-3.5 transition-transform", !collapsed && "rotate-90")}
          />
        </button>
        <span className="w-4 shrink-0 text-center text-[13px] leading-none">
          {node.icon ?? <FileTextIcon className="text-muted-foreground inline size-3.5" />}
        </span>
        <span className="min-w-0 flex-1 truncate">{titleOrUntitled(node.title)}</span>
        <span className="flex shrink-0 items-center opacity-0 group-hover/row:opacity-100 pointer-coarse:opacity-100 focus-within:opacity-100">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="ghost" size="icon-xs" title="Page actions" />}
              onClick={(event: React.MouseEvent) => event.stopPropagation()}
            >
              <MoreHorizontalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" onClick={(event) => event.stopPropagation()}>
              <PageMenuItems node={node} onExpand={() => setCollapsed(false)} {...actions} />
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      {!collapsed &&
        node.children.map((child) => (
          <TreeRow key={child.id} node={child} depth={depth + 1} {...actions} />
        ))}
    </div>
  )
}
