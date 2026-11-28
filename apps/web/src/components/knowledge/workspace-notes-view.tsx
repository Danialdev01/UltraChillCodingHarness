"use client"

import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { LinkIcon, SparklesIcon, UnlinkIcon } from "lucide-react"

import { KnowledgeNav } from "@/components/knowledge/knowledge-nav"
import { NoteBreadcrumb } from "@/components/notes/note-breadcrumb"
import { NoteEditor } from "@/components/notes/note-editor"
import { NotesProvider, type NotesContextValue } from "@/components/notes/notes-context"
import { NoteSearchDialog } from "@/components/notes/note-search-dialog"
import { NoteTreeSidebar } from "@/components/notes/note-tree-sidebar"
import { NotePageSkeleton } from "@/components/page-skeletons"
import { Input } from "@/components/ui/input"
import {
  NoteMoveConflictError,
  createNote,
  deleteNote,
  fetchNote,
  moveNote,
  updateNote,
  type Note,
  type NoteSummary,
} from "@/lib/notes-api"
import { useToast } from "@/lib/realtime"
import { workspaceNoteHref } from "@/lib/sections"
import { titleOrUntitled } from "@/lib/note-tree"
import { cn } from "@/lib/utils"
import { TransitionLink, useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { useBacklinks, useWorkspaceNotesTree, workspaceNoteKeys } from "@/lib/workspace-notes"

/**
 * The workspace's shared notes: company information, meetings, targets,
 * finance -- the same page tree and editor as a project's Knowledge tab,
 * owned by the workspace. `[[` links pages, `#` tags them, and each page
 * lists the pages that link to it.
 *
 * The URL says which page is open (`/knowledge` for the root); the tree is a
 * cached query, so moving between pages keeps it on screen and only the
 * editor, keyed by page, remounts.
 */
export function WorkspaceNotesView({
  workspaceId,
  workspaceName,
  noteId,
  canWrite,
}: {
  workspaceId: string
  workspaceName: string
  noteId: string | null
  canWrite: boolean
}) {
  const scope = React.useMemo(() => ({ workspaceId }), [workspaceId])
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const toast = useToast()
  const queryClient = useQueryClient()
  const treeKey = workspaceNoteKeys.tree(workspaceId)
  const tree = useWorkspaceNotesTree(workspaceId)
  const notes = React.useMemo(() => tree.data?.notes ?? [], [tree.data])
  const rootId = tree.data?.rootId ?? null
  const activeId = noteId ?? rootId
  const notesRef = React.useRef(notes)
  notesRef.current = notes

  const setNotes = React.useCallback(
    (update: NoteSummary[] | ((current: NoteSummary[]) => NoteSummary[])) =>
      queryClient.setQueryData<{ notes: NoteSummary[]; rootId: string }>(treeKey, (current) => ({
        rootId: current?.rootId ?? "",
        notes: typeof update === "function" ? update(current?.notes ?? []) : update,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is the workspace id
    [queryClient, workspaceId],
  )
  /** The tree and everything drawn from it: the graph, tags, backlinks. */
  const refreshAll = React.useCallback(
    () => void queryClient.invalidateQueries({ queryKey: workspaceNoteKeys.all(workspaceId) }),
    [queryClient, workspaceId],
  )

  const [note, setNote] = React.useState<Note | null>(null)
  const [noteError, setNoteError] = React.useState<string | null>(null)
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [treeOpen, setTreeOpen] = React.useState(true)

  // ⌘P or ⌘O finds a page by title or by what it says, as in Obsidian.
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()
      if ((key !== "p" && key !== "o") || !(event.metaKey || event.ctrlKey) || event.shiftKey) return
      event.preventDefault()
      setSearchOpen((previous) => !previous)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  React.useEffect(() => {
    if (!activeId) return
    let cancelled = false
    setNote(null)
    setNoteError(null)
    fetchNote(scope, activeId).then(
      (loaded) => !cancelled && setNote(loaded),
      (error: unknown) =>
        !cancelled && setNoteError(error instanceof Error ? error.message : "Could not open that page."),
    )
    return () => {
      cancelled = true
    }
  }, [scope, activeId])

  const href = React.useCallback((id: string) => workspaceNoteHref(ws, id, rootId ?? undefined), [ws, rootId])
  const open = React.useCallback((id: string) => router.push(href(id)), [router, href])

  const createPage = React.useCallback(
    async (parentId: string, title?: string) => {
      const created = await createNote(scope, { parentId, title })
      const { content: _content, createdAt: _createdAt, ...summary } = created
      setNotes((current) => [...current, summary])
      refreshAll()
      return summary
    },
    [scope, setNotes, refreshAll],
  )

  const removePage = React.useCallback(
    async (id: string) => {
      await deleteNote(scope, id)
      if (activeId && isUnder(notesRef.current, activeId, id)) router.push(workspaceNoteHref(ws, null))
      refreshAll()
    },
    [scope, activeId, router, ws, refreshAll],
  )

  const movePage = React.useCallback(
    async (id: string, to: { parentId: string; position: number }) => {
      const from = notesRef.current.find((n) => n.id === id)?.parentId ?? undefined
      try {
        setNotes(await moveNote(scope, id, { ...to, ...(from ? { ifParentId: from } : {}) }))
      } catch (error) {
        if (!(error instanceof NoteMoveConflictError)) throw error
        setNotes(error.notes)
        toast({
          tone: "error",
          title: "That page was moved by someone else",
          description: "The tree shows where it is now.",
        })
      }
    },
    [scope, setNotes, toast],
  )

  const patchSummary = React.useCallback(
    (id: string, patch: Partial<NoteSummary>) =>
      setNotes((current) => current.map((n) => (n.id === id ? { ...n, ...patch } : n))),
    [setNotes],
  )

  const context = React.useMemo<NotesContextValue>(
    () => ({ scope, notes, rootId, activeId, createPage, open, href }),
    [scope, notes, rootId, activeId, createPage, open, href],
  )

  const treeError = tree.isError ? tree.error.message || "Could not load the notes." : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KnowledgeNav />
      <NotesProvider value={context}>
        <div className="flex min-h-0 flex-1">
          <NoteSearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <NoteBreadcrumb
              noteId={activeId}
              treeOpen={treeOpen}
              onToggleTree={() => setTreeOpen((value) => !value)}
              onSearch={() => setSearchOpen(true)}
            />
            <div className="min-h-0 flex-1 overflow-y-auto">
              {noteError ? (
                <p className="text-muted-foreground p-8 text-sm">{noteError}</p>
              ) : note && note.id === activeId ? (
                <>
                  <NoteEditor
                    key={note.id}
                    scope={scope}
                    note={note}
                    onSummaryChange={(patch) => patchSummary(note.id, patch)}
                  />
                  <div className="mx-auto w-full max-w-[var(--ucch-doc-width,48rem)] px-8 pb-16">
                    <DescriptionField
                      key={note.id}
                      note={notes.find((n) => n.id === note.id) ?? note}
                      canWrite={canWrite}
                      onSave={async (summary) => {
                        const saved = await updateNote(scope, note.id, { summary })
                        patchSummary(note.id, {
                          summary: saved.summary ?? null,
                          summarySource: saved.summarySource ?? null,
                        })
                      }}
                    />
                    {note.parentId !== null || notes.length > 1 ? (
                      <Backlinks workspaceId={workspaceId} noteId={note.id} href={href} />
                    ) : null}
                  </div>
                </>
              ) : (
                <NotePageSkeleton />
              )}
            </div>
          </div>
          <div
            data-state={treeOpen ? "open" : "closed"}
            aria-hidden={!treeOpen}
            className="flex w-60 shrink-0 overflow-hidden transition-[width] duration-200 ease-linear data-[state=closed]:w-0"
          >
            <NoteTreeSidebar
              projectName={workspaceName}
              onCreate={createPage}
              onDelete={removePage}
              onMove={movePage}
              error={treeError}
            />
          </div>
        </div>
      </NotesProvider>
    </div>
  )
}

/**
 * The page's one-line description: what agents see in their catalog of the
 * workspace's knowledge, and what decides whether they open the page. Written
 * for the page by a model when nobody has; a line typed here is kept.
 */
function DescriptionField({
  note,
  canWrite,
  onSave,
}: {
  note: NoteSummary
  canWrite: boolean
  onSave(summary: string | null): Promise<void>
}) {
  const [value, setValue] = React.useState(note.summarySource === "user" ? (note.summary ?? "") : "")
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const written = note.summarySource === "user" ? (note.summary ?? "") : ""
  const suggested = note.summarySource !== "user" ? note.summary : null

  const commit = async () => {
    const next = value.trim()
    if (next === written) return
    setSaving(true)
    setError(null)
    try {
      await onSave(next || null)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the description.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="mt-10 border-t pt-4" aria-label="Description for agents">
      <label className="text-muted-foreground mb-1.5 flex items-center gap-1.5 text-xs font-medium">
        <SparklesIcon className="size-3.5" aria-hidden />
        Description for agents
      </label>
      <Input
        value={value}
        disabled={!canWrite}
        maxLength={160}
        placeholder={suggested ? `${suggested} (written automatically)` : "One line on what this page holds"}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") (event.target as HTMLInputElement).blur()
        }}
        className="h-8 text-sm"
      />
      <p className={cn("mt-1 text-xs", error ? "text-destructive" : "text-muted-foreground")}>
        {error ??
          (saving ? "Saving…" : "Agents in this workspace see this line and open the page when it is relevant.")}
      </p>
    </section>
  )
}

/** The pages that link here, and the ones that name this page without a link. */
function Backlinks({ workspaceId, noteId, href }: { workspaceId: string; noteId: string; href(id: string): string }) {
  const links = useBacklinks(workspaceId, noteId)
  if (links.isPending) return null
  if (links.isError) return <p className="text-destructive mt-6 text-xs">{links.error.message}</p>
  const { linked, unlinked } = links.data
  return (
    <section className="mt-8 flex flex-col gap-5" aria-label="Backlinks">
      <BacklinkList
        icon={LinkIcon}
        title="Linked mentions"
        empty="No page links here yet. Type [[ in another page to link it."
        items={linked}
        href={href}
      />
      {unlinked.length > 0 && <BacklinkList icon={UnlinkIcon} title="Unlinked mentions" items={unlinked} href={href} />}
    </section>
  )
}

function BacklinkList({
  icon: Icon,
  title,
  empty,
  items,
  href,
}: {
  icon: typeof LinkIcon
  title: string
  empty?: string
  items: { id: string; title: string; icon: string | null; snippet: string }[]
  href(id: string): string
}) {
  return (
    <div>
      <h3 className="text-muted-foreground mb-2 flex items-center gap-1.5 text-xs font-medium">
        <Icon className="size-3.5" aria-hidden />
        {title}
        <span className="tabular-nums">{items.length}</span>
      </h3>
      {items.length === 0 ? (
        <p className="text-muted-foreground text-xs">{empty}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {items.map((item) => (
            <li key={item.id}>
              <TransitionLink
                href={href(item.id)}
                className="hover:bg-muted focus-visible:ring-ring block rounded-md px-2 py-1.5 outline-none focus-visible:ring-2"
              >
                <span className="block truncate text-sm">
                  {item.icon ? `${item.icon} ` : ""}
                  {titleOrUntitled(item.title)}
                </span>
                {item.snippet && <span className="text-muted-foreground line-clamp-2 text-xs">{item.snippet}</span>}
              </TransitionLink>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function isUnder(notes: readonly NoteSummary[], id: string, ancestorId: string): boolean {
  const parentOf = new Map(notes.map((n) => [n.id, n.parentId]))
  let current: string | null | undefined = id
  const seen = new Set<string>()
  while (current && !seen.has(current)) {
    if (current === ancestorId) return true
    seen.add(current)
    current = parentOf.get(current)
  }
  return false
}
