"use client"

import * as React from "react"
import { XIcon } from "lucide-react"

import { ChatDock } from "@/components/chat-dock"
import { Button } from "@/components/ui/button"
import { useFilesPanel, type Sidebar } from "@/components/files-panel"
import { DocsSidebar, FilesTree, SearchPanel } from "@/components/on-demand"
import { MAIN_CONTENT_ID } from "@/components/skip-link"
import { glideFrom, MOTION, visibleColumns } from "@/lib/motion"
import { cn } from "@/lib/utils"
import {
  DEFAULT_FILES_TREE_WIDTH,
  MAX_FILES_TREE_WIDTH,
  clampFilesTreeWidth,
  readFilesTreeWidth,
  writeFilesTreeWidth,
} from "@/lib/files-tree-width"

/**
 * The column to the right of the page: the file tree, the
 * documentation, or the search results.
 *
 * Below the header rather than beside it, because the header spans the app and a
 * column starting above it would cut the breadcrumb short.
 *
 * The column takes its final width in one step, so the conversation wraps and
 * the terminal resizes once rather than on every frame. What is seen moving is
 * only drawn: the panel slides in over its place while the page's column
 * glides (`PageGlide`) from where it was to where it now sits. Closing gives
 * the width back at once and the panel leaves over the page.
 *
 * Kept mounted for the next open. The tree is fetched by the provider
 * against the project rather than by the panel, and the search runs only when
 * there is something typed in it. `inert` keeps a shut panel's buttons and
 * scroll container out of reach of the keyboard.
 *
 * It is available in every view, the terminal included. A shell with the tree
 * beside it is just a narrower shell, and being unable to look at a file without
 * first leaving the terminal was the wrong trade.
 */
export function RightSidebar() {
  const { project, sidebar, mode, closeChatSidebar } = useFilesPanel()
  const shown = Boolean(project) && sidebar !== null
  // What the panel holds while it slides out: closing it is not a change of contents.
  const [panel, setPanel] = React.useState<Sidebar>("files")
  if (sidebar !== null && sidebar !== panel) setPanel(sidebar)
  const kind = sidebar ?? panel
  // Wider for the conversation than for a tree: a thread of prose and code
  // at eighteen rem is a column of wrapped fragments.
  // The width of the two trees, which the person can drag wider. The chat and
  // the search keep their fixed columns.
  const resizable = kind === "files" || kind === "docs"
  // Below `md` there is no column. Only the documentation has no other way
  // in there, so it covers the page instead.
  const covers = kind === "docs"
  const [treeWidth, setTreeWidth] = React.useState(DEFAULT_FILES_TREE_WIDTH)
  // Read after mount, so the server and the first paint agree.
  React.useEffect(() => setTreeWidth(readFilesTreeWidth()), [])
  const updateTreeWidth = (next: number) => {
    const width = clampFilesTreeWidth(next)
    setTreeWidth(width)
    writeFilesTreeWidth(width)
  }
  const width = kind === "chat" ? "w-[28rem]" : resizable ? "" : "w-72"
  const widthStyle = resizable ? { width: treeWidth } : undefined

  return (
    <PageGlide layout={shown ? (resizable ? "files" : kind) : "closed"}>
    <aside
      data-slot="right-sidebar"
      data-state={shown ? "open" : "closed"}
      data-panel={sidebar ?? "none"}
      aria-hidden={!shown}
      inert={!shown}
      // min-h-0 so the panel's own scroll container bounds itself against this
      // column rather than growing it. Over the page while it slides out.
      className={cn("relative z-10 min-h-0 shrink-0", covers && shown ? "max-md:absolute max-md:inset-0 max-md:z-20 max-md:w-full!" : "hidden md:block", shown ? ["overflow-hidden", width] : "w-0")}
      style={shown ? widthStyle : undefined}
    >
      {resizable && shown && (
        <ResizeHandle label={kind === "docs" ? "Resize documentation" : "Resize file tree"} width={treeWidth} onResize={updateTreeWidth} />
      )}
      <div
        className={cn(
          "bg-sidebar text-sidebar-foreground absolute inset-y-0 right-0 flex min-h-0 flex-col overflow-hidden border-l ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none",
          width,
          covers && "max-md:w-full!",
          // Out of sight, and out of the paint, once it has left.
          shown
            ? "visible translate-x-0 transition-[translate] duration-[180ms]"
            : "pointer-events-none invisible translate-x-full transition-[translate,visibility] duration-[140ms]",
        )}
        style={widthStyle}
      >
        {/* The shut column keeps whichever panel it had, so closing it does not
            animate a change of contents on the way out. */}
        {kind === "chat" ? (
          // Only while the page is not already showing the chat: the dock
          // here and the one in the workspace share one element, and the
          // workspace's takes over the moment the view switches.
          (mode !== "chat" || !shown) && (
            <>
              <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3 text-sm">
                <span className="font-medium">Chat</span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground ml-auto shrink-0"
                  onClick={closeChatSidebar}
                >
                  <XIcon />
                  <span className="sr-only">Close chat</span>
                </Button>
              </div>
              {shown && <ChatDock className="flex min-h-0 flex-1 flex-col" />}
            </>
          )
        ) : kind === "search" ? (
          <SearchPanel />
        ) : kind === "docs" ? (
          project && <DocsSidebar project={project} />
        ) : (
          <FilesTree />
        )}
      </div>
    </aside>
    </PageGlide>
  )
}

/**
 * Glides the page's column when the side panel opens, closes or changes
 * width. A class for `getSnapshotBeforeUpdate`: where the column was can only
 * be read before React changes the document. A drag keeps the same `layout`,
 * so the page follows the pointer without an animation of its own.
 */
class PageGlide extends React.Component<{ layout: string; children: React.ReactNode }> {
  override getSnapshotBeforeUpdate(previous: { layout: string }): Map<HTMLElement, number> | null {
    if (previous.layout === this.props.layout) return null
    const page = document.getElementById(MAIN_CONTENT_ID)
    return page && new Map(visibleColumns(page).map((el) => [el, centre(el)]))
  }

  override componentDidUpdate(_props: unknown, _state: unknown, before: Map<HTMLElement, number> | null) {
    if (!before) return
    const duration = this.props.layout === "closed" ? MOTION.panelOut : MOTION.panelIn
    const moves = [...before].map(([el, x]) => [el, x - centre(el)] as const)
    for (const [el, dx] of moves) glideFrom(el, dx, duration)
  }

  override render() {
    return this.props.children
  }
}

/** A column's middle: it stays put in the text when the column also narrows. */
function centre(el: HTMLElement): number {
  const { left, width } = el.getBoundingClientRect()
  return left + width / 2
}

/**
 * The edge on the column's left that drags it wider or back. The column sits
 * at the right of the page, so moving the pointer left widens it. Also a
 * focusable separator: the arrow keys step it, Home and End go to either end.
 */
function ResizeHandle({
  label,
  width,
  onResize,
}: {
  label: string
  width: number
  onResize: (width: number) => void
}) {
  const drag = React.useRef<{ x: number; width: number } | null>(null)

  const end = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    document.body.style.removeProperty("cursor")
    document.body.style.removeProperty("user-select")
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={DEFAULT_FILES_TREE_WIDTH}
      aria-valuemax={MAX_FILES_TREE_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize. Double-click for the default width."
      className={cn(
        "group absolute inset-y-0 left-0 z-20 w-1.5 max-md:hidden cursor-col-resize touch-none outline-hidden",
        // The line sits on the column's border, lit while hovered, dragged or focused.
        "after:absolute after:inset-y-0 after:left-0 after:w-0.5 after:transition-colors",
        "hover:after:bg-ucch-active/60 focus-visible:after:bg-ucch-active active:after:bg-ucch-active",
      )}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, width }
        // Kept while the pointer strays off the handle, and no text selected on the way.
        document.body.style.cursor = "col-resize"
        document.body.style.userSelect = "none"
      }}
      onPointerMove={(e) => {
        if (!drag.current) return
        onResize(drag.current.width + (drag.current.x - e.clientX))
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={() => onResize(DEFAULT_FILES_TREE_WIDTH)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 48 : 16
        // Left widens, as a drag to the left does.
        if (e.key === "ArrowLeft") onResize(width + step)
        else if (e.key === "ArrowRight") onResize(width - step)
        else if (e.key === "Home") onResize(DEFAULT_FILES_TREE_WIDTH)
        else if (e.key === "End") onResize(MAX_FILES_TREE_WIDTH)
        else return
        e.preventDefault()
      }}
    />
  )
}
