/**
 * What the shell needs of co-editing (`lib/collab.ts`) without its engine:
 * Hocuspocus and Yjs come with the first document opened, not with every page.
 */

/** A file's document: `file:{projectId}:{worktreeId}:{path}`, the worktree "" for the checkout. */
export function fileDocumentName(projectId: string, worktreeId: string | null | undefined, path: string): string {
  return `file:${projectId}:${worktreeId ?? ""}:${path}`
}

/** Starts opening the document `name`, so a click on its file finds it synced. A hint: failing is fine. */
export function warmDocument(name: string): void {
  void import("@/lib/collab").then((collab) => collab.warmCollabDocument(name)).catch(() => {})
}
