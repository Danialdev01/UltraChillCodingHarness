"use client"

import { useQuery } from "@tanstack/react-query"

import { fetchBacklinks, fetchNoteGraph, fetchNoteTags, listNotes, searchNotes, type NotesScope } from "@/lib/notes-api"

/**
 * A workspace's shared notes, as queries. There is no workspace event feed:
 * the body of an open page is live through the collab service, and the tree
 * and graph are refetched when the tab comes back into focus and every so
 * often while it is open, so another member's new page shows up on its own.
 */
export const workspaceNoteKeys = {
  all: (workspaceId: string) => ["workspace-notes", workspaceId] as const,
  tree: (workspaceId: string) => ["workspace-notes", workspaceId, "tree"] as const,
  graph: (workspaceId: string) => ["workspace-notes", workspaceId, "graph"] as const,
  tags: (workspaceId: string) => ["workspace-notes", workspaceId, "tags"] as const,
  backlinks: (workspaceId: string, noteId: string) => ["workspace-notes", workspaceId, "backlinks", noteId] as const,
  search: (workspaceId: string, q: string) => ["workspace-notes", workspaceId, "search", q] as const,
}

/** How often an open tab looks for other people's changes to the tree. */
const TREE_POLL_MS = 20_000

export function workspaceScope(workspaceId: string): NotesScope {
  return { workspaceId }
}

export function useWorkspaceNotesTree(workspaceId: string) {
  return useQuery({
    queryKey: workspaceNoteKeys.tree(workspaceId),
    queryFn: () => listNotes(workspaceScope(workspaceId)),
    refetchInterval: TREE_POLL_MS,
    refetchOnWindowFocus: true,
  })
}

export function useWorkspaceNoteGraph(workspaceId: string) {
  return useQuery({
    queryKey: workspaceNoteKeys.graph(workspaceId),
    queryFn: () => fetchNoteGraph(workspaceScope(workspaceId)),
    refetchOnWindowFocus: true,
  })
}

export function useWorkspaceNoteTags(workspaceId: string) {
  return useQuery({
    queryKey: workspaceNoteKeys.tags(workspaceId),
    queryFn: () => fetchNoteTags(workspaceScope(workspaceId)),
  })
}

export function useBacklinks(workspaceId: string, noteId: string | null) {
  return useQuery({
    queryKey: workspaceNoteKeys.backlinks(workspaceId, noteId ?? ""),
    queryFn: () => fetchBacklinks(workspaceScope(workspaceId), noteId!),
    enabled: !!noteId,
    refetchOnWindowFocus: true,
  })
}

export function useWorkspaceNoteSearch(workspaceId: string, q: string) {
  return useQuery({
    queryKey: workspaceNoteKeys.search(workspaceId, q),
    queryFn: () => searchNotes(workspaceScope(workspaceId), q),
    enabled: q.trim().length > 0,
    placeholderData: (previous) => previous,
  })
}
