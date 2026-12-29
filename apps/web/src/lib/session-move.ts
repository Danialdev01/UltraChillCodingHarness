import { ApiError } from "@/lib/connect-api"
import type { HostServer } from "@/lib/project-server"

/** Moving a session to another server (`nodes/session-move-routes.ts`). */

export type MovePhase = "wait" | "copy" | "final" | "swap" | "done" | "failed" | "cancelled"

export interface SessionMove {
  projectId: string
  server: HostServer
  canMove: boolean
  /** Why this session cannot move now, or null. */
  refusal: string | null
  /** Its agent is working: the move waits for the end of the turn. */
  busy: boolean
  progress: { phase: MovePhase; message: string; targetNodeId: string } | null
  /** What git ignores in its folder, when asked for: `rebuilt` is made again there, not copied. */
  ignored: { files: string[]; rebuilt: string[]; more: number } | null
}

const url = (hash: string) => `/api/sessions/${encodeURIComponent(hash)}/move`

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "include",
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const answer = (await response.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!response.ok) throw new ApiError(answer.error ?? `request failed (${response.status})`, response.status, answer.code)
  return answer as T
}

export const fetchSessionMove = (hash: string, files = false) => call<SessionMove>(`${url(hash)}${files ? "?files=1" : ""}`)
export const startSessionMove = (hash: string, input: { targetNodeId: string; files: string[]; confirmed: boolean }) => call(url(hash), "POST", input)
export const stopSessionMove = (hash: string) => call(url(hash), "DELETE")

/** Whether a move is under way. */
export function isMoving(progress: SessionMove["progress"]): boolean {
  return Boolean(progress && !["done", "failed", "cancelled"].includes(progress.phase))
}

/** The server said it is a large move: the person decides (`409 confirm`). */
export const asksToConfirm = (error: unknown): boolean => error instanceof ApiError && error.code === "confirm"

/** What stays behind, in one sentence; null when nothing does. */
export function leftBehind(ignored: SessionMove["ignored"], chosen: readonly string[]): string | null {
  if (!ignored) return null
  const names = [...ignored.files.filter((f) => !chosen.includes(f)), ...ignored.rebuilt]
  const more = ignored.more
  if (!names.length && !more) return null
  const shown = names.slice(0, 5)
  const rest = names.length - shown.length + more
  return `Not copied: ${shown.join(", ")}${rest ? ` and ${rest} more` : ""}.${ignored.rebuilt.length ? " Dependencies and build output have to be made again there." : ""}`
}
