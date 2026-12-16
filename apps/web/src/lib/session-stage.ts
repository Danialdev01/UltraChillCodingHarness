/**
 * Which sessions stay mounted while another is on screen, and what belongs
 * to them. Pure: `components/workspace-page.tsx` draws what this decides.
 */

/** A session's page: a project's session, or a session workspace's one conversation. */
export interface StageAddress {
  /** Also the key of its panel (`lib/panel-state.ts`). */
  key: string
  workspaceHash: string
  projectHash: string
  sessionHash: string | null
}

const SESSION_PATH = /^\/([a-z0-9]{12})\/(?:p\/([a-z0-9]{12})\/([a-z0-9]{12})|s\/([a-z0-9]{12}))\/?$/

/** The session an address opens, or null for any other page. */
export function stageAddress(pathname: string): StageAddress | null {
  const match = SESSION_PATH.exec(pathname)
  if (!match) return null
  const projectHash = match[2] ?? match[4]!
  const sessionHash = match[3] ?? null
  return { key: stageKey(projectHash, sessionHash), workspaceHash: match[1]!, projectHash, sessionHash }
}

export function stageKey(projectHash: string, sessionHash?: string | null): string {
  return `${projectHash}/${sessionHash ?? ""}`
}

/** How many sessions stay mounted besides the one on screen. */
export const KEPT_SESSIONS = { desktop: 3, small: 1 } as const

export function keptSessions(device: { width: number; memory?: number }): number {
  const small = device.width < 768 || (device.memory !== undefined && device.memory <= 4)
  return small ? KEPT_SESSIONS.small : KEPT_SESSIONS.desktop
}

/**
 * The sessions to keep: the one on screen and the most recently seen of the
 * rest. Their order in the list never changes, since moving one's elements
 * would lose its scroll position.
 */
export function trimStage<T extends { key: string; seen: number }>(
  panes: readonly T[],
  active: string | null,
  limit: number,
): readonly T[] {
  const hidden = panes.filter((pane) => pane.key !== active)
  if (hidden.length <= limit) return panes
  const kept = new Set([...hidden].sort((a, b) => b.seen - a.seen).slice(0, limit))
  return panes.filter((pane) => pane.key === active || kept.has(pane))
}

// -- Opening on a click ---------------------------------------------------------

let opener: ((address: StageAddress) => "kept" | "cached" | null) | null = null

/** The stage says how it can show a session before its page has been rendered. */
export function registerStage(open: NonNullable<typeof opener>): () => void {
  opener = open
  return () => {
    if (opener === open) opener = null
  }
}

/** Puts the session at `pathname` on stage if it is kept or its data is cached; null when the server must answer first. */
export function openOnStage(pathname: string): "kept" | "cached" | null {
  const address = stageAddress(pathname)
  return address && opener ? opener(address) : null
}

// -- What a hidden session holds on to --------------------------------------------

/**
 * A hidden session's effects are stopped (`Activity`), but its conversation
 * must go on arriving, or coming back would replay it. What has to outlive
 * the effect that made it is parked here under its session, and taken back
 * when the session is shown again. A session that is no longer kept lets go
 * of everything, in whichever order its effects and the stage get here.
 */
const kept = new Set<string>()
const parked = new Map<string, Map<string, { value: unknown; release: () => void }>>()

export function setKeptSessions(keys: Iterable<string>): void {
  kept.clear()
  for (const key of keys) kept.add(key)
  for (const key of parked.keys()) if (!kept.has(key)) releaseParked(key)
}

/** Whether a session is mounted, so its conversation is already here. */
export function isKeptSession(key: string): boolean {
  return kept.has(key)
}

export function park(session: string | undefined, name: string, value: unknown, release: () => void): void {
  if (session === undefined || !kept.has(session)) return release()
  const held = parked.get(session) ?? new Map()
  parked.set(session, held)
  held.get(name)?.release()
  held.set(name, { value, release })
}

/** Takes back what was parked, when it still fits; what does not is let go. */
export function unpark<T>(session: string | undefined, name: string, fits: (value: T) => boolean): T | null {
  const held = session === undefined ? undefined : parked.get(session)
  const entry = held?.get(name)
  if (!entry) return null
  held!.delete(name)
  if (fits(entry.value as T)) return entry.value as T
  entry.release()
  return null
}

function releaseParked(session: string): void {
  const held = parked.get(session)
  parked.delete(session)
  for (const entry of held?.values() ?? []) entry.release()
}
