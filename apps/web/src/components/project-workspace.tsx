"use client"

import * as React from "react"
import dynamic from "next/dynamic"
import { usePathname } from "next/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { ArrowLeftIcon } from "lucide-react"

import { FrameworkSuggestion } from "@/components/framework-suggestion"
import { ChatDock, ChatPortal } from "@/components/chat-dock"
import { useCurrentProject, useFilesPanel, type ViewMode } from "@/components/files-panel"
import type { DocLocation } from "@/components/notes/notes-workspace"
import { BrowserViewSkeleton, CodeLinesSkeleton, DesignViewSkeleton, DocsSidebarSkeleton, NotesSkeleton } from "@/components/page-skeletons"
import { ProjectChat, type BrowserReference } from "@/components/project-chat"
import { SessionContextCard } from "@/components/session-context-card"
import { useIsMobile } from "@/hooks/use-mobile"
import { flattenEntries } from "@/lib/file-tree"
import { useProject } from "@/lib/queries/project"
import { useComputerOf } from "@/lib/project-server"
import { qk } from "@/lib/query-keys"
import { useProjectEvents } from "@/lib/realtime"
import { settingsPageHref } from "@/lib/sections"
import type { Project, ProjectSession } from "@/lib/session"
import { stageAddress } from "@/lib/session-stage"
import { TransitionLink } from "@/lib/view-transitions"
import { useIsSkillsWorkspace } from "@/lib/workspace-context"

// Loaded on first use rather than with the page. The terminal brings xterm
// and its addons; git brings the diff view and with it most of CodeMirror's
// language packs. Neither is needed to read a conversation, which is what
// almost every visit to this page is for.
const TerminalView = dynamic(
  () => import("@/components/terminal-view").then((m) => m.TerminalView),
  { ssr: false },
)
const GitView = dynamic(() => import("@/components/git/git-view").then((m) => m.GitView), {
  ssr: false,
})
// The board itself (tldraw) is split again inside it, on first open of a design.
const DesignView = dynamic(() => import("@/components/design/design-view").then((m) => m.DesignView), {
  ssr: false,
  loading: () => <DesignViewSkeleton />,
})
// The file and documentation views bring Yjs and the collab client.
const CodeEditor = dynamic(() => import("@/components/code-editor").then((m) => m.CodeEditor), {
  ssr: false,
  loading: () => (
    <div className="min-h-0 flex-1">
      <CodeLinesSkeleton />
    </div>
  ),
})
const NotesWorkspace = dynamic(
  () => import("@/components/notes/notes-workspace").then((m) => m.NotesWorkspace),
  { ssr: false, loading: () => <NotesSkeleton embedded /> },
)
const DocsSidebar = dynamic(() => import("@/components/notes/docs-sidebar").then((m) => m.DocsSidebar), {
  ssr: false,
  loading: () => <DocsSidebarSkeleton />,
})
const BrowserView = dynamic(() => import("@/components/browser-view").then((m) => m.BrowserView), {
  ssr: false,
  loading: () => <BrowserViewSkeleton />,
})

/**
 * A project's views: the conversation, the files, its documentation, a
 * shell, and git -- of one session of it, when `session` is given.
 *
 * All are reached from the same URL rather than from separate routes,
 * because the tree stays open across the switch -- the mode is which half of
 * the same project view you are looking at, not where you are.
 */
export function ProjectWorkspace({
  panelKey,
  project: seed,
  session,
}: {
  /** The session's key on the stage, and of its panel. */
  panelKey: string
  project: Project
  session?: ProjectSession
}) {
  // The live copy, so a rename or a new preview port shows without the page
  // being rendered again (`ProjectSeed` on the page fills it).
  const base = useProject(seed.hash) ?? seed
  // In a project session the files, the terminal and git work in the
  // session's own worktree; a session without a branch -- the project's
  // first, or one older than worktrees -- works in the main checkout. A
  // session a handoff started works in the old one's worktree, named by
  // that one's hash (`treeHash`), which is what its file events carry.
  // One on a person's computer is always read by its own name: that computer
  // knows which folder it works in.
  const onComputer = useComputerOf(base, session?.id)?.name ?? null
  const sessionHash = session && (session.branch || onComputer) ? (session.treeHash ?? session.hash) : null
  const project = React.useMemo(() => ({ ...base, sessionHash, panelKey, onComputer }), [base, sessionHash, panelKey, onComputer])
  useCurrentProject(project)
  const { mode, sidebar, setMode, panelKey: open } = useFilesPanel()
  React.useEffect(() => {
    if (onComputer && ON_SERVER_ONLY.has(mode)) setMode("chat")
  }, [onComputer, mode, setMode])
  // Its files change where nothing here watches them: read again after each turn.
  const queryClient = useQueryClient()
  useProjectEvents(onComputer ? base.id : null, (event) => {
    if (event.type !== "agent.turn_completed" && event.type !== "agent.turn_failed") return
    void queryClient.invalidateQueries({ queryKey: qk.files.all })
    void queryClient.invalidateQueries({ queryKey: qk.git.all })
  })
  // Shown before its URL is: only once the address is this session's, and the
  // panel too, is the view in it ours to read and write.
  const here = stageAddress(usePathname())?.key === panelKey && open === panelKey
  // Before `useViewInUrl`, which takes the word out of the address again.
  useFolderInUrl(project, here)
  useViewInUrl(mode, setMode, here)
  const skillsProject = useIsSkillsWorkspace(project.workspaceId)

  // ProjectChat holds its thread's subscription, so it stays mounted and
  // hidden rather than unmounting: switching to files and back would
  // otherwise end the subscription and replay the thread again. It is
  // rendered through a portal so the right-hand column can show the same
  // instance beside the editor; the dock here is where it sits otherwise.
  const docked = mode !== "chat" && sidebar === "chat"

  // Once opened, the terminal stays mounted (see below); until then it is
  // not mounted at all, so its chunk is not fetched for a visit that never
  // opens it. Set during render, React's pattern for state derived from a
  // prop, so the first frame in terminal mode already has it.
  const [terminalOpened, setTerminalOpened] = React.useState(mode === "terminal")
  if (mode === "terminal" && !terminalOpened) setTerminalOpened(true)

  // The page and view of the documentation open here. Held by the session
  // rather than the workspace, which unmounts behind the chat, so coming
  // back lands where you left it.
  const [doc, setDoc] = React.useState<DocLocation>({ noteId: null, view: "notes" })
  // Its sidebar: beside the chat when asked for, beside a page unless closed.
  // A phone has no room for both, so there it waits to be asked.
  const isMobile = useIsMobile()
  const [docsPanel, setDocsPanel] = React.useState<boolean | null>(null)
  const docsOpen = docsPanel ?? (mode === "docs" && !isMobile)
  const toggleDocs = () => setDocsPanel(!docsOpen)
  const [gitRepair, setGitRepair] = React.useState<{ token: number; text: string } | null>(null)
  // A page marked up in the browser, on its way into the composer.
  const [browserRef, setBrowserRef] = React.useState<BrowserReference | null>(null)
  return (
    <>
      {skillsProject && (
        <div className="bg-muted/40 flex min-w-0 shrink-0 items-center gap-3 border-b px-3 py-1.5 text-xs">
          <TransitionLink
            href={settingsPageHref("skills")}
            className="hover:text-foreground focus-visible:ring-focus-ring text-muted-foreground flex shrink-0 items-center gap-1 rounded-sm font-medium outline-none focus-visible:ring-2"
          >
            <ArrowLeftIcon className="size-3.5" aria-hidden />
            Back to Skills
          </TransitionLink>
          <span className="text-muted-foreground min-w-0 truncate">
            Skills are built here, and checked before sessions use them.
          </span>
        </div>
      )}
      <ChatPortal>
        <ProjectChat project={project} session={session} gitRepair={gitRepair} browserRef={browserRef} />
      </ChatPortal>
      {/* Relative, for the documentation's sidebar, which covers the page on a phone. */}
      <div className="relative flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!docked && (
        // Relative, for the details card that floats at its top right.
        <div className={mode === "chat" ? "ucch-view-in @container/session relative flex min-h-0 flex-1 flex-col" : "hidden"}>
          {/* "This looks like Laravel": shown only while it has something to offer (plan3 §3.7). */}
          {mode === "chat" && !skillsProject && !onComputer && <FrameworkSuggestion project={project} />}
          <ChatDock className="flex min-h-0 flex-1 flex-col" />
          {mode === "chat" && <SessionContextCard project={project} session={session} docsOpen={docsOpen} onToggleDocs={toggleDocs} />}
        </div>
      )}
      <KeptView shown={mode === "file"}>
        <CodeEditor />
      </KeptView>

      {/* The project's notes, on the session's own URL: moving between
          pages changes `doc`, not the address. Kept like the editor; the
          note editor inside it is code-split. */}
      <KeptView shown={mode === "docs"}>
        <NotesWorkspace project={base} location={doc} onLocationChange={setDoc} sidebar={{ open: docsOpen, toggle: toggleDocs }} />
      </KeptView>

      {/* Mounted alongside the chat rather than swapped in: a shell keeps
          running while you read the files, and its scrollback is still there
          when you come back. Nothing is loaded until the view is first
          opened. */}
      {terminalOpened && (
        <div className={mode === "terminal" ? "ucch-view-in flex min-h-0 flex-1 flex-col" : "hidden"}>
          <TerminalView project={project} active={mode === "terminal"} />
        </div>
      )}

      {/* Mounted only while shown, like the editor: its socket and poll have
          no reason to run behind the chat. */}
      {/* Mounted only while shown: its live stream costs the server a
          screencast for as long as it is open. */}
      {mode === "browser" && (
        <div className={VIEW}>
        <BrowserView
          project={project}
          threadId={session?.id ?? null}
          onReference={(text, file) => {
            setBrowserRef((previous) => ({ token: (previous?.token ?? 0) + 1, text, file }))
            setMode("chat")
          }}
        />
        </div>
      )}

      {mode === "design" && <div className={VIEW}><DesignView project={project} /></div>}

      {mode === "git" && <div className={VIEW}><GitView project={project} session={session ?? null} onFixWithAI={(text) => {
        setGitRepair((previous) => ({ token: (previous?.token ?? 0) + 1, text }))
        setMode("chat")
      }} /></div>}
      </div>
      {docsOpen && (mode === "chat" || mode === "docs") && !skillsProject && project.workspaceKind !== "session" && (
        <DocsSidebar
          project={base}
          location={mode === "docs" ? doc : null}
          onOpen={(next) => {
            setDoc(next)
            setMode("docs")
            setDocsPanel(!isMobile)
          }}
          onClose={() => setDocsPanel(false)}
        />
      )}
      </div>
    </>
  )
}

/**
 * `?view=files` (with `&folder=name`): the file tree beside the session,
 * that folder open in it. How Settings → Skills opens a skill's folder. Read
 * on every visit, not once: a kept session is linked to again.
 */
function useFolderInUrl(project: Project, here: boolean) {
  const { openFiles, tree, treeLoaded, setExpanded, select } = useFilesPanel()
  const [wanted, setWanted] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!here) return
    const url = new URL(window.location.href)
    if (url.searchParams.get("view") !== "files") return
    openFiles(project)
    setWanted(url.searchParams.get("folder"))
    url.searchParams.delete("view")
    url.searchParams.delete("folder")
    window.history.replaceState(window.history.state, "", url)
    // `openFiles` and the project's object change without the address doing so.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [here])

  React.useEffect(() => {
    if (!here || !wanted || !treeLoaded) return
    const folder = flattenEntries(tree).find((entry) => entry.kind === "folder" && entry.name === wanted)
    if (folder) {
      const parts = folder.path.split("/")
      parts.forEach((_, i) => setExpanded(parts.slice(0, i + 1).join("/"), true))
      select(folder.path)
    }
    setWanted(null)
  }, [here, wanted, treeLoaded, tree, setExpanded, select])
}

/** Views that need the project's folder on a server: not there for one on a person's computer. */
const ON_SERVER_ONLY: ReadonlySet<ViewMode> = new Set(["terminal", "browser", "design"])

/** A view filling the page, fading in as it is opened. */
const VIEW = "ucch-view-in flex min-h-0 flex-1 flex-col"

/**
 * A view that stays mounted once it has been opened: going to the chat and
 * back finds its tabs and place as they were. Hidden, its connections close
 * (`Activity`); nothing of it is loaded before the first visit.
 */
function KeptView({ shown, children }: { shown: boolean; children: React.ReactNode }) {
  const [opened, setOpened] = React.useState(shown)
  if (shown && !opened) setOpened(true)
  if (!opened) return null
  return (
    <React.Activity mode={shown ? "visible" : "hidden"}>
      <div className={VIEW}>{children}</div>
    </React.Activity>
  )
}

/** The views worth a link: a file view needs a file open, so it is not one. */
const LINKED_VIEWS: ReadonlySet<ViewMode> = new Set(["docs", "terminal", "git", "browser", "design"])

/**
 * Keeps the view in the URL's `?view=` so a reload or a shared link opens
 * on it. Read once when the session's page opens (after `useCurrentProject`
 * has reset it to the chat), and written with `replaceState` as it changes
 * -- a view is not somewhere the back button should step through. A session
 * that comes back keeps the view it was left on, and writes that.
 */
function useViewInUrl(mode: ViewMode, setMode: (mode: ViewMode) => void, here: boolean) {
  const restored = React.useRef(false)
  React.useEffect(() => {
    if (!here || restored.current) return
    restored.current = true
    const wanted = new URL(window.location.href).searchParams.get("view") as ViewMode | null
    if (wanted && LINKED_VIEWS.has(wanted)) setMode(wanted)
    // Once per session page; `setMode` is stable in what it does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [here])

  React.useEffect(() => {
    if (!here || !restored.current) return
    const url = new URL(window.location.href)
    const current = url.searchParams.get("view")
    const next = LINKED_VIEWS.has(mode) ? mode : null
    if (current === next) return
    if (next) url.searchParams.set("view", next)
    else url.searchParams.delete("view")
    window.history.replaceState(window.history.state, "", url)
  }, [mode, here])
}
