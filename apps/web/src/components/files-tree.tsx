"use client"

import { carriesResource, readResourceDrag } from "@/lib/resources-api"
import * as React from "react"
import {
  ChevronRightIcon,
  ClipboardPasteIcon,
  CopyIcon,
  DownloadIcon,
  FilePlusIcon,
  FolderPlusIcon,
  FolderTreeIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  Share2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { FileTypeIcon } from "@/components/file-type-icon"
import { TreeRowsSkeleton } from "@/components/page-skeletons"
import { TREE_FONT_SIZE, treeMetrics, treeMetricsStyle } from "@/lib/tree-font-size"
import { visibleTreeRows } from "@/lib/file-tree"
import { primeCollab } from "@/lib/collab"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { NameDialog } from "@/components/on-demand"
import { ShareFilesDialog } from "@/components/share-files-dialog"
import { workspaceSettingsPageHref } from "@/lib/sections"
import { cn } from "@/lib/utils"
import { dirname, isFolder } from "@/lib/files-api"
import { movableInto } from "@/lib/file-drop"
import { DRAG_TYPE, useFilesPanel, type FilesPanelContextValue } from "@/components/files-panel"

/**
 * The tree's font size, from the browser preference, kept current while the
 * tree is open. The default until mount, so the server and the first paint
 * agree.
 */
function useTreeFontSize(): number {
  const [size, setSize] = React.useState(TREE_FONT_SIZE.defaultSize)
  React.useEffect(() => {
    setSize(TREE_FONT_SIZE.read())
    return TREE_FONT_SIZE.watch(setSize)
  }, [])
  return size
}

/**
 * Whether the F of a Shift+F is still held down. Shift+F opens the name row
 * for a folder at once, and the row's input takes focus, so the rest of the
 * chord -- N for a file, and F's own key repeat -- arrives at the input, which
 * reads this to tell the chord from a name being typed. Cleared on F's keyup
 * or when the window loses focus (the keyup then never arrives).
 */
let createChordHeld = false

function holdCreateChord() {
  if (createChordHeld) return
  createChordHeld = true
  const release = (e: Event) => {
    if (e instanceof KeyboardEvent && e.code !== "KeyF") return
    createChordHeld = false
    window.removeEventListener("keyup", release, true)
    window.removeEventListener("blur", release)
  }
  window.addEventListener("keyup", release, true)
  window.addEventListener("blur", release)
}

/**
 * The file tree: the sidebar's contents, not the sidebar itself.
 *
 * The column it sits in -- and the animation that brings it in -- belong to
 * `RightSidebar`, which it shares with the search panel. This is only the tree,
 * its toolbar, and the header naming the project.
 *
 * Its own module, loaded on demand (`on-demand.tsx`): the state it shows
 * lives in `FilesPanelProvider`, which every page needs, but the rows and
 * their drag-and-drop are needed only once the tree is opened.
 */
export function FilesTree() {
  const treeFontSize = useTreeFontSize()
  const rowHeight = treeMetrics(treeFontSize).rowHeight
  const panel = useFilesPanel()
  // A file is about to be opened from here: have the live connection ready.
  React.useEffect(() => primeCollab(), [])
  const {
    project,
    readOnly,
    closeFiles,
    tree,
    treeLoading,
    treeLoaded,
    treeError,
    treeTruncated,
    refreshTree,
    creating,
    createTarget,
    beginCreate,
    selectedPaths,
    askDelete,
    dropTarget,
    clipboard,
    paste,
    expanded,
    dirty,
    changed,
    loadingFiles,
  } = panel

  // The rows read the panel through this at event time rather than through
  // the context: every keystroke, save or selection changes the context, and
  // a row that subscribed to it would re-render with each one.
  const panelRef = React.useRef(panel)
  panelRef.current = panel

  // Naming something inside a shut folder would put the input out of sight,
  // and so would the node it creates. Opening it here rather than forcing it
  // open also means it stays open afterwards, showing what was made.
  React.useEffect(() => {
    if (creating !== null && createTarget) panelRef.current.setExpanded(createTarget, true)
  }, [creating, createTarget])

  const visible = React.useMemo(() => visibleTreeRows(tree, expanded), [tree, expanded])

  // Where the name input sits among the rows: first at the root, otherwise
  // right under its folder -- once that folder is open and on screen.
  const inputAt = React.useMemo(() => {
    if (creating === null) return -1
    if (createTarget === "") return 0
    const i = visible.findIndex((row) => row.path === createTarget)
    return i !== -1 && visible[i]!.open ? i + 1 : -1
  }, [creating, createTarget, visible])
  const rowCount = visible.length + (inputAt === -1 ? 0 : 1)
  const inputDepth = inputAt <= 0 ? 0 : visible[inputAt - 1]!.depth + 1

  // Only the rows in view (and a screen's worth either side) are mounted.
  const scrollerRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLUListElement>(null)
  const [range, setRange] = React.useState({ start: 0, end: INITIAL_ROWS })
  const measure = React.useCallback(() => {
    const scroller = scrollerRef.current
    const list = listRef.current
    if (!scroller || !list) return
    const listTop =
      list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    const top = scroller.scrollTop - listTop
    const overscan = Math.ceil(scroller.clientHeight / rowHeight)
    const start = Math.max(0, Math.floor(top / rowHeight) - overscan)
    const end = Math.ceil((top + scroller.clientHeight) / rowHeight) + overscan
    setRange((current) => (current.start === start && current.end === end ? current : { start, end }))
  }, [rowHeight])

  const frame = React.useRef<number | null>(null)
  const onScroll = React.useCallback(() => {
    if (frame.current !== null) return
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      measure()
    })
  }, [measure])
  React.useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
    },
    [],
  )

  React.useLayoutEffect(() => {
    measure()
    const scroller = scrollerRef.current
    if (!scroller) return
    const observer = new ResizeObserver(() => measure())
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [measure, rowCount, treeError])

  // A name input out of view would never mount, and so never take focus:
  // bring its row on screen when one is opened.
  React.useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const list = listRef.current
    if (inputAt === -1 || !scroller || !list) return
    const listTop =
      list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    const rowTop = listTop + inputAt * rowHeight
    if (rowTop < scroller.scrollTop) scroller.scrollTop = rowTop
    else if (rowTop + rowHeight > scroller.scrollTop + scroller.clientHeight)
      scroller.scrollTop = rowTop + rowHeight - scroller.clientHeight
    measure()
  }, [inputAt, rowHeight, measure])

  const start = Math.min(range.start, rowCount)
  const end = Math.min(range.end, rowCount)
  const rows: React.ReactNode[] = []
  for (let i = start; i < end; i++) {
    if (i === inputAt) {
      rows.push(<NameInput key="\0name-input" kind={creating!} depth={inputDepth} />)
      continue
    }
    const row = visible[inputAt !== -1 && i > inputAt ? i - 1 : i]!
    if (row.folder) {
      rows.push(
        <FolderRow
          key={row.path}
          name={row.name}
          full={row.path}
          depth={row.depth}
          open={row.open}
          active={selectedPaths.has(row.path)}
          dropping={dropTarget === row.path}
          panelRef={panelRef}
        />,
      )
    } else {
      // Your own unsaved edit wins over the agent's: it is the later of the
      // two, and it is the one that is still only in this browser.
      const mark = dirty.has(row.path) ? "MM" : changed.has(row.path) ? "MA" : null
      rows.push(
        <FileRow
          key={row.path}
          name={row.name}
          full={row.path}
          depth={row.depth}
          active={selectedPaths.has(row.path)}
          mark={mark}
          loading={loadingFiles.has(row.path)}
          panelRef={panelRef}
        />,
      )
    }
  }

  return (
    <>
      {/* h-10 matches the editor's tab strip, so the two line up across the
          page and their bottom borders read as one rule. */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-4">
        <FolderTreeIcon className="size-4 shrink-0" />
        <span className="flex-1 truncate text-sm font-medium">{project?.name ?? ""}</span>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          onClick={refreshTree}
          title="Reload the file tree"
        >
          <RefreshCwIcon className={cn(treeLoading && "animate-spin")} />
          <span className="sr-only">Reload</span>
        </Button>
        <Button variant="ghost" size="icon" className="size-6 shrink-0" onClick={closeFiles}>
          <XIcon />
          <span className="sr-only">Close files</span>
        </Button>
      </div>

        <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5">
          <span className="text-muted-foreground flex-1 truncate px-2 text-xs">
            {createTarget || "Project root"}
          </span>
          {!readOnly && <><Button
            variant="ghost"
            size="icon"
            className="size-6 shrink-0"
            onClick={() => beginCreate("file")}
            title="New file (Shift+F+N)"
          >
            <FilePlusIcon />
            <span className="sr-only">New file</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-6 shrink-0"
            onClick={() => beginCreate("folder")}
            title="New folder (Shift+F)"
          >
            <FolderPlusIcon />
            <span className="sr-only">New folder</span>
          </Button></>}
        </div>

      {/* Focusable so the tree's keys have somewhere to land: a click on a
          row puts focus inside, and the key bubbles up here. Keeping the
          handler on the tree rather than the window means Delete in the
          editor stays an edit and Shift+F stays a capital F. */}
      <div
        ref={scrollerRef}
        onScroll={onScroll}
        className={cn(
          "min-h-0 flex-1 overflow-auto outline-hidden",
          // VS Code's explorer density: every measure is a variable set below
          // from the font-size preference (`treeMetrics`), which at the 13px
          // default is a 22px row with a 16px icon. A row is exactly its line
          // tall, with nothing above or below it, so the hover and the
          // selection fill it edge to edge and rows sit flush -- which is also
          // what lets the list mount only the rows in view. The weight stays
          // normal when selected, so picking a row never reflows its name.
          "[&_[data-sidebar=menu-button]]:h-(--tree-row-height) [&_[data-sidebar=menu-button]]:leading-(--tree-row-height) [&_[data-sidebar=menu-button]]:py-0 [&_[data-sidebar=menu-button]]:gap-0 [&_[data-sidebar=menu-button]]:rounded-none [&_[data-sidebar=menu-button]]:font-normal! [&_[data-sidebar=menu-button]]:text-(length:--tree-font-size)",
          // Nesting is drawn inside the row: its left padding grows by one
          // indent a level (the depth is set on the item), so rows still run
          // the sidebar's full width. Inset focus ring: the scroller would clip
          // one drawn outside a full-width row.
          "[&_[data-sidebar=menu-button]]:pr-(--tree-pad-x) [&_[data-sidebar=menu-button]]:pl-[calc(var(--tree-pad-x)+var(--tree-indent)*var(--ucch-tree-depth,0))] [&_[data-sidebar=menu-button]]:focus-visible:ring-inset",
          "[&_[data-sidebar=menu-button]_[data-file-icon]]:size-(--tree-icon-size) [&_[data-sidebar=menu-button]_[data-file-icon]]:mr-(--tree-gap-label) [&_[data-tree-chevron]_svg]:size-(--tree-chevron-glyph)",
          dropTarget === "" && "bg-ucch-active-bg/30",
        )}
        style={treeMetricsStyle(treeFontSize) as React.CSSProperties}
        tabIndex={0}
        // The tree itself is the root: a drop that no folder row claimed --
        // on a file, in a gap, on the empty space below -- lands at the top.
        {...dropHandlers({ folder: "", panelRef })}
        onKeyDown={(e) => {
          // The name input owns its own keys.
          if (e.target instanceof HTMLInputElement || readOnly) return
          // Paste what Copy put aside into the selected folder, or the root.
          if (e.code === "KeyV" && (e.ctrlKey || e.metaKey) && !e.altKey && clipboard.length > 0) {
            e.preventDefault()
            void paste(createTarget)
            return
          }
          if (e.key === "Delete") {
            if (selectedPaths.size === 0) return
            e.preventDefault()
            askDelete([...selectedPaths])
            return
          }
          // Shift+F names a new folder; Shift+F+N (N pressed with F still
          // held) or Alt+Shift+F a new file -- where a click on the toolbar
          // button would put it: inside the selected folder, or at the root.
          // The N lands on the name input, which switches the kind (see
          // `createChordHeld`). `code` rather than `key`: with Alt held some
          // layouts report a different character for the same physical key.
          if (e.code === "KeyF" && e.shiftKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault()
            if (!e.altKey) holdCreateChord()
            beginCreate(e.altKey ? "file" : "folder")
          }
        }}
      >
        {/* Its own tooltip group, so each row waits the full delay: the
            app's group opens at once, and one right after another would too. */}
        <ReadOnlyTree value={readOnly}>
        <TooltipProvider delay={NAME_TOOLTIP_DELAY} timeout={0}>
          <SidebarGroup className="p-0">
            <SidebarGroupLabel className="h-(--tree-row-height) rounded-none px-(--tree-pad-x) text-[11px] font-normal tracking-[0.04em] uppercase">
              Files
            </SidebarGroupLabel>
            <SidebarGroupContent>
              {treeError && (
                <p role="alert" className="text-destructive px-2 py-1 text-xs">
                  {treeError}
                </p>
              )}

              {/* Every row is the same height, so the rows out of view are
                  padding: the scrollbar is right without their elements. */}
              <SidebarMenu
                ref={listRef}
                style={{ paddingTop: start * rowHeight, paddingBottom: (rowCount - end) * rowHeight }}
              >
                {rows}
              </SidebarMenu>

              {tree.length === 0 && !treeLoaded && !treeError && <TreeRowsSkeleton rows={8} dense />}
              {tree.length === 0 && treeLoaded && !treeLoading && !treeError && (
                // An empty workspace is a real answer, not a failure: a project
                // created before the clone reactor has nothing on disk yet.
                <p className="text-muted-foreground px-2 py-2 text-xs">
                  This workspace is empty. Add a file with the buttons above, drop files here from
                  your computer, or ask the agent to create one.
                </p>
              )}
              {treeTruncated && (
                <p className="text-muted-foreground px-2 py-2 text-xs">
                  Only the first few thousand files are listed.
                </p>
              )}
            </SidebarGroupContent>
          </SidebarGroup>
        </TooltipProvider>
        </ReadOnlyTree>
      </div>
    </>
  )
}

/** How many rows are mounted before the scroller has been measured: a tall screen's worth. */
const INITIAL_ROWS = 80

/** The panel as the rows read it: the latest value, at the moment an event needs it. */
type PanelRef = React.RefObject<FilesPanelContextValue>

/** The row you type a new name into, committed with Enter and dropped with Escape. */
function NameInput({ kind, depth }: { kind: "file" | "folder"; depth: number }) {
  const { commitCreate, cancelCreate, beginCreate } = useFilesPanel()

  return (
    <SidebarMenuItem style={depthStyle(depth)}>
      <GuideLines depth={depth} />
      <div className="flex h-(--tree-row-height) items-center pr-(--tree-pad-x) pl-[calc(var(--tree-pad-x)+var(--tree-indent)*var(--ucch-tree-depth,0))]">
        <ChevronColumn />
        {/* The default of its kind: there is no name to pick a better one by yet. */}
        <FileTypeIcon
          name=""
          kind={kind}
          className="mr-(--tree-gap-label) size-(--tree-icon-size) shrink-0"
        />
        <input
          autoFocus
          data-own-text-size
          placeholder={kind === "folder" ? "folder name" : "file name"}
          className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-(length:--tree-font-size) outline-hidden"
          onKeyDown={(e) => {
            // The rest of a Shift+F chord, while nothing is typed yet: F's
            // key repeat is not a name, and N turns the folder into a file.
            if (createChordHeld && e.currentTarget.value === "") {
              if (e.code === "KeyF") {
                e.preventDefault()
                return
              }
              if (e.code === "KeyN") {
                e.preventDefault()
                beginCreate("file")
                return
              }
            }
            if (e.key !== "Enter" && e.key !== "Escape") return
            // Without this the keypress carries on to whatever gains focus
            // next -- and for a new file that is the editor, which takes the
            // Enter as a newline and opens the file with a blank line in it.
            e.preventDefault()
            if (e.key === "Enter") commitCreate(e.currentTarget.value)
            else cancelCreate()
          }}
          // Clicking away is a cancel: an empty half-typed row left behind
          // would be a node that does not exist anywhere.
          onBlur={cancelCreate}
        />
      </div>
    </SidebarMenuItem>
  )
}

/**
 * What a row does when picked up: it carries itself, or the whole selection
 * when it is part of one, so a set built with ctrl-clicks moves together.
 * `dragend` fires on the source however the drag finished, which makes it the
 * one place to clear the state whether the drop landed, missed, or was
 * cancelled with Escape.
 */
function dragHandlers(
  full: string,
  panelRef: PanelRef,
): Pick<React.HTMLAttributes<HTMLElement>, "draggable" | "onDragStart" | "onDragEnd"> {
  return {
    draggable: true,
    onDragStart: (e) => {
      const { selectedPaths, setDragging } = panelRef.current
      const paths = selectedPaths.has(full) ? [...selectedPaths] : [full]
      e.dataTransfer.setData(DRAG_TYPE, paths.join("\n"))
      // Move within the tree; copy for the chat, which mentions the paths.
      e.dataTransfer.effectAllowed = "copyMove"
      setDragging(paths)
    },
    onDragEnd: () => {
      const { setDragging, setDropTarget } = panelRef.current
      setDragging(null)
      setDropTarget(null)
    },
  }
}

/**
 * What a folder (or the root) does while a row is dragged over it.
 *
 * Three things are taken: this app's own rows (a move), a row from the
 * sidebar's Resources (a copy), and files dragged in from the desktop (an
 * upload, never over an existing name). The events stop here so the tree underneath a folder
 * does not also light up as the root. `onHover` runs on each move over a
 * folder that would accept the drop, and `onLeave` when it is left or
 * dropped on, so a row can open itself after a moment.
 */
function dropHandlers({
  folder,
  panelRef,
  onHover,
  onLeave,
}: {
  folder: string
  panelRef: PanelRef
  onHover?: () => void
  onLeave?: () => void
}): Pick<React.HTMLAttributes<HTMLElement>, "onDragOver" | "onDragLeave" | "onDrop"> {
  return {
    onDragOver: (e) => {
      const { dragging, dropTarget, setDropTarget, readOnly } = panelRef.current
      if (readOnly) return
      // A row from the sidebar's Resources, or files from the desktop:
      // always a copy, into any folder.
      if (carriesResource(e.dataTransfer) || carriesDesktopFiles(e.dataTransfer)) {
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "copy"
        if (dropTarget !== folder) setDropTarget(folder)
        onHover?.()
        return
      }
      if (!dragging || !e.dataTransfer.types.includes(DRAG_TYPE)) return
      e.preventDefault()
      e.stopPropagation()
      const allowed = movableInto(dragging, folder).length > 0
      e.dataTransfer.dropEffect = allowed ? "move" : "none"
      if (!allowed) {
        if (dropTarget === folder) setDropTarget(null)
        return
      }
      if (dropTarget !== folder) setDropTarget(folder)
      onHover?.()
    },
    onDragLeave: (e) => {
      // Moving between the row's own children is not leaving it.
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
      onLeave?.()
      const { dropTarget, setDropTarget } = panelRef.current
      if (dropTarget === folder) setDropTarget(null)
    },
    onDrop: (e) => {
      const { dragging, setDropTarget, move, copyResource, uploadFiles, readOnly } = panelRef.current
      if (readOnly) return
      const resource = readResourceDrag(e.dataTransfer)
      if (resource) {
        e.preventDefault()
        e.stopPropagation()
        onLeave?.()
        setDropTarget(null)
        void copyResource(resource, folder)
        return
      }
      if (carriesDesktopFiles(e.dataTransfer)) {
        e.preventDefault()
        e.stopPropagation()
        onLeave?.()
        setDropTarget(null)
        void uploadFiles(e.dataTransfer.files, folder)
        return
      }
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
      e.preventDefault()
      e.stopPropagation()
      onLeave?.()
      setDropTarget(null)
      const carried = e.dataTransfer.getData(DRAG_TYPE)
      const paths = carried ? carried.split("\n") : dragging
      if (paths && paths.length > 0) void move(paths, folder)
    },
  }
}

/** Files dragged in from outside the browser, rather than a row of this app. */
function carriesDesktopFiles(dataTransfer: DataTransfer): boolean {
  return dataTransfer.types.includes("Files")
}

/**
 * The fixed column at the start of a row that a folder's chevron is centred
 * in. Files and the name input keep it empty, so every icon at one depth
 * lines up.
 */
function ChevronColumn({ children }: { children?: React.ReactNode }) {
  return (
    <span
      data-tree-chevron
      aria-hidden
      className="mr-(--tree-gap-chevron) flex size-(--tree-chevron-size) shrink-0 items-center justify-center"
    >
      {children}
    </span>
  )
}

/** The depth a tree row, and the guide under its children, indent by. */
function depthStyle(depth: number): React.CSSProperties {
  return { "--ucch-tree-depth": depth } as React.CSSProperties
}

/**
 * The guide line under each open folder's chevron, running down beside its
 * contents: one per level a row is nested, drawn in the row itself now that
 * the rows are a flat list rather than nested ones.
 */
function GuideLines({ depth }: { depth: number }) {
  const lines: React.ReactNode[] = []
  for (let level = 0; level < depth; level++) {
    lines.push(
      <span
        key={level}
        aria-hidden
        className="bg-sidebar-border pointer-events-none absolute inset-y-0 z-10 w-px opacity-60"
        style={{
          left: `calc(var(--tree-pad-x) + var(--tree-indent) * ${level} + var(--tree-chevron-size) / 2)`,
        }}
      />,
    )
  }
  return lines
}

/** The pointer or focus resting on a row, rather than passing over it. */
function useIntent(act: () => void) {
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => () => clearTimeout(timer.current), [])
  const start = () => {
    clearTimeout(timer.current)
    timer.current = setTimeout(act, 100)
  }
  const stop = () => clearTimeout(timer.current)
  return { onMouseEnter: start, onMouseLeave: stop, onFocus: start, onBlur: stop }
}

/**
 * A file's row. Memoised on what it shows, so a change elsewhere in the
 * panel -- a keystroke in the editor, another row selected -- leaves it be.
 */
const FileRow = React.memo(function FileRow({
  name,
  full,
  depth,
  active,
  mark,
  loading,
  panelRef,
}: {
  name: string
  full: string
  depth: number
  active: boolean
  mark: "MM" | "MA" | null
  loading: boolean
  panelRef: PanelRef
}) {
  const edited = mark === "MM"
  const intent = useIntent(() => panelRef.current.prefetchFile(full))

  return (
    <SidebarMenuItem style={depthStyle(depth)}>
      <GuideLines depth={depth} />
      <RowHover name={name}>
        {/* A plain click opens the file; with a modifier held it only changes
            the selection, so building a set to delete does not open each one. */}
        <SidebarMenuButton
          isActive={active}
          {...dragHandlers(full, panelRef)}
          {...intent}
          onClick={(e) => {
            const { selectRow, openFile } = panelRef.current
            if (e.shiftKey || e.ctrlKey || e.metaKey) {
              selectRow(full, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey })
              return
            }
            openFile(full)
          }}
        >
          {/* No chevron, but its column: the icon lines up with its sibling
              folders' icons rather than with their chevrons. */}
          <ChevronColumn />
          {/* The Material icon for the type, which is also what says an image
              or a PDF will open into a preview rather than the editor. */}
          <FileTypeIcon name={name} />
          <span className="truncate">{name}</span>
          {loading && <Loader2Icon className="ml-auto size-3 animate-spin" />}
          {mark && !loading && (
            <span
              // In flow at the end of the row rather than absolutely placed,
              // so a long filename truncates before it instead of running
              // underneath it.
              className={cn(
                "ml-auto shrink-0 pr-4 font-mono text-[10px] font-medium group-hover/row:opacity-0 group-focus-within/row:opacity-0",
                edited ? "text-ucch-active" : "text-warning",
              )}
            >
              {mark}
              <span className="sr-only">
                {edited ? " modified by you" : " modified by the agent"}
              </span>
            </span>
          )}
        </SidebarMenuButton>
        <RowMenu full={full} kind="file" />
      </RowHover>
    </SidebarMenuItem>
  )
})

/**
 * One row and its ⋯, as a hover group of their own.
 *
 * Not the menu item's `group/menu-item`: a folder's item holds its children
 * too, and a group-hover matches any hovered ancestor, so hovering a row
 * inside an open folder would light up the folder's ⋯ -- and hovering the
 * folder, every ⋯ inside it.
 *
 * Also the tooltip that shows the row's full name after a long hover.
 */
function RowHover({ name, children }: { name: string; children: React.ReactNode }) {
  // Armed the first time the pointer or focus reaches the row, and kept so.
  // The pointer crosses the row before it can reach the ⋯, and Tab lands on
  // the row's own button before the ⋯, so the real menu is always mounted by
  // the time anyone uses it.
  const [armed, setArmed] = React.useState(false)
  const arm = armed ? undefined : () => setArmed(true)
  return (
    <Tooltip>
      <TooltipTrigger
        delay={NAME_TOOLTIP_DELAY}
        render={<div className="group/row relative" />}
        onPointerEnter={arm}
        onFocus={arm}
      >
        <RowArmed.Provider value={armed}>{children}</RowArmed.Provider>
      </TooltipTrigger>
      {/* The whole name, for one the row cuts short with an ellipsis. */}
      <TooltipContent side="bottom" align="start" className="max-w-sm wrap-anywhere">
        {name}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * How long a row is hovered before its name shows in a tooltip: long enough
 * that sweeping the pointer down the tree never flashes one.
 */
const NAME_TOOLTIP_DELAY = 2_000

/**
 * The ⋯ on a row, shown on hover: what can be done to it -- or, when it is
 * part of a selection, to everything selected. Rename needs one row; the
 * rest take many. A folder downloads as a .zip and shares as a link to every
 * file in it; Copy works on files, so folders in a selection are left out of
 * it. A folder's Paste lands inside it, a file's beside it.
 */
function RowMenu({ full, kind }: { full: string; kind: "file" | "folder" }) {
  // Until the row is reached, a button that looks the same and does nothing:
  // a folder of thousands of files would otherwise mount a menu (and its
  // subscription to the whole panel) for every one of them.
  const readOnly = React.useContext(ReadOnlyTree)
  const armed = React.useContext(RowArmed)
  if (readOnly) return null
  if (!armed) {
    return (
      <SidebarMenuAction
        className={ROW_MENU_CLASS}
        aria-label={`${full.slice(full.lastIndexOf("/") + 1)} actions`}
        aria-haspopup="menu"
        tabIndex={-1}
      >
        <MoreHorizontalIcon />
      </SidebarMenuAction>
    )
  }
  return <RowMenuLive full={full} kind={kind} />
}

/** The files are only shown (`readOnly`): no row has actions. */
const ReadOnlyTree = React.createContext(false)

/** Whether a row has been hovered or focused yet, so its ⋯ menu is worth mounting. */
const RowArmed = React.createContext(false)

const ROW_MENU_CLASS = cn(
  "top-1/2 right-1 size-(--tree-row-height) -translate-y-1/2 [&>svg]:size-3.5",
  "group-focus-within/row:opacity-100 group-hover/row:opacity-100 data-[popup-open]:opacity-100 md:opacity-0",
)

function RowMenuLive({ full, kind }: { full: string; kind: "file" | "folder" }) {
  const { project, tree, selectedPaths, askDelete, rename, download, copyToClipboard, clipboard, paste } =
    useFilesPanel()
  const [dialog, setDialog] = React.useState<"rename" | "share" | null>(null)
  // Fixed when the menu opens, so the dialog it opens keeps its paths even
  // if the selection changes behind it.
  const [targets, setTargets] = React.useState<string[]>([full])
  const files = targets.filter((p) => !isFolder(tree, p))
  const single = targets.length === 1
  const name = full.slice(full.lastIndexOf("/") + 1)
  const manageHref = project?.workspaceHash ? workspaceSettingsPageHref(project.workspaceHash, "sharing") : undefined

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) setTargets(selectedPaths.has(full) && selectedPaths.size > 1 ? [...selectedPaths] : [full])
        }}
      >
        <DropdownMenuTrigger
          render={
            <SidebarMenuAction className={ROW_MENU_CLASS} aria-label={`${name} actions`} />
          }
        >
          <MoreHorizontalIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-44">
          {!single && (
            <div className="text-muted-foreground px-2 py-1 text-xs">{targets.length} selected</div>
          )}
          {single && (
            <DropdownMenuItem onClick={() => setDialog("rename")}>
              <PencilIcon /> Rename…
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => download(targets)}>
            <DownloadIcon /> {single && kind === "folder" ? "Download as .zip" : "Download"}
          </DropdownMenuItem>
          {kind === "file" && (
            <DropdownMenuItem disabled={files.length === 0} onClick={() => copyToClipboard(files)}>
              <CopyIcon /> Copy
            </DropdownMenuItem>
          )}
          {clipboard.length > 0 && (
            <DropdownMenuItem onClick={() => void paste(kind === "folder" ? full : dirname(full))}>
              <ClipboardPasteIcon /> Paste {kind === "folder" ? "into folder" : "here"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => setDialog("share")}>
            <Share2Icon /> Share…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => askDelete(targets)}>
            <Trash2Icon /> Delete{single ? "…" : ` ${targets.length}…`}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {dialog === "rename" && (
        <NameDialog
          title={`Rename ${name}`}
          icon={PencilIcon}
          initial={name}
          submitLabel="Rename"
          description="The new name, in the same folder."
          onClose={(open) => !open && setDialog(null)}
          onSubmit={async (next) => {
            await rename(full, next.trim())
          }}
        />
      )}
      {dialog === "share" && project && (
        <ShareFilesDialog
          paths={targets}
          folder={single && kind === "folder"}
          create={{ target: project.hash }}
          manageHref={manageHref}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  )
}

/** A folder's row; its contents are rows of their own, listed after it. Memoised like `FileRow`. */
const FolderRow = React.memo(function FolderRow({
  name,
  full,
  depth,
  open,
  active,
  dropping,
  panelRef,
}: {
  name: string
  full: string
  depth: number
  open: boolean
  active: boolean
  dropping: boolean
  panelRef: PanelRef
}) {
  // Hovering a shut folder with a drag for a moment opens it, so a drop can
  // reach something inside without letting go first.
  const expandTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearExpand = React.useCallback(() => {
    if (expandTimer.current) clearTimeout(expandTimer.current)
    expandTimer.current = null
  }, [])
  React.useEffect(() => clearExpand, [clearExpand])

  return (
    <SidebarMenuItem style={depthStyle(depth)}>
      <GuideLines depth={depth} />
      {/* Clicking a folder both toggles it and selects it -- the selection
          is what says where a new file or folder will be created, so it has
          to be settable without opening anything. With a modifier held it
          only joins the selection: toggling too would shift every row below
          it while a range is being picked. */}
      <RowHover name={name}>
        <SidebarMenuButton
          isActive={active}
          aria-expanded={open}
          className={cn(dropping && "ring-ucch-active bg-ucch-active-bg/60 ring-1 ring-inset")}
          {...dragHandlers(full, panelRef)}
          {...dropHandlers({
            folder: full,
            panelRef,
            onHover: () => {
              if (!open && !expandTimer.current) {
                expandTimer.current = setTimeout(() => panelRef.current.setExpanded(full, true), 600)
              }
            },
            onLeave: clearExpand,
          })}
          onClick={(e) => {
            const { selectRow, setExpanded } = panelRef.current
            const modified = e.shiftKey || e.ctrlKey || e.metaKey
            if (!modified) setExpanded(full, !open)
            selectRow(full, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey })
          }}
        >
          <ChevronColumn>
            <ChevronRightIcon className={cn("transition-transform", open && "rotate-90")} />
          </ChevronColumn>
          <FileTypeIcon name={name} kind={open ? "folder-open" : "folder"} />
          <span className="truncate">{name}</span>
        </SidebarMenuButton>
        <RowMenu full={full} kind="folder" />
      </RowHover>
    </SidebarMenuItem>
  )
})
