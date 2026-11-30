/**
 * The workspaces this browser opened last, newest first: the switcher's
 * Recent section. A per-viewer convenience, so it lives in `localStorage`;
 * which workspace to land in on the next visit is the server's cookie, not
 * this.
 */

const KEY = "ucch.recent-workspaces"
const KEEP = 10

export function readRecentWorkspaces(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]")
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []
  } catch {
    return []
  }
}

/** Moves a workspace to the front of the list. */
export function recordRecentWorkspace(id: string): void {
  if (!id) return
  try {
    const next = [id, ...readRecentWorkspaces().filter((other) => other !== id)].slice(0, KEEP)
    window.localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Storage blocked or full: Recent is simply shorter.
  }
}
