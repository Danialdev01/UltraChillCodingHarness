"use client"

import * as React from "react"
import { XIcon } from "lucide-react"

import { ChatDock } from "@/components/chat-dock"
import { Button } from "@/components/ui/button"
import { useFilesPanel } from "@/components/files-panel"
import { FilesTree, SearchPanel } from "@/components/on-demand"
import { cn } from "@/lib/utils"
import {
  DEFAULT_FILES_TREE_WIDTH,
  MAX_FILES_TREE_WIDTH,
  clampFilesTreeWidth,
  readFilesTreeWidth,
  writeFilesTreeWidth,
} from "@/lib/files-tree-width"

/** How long the column takes to come in or go out, and the class that says so. */
const SLIDE = "duration-200 ease-out motion-reduce:transition-none"

/**
 * The column to the right of the page: the file tree, or the search results.
 *
 * Below the header rather than beside it, because the header spans the app and a
 * column starting above it would cut the breadcrumb short.
 *
 * It slides rather than appearing, and the two halves of that are why it is
 * built as two elements. The outer one animates its *width*, which is what makes
 * the page beside it widen and narrow smoothly instead of snapping -- the column
 * is a flex sibling of the content, not an overlay, so its width is the
 * content's width too. The inner one is a fixed 18rem and slides by its own
 * width, so the panel travels in from the edge rather than being squashed flat
 * and stretched back out.
 *
 * Mounted whether it is open or not, because an element that is not there cannot
 * animate away. Nothing is paid for that: the tree is fetched by the provider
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
  // Wider for the conversation than for a tree: a thread of prose and code
  // at eighteen rem is a column of wrapped fragments.
  // The file tree's own width, which the person can drag wider. The chat and
  // the search keep their fixed columns.
  // A shut column still holds the tree (see below), so it keeps the tree's
  // width on the way out rather than snapping to the default mid-slide.
  const resizable = sidebar === "files" || sidebar === null
  const [treeWidth, setTreeWidth] = React.useState(DEFAULT_FILES_TREE_WIDTH)
  const [resizing, setResizing] = React.useState(false)
  // Read after mount, so the server and the first paint agree.
  React.useEffect(() => setTreeWidth(readFilesTreeWidth()), [])
  const updateTreeWidth = (next: number) => {
    const width = clampFilesTreeWidth(next)
    setTreeWidth(width)
    writeFilesTreeWidth(width)
  }
  const width = sidebar === "chat" ? "w-[28rem]" : resizable ? "" : "w-72"
  const widthStyle = resizable ? { width: treeWidth } : undefined

  return (
    <aside
      data-slot="right-sidebar"
      data-state={shown ? "open" : "closed"}
      data-panel={sidebar ?? "none"}
      aria-hidden={!shown}
      inert={!shown}
      // min-h-0 so the panel's own scroll container bounds itself against this
      // column rather than growing it.
      className={cn(
        "relative hidden min-h-0 shrink-0 overflow-hidden transition-[width] md:block",
        SLIDE,
        // A drag follows the pointer; easing each step would trail behind it.
        resizing && "transition-none",
        shown ? width : "w-0",
      )}
      style={shown ? widthStyle : undefined}
    >
      {resizable && shown && (
        <ResizeHandle
          width={treeWidth}
          onResize={updateTreeWidth}
          onResizingChange={setResizing}
        />
      )}
      <div
        className={cn(
          "bg-sidebar text-sidebar-foreground flex h-full min-h-0 flex-col overflow-hidden border-l transition-transform",
          SLIDE,
          width,
          shown ? "translate-x-0" : "translate-x-full",
        )}
        style={widthStyle}
      >
        {/* The shut column keeps whichever panel it had, so closing it does not
            animate a change of contents on the way out. */}
        {sidebar === "chat" ? (
          // Only while the page is not already showing the chat: the dock
          // here and the one in the workspace share one element, and the
          // workspace's takes over the moment the view switches.
          mode !== "chat" && (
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
              <ChatDock className="flex min-h-0 flex-1 flex-col" />
            </>
          )
        ) : sidebar === "search" ? (
          <SearchPanel />
        ) : (
          <FilesTree />
        )}
      </div>
    </aside>
  )
}

/**
 * The edge on the column's left that drags it wider or back. The column sits
 * at the right of the page, so moving the pointer left widens it. Also a
 * focusable separator: the arrow keys step it, Home and End go to either end.
 */
function ResizeHandle({
  width,
  onResize,
  onResizingChange,
}: {
  width: number
  onResize: (width: number) => void
  onResizingChange: (resizing: boolean) => void
}) {
  const drag = React.useRef<{ x: number; width: number } | null>(null)

  const end = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    onResizingChange(false)
    document.body.style.removeProperty("cursor")
    document.body.style.removeProperty("user-select")
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize file tree"
      aria-valuemin={DEFAULT_FILES_TREE_WIDTH}
      aria-valuemax={MAX_FILES_TREE_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize. Double-click for the default width."
      className={cn(
        "group absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize touch-none outline-hidden",
        // The line sits on the column's border, lit while hovered, dragged or focused.
        "after:absolute after:inset-y-0 after:left-0 after:w-0.5 after:transition-colors",
        "hover:after:bg-ucch-active/60 focus-visible:after:bg-ucch-active active:after:bg-ucch-active",
      )}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, width }
        onResizingChange(true)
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
