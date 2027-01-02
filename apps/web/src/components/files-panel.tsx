"use client"

import {
  copyResourceIntoProject,
  fetchResourceText,
  resourceKeys,
  saveResourceText,
  type ResourceDragPayload,
} from "@/lib/resources-api"
import { parseResourceTab } from "@/lib/resource-tabs"
import * as React from "react"
import { isCancelledError, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  basename,
  copyEntry,
  createEntry,
  deleteEntry,
  downloadUrl,
  FileConflictError,
  folderZipUrl,
  fetchFileVersion,
  fetchTree,
  isFolder,
  moveEntry,
  saveFile,
  uploadIntoProject,
  type FileNode,
} from "@/lib/files-api"
import { targetOf, type ProjectTarget } from "@/lib/project-target"
import { startFileTiming } from "@/lib/editor-timing"
import { fileDocumentName, warmDocument } from "@/lib/collab-name"
import { saveData } from "@/components/prefetch"
import { projectQueries, treeKey } from "@/lib/queries/project-data"
import { qk } from "@/lib/query-keys"
import { movableInto } from "@/lib/file-drop"
import { isPreviewable } from "@ucch/protocol/plain"
import { isOfficeFile } from "@/lib/office"
import { isCollaboraFile } from "@/lib/collabora"
import type { Project } from "@/lib/session"
import { isOwnChange, useProjectEvents, useToast } from "@/lib/realtime"
import { codeReference, type CodeReference } from "@/lib/code-chat"
import { panelKeyOf, PanelStore, unsavedPaths, type DocLocation, type Sidebar, type ViewMode } from "@/lib/panel-state"
import { timeOpening } from "@/lib/vitals"


/** The transfer type a row drag carries, so a folder ignores anything else dropped on it. */
export const DRAG_TYPE = "application/x-ucch-file"

export type { Sidebar, ViewMode }

export interface FilesPanelContextValue {
  /** Whose panel this is (`panelKeyOf`); null while no project is open. */
  panelKey: string | null
  project: Project | null
  /** The files are on a person's computer, which shows them and takes no changes from here. */
  readOnly: boolean

  /**
   * The right-hand column: one slot, several possible contents.
   *
   * One rather than two columns because two eighteen-rem panels either side of
   * a conversation leave it unreadable on anything but a very wide screen --
   * and because the tree and the search results answer the same question from
   * different ends, so wanting both at once is rare.
   */
  sidebar: Sidebar | null
  filesOpen: boolean
  searchOpen: boolean
  openFiles: (project: Project) => void
  closeFiles: () => void
  openSearch: () => void
  closeSearch: () => void
  /** The documentation's pages, diagrams and variables, in the same column. */
  docsOpen: boolean
  openDocs: () => void
  closeDocs: () => void
  /** What the documentation view shows, or was last left on. */
  doc: DocLocation
  setDoc: (next: DocLocation) => void
  /**
   * The conversation, docked beside the editor.
   *
   * The same chat as the chat view -- one socket, one thread, one draft --
   * shown in the column instead of the page, so a prompt can run while you
   * keep editing. Opened by `:chat` from the editor, or by hand.
   */
  openChatSidebar: () => void
  closeChatSidebar: () => void
  /** Names the project a page is showing, without opening the tree for it. */
  setCurrentProject: (project: Project) => void
  /** The page of that panel has gone: nothing is open until another names itself. */
  leaveProject: (panelKey: string) => void
  /** A newer copy of the project already named (a rename, a preview port), changing nothing else. */
  updateCurrentProject: (project: Project) => void
  /**
   * Whether a project's page is on screen, so the file view can be shown.
   * `project` alone does not say: it outlives the page, for the tabs.
   */
  onProjectPage: boolean
  setOnProjectPage: (on: boolean) => void

  mode: ViewMode
  setMode: (mode: ViewMode) => void

  tabs: readonly string[]
  activeTab: string | null
  openFile: (path: string) => void
  /** Reads a text file the pointer rests on, so a click finds it here. One at a time. */
  prefetchFile: (path: string) => void
  selectTab: (path: string) => void
  closeTab: (path: string) => void
  /** Drops every tab. Buffers stay, so unsaved work survives the sweep. */
  closeAllTabs: () => void

  /**
   * What the terminal view has open, reported by the view itself.
   *
   * The shells are the terminal's own state -- each is a socket subscription
   * it holds -- so rather than lift them here, the view tells the shell how
   * many there are and how to close them, and the header can act on that
   * without knowing anything about ptys.
   */
  terminals: { count: number; closeAll: () => void }
  registerTerminals: (terminals: { count: number; closeAll: () => void }) => void
  /**
   * A command button the header asked to run, for the terminal view to open
   * a tab for. A token rather than a flag: clicking the same button twice
   * runs it twice.
   */
  commandRun: { projectId: string; commandId: string; label: string; token: number } | null
  /** Switches to the terminal view and runs one of the project's command buttons there. */
  runCommand: (projectId: string, commandId: string, label: string) => void

  /**
   * The element the chat renders into, wherever on the page it is shown.
   *
   * Created once in the browser and owned here, above both the workspace and
   * the right-hand column, so either can host it. See `chat-dock.tsx`.
   */
  chatDock: HTMLDivElement | null

  /**
   * The lines `:chat` was last typed over, for the composer to attach.
   *
   * `initial` is anything typed after the command on the ex line
   * (`:chat rename this`). The token tells a second `:chat` over the same
   * lines apart from the first, so it refocuses the composer again.
   */
  codeChat: (CodeReference & { initial: string; token: number }) | null
  openCodeChat: (path: string, from: number, to: number, initial?: string) => void

  /**
   * Opens a file and puts the cursor on a line, for a search result.
   *
   * The token is what makes a second click on the same file work: the editor is
   * keyed on the path and does not remount, so "go here" has to be an event it
   * can tell apart from the last one rather than a value that has not changed.
   */
  reveal: { path: string; line: number; token: number } | null
  revealInFile: (path: string, line: number) => void

  /**
   * Paths whose buffer differs from what is on disk. The text itself is in
   * `useFileBuffers`, so typing does not re-render everything that reads
   * this context -- this set only changes when a file becomes or stops
   * being modified.
   */
  dirty: ReadonlySet<string>
  /** What is on disk, as of the last read or save. Dirty is the difference. */
  saved: Readonly<Record<string, string>>
  /** Files being read from the server right now. */
  loadingFiles: ReadonlySet<string>
  /** Whatever went wrong for a file: too large, not text, gone. */
  fileErrors: Readonly<Record<string, string>>
  /**
   * Writes a file's buffer to disk. With `text`, that text becomes the buffer
   * first: an editor that is not CodeMirror (a draw.io diagram) hands over
   * what it has rather than waiting for the buffer to catch up.
   */
  save: (path: string, text?: string) => Promise<void>
  saving: ReadonlySet<string>

  /**
   * The row the tree is pointing at, file or folder. Separate from the active
   * tab: a folder can be selected without anything being open, and it is what
   * a new file or folder gets created inside. It is also the anchor a
   * shift-click extends from.
   */
  selected: string | null
  select: (path: string) => void
  /**
   * Every highlighted row. Usually just `selected`; a ctrl-click adds one row
   * and a shift-click adds the run of visible rows between the anchor and the
   * click, the way a file manager does.
   */
  selectedPaths: ReadonlySet<string>
  /** A click on a row, with the modifiers that say how it joins the selection. */
  selectRow: (path: string, modifiers: { shift: boolean; ctrl: boolean }) => void
  /** Folders that are open. Held here so a shift range can walk the visible rows. */
  expanded: ReadonlySet<string>
  setExpanded: (path: string, open: boolean) => void

  tree: readonly FileNode[]
  treeLoading: boolean
  /** False until this project's tree has answered once: an empty `tree` is then "not here yet". */
  treeLoaded: boolean
  treeError: string | null
  treeTruncated: boolean
  refreshTree: () => void
  /**
   * Open files bound to their shared document (`code-editor.tsx`): the
   * collab service writes them back, so they have nothing to save here and
   * are not reread when they change -- the document brings the change.
   */
  live: ReadonlySet<string>
  setLive: (path: string, live: boolean) => void
  /** Paths written since this project was opened, from `file.changed`. */
  changed: ReadonlySet<string>
  noteChanged: (path: string, change: "added" | "modified" | "deleted") => void

  /**
   * The kind of node being named right now, or null when nothing is being
   * created. Held here rather than in the panel because the naming row is
   * rendered by the tree, nested inside the folder it will land in.
   */
  creating: "file" | "folder" | null
  /** The folder a new node goes in: "" for the project root. */
  createTarget: string
  beginCreate: (kind: "file" | "folder") => void
  cancelCreate: () => void
  commitCreate: (name: string) => void

  /** The paths awaiting a delete confirmation, and the act itself. */
  askDelete: (paths: readonly string[]) => void
  remove: (paths: readonly string[]) => Promise<void>

  /** Moves each path into `folder` ("" for the project root), keeping its name. */
  move: (paths: readonly string[], folder: string) => Promise<void>
  /** Renames one file or folder in place; its tab and buffer follow it. */
  rename: (path: string, name: string) => Promise<void>
  /** The files Copy put aside for Paste, and the two acts. */
  clipboard: readonly string[]
  copyToClipboard: (paths: readonly string[]) => void
  /** Copies what is on the clipboard into `folder`; a taken name becomes `name (1)`. */
  paste: (folder: string) => Promise<void>
  /** Saves each file to the computer, one download apiece; a folder comes as a .zip. */
  download: (paths: readonly string[]) => void
  /**
   * Copies a file or folder from the workspace's Resources into `folder`
   * ("" for the root). Never overwrites: a taken name becomes `name (1)`.
   */
  copyResource: (payload: ResourceDragPayload, folder: string) => Promise<void>
  /**
   * Writes files dragged in from the desktop into `folder` ("" for the root).
   * Never overwrites: a taken name becomes `name (1)`.
   */
  uploadFiles: (files: FileList | readonly File[], folder: string) => Promise<void>
  /**
   * The folder a drag is hovering, so it can light up: "" is the root, null
   * means nothing is being dragged over the tree.
   */
  dropTarget: string | null
  setDropTarget: (folder: string | null) => void
  /**
   * The paths a drag is carrying, or null when nothing is being dragged. Kept
   * here rather than read off the transfer: the browser hides the transfer's
   * data from everything but the drop itself.
   */
  dragging: readonly string[] | null
  setDragging: (paths: readonly string[] | null) => void
}

/** How long a burst of changed files is gathered before the tree is read again. */
const TREE_BURST_MS = 500

const FilesPanelContext = React.createContext<FilesPanelContextValue | null>(null)

/**
 * The edited text of every file opened so far, keyed by path. Buffers
 * outlive both their tab and the editor itself, so closing a tab or stepping
 * over to the chat does not throw away unsaved work.
 *
 * A context of its own because it changes on every keystroke: in the main
 * one, each key re-rendered the whole file tree.
 */
interface FileBuffersContextValue {
  buffers: Readonly<Record<string, string>>
  setBuffer: (path: string, text: string) => void
}

const FileBuffersContext = React.createContext<FileBuffersContextValue | null>(null)

export function useFileBuffers() {
  const context = React.useContext(FileBuffersContext)
  if (!context) throw new Error("useFileBuffers must be used within a FilesPanelProvider.")
  return context
}

/** The files panel, or null outside its provider (a note, a dialog of its own). */
export function useOptionalFilesPanel() {
  return React.useContext(FilesPanelContext)
}

export function useFilesPanel() {
  const context = React.useContext(FilesPanelContext)
  if (!context) throw new Error("useFilesPanel must be used within a FilesPanelProvider.")
  return context
}

/**
 * Holds which project's files are open, which of the two views the project is
 * in, and which files the editor has in tabs.
 *
 * All three are read and written from places that cannot see each other -- the
 * tree lives beside the page, the mode toggle lives in the header, and the
 * editor lives inside the page -- so the state sits above all of them, in the
 * shell. One project at a time: opening a second replaces the first rather
 * than stacking panels nothing would close.
 *
 * The tree and every buffer come from the server, which reads and writes the
 * project's real workspace directory. Nothing here is invented: an empty tree
 * means an empty workspace.
 */
export function FilesPanelProvider({ children }: { children: React.ReactNode }) {
  // Every session's panel, and which is on screen. The store is written
  // outside React's state so that what was started in one session -- a read,
  // a save -- finishes there whichever is showing by then.
  const [, redraw] = React.useReducer((n: number) => n + 1, 0)
  const [store] = React.useState(() => new PanelStore(redraw))
  const [key, setKey] = React.useState<string | null>(null)
  const set = store.setters(key)
  const {
    project,
    chatDock,
    sidebar,
    mode,
    doc,
    reveal,
    tabs,
    activeTab,
    buffers,
    saved,
    live,
    loadingFiles,
    savingFiles,
    fileErrors,
    selected,
    selectedPaths,
    expanded,
    tree,
    treeLoading,
    treeLoaded,
    treeError,
    treeTruncated,
    changed,
    creating,
    clipboard,
    terminals,
    codeChat,
    commandRun,
  } = store.get(key)
  const {
    setSidebar,
    setMode,
    setDoc,
    setReveal,
    setTabs,
    setActiveTab,
    setBuffers,
    setSaved,
    setVersions,
    setLoadingFiles,
    setSavingFiles,
    setFileErrors,
    setSelected,
    setSelectedPaths,
    setExpanded: setExpandedSet,
    setTree,
    setTreeLoading,
    setTreeLoaded,
    setTreeError,
    setTreeTruncated,
    setChanged,
    setCreating,
    setClipboard,
    setTerminals,
    setCodeChat,
    setCommandRun,
  } = set
  const [onProjectPage, setOnProjectPage] = React.useState(false)
  const setLive = React.useCallback((path: string, on: boolean) => {
    // What a live buffer holds is on disk, or about to be: it was never
    // "modified", and stops being live in step with what was written.
    const { setLive: setLiveSet, setSaved } = set
    const text = store.get(key).buffers[path]
    if (!on && text !== undefined) {
      setSaved((current) => (current[path] === text ? current : { ...current, [path]: text }))
    }
    setLiveSet((current) => {
      if (current.has(path) === on) return current
      const next = new Set(current)
      if (on) next.add(path)
      else next.delete(path)
      return next
    })
  }, [key, set, store])
  const dirty = useStableSet(
    React.useMemo(
      () => unsavedPaths({ buffers, saved, live }),
      [buffers, saved, live],
    ),
  )
  const toast = useToast()
  const readingAhead = React.useRef(false)
  const [deleting, setDeleting] = React.useState<readonly string[] | null>(null)
  const [dropTarget, setDropTarget] = React.useState<string | null>(null)
  const [dragging, setDragging] = React.useState<readonly string[] | null>(null)

  // New nodes land inside the selected folder, or beside the selected file --
  // the same place a file manager would put them. Nothing selected is the
  // project root.
  const createTarget = folderOf(tree, selected)

  // The tree the panel shows: a project session's own worktree when the
  // page is one's, else the project's checkout. Memoised so it is a stable
  // identity for the effects and the "loaded for" check below.
  const queryClient = useQueryClient()
  const projectHash = project?.hash ?? null
  const sessionHash = project?.sessionHash ?? null
  const target = React.useMemo<ProjectTarget | null>(
    () => (projectHash ? targetOf({ hash: projectHash, sessionHash }) : null),
    [projectHash, sessionHash],
  )

  /**
   * Rereads the tree.
   *
   * Each session counts its own requests, so a reply overtaken by a newer one
   * is dropped, and one for a session you just left still lands in it.
   */
  const treeRequests = React.useRef(new Map<string, { ticket: number; failed: boolean }>())
  const refreshTree = React.useCallback(() => {
    if (!target || key === null) return
    const request = treeRequests.current.get(key) ?? { ticket: 0, failed: false }
    treeRequests.current.set(key, request)
    const ticket = ++request.ticket
    setTreeLoading(true)
    // Through the client cache, which keeps (and persists) the last tree of
    // every project, so opening one again starts from it -- see below.
    const { queryKey, queryFn } = projectQueries.filesTree(target)
    void queryClient
      .fetchQuery({
        queryKey,
        queryFn,
        staleTime: 0,
        meta: { persist: true },
      })
      // The fetch is shared with every other reader of this key (the session
      // card's useQuery among them). When one of those unmounts or refetches
      // mid-flight, the cache cancels it, and our promise rejects with a
      // CancelledError that says nothing about the tree. Read it directly
      // then, and put the result back in the cache.
      .catch(async (error: unknown) => {
        if (!isCancelledError(error)) throw error
        const result = await queryFn()
        queryClient.setQueryData(queryKey, result)
        return result
      })
      .then((result) => {
        if (ticket !== request.ticket) return
        setTree(result.tree)
        setTreeTruncated(result.truncated)
        // A load that works clears the last load that did not -- and only
        // that. A move or delete that failed reports here too, and it
        // refreshes the tree right after, so clearing every time would
        // wipe its message before anyone read it.
        if (request.failed) {
          request.failed = false
          setTreeError(null)
        }
      })
      .catch((error: unknown) => {
        if (ticket !== request.ticket) return
        setTree([])
        request.failed = true
        setTreeError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (ticket !== request.ticket) return
        setTreeLoading(false)
        setTreeLoaded(true)
      })
    // `set` stands for every setter read from it, here and below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, queryClient, key, set])

  // The tree belongs to the project, so it is refetched when that changes --
  // including on first sight of one. A tree seen before is shown at once
  // while the fresh one loads, rather than a skeleton.
  React.useEffect(() => {
    if (!target) return
    setTreeError(null)
    const cached = queryClient.getQueryData<Awaited<ReturnType<typeof fetchTree>>>(treeKey(target))
    if (cached) {
      setTree(cached.tree)
      setTreeTruncated(cached.truncated)
      setTreeLoaded(true)
    }
    refreshTree()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, refreshTree, queryClient, set])

  /**
   * The same, for a change someone else made: an agent or a build writes many
   * files at once, and each event would list the whole project again. The
   * first of a burst waits with the rest, at most half a second.
   */
  const refreshSoon = React.useRef<{ timer: ReturnType<typeof setTimeout> } | null>(null)
  const latestRefresh = React.useRef(refreshTree)
  latestRefresh.current = refreshTree
  const refreshTreeSoon = React.useCallback(() => {
    refreshSoon.current ??= {
      timer: setTimeout(() => {
        refreshSoon.current = null
        latestRefresh.current()
      }, TREE_BURST_MS),
    }
  }, [])
  React.useEffect(
    () => () => {
      if (refreshSoon.current) clearTimeout(refreshSoon.current.timer)
      refreshSoon.current = null
    },
    [],
  )

  const readFile = React.useCallback(
    (path: string) => {
      // A file from the workspace's Resources reads from its store, and has
      // no version to save over: the store keeps none.
      const resource = parseResourceTab(path)
      if (!target && !resource) return
      setLoadingFiles((current) => new Set(current).add(path))
      const read = resource
        ? fetchResourceText(resource.workspaceId, resource.storeId, resource.key).then((content) => ({
            content,
            version: null,
          }))
        : // Under the read-ahead's key: one still on its way from the hover is
          // joined rather than asked for twice. A finished one is read again.
          queryClient.fetchQuery({
            queryKey: qk.files.ahead(target!, path),
            queryFn: () => fetchFileVersion(target!, path),
            staleTime: 0,
            gcTime: 60_000,
            retry: false,
          })
      void read
        .then(({ content, version }) => {
          // Typed into while this was on its way: the edit wins.
          const now = store.get(key)
          if (now.buffers[path] !== undefined && unsavedPaths(now).includes(path)) return
          setVersions((current) => ({ ...current, [path]: version }))
          setBuffers((current) => ({ ...current, [path]: content }))
          setSaved((current) => ({ ...current, [path]: content }))
          setFileErrors((current) => {
            const { [path]: _gone, ...rest } = current
            return rest
          })
        })
        .catch((error: unknown) => {
          setFileErrors((current) => ({
            ...current,
            [path]: error instanceof Error ? error.message : String(error),
          }))
        })
        .finally(() => {
          setLoadingFiles((current) => {
            const next = new Set(current)
            next.delete(path)
            return next
          })
        })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [target, key, set, store, queryClient],
  )

  const value = React.useMemo<FilesPanelContextValue>(() => {
    /**
     * Moves or renames paths, then teaches everything that knew them by name
     * their new one. `folder`, when given, is opened to show what landed.
     */
    const relocate = async (moves: readonly (readonly [string, string])[], folder: string | null) => {
      if (!target || moves.length === 0) return
      setTreeError(null)

      const done: (readonly [string, string])[] = []
      const failures: string[] = []
      for (const [from, to] of moves) {
        try {
          await moveEntry(target, from, to)
          done.push([from, to])
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error))
        }
      }
      if (failures.length > 0) setTreeError(failures.join(" "))
      // Everything that knew a moved path by name learns its new one, so an
      // open tab keeps its buffer and a folder stays open where it landed.
      const renamed = (p: string) => {
        for (const [from, to] of done) {
          if (p === from) return to
          if (p.startsWith(`${from}/`)) return to + p.slice(from.length)
        }
        return p
      }
      const rekey = (record: Record<string, string>) =>
        Object.fromEntries(Object.entries(record).map(([p, v]) => [renamed(p), v]))
      setTabs((current) => current.map(renamed))
      setActiveTab((current) => (current ? renamed(current) : current))
      setBuffers(rekey)
      setSaved(rekey)
      setSelected((current) => (current ? renamed(current) : current))
      setSelectedPaths((current) => new Set([...current].map(renamed)))
      setExpandedSet((current) => {
        const next = new Set([...current].map(renamed))
        if (folder) next.add(folder)
        return next
      })
      refreshTree()
    }

    /** Puts a session's panel on screen, as it was left. */
    function show(next: Project, withDock = false) {
      const nextKey = panelKeyOf(next)
      store.open(nextKey, next)
      // Made here rather than in render: there is no `document` on the server.
      if (withDock && !store.get(nextKey).chatDock) {
        const element = document.createElement("div")
        element.className = "flex min-h-0 flex-1 flex-col"
        store.setters(nextKey).setChatDock(element)
      }
      setKey(nextKey)
      return store.setters(nextKey)
    }

    /**
     * The last tab closed: an empty editor is a blank page, so the chat
     * takes the main section back. The tree stays where it was -- the next
     * file is picked from it -- so this sets the view directly rather than
     * through `setMode`, which folds the tree away when leaving files.
     */
    function leaveEmptyEditor() {
      setMode((current) => (current === "file" ? "chat" : current))
      setSidebar((current) => current ?? "files")
    }

    function openFile(path: string) {
      timeOpening("editor-open", "[data-editor-view]")
      startFileTiming(path, store.get(key).tabs.includes(path))
      setTabs((current) => (current.includes(path) ? current : [...current, path]))
      setActiveTab(path)
      setSelected(path)
      setSelectedPaths(new Set([path]))
      setMode("file")

      // An image, a PDF or a video has no text to read and no buffer to hold: the
      // preview loads the bytes itself from `/file/raw`. Reading it here
      // would fetch a megabyte of JPEG only for the server to refuse it as
      // "not text", and leave that refusal on screen as an error.
      if (isPreviewable(path)) return
      // A Word or Excel document likewise: its editor fetches the bytes
      // itself, and as text it would only be refused as binary.
      if (isOfficeFile(path) || isCollaboraFile(path)) return

      // Always reread: the agent may have rewritten the file since it was
      // last opened, and the version on disk is the one being edited.
      // A buffer with unsaved edits is left alone.
      const now = store.get(key)
      if (unsavedPaths(now).includes(path)) return
      // Read while the pointer was on its row: shown at once, and checked
      // against the disk behind it.
      const ahead =
        target && now.buffers[path] === undefined
          ? queryClient.getQueryData<{ content: string; version: string | null }>(qk.files.ahead(target, path))
          : undefined
      if (ahead) {
        setBuffers((current) => ({ ...current, [path]: ahead.content }))
        setSaved((current) => ({ ...current, [path]: ahead.content }))
        setVersions((current) => ({ ...current, [path]: ahead.version }))
      }
      readFile(path)
    }

    function prefetchFile(path: string) {
      if (!target || saveData() || readingAhead.current || parseResourceTab(path)) return
      if (isPreviewable(path) || isOfficeFile(path) || isCollaboraFile(path)) return
      // The shared copy too, so the editor is live on the click rather than after it.
      // Only for a file not already open: an open one has its copy.
      if (project && !store.get(key).tabs.includes(path)) {
        warmDocument(fileDocumentName(project.id, project.sessionHash, path))
      }
      if (store.get(key).buffers[path] !== undefined) return
      readingAhead.current = true
      void queryClient
        .prefetchQuery({
          queryKey: qk.files.ahead(target, path),
          queryFn: () => fetchFileVersion(target, path),
          staleTime: 30_000,
          gcTime: 60_000,
          retry: false,
        })
        .finally(() => {
          readingAhead.current = false
        })
    }

    return {
      panelKey: key,
      project,
      readOnly: Boolean(project?.onComputer),
      sidebar,
      filesOpen: sidebar === "files",
      searchOpen: sidebar === "search",
      openFiles: (next) => {
        timeOpening("panel-open", '[data-slot="right-sidebar"][data-state="open"]')
        show(next).setSidebar("files")
      },
      closeFiles: () => setSidebar((current) => (current === "files" ? null : current)),
      openSearch: () => setSidebar("search"),
      closeSearch: () => setSidebar((current) => (current === "search" ? null : current)),
      docsOpen: sidebar === "docs",
      openDocs: () => setSidebar("docs"),
      closeDocs: () => setSidebar((current) => (current === "docs" ? null : current)),
      doc,
      setDoc,
      setCurrentProject: (next) => void show(next, true),
      leaveProject: (left) => setKey((current) => (current === left ? null : current)),
      onProjectPage,
      setOnProjectPage,
      updateCurrentProject: (next) =>
        store.setters(panelKeyOf(next)).setProject(next),

      mode,
      setMode: (next) => {
        setMode(next)
        // The tree belongs to the file view. Switching to files with nothing
        // in the sidebar would be a dead end -- there would be no way to
        // choose what to read -- so it opens; search counts as something, it
        // opens files too, so it is not replaced. Leaving for the chat or a
        // shell folds the tree away again, giving the width back; it can
        // still be reopened by hand from the header. Search stays: it was
        // asked for, not opened by default.
        if (next === "file") setSidebar((current) => current ?? "files")
        else setSidebar((current) => (current === "files" ? null : current))
        // The chat cannot be in the column and on the page at once: the page
        // wins, and the column gives its width back.
        if (next === "chat") setSidebar((current) => (current === "chat" ? null : current))
        // A page opens with the list it was picked from beside it, which then
        // stays like the search. On a phone the list covers the page, so
        // showing any view puts it away.
        if (window.matchMedia("(max-width: 767px)").matches) setSidebar((current) => (current === "docs" ? null : current))
        else if (next === "docs") setSidebar((current) => current ?? "docs")
      },

      tabs,
      activeTab,
      openFile,
      prefetchFile,
      reveal,
      revealInFile: (path, line) => {
        openFile(path)
        // A token rather than a flag: clicking two results in one file has to
        // move the cursor twice, and nothing else about the request changed.
        setReveal((current) => ({ path, line, token: (current?.token ?? 0) + 1 }))
      },
      selectTab: (path) => {
        if (path !== activeTab) startFileTiming(path, true)
        setActiveTab(path)
        // The tree follows the editor, so the highlighted row is always the
        // file you are looking at.
        setSelected(path)
        setSelectedPaths(new Set([path]))
      },
      closeTab: (path) => {
        const remaining = tabs.filter((p) => p !== path)
        setTabs(remaining)
        if (remaining.length === 0) leaveEmptyEditor()
        if (activeTab !== path) return
        // Falls back to the neighbour on the left, the way an editor does,
        // rather than to nothing.
        const i = tabs.indexOf(path)
        setActiveTab(remaining[i - 1] ?? remaining[0] ?? null)
      },
      closeAllTabs: () => {
        setTabs([])
        setActiveTab(null)
        leaveEmptyEditor()
      },
      terminals,
      registerTerminals: setTerminals,
      commandRun,
      runCommand: (projectId, commandId, label) => {
        setMode("terminal")
        setSidebar((current) => (current === "files" ? null : current))
        setCommandRun((current) => ({ projectId, commandId, label, token: (current?.token ?? 0) + 1 }))
      },
      chatDock,
      codeChat,
      openCodeChat: (path, from, to, initial = "") => {
        setCodeChat((current) => ({
          ...codeReference(path, from, to),
          initial,
          token: (current?.token ?? 0) + 1,
        }))
        // The question is typed in the chat, so bring it alongside.
        if (mode !== "chat") setSidebar("chat")
      },
      openChatSidebar: () => setSidebar("chat"),
      closeChatSidebar: () => setSidebar((current) => (current === "chat" ? null : current)),

      dirty,
      saved,
      loadingFiles,
      fileErrors,
      saving: savingFiles,
      save: async (path, given) => {
        if (given !== undefined) {
          setBuffers((current) => ({ ...current, [path]: given }))
        }
        const text = store.get(key).buffers[path]
        const resource = parseResourceTab(path)
        if (resource) {
          if (text === undefined) return
          setSavingFiles((current) => new Set(current).add(path))
          try {
            await saveResourceText(resource.workspaceId, resource.storeId, resource.key, text)
            setSaved((current) => ({ ...current, [path]: text }))
            // Its size in the Resources list has changed.
            void queryClient.invalidateQueries({ queryKey: resourceKeys.store(resource.workspaceId, resource.storeId) })
          } catch (error) {
            setFileErrors((current) => ({
              ...current,
              [path]: error instanceof Error ? error.message : String(error),
            }))
          } finally {
            setSavingFiles((current) => {
              const next = new Set(current)
              next.delete(path)
              return next
            })
          }
          return
        }
        // A live file is written back by the collab service as it is typed.
        if (!target || text === undefined || project?.onComputer || store.get(key).live.has(path)) return
        setSavingFiles((current) => new Set(current).add(path))
        try {
          const version = await saveFile(target, path, text, store.get(key).versions[path])
          setVersions((current) => ({ ...current, [path]: version }))
          // What is on disk is now what is in the buffer, so the tab stops
          // reading as modified.
          setSaved((current) => ({ ...current, [path]: text }))
          refreshTree()
        } catch (error) {
          if (error instanceof FileConflictError) {
            // Changed elsewhere since it was opened -- another window, or the
            // agent. What is on disk stands; the edit here is reverted to it
            // and the person is told, rather than one silently overwriting
            // the other.
            toast({
              tone: "error",
              title: `${path} was changed elsewhere`,
              description:
                error.content === null
                  ? "It was deleted in another window. Your edits were not saved."
                  : "Your unsaved edits were reverted to the version on disk.",
            })
            if (error.content !== null) {
              const content = error.content
              const version = error.version
              setVersions((current) => ({ ...current, [path]: version }))
              setBuffers((current) => ({ ...current, [path]: content }))
              setSaved((current) => ({ ...current, [path]: content }))
            } else {
              setFileErrors((current) => ({ ...current, [path]: error.message }))
            }
            return
          }
          setFileErrors((current) => ({
            ...current,
            [path]: error instanceof Error ? error.message : String(error),
          }))
        } finally {
          setSavingFiles((current) => {
            const next = new Set(current)
            next.delete(path)
            return next
          })
        }
      },

      selected,
      select: (path) => {
        setSelected(path)
        setSelectedPaths(new Set([path]))
      },
      selectedPaths,
      selectRow: (path, { shift, ctrl }) => {
        if (shift && selected) {
          // The range runs over what is on screen, so a shut folder counts as
          // one row and its contents are not swept up unseen.
          const rows = visibleRows(tree, expanded)
          const from = rows.indexOf(selected)
          const to = rows.indexOf(path)
          if (from !== -1 && to !== -1) {
            const [lo, hi] = from < to ? [from, to] : [to, from]
            setSelectedPaths(new Set(rows.slice(lo, hi + 1)))
            // The anchor stays put, so a second shift-click resizes the range
            // rather than starting a new one.
            return
          }
        }
        if (ctrl) {
          setSelectedPaths((current) => {
            const next = new Set(current)
            if (next.has(path)) next.delete(path)
            else next.add(path)
            return next
          })
          setSelected(path)
          return
        }
        setSelected(path)
        setSelectedPaths(new Set([path]))
      },
      expanded,
      setExpanded: (path, open) =>
        setExpandedSet((current) => {
          if (current.has(path) === open) return current
          const next = new Set(current)
          if (open) next.add(path)
          else next.delete(path)
          return next
        }),

      tree,
      treeLoading,
      treeLoaded,
      treeError,
      treeTruncated,
      refreshTree,
      live,
      setLive,
      changed,
      noteChanged: (path, change) => {
        setChanged((current) => new Set(current).add(path))
        refreshTreeSoon()
        // An open file the agent rewrote is reread, so the editor is not
        // showing a version that no longer exists on disk. An unsaved edit of
        // your own wins: it is yours, and it is not on disk anywhere else.
        const now = store.get(key)
        const open = now.buffers[path] !== undefined
        if (change !== "deleted" && open && !now.live.has(path) && !unsavedPaths(now).includes(path)) readFile(path)
      },

      creating,
      createTarget,
      beginCreate: setCreating,
      cancelCreate: () => setCreating(null),
      commitCreate: (name) => {
        const trimmed = name.trim()
        setCreating(null)
        if (!trimmed || !creating || !target) return

        const path = createTarget ? `${createTarget}/${trimmed}` : trimmed
        setTreeError(null)
        void createEntry(target, path, creating === "folder" ? "directory" : "file")
          .then(() => {
            refreshTree()
            setSelected(path)
            setSelectedPaths(new Set([path]))
            // A file you just made opens straight away, on the assumption you
            // made it to write in it.
            if (creating === "file") openFile(path)
          })
          .catch((error: unknown) => {
            setTreeError(error instanceof Error ? error.message : String(error))
          })
      },

      askDelete: setDeleting,
      remove: async (paths) => {
        if (!target) return
        // The message is about the latest thing you did.
        setTreeError(null)
        // A path inside a selected folder goes with the folder; deleting it
        // separately would only fail once the folder is gone.
        const roots = paths.filter(
          (p) => !paths.some((other) => other !== p && p.startsWith(`${other}/`)),
        )
        const gone: string[] = []
        const failures: string[] = []
        for (const path of roots) {
          try {
            await deleteEntry(target, path)
            gone.push(path)
          } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error))
          }
        }
        if (failures.length > 0) setTreeError(failures.join(" "))
        // Everything the deleted paths were: their tabs, their buffers, their
        // place in the tree. A folder takes its children with it.
        const inside = (p: string) => gone.some((path) => p === path || p.startsWith(`${path}/`))
        const left = tabs.filter((p) => !inside(p))
        setTabs((current) => current.filter((p) => !inside(p)))
        // Deleting the files that were open closes the editor with them.
        if (tabs.length > 0 && left.length === 0) leaveEmptyEditor()
        setActiveTab((current) => (current && inside(current) ? null : current))
        setBuffers((current) => Object.fromEntries(Object.entries(current).filter(([p]) => !inside(p))))
        setSaved((current) => Object.fromEntries(Object.entries(current).filter(([p]) => !inside(p))))
        setSelected((current) => (current && inside(current) ? null : current))
        setSelectedPaths((current) => new Set([...current].filter((p) => !inside(p))))
        setExpandedSet((current) => new Set([...current].filter((p) => !inside(p))))
        refreshTree()
      },

      move: async (paths, folder) => {
        const moves = movableInto(paths, folder).map(
          (p) => [p, folder ? `${folder}/${basename(p)}` : basename(p)] as const,
        )
        await relocate(moves, folder)
      },
      rename: async (path, name) => {
        const slash = path.lastIndexOf("/")
        const to = slash >= 0 ? `${path.slice(0, slash)}/${name}` : name
        if (to !== path) await relocate([[path, to]], null)
      },
      clipboard,
      copyToClipboard: (paths) => {
        setClipboard([...paths])
        toast({ title: paths.length === 1 ? `Copied ${basename(paths[0]!)}` : `Copied ${paths.length} files`, description: "Paste into a folder from its menu, or with Ctrl+V in the tree." })
      },
      paste: async (folder) => {
        if (!target || clipboard.length === 0) return
        setTreeError(null)
        const results = await Promise.allSettled(clipboard.map((from) => copyEntry(target, from, folder)))
        const failures = results.flatMap((r) =>
          r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : [],
        )
        if (failures.length > 0) setTreeError(failures.join(" "))
        const landed = results.flatMap((r) => (r.status === "fulfilled" ? [r.value.path] : []))
        if (landed.length > 0) {
          setExpandedSet((current) => (folder ? new Set([...current, folder]) : current))
          setSelected(landed[landed.length - 1]!)
        }
        refreshTree()
      },
      download: (paths) => {
        if (!target) return
        // One anchor click each. Spaced out: some browsers drop all but the
        // first of several downloads started in the same moment.
        paths.forEach((path, i) => {
          setTimeout(() => {
            const a = document.createElement("a")
            const zipped = isFolder(tree, path)
            a.href = zipped ? folderZipUrl(target, path) : downloadUrl(target, path)
            a.download = zipped ? `${basename(path)}.zip` : basename(path)
            document.body.appendChild(a)
            a.click()
            a.remove()
          }, i * 250)
        })
      },
      copyResource: async (payload, folder) => {
        if (!target) return
        setTreeError(null)
        try {
          const { path } = await copyResourceIntoProject(target, payload, folder)
          setExpandedSet((current) => (folder ? new Set([...current, folder]) : current))
          setSelected(path)
        } catch (error) {
          setTreeError(error instanceof Error ? error.message : String(error))
        }
        refreshTree()
      },
      uploadFiles: async (files, folder) => {
        const list = [...files]
        if (!target || list.length === 0) return
        setTreeError(null)
        const results = await Promise.allSettled(list.map((file) => uploadIntoProject(target, folder, file)))
        const failures = results.flatMap((r) =>
          r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : [],
        )
        const landed = results.flatMap((r) => (r.status === "fulfilled" ? [r.value.path] : []))
        if (failures.length > 0) setTreeError(failures.join(" "))
        if (landed.length > 0) {
          setExpandedSet((current) => (folder ? new Set([...current, folder]) : current))
          setSelected(landed[landed.length - 1]!)
          toast({ title: landed.length === 1 ? `Added ${landed[0]}` : `Added ${landed.length} files` })
        }
        refreshTree()
      },
      dropTarget,
      setDropTarget,
      dragging,
      setDragging,
    }
    // `set` stands for the session's setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    key,
    set,
    store,
    project,
    onProjectPage,
    sidebar,
    reveal,
    mode,
    doc,
    tabs,
    activeTab,
    dirty,
    saved,
    loadingFiles,
    savingFiles,
    fileErrors,
    selected,
    selectedPaths,
    expanded,
    tree,
    treeLoading,
    treeLoaded,
    treeError,
    treeTruncated,
    live,
    setLive,
    changed,
    creating,
    createTarget,
    dropTarget,
    dragging,
    clipboard,
    terminals,
    commandRun,
    chatDock,
    codeChat,
    target,
    readFile,
    refreshTree,
    refreshTreeSoon,
    toast,
    queryClient,
  ])

  // Files changed from another window: the same path as the agent's writes,
  // so an open, unedited file is reread under the editor. This window's own
  // saves are already on screen.
  const noteChangedRef = React.useRef(value.noteChanged)
  noteChangedRef.current = value.noteChanged
  // Changes made outside the server -- a terminal, git, a dev server -- are
  // reported only while the tree or a file is showing. Shown again, the
  // tree is reread for whatever changed meanwhile.
  const showsFiles = project !== null && (sidebar === "files" || tabs.length > 0)
  // Every tree of the project shares its topic: a change in another session's
  // worktree, or in the checkout while a session is shown, is not this one.
  useProjectEvents(
    project?.id,
    (event) => {
      // Too many to name -- an install, a build: read the tree again.
      if (event.type === "resource.changed" && event.resource === "files") {
        if ((event.id ?? null) === sessionHash) refreshTreeSoon()
        return
      }
      // Any writer but this tab: another person, the agent, a git checkout.
      if (event.type !== "file.changed" || isOwnChange(event.origin)) return
      if ((event.worktreeId ?? null) !== sessionHash) return
      noteChangedRef.current(event.path, event.change)
    },
    { files: showsFiles, tree: sessionHash },
  )
  const showed = React.useRef({ key, showsFiles })
  React.useEffect(() => {
    // Opening a session reads its tree already (above); this is for the panel.
    if (showsFiles && !showed.current.showsFiles && showed.current.key === key) refreshTree()
    showed.current = { key, showsFiles }
  }, [showsFiles, refreshTree, key])

  // A session coming back missed what changed on disk while it was away: its
  // open files are read again behind the text they already show.
  const rereadRef = React.useRef<() => void>(() => {})
  rereadRef.current = () => {
    const now = store.get(key)
    const unsaved = new Set(unsavedPaths(now))
    for (const path of now.tabs) {
      if (now.buffers[path] !== undefined && !unsaved.has(path) && !now.live.has(path)) readFile(path)
    }
  }
  React.useEffect(() => rereadRef.current(), [key])

  const buffersValue = React.useMemo<FileBuffersContextValue>(
    () => ({
      buffers,
      setBuffer: (path, text) => setBuffers((current) => ({ ...current, [path]: text })),
    }),
    [buffers, setBuffers],
  )

  return (
    <FilesPanelContext.Provider value={value}>
    <FileBuffersContext.Provider value={buffersValue}>
      {children}
      <DeleteEntryDialog
        paths={deleting}
        onOpenChange={(open) => !open && setDeleting(null)}
        onConfirm={async (paths) => {
          setDeleting(null)
          await value.remove(paths)
        }}
      />
    </FileBuffersContext.Provider>
    </FilesPanelContext.Provider>
  )
}

/**
 * Tells the shell which project the page is showing, so the header's view
 * toggle and the tree act on it. An effect rather than a render-time call:
 * it writes state a parent owns.
 */
export function useCurrentProject(project: Project) {
  const { setCurrentProject, updateCurrentProject, setOnProjectPage, leaveProject } = useFilesPanel()
  const key = panelKeyOf(project)
  // The same project, read again: the header's menus name it as it is now.
  React.useEffect(() => updateCurrentProject(project), [project, updateCurrentProject])
  // Before paint: a session that comes back is drawn with its own view and
  // tree from its first frame. Leaving the page puts them away with it.
  React.useLayoutEffect(() => {
    setCurrentProject(project)
    setOnProjectPage(true)
    return () => {
      setOnProjectPage(false)
      leaveProject(key)
    }
    // Identity is the session, not the object: the page re-renders with a new
    // object on every navigation within the same project.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, project.sessionHash])
}

/**
 * One session's own panel, for the views inside it. While another session is
 * on screen this one keeps the last it had: its views must not turn into the
 * other's, and what it does late -- a save, a read -- is still its own.
 */
export function PanelScope({ panelKey, children }: { panelKey: string; children: React.ReactNode }) {
  const panel = useFilesPanel()
  const files = useFileBuffers()
  const [own, setOwn] = React.useState<{ panel: FilesPanelContextValue; files: FileBuffersContextValue } | null>(null)
  const current = panel.panelKey === panelKey
  if (current && (own?.panel !== panel || own.files !== files)) setOwn({ panel, files })
  const shown = current ? { panel, files } : own
  // Not opened yet: an empty panel, with no dock, so the chat waits for its own.
  const blank = React.useMemo(
    () => ({ ...panel, ...BLANK_PANEL }),
    // Only until the session is first on screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  return (
    <FilesPanelContext.Provider value={shown?.panel ?? blank}>
      <FileBuffersContext.Provider value={shown?.files ?? NO_BUFFERS}>{children}</FileBuffersContext.Provider>
    </FilesPanelContext.Provider>
  )
}

const BLANK_PANEL = {
  panelKey: null,
  project: null,
  chatDock: null,
  sidebar: null,
  mode: "chat",
  tabs: [],
  activeTab: null,
  codeChat: null,
  commandRun: null,
} satisfies Partial<FilesPanelContextValue>
const NO_BUFFERS: FileBuffersContextValue = { buffers: {}, setBuffer: () => {} }

/**
 * The folder a new node belongs in: the selection itself when it is a folder,
 * otherwise the folder holding it.
 */
function folderOf(tree: readonly FileNode[], selected: string | null): string {
  if (!selected) return ""
  return isFolder(tree, selected)
    ? selected
    : selected.slice(0, Math.max(0, selected.lastIndexOf("/")))
}

/**
 * Every row on screen, top to bottom: the order a shift-click range runs in.
 * A shut folder contributes itself and nothing below it.
 */
function visibleRows(tree: readonly FileNode[], expanded: ReadonlySet<string>): string[] {
  const rows: string[] = []
  const walk = (nodes: readonly FileNode[], parent: string) => {
    for (const node of nodes) {
      const full = parent ? `${parent}/${node.name}` : node.name
      rows.push(full)
      if (node.children && expanded.has(full)) walk(node.children, full)
    }
  }
  walk(tree, "")
  return rows
}

/**
 * Confirming a delete.
 *
 * A button rather than the project dialog's typed name: this removes one path
 * from a working tree that git can usually restore, where deleting a project
 * removes the repository and its whole history. A folder still says how much
 * it is taking with it.
 */
function DeleteEntryDialog({
  paths,
  onOpenChange,
  onConfirm,
}: {
  paths: readonly string[] | null
  onOpenChange: (open: boolean) => void
  onConfirm: (paths: readonly string[]) => Promise<void>
}) {
  const [pending, setPending] = React.useState(false)

  return (
    <Dialog open={paths !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {paths && paths.length === 1 ? `Delete ${paths[0]}?` : `Delete ${paths?.length ?? 0} items?`}
          </DialogTitle>
          <DialogDescription>
            {paths && paths.length === 1 ? "It is" : "They are"} removed from the project&apos;s
            workspace on disk. A folder takes everything inside it.
          </DialogDescription>
        </DialogHeader>
        {paths && paths.length > 1 && (
          <ul className="max-h-48 overflow-auto font-mono text-xs">
            {paths.map((path) => (
              <li key={path} className="truncate">
                {path}
              </li>
            ))}
          </ul>
        )}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={() => {
              if (!paths) return
              setPending(true)
              void onConfirm(paths).finally(() => setPending(false))
            }}
          >
            {pending ? "Deleting…" : "Delete"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The same Set for as long as its members stay the same, so a memo or
 * context keyed on it does not change when nothing in it did.
 */
function useStableSet(items: readonly string[]): ReadonlySet<string> {
  const ref = React.useRef<ReadonlySet<string>>(new Set())
  const current = ref.current
  if (items.length !== current.size || items.some((item) => !current.has(item))) {
    ref.current = new Set(items)
  }
  return ref.current
}
