"use client"

import * as React from "react"
import dynamic from "next/dynamic"
import { useQuery } from "@tanstack/react-query"
import { BookOpenIcon, FileIcon, Loader2Icon, PencilIcon, RadioIcon, SaveIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Segmented } from "@/components/ui/segmented"
import { useFileBuffers, useFilesPanel } from "@/components/files-panel"
import { FilePreview } from "@/components/file-preview"
import { FileTypeIcon } from "@/components/file-type-icon"
import { LeaderPicker, type PickerItem } from "@/components/leader-picker"
import { CodeLinesSkeleton } from "@/components/page-skeletons"
import { DrawioFile } from "@/components/drawio-file"
import { useDrawioServer } from "@/lib/drawio-server"
import type { VimEditor as VimEditorType } from "@/components/vim-editor"
import { FILE_FIELD, useCollabDocument, useCollabUser } from "@/lib/collab"
import { fileDocumentName } from "@/lib/collab-name"
import { flattenTree } from "@/lib/file-tree"
import { fetchGitHeadContent } from "@/lib/git-api"
import { qk } from "@/lib/query-keys"
import { basename } from "@/lib/files-api"
import { officeKindFor } from "@/lib/office"
import { collaboraLabel, isCollaboraFile, useCollabora } from "@/lib/collabora"
import { targetOf } from "@/lib/project-target"
import { displayPath, isResourceTab, parseResourceTab } from "@/lib/resource-tabs"
import { resourceContentUrl } from "@/lib/resources-api"
import type { LeaderCommand } from "@/lib/leader-keymap"
import { matchLines } from "@/lib/line-search"
import { cn } from "@/lib/utils"
import { usePresenceLocation } from "@/lib/realtime"
import { isPreviewable, previewKindFor } from "@ucch/protocol/plain"

/**
 * CodeMirror and the vim layer are a third of the project page's JavaScript,
 * and the chat view never touches them -- so they are fetched when a file is
 * first opened rather than shipped with the page. There is nothing to render
 * on the server either: the editor builds itself into a DOM node.
 */
const VimEditor = dynamic(
  () => import("@/components/vim-editor").then((m) => m.VimEditor),
  {
    ssr: false,
    loading: () => (
      <div className="min-h-0 flex-1">
        <CodeLinesSkeleton />
      </div>
    ),
  },
)

const OfficeFile = dynamic(() => import("@/components/office/office-file"), {
  ssr: false,
  loading: () => <div role="status" className="p-4 text-sm">Opening file…</div>,
})

const CollaboraFrame = dynamic(() => import("@/components/office/collabora-frame"), {
  ssr: false,
  loading: () => <div role="status" className="p-4 text-sm">Opening file…</div>,
})

const MarkdownFile = dynamic(() => import("@/components/markdown-file").then((m) => m.MarkdownFile), {
  ssr: false,
  loading: () => (
    <div className="min-h-0 flex-1">
      <CodeLinesSkeleton />
    </div>
  ),
})

/** A Markdown file: opened as a document, with its source a click away. */
function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path)
}

/**
 * How many text editors stay mounted, hidden, behind the one on screen.
 * Switching to one of them is a style change -- no read, no connection, no
 * editor to build -- and it keeps its cursor, scroll and undo history.
 * Each costs memory, so the least recently shown beyond this are let go
 * (and reopen where they were left, through `editor-places`).
 */
const KEPT_EDITORS = 8

/**
 * The file view: a tab per open file, and the active one's contents.
 *
 * The text comes from the project's workspace on disk and goes back to it.
 * An open file is shared live with everyone else who has it open
 * (`LiveFile`), and the collab service writes it back as it is typed. Without
 * the service, `:w`, ctrl-S and the Save button write through the server,
 * which is confined to that project's directory, and a tab is marked
 * modified while the buffer differs from what was last read or written.
 */
export function CodeEditor() {
  const {
    project,
    tabs,
    activeTab,
    selectTab,
    closeTab,
    saved,
    save,
    saving,
    loadingFiles,
    fileErrors,
    reveal,
    revealInFile,
    openCodeChat,
    openFile,
    openSearch,
    openFiles,
    beginCreate,
    tree,
    dirty: dirtyFiles,
    live,
  } = useFilesPanel()
  const hash = project?.hash
  const sessionHash = project?.sessionHash
  const officeTarget = React.useMemo(() => hash ? targetOf({ hash, sessionHash }) : null, [hash, sessionHash])
  // With a Collabora server, every Office document and PDF opens in it; until
  // it is known whether there is one, such a file waits rather than flashing
  // the built-in editor first.
  const collabora = useCollabora()
  const inCollabora = (path: string) => collabora.enabled && isCollaboraFile(path)
  const collaboraPending = activeTab !== null && !collabora.loaded && isCollaboraFile(activeTab)
  const activeInCollabora = activeTab !== null && inCollabora(activeTab)
  const officeKind = activeTab && !activeInCollabora && !collaboraPending ? officeKindFor(activeTab) : null
  const { buffers, setBuffer } = useFileBuffers()
  // Where this person is, for everyone else's presence stack.
  const dirty = activeTab !== null && dirtyFiles.has(activeTab)
  usePresenceLocation(project?.id, activeTab ? `file:${activeTab}` : "code", dirty)
  const strip = React.useRef<HTMLDivElement>(null)

  // A `.drawio` file opens as a diagram when the admin has set a draw.io
  // server, and as its XML otherwise -- or when its tab is switched to XML.
  const drawio = useDrawioServer()
  const [drawioAsXml, setDrawioAsXml] = React.useState<ReadonlySet<string>>(new Set())
  const isDrawio = activeTab !== null && /\.drawio$/i.test(activeTab)
  const drawioPending = isDrawio && !drawio.loaded
  // On a person's computer it is only read: as text, where nothing can be saved.
  const readOnly = Boolean(project?.onComputer) && activeTab !== null && !isResourceTab(activeTab)
  const showDiagram = !readOnly && isDrawio && drawio.server !== null && !drawioAsXml.has(activeTab!)

  // A Markdown file opens as a document; the pen shows its source, per tab.
  const [markdownAsSource, setMarkdownAsSource] = React.useState<ReadonlySet<string>>(new Set())
  const isMarkdown = !readOnly && activeTab !== null && isMarkdownPath(activeTab)
  const showDocument = isMarkdown && !markdownAsSource.has(activeTab!)

  /**
   * The leader menu that is open, if one is: `SPC s s` lists this file's
   * lines, `SPC .` the project's files, `SPC ,` the open tabs. `line` is
   * where the cursor was, so the line list opens highlighting it.
   */
  const [picker, setPicker] = React.useState<
    { kind: "lines"; path: string; line: number } | { kind: "files" } | { kind: "buffers" } | null
  >(null)

  // Most recently shown first, for `KEPT_EDITORS`.
  const [recent, setRecent] = React.useState<readonly string[]>([])
  React.useEffect(() => {
    if (activeTab) setRecent((current) => [activeTab, ...current.filter((p) => p !== activeTab)].slice(0, KEPT_EDITORS))
  }, [activeTab])

  /** Shown in the text editor, rather than a preview, a document or a diagram. */
  const inTextEditor = (path: string) => {
    if (!collabora.loaded && isCollaboraFile(path)) return false
    if (inCollabora(path) || officeKindFor(path)) return false
    if (isPreviewable(path)) return false
    // Still being read is fine: the shared copy may well arrive first.
    if (buffers[path] === undefined && !loadingFiles.has(path)) return false
    if (/\.drawio$/i.test(path) && (!drawio.loaded || (drawio.server !== null && !drawioAsXml.has(path)))) return false
    if (isMarkdownPath(path) && !markdownAsSource.has(path)) return false
    return true
  }
  // The active tab first, so it is never the one let go.
  const kept = [activeTab, ...recent]
    .filter((p, i, all): p is string => p !== null && all.indexOf(p) === i && tabs.includes(p) && inTextEditor(p))
    .slice(0, KEPT_EDITORS)
  const activeInTextEditor = activeTab !== null && kept.includes(activeTab)

  const onLeader = React.useCallback(
    (command: LeaderCommand, line: number) => {
      if (!activeTab) return
      switch (command) {
        case "search-buffer":
          setPicker({ kind: "lines", path: activeTab, line })
          return
        case "find-file":
          setPicker({ kind: "files" })
          return
        case "switch-buffer":
          setPicker({ kind: "buffers" })
          return
        case "save":
          void save(activeTab)
          return
        case "kill-buffer":
          closeTab(activeTab)
          return
        case "next-buffer":
        case "prev-buffer": {
          // Wrapping, as Doom's next-buffer does: from the last tab, next is
          // the first.
          const index = tabs.indexOf(activeTab)
          const step = command === "next-buffer" ? 1 : -1
          selectTab(tabs[(index + step + tabs.length) % tabs.length]!)
          return
        }
        case "new-file":
        case "new-folder":
          // Named in the tree, beside the open file (the tree's selection
          // follows the active tab), so the tree has to be on screen.
          if (project) openFiles(project)
          beginCreate(command === "new-file" ? "file" : "folder")
          return
        case "search-project":
          openSearch()
          return
        case "ex":
          // Handled inside the vim layer; never arrives here.
          return
      }
    },
    [activeTab, tabs, save, closeTab, selectTab, openSearch, project, openFiles, beginCreate],
  )

  // Once the strip overflows, the tab you just switched to may be off the end
  // of it. `nearest` on both axes so it slides sideways only as far as it has
  // to, and never scrolls the page vertically to do it.
  React.useEffect(() => {
    strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    })
  }, [activeTab, tabs.length])

  if (tabs.length === 0) {
    return (
      <div data-editor-view="" className="font-code flex flex-1 items-center justify-center p-8">
        <p className="text-muted-foreground text-sm">Choose a file from the tree to open it.</p>
      </div>
    )
  }

  return (
    // JetBrains Mono, not the UI's faces: the whole editor section -- tabs,
    // path bar and buffer -- reads as one surface with the code in it.
    <div data-editor-view="" className="font-code flex min-h-0 flex-1 flex-col">
      {/* The tab strip scrolls rather than wrapping: a second row would shift
          the contents below it every time a file is opened. */}
      {/* Scrolls sideways rather than shrinking the tabs or wrapping onto a
          second row, which would shift the editor down every time a file is
          opened. The scrollbar is hidden because it would eat a third of a
          40px strip; the active tab scrolls itself into view instead. */}
      <div
        ref={strip}
        role="tablist"
        className="no-scrollbar flex h-10 shrink-0 items-center gap-px overflow-x-auto border-b"
        onWheel={(e) => {
          // A plain mouse only has a vertical wheel, and there is nothing to
          // scroll vertically here -- so turn it sideways.
          const el = e.currentTarget
          if (el.scrollWidth <= el.clientWidth) return
          if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
          el.scrollLeft += e.deltaY
        }}
      >
        {tabs.map((path) => (
          <div
            key={path}
            className={cn(
              "group/tab flex h-full shrink-0 items-center gap-2 border-r pr-1 pl-3 text-sm",
              path === activeTab
                ? "border-b-ucch-active bg-background text-ucch-active border-b-2"
                : "text-muted-foreground hover:bg-muted/50",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={path === activeTab}
              onClick={() => selectTab(path)}
              className="max-w-48 truncate outline-hidden"
              title={displayPath(path)}
            >
              {basename(path)}
            </button>
            {dirtyFiles.has(path) && (
              <span
                className="bg-ucch-active size-1.5 shrink-0 rounded-full"
                title="Modified"
                aria-label="Modified"
              />
            )}
            <button
              type="button"
              onClick={() => closeTab(path)}
              // Always present for the active tab so its width does not jump
              // as the pointer crosses it.
              className={cn(
                "hover:bg-muted rounded-sm p-0.5 opacity-0 group-hover/tab:opacity-100",
                path === activeTab && "opacity-100",
              )}
            >
              <XIcon className="size-3.5" />
              <span className="sr-only">Close {basename(path)}</span>
            </button>
          </div>
        ))}
      </div>

      {activeTab && (
        <>
          <div className="text-muted-foreground flex h-8 shrink-0 items-center gap-1.5 border-b px-4 text-xs">
            <FileIcon className="size-3.5" />
            <span className="truncate">{displayPath(activeTab)}</span>
            {fileErrors[activeTab] && (
              <span role="alert" className="text-destructive truncate">
                {fileErrors[activeTab]}
              </span>
            )}
            {/* Nothing to save on a preview: the file is shown, not
                edited, and a permanently disabled Save button would only
                read as something being broken. */}
            {readOnly ? (
              <span className="ml-auto shrink-0" title={`Read from ${project!.onComputer}. Ask in the session to change it.`}>
                Read-only · {project!.onComputer}
              </span>
            ) : activeInCollabora ? (
              <span className="ml-auto shrink-0" title="Opened in Collabora Online, which saves as you edit">
                {collaboraLabel(activeTab)}
              </span>
            ) : showDiagram || showDocument ? (
              <span
                className="ml-auto flex shrink-0 items-center gap-1 text-xs"
                title={showDocument ? "Saved to the workspace as you write" : "Saved to the workspace as you draw"}
              >
                {saving.has(activeTab) ? <Loader2Icon className="size-3.5 animate-spin" /> : <SaveIcon className="size-3.5" />}
                {saving.has(activeTab) ? "Saving" : "Autosave"}
              </span>
            ) : officeKind ? (
              <span className="ml-auto shrink-0">{officeKind === "word" ? "Word" : "Excel"}</span>
            ) : isPreviewable(activeTab) ? (
              <span className="ml-auto shrink-0 text-xs">
                {({ pdf: "PDF", video: "Video", image: "Image" } as const)[previewKindFor(activeTab) ?? "image"]} preview
              </span>
            ) : isResourceTab(activeTab) ? (
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto h-6 px-2 text-xs"
                disabled={
                  buffers[activeTab] === undefined ||
                  buffers[activeTab] === saved[activeTab] ||
                  saving.has(activeTab)
                }
                onClick={() => void save(activeTab)}
                title="Save to Resources (ctrl-S, or :w)"
              >
                {saving.has(activeTab) ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
                Save
              </Button>
            ) : live.has(activeTab) ? (
              <span
                className="ml-auto flex shrink-0 items-center gap-1 text-xs"
                title="Shared live with everyone who has this file open, and saved as you type"
              >
                <RadioIcon className="size-3.5" /> Live
              </span>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto h-6 px-2 text-xs"
                disabled={
                  buffers[activeTab] === undefined ||
                  buffers[activeTab] === saved[activeTab] ||
                  saving.has(activeTab)
                }
                onClick={() => void save(activeTab)}
                title="Save to the workspace (ctrl-S, or :w)"
              >
                {saving.has(activeTab) ? (
                  <Loader2Icon className="animate-spin" />
                ) : (
                  <SaveIcon />
                )}
                Save
              </Button>
            )}
            {isMarkdown && (
              <Button
                variant="ghost"
                size="icon"
                className="size-6 shrink-0"
                aria-pressed={!showDocument}
                title={showDocument ? "Edit the Markdown source" : "Back to the document"}
                onClick={() =>
                  setMarkdownAsSource((current) => {
                    const next = new Set(current)
                    if (next.has(activeTab)) next.delete(activeTab)
                    else next.add(activeTab)
                    return next
                  })
                }
              >
                {showDocument ? <PencilIcon className="size-3.5" /> : <BookOpenIcon className="size-3.5" />}
                <span className="sr-only">{showDocument ? "Edit the Markdown source" : "Back to the document"}</span>
              </Button>
            )}
            {isDrawio && drawio.server && (
              <Segmented
                size="sm"
                aria-label="Show the file as"
                className="shrink-0"
                value={showDiagram ? "diagram" : "xml"}
                onChange={(view) =>
                  setDrawioAsXml((current) => {
                    const next = new Set(current)
                    if (view === "xml") next.add(activeTab)
                    else next.delete(activeTab)
                    return next
                  })
                }
                options={[
                  { value: "diagram", label: "Diagram" },
                  { value: "xml", label: "XML" },
                ]}
              />
            )}
          </div>

          {collaboraPending ? (
            <div className="min-h-0 flex-1">
              <CodeLinesSkeleton />
            </div>
          ) : !officeKind && !activeInCollabora && (isPreviewable(activeTab) ? (
            readOnly ? (
              <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-8 text-center text-sm">
                Pictures, videos and PDFs on {project!.onComputer} cannot be shown here yet. Open the file there.
              </div>
            ) : project && <FilePreview hash={targetOf(project)} path={activeTab} src={resourcePreviewUrl(activeTab)} />
          ) : activeInTextEditor ? null : drawioPending || (loadingFiles.has(activeTab) && buffers[activeTab] === undefined) ? (
            <div className="min-h-0 flex-1">
              <CodeLinesSkeleton />
            </div>
          ) : buffers[activeTab] === undefined ? (
            // No buffer and not loading: the read failed, and the message is
            // already in the bar above.
            <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-8 text-sm">
              {fileErrors[activeTab] ?? "This file could not be opened."}
            </div>
          ) : showDocument ? (
            <MarkdownFile
              key={activeTab}
              text={buffers[activeTab]!}
              onSave={(markdown) => save(activeTab, markdown)}
            />
          ) : showDiagram ? (
            <DrawioFile
              key={activeTab}
              server={drawio.server!}
              text={buffers[activeTab]!}
              onSave={(xml) => save(activeTab, xml)}
            />
          ) : null)}
        </>
      )}

      {/* The text editors, the active one and the last few behind it, hidden. */}
      {kept.map((path) => (
        <div key={path} className={cn("min-h-0 flex-1 flex-col", path === activeTab ? "flex" : "hidden")}>
          <LiveFile
            path={path}
            active={path === activeTab}
            initialText={buffers[path]}
            text={buffers[path]}
            onChange={(text) => setBuffer(path, text)}
            onSave={() => void save(path)}
            onChat={(from, to, command) => openCodeChat(path, from, to, command)}
            onLeader={onLeader}
            // Only when it is this file's: the request outlives the click, and
            // a line number from another file means nothing here.
            reveal={reveal?.path === path ? reveal : null}
          />
        </div>
      ))}

      {/* Kept mounted while their tab is in the background: reopening a
          document would lose its place, and in Collabora its undo history. */}
      {officeTarget && collabora.loaded && tabs.map((path) => {
        const collab = inCollabora(path)
        const kind = collab ? null : officeKindFor(path)
        if (!collab && !kind) return null
        return (
          <div
            key={JSON.stringify([officeTarget, path, collab])}
            className={cn("min-h-0 flex-1 flex-col font-sans", path === activeTab ? "flex" : "hidden")}
          >
            {collab ? (
              <CollaboraFrame target={officeTarget} path={path} />
            ) : (
              <OfficeFile target={officeTarget} path={path} kind={kind!} />
            )}
          </div>
        )
      })}

      {picker?.kind === "lines" && (
        <LineSearch
          text={buffers[picker.path] ?? ""}
          line={picker.line}
          onClose={() => setPicker(null)}
          onPick={(line) => revealInFile(picker.path, line)}
        />
      )}
      {picker?.kind === "files" && (
        <LeaderPicker
          open
          onOpenChange={(open) => !open && setPicker(null)}
          title="Find file"
          placeholder="Find file in project…"
          items={fileItems(flattenTree(tree))}
          onPick={openFile}
        />
      )}
      {picker?.kind === "buffers" && (
        <LeaderPicker
          open
          onOpenChange={(open) => !open && setPicker(null)}
          title="Switch buffer"
          placeholder="Switch to an open file…"
          items={fileItems(tabs, (path) =>
            buffers[path] !== undefined && buffers[path] !== saved[path] ? "modified" : undefined,
          )}
          initialValue={activeTab ?? undefined}
          onPick={selectTab}
        />
      )}
    </div>
  )
}

/**
 * One open file, bound to its shared document: everyone with the file open
 * types into the same text and sees each other's cursors, and the collab
 * service writes it back to disk a moment after typing stops. A change on
 * disk -- the agent, a terminal -- arrives through the document too, as an
 * edit that leaves every cursor where it was.
 *
 * Until the document has synced, the file is shown as read, unchangeable,
 * so opening it never flashes a skeleton. A document the service refuses or
 * cannot be reached for is edited the old way: saved with `:w`, over the
 * version it was opened at.
 *
 * The read and the shared copy are asked for together, and the editor opens
 * on whichever comes first -- a skeleton only until then. It is one editor
 * throughout: the shared copy is bound into it in place, not by building a
 * second one.
 */
function LiveFile({
  path,
  initialText,
  text,
  ...props
}: Omit<React.ComponentProps<typeof VimEditorType>, "initialText" | "text"> & {
  /** The file as read, or undefined while the read is on its way. */
  initialText: string | undefined
  text: string | undefined
}) {
  const { project, setLive, panelKey } = useFilesPanel()
  // Each session has its own place in a file.
  const placeKey = `${panelKey}:${path}`
  // A resource file is not in the project's workspace, so there is no shared
  // document for it: it is edited the old way, saved with `:w`.
  const resource = isResourceTab(path)
  // The shared copy is made from the server's file, and there is none for a project on a person's computer.
  const name = project && !resource && !project.onComputer ? fileDocumentName(project.id, project.sessionHash, path) : null
  const { shown, failed } = useCollabDocument(name, { fresh: true, giveUpAfterMs: 5000 })
  const user = useCollabUser()
  const isLive = shown !== null
  const gitBase = useGitBase(resource ? null : project, path)

  React.useEffect(() => {
    setLive(path, isLive)
    return () => setLive(path, false)
  }, [path, isLive, setLive])

  React.useEffect(() => {
    shown?.provider.setAwarenessField("user", user)
  }, [shown?.provider, user])

  if (!shown && text === undefined) {
    return (
      <div className="min-h-0 flex-1">
        <CodeLinesSkeleton />
      </div>
    )
  }
  if (resource) return <VimEditor path={path} placeKey={placeKey} initialText={initialText!} text={text!} {...props} />
  const ytext = shown?.provider.document.getText(FILE_FIELD)
  return (
    <VimEditor
      path={path}
      placeKey={placeKey}
      {...props}
      initialText={ytext ? ytext.toString() : initialText!}
      text={text ?? ""}
      gitBase={gitBase}
      collab={shown && ytext ? { ytext, awareness: shown.provider.awareness } : undefined}
      // Out of touch: paused rather than kept, since a copy typed into
      // offline could not be merged back into one reopened from disk.
      // Before the shared copy, read-only unless it will never come.
      readOnly={shown ? !shown.connected || shown.readOnly : !failed}
    />
  )
}

/**
 * The file as the last commit has it, for the change bar beside the line
 * numbers, or null for none: not a repository, or a file HEAD does not hold.
 *
 * Under `qk.git.all`, which the server's git events invalidate, so a commit
 * -- here, by the agent, in a terminal -- moves the base and clears the bar.
 */
function useGitBase(project: { hash: string; sessionHash?: string | null } | null, path: string): string | null {
  const hash = project?.hash ?? ""
  const session = project?.sessionHash ?? null
  const { data } = useQuery({
    queryKey: qk.git.headContent(hash, session, path),
    queryFn: () => fetchGitHeadContent(targetOf({ hash, sessionHash: session }), path),
    enabled: project !== null,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  })
  return data?.content ?? null
}

/**
 * `SPC s s`: every line of the file, narrowed by the words typed, Enter to
 * go there.
 *
 * Mounted only while open, so the rows are built from the buffer as it is
 * now rather than kept in step with every keystroke in the editor.
 */
function LineSearch({
  text,
  line,
  onClose,
  onPick,
}: {
  text: string
  line: number
  onClose: () => void
  onPick: (line: number) => void
}) {
  const filter = React.useCallback(
    (query: string): PickerItem[] =>
      matchLines(text, query).map((match) => ({
        value: String(match.line),
        label: (
          <>
            <span className="text-muted-foreground w-10 shrink-0 text-right font-mono text-xs">
              {match.line}
            </span>
            <span className="truncate font-mono text-xs">{match.text.trim()}</span>
          </>
        ),
      })),
    [text],
  )

  return (
    <LeaderPicker
      open
      onOpenChange={(open) => !open && onClose()}
      title="Search buffer"
      placeholder="Search lines…"
      items={[]}
      filter={filter}
      initialValue={String(line)}
      onPick={(value) => onPick(Number(value))}
      empty="No matching lines."
    />
  )
}

/** Rows for a list of paths: icon, name, and the folder it is in. */
function fileItems(paths: readonly string[], hint?: (path: string) => string | undefined): PickerItem[] {
  return paths.map((path) => {
    const note = hint?.(path)
    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
    return {
      value: path,
      keywords: [basename(path)],
      label: (
        <>
          <FileTypeIcon name={basename(path)} kind="file" />
          <span className="truncate">{basename(path)}</span>
          {folder && <span className="text-muted-foreground truncate text-xs">{folder}</span>}
          {note && <span className="text-ucch-active ml-auto shrink-0 text-xs">{note}</span>}
        </>
      ),
    }
  })
}

/** A resource image, PDF or video's bytes, from its store rather than the project. */
function resourcePreviewUrl(path: string): string | undefined {
  const resource = parseResourceTab(path)
  return resource ? resourceContentUrl(resource.workspaceId, resource.storeId, resource.key) : undefined
}
