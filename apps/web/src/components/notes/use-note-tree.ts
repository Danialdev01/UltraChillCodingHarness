"use client"

import * as React from "react"

import { isUnder } from "@/lib/note-tree"
import { NoteMoveConflictError, createNote, deleteNote, moveNote, type NoteSummary } from "@/lib/notes-api"
import { useCachedState } from "@/lib/queries/cached-state"
import { projectQueries } from "@/lib/queries/project-data"
import { useToast } from "@/lib/realtime"

const NONE: NoteSummary[] = []

/**
 * A project's page tree and what can be done to it. Cached, so the open page
 * and a session's sidebar read one copy, and coming back shows it at once.
 * What to open after a page is made or deleted is the caller's business.
 */
export function useNoteTree(projectHash: string) {
  const query = projectQueries.notesTree(projectHash)
  const [tree, setTree, refresh, state] = useCachedState(query.queryKey, query.queryFn, { persist: query.persist })
  const notes = tree?.notes ?? NONE
  const notesRef = React.useRef(notes)
  notesRef.current = notes
  const toast = useToast()

  const setNotes = React.useCallback(
    (update: NoteSummary[] | ((current: NoteSummary[]) => NoteSummary[])) =>
      setTree((current) => ({
        rootId: current?.rootId ?? "",
        notes: typeof update === "function" ? update(current?.notes ?? []) : update,
      })),
    [setTree],
  )

  const createPage = React.useCallback(
    async (parentId: string, title?: string) => {
      const created = await createNote(projectHash, { parentId, title })
      const { content: _content, createdAt: _createdAt, ...summary } = created
      setNotes((current) => [...current, summary])
      return summary
    },
    [projectHash, setNotes],
  )

  const deletePage = React.useCallback(
    async (id: string) => {
      await deleteNote(projectHash, id)
      // Everything under it went with it on the server; drop the same here
      // rather than wait for a refetch, then confirm with one.
      setNotes((current) => current.filter((n) => !isUnder(current, n.id, id)))
      void refresh()
    },
    [projectHash, setNotes, refresh],
  )

  const movePage = React.useCallback(
    async (id: string, to: { parentId: string; position: number }) => {
      // Moved from where this tab last saw it; if another window has moved it
      // since, the server refuses and the tree snaps to where it really is.
      const from = notesRef.current.find((n) => n.id === id)?.parentId ?? undefined
      try {
        setNotes(await moveNote(projectHash, id, { ...to, ...(from ? { ifParentId: from } : {}) }))
      } catch (error) {
        if (!(error instanceof NoteMoveConflictError)) throw error
        setNotes(error.notes)
        toast({
          tone: "error",
          title: "That page was moved in another window",
          description: "Your move was reverted; the tree shows where it is now.",
        })
      }
    },
    [projectHash, setNotes, toast],
  )

  return {
    notes,
    rootId: tree?.rootId || null,
    error: state.error ? state.error.message || "Could not load the notes." : null,
    setNotes,
    refresh,
    createPage,
    movePage,
    deletePage,
  }
}
