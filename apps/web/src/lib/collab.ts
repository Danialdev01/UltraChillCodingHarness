"use client"

import * as React from "react"
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider"

import { websocketOrigin } from "@/lib/client"
import { personColor } from "@/lib/person-color"
import { useMe } from "@/lib/workspace-context"
import { useRealtime } from "@/lib/realtime"

/**
 * A document shared live through the collab service (`/collab`), for as
 * long as the component asking for it is mounted.
 *
 * Each connection signs in with a fresh one-time ticket, the same kind the
 * realtime socket uses -- asked for again on every reconnect, since a ticket
 * is good once.
 */
export interface CollabDocument {
  provider: HocuspocusProvider
  /** Bumped each time a fresh copy replaces the one shown, so an editor binds to it anew. */
  generation: number
  /** Synced and connected: edits made now reach the others. */
  connected: boolean
  /** Edits made here the server has not yet confirmed. */
  unsynced: number
  /** Viewers, and tokens without write scope, see the edits but make none. */
  readOnly: boolean
}

export interface CollabState {
  /** The copy on screen: the last one synced, or null before the first. */
  shown: CollabDocument | null
  /** Refused -- not allowed, not a document -- or not reached in time: work without it. */
  failed: boolean
}

export interface CollabOptions {
  /**
   * A new document for every connection, rather than the provider's own
   * reconnect with the one it had. For documents the service does not keep
   * (files: the disk is the state): a document reopened from disk is made
   * of new items, and an old copy sent back to it would merge in beside
   * them, doubling the text. Editing pauses while disconnected instead.
   */
  fresh?: boolean
  /** Not synced by then: `failed`, so the caller can fall back to its own saving. */
  giveUpAfterMs?: number
}

async function fetchTicket(): Promise<{ ticket: string; expiresAt: number }> {
  const response = await fetch("/api/ws-ticket", { method: "POST", credentials: "include" })
  if (!response.ok) throw new Error(`ticket request failed: ${response.status}`)
  const body = (await response.json()) as { ticket: string; expiresInMs?: number }
  return { ticket: body.ticket, expiresAt: Date.now() + (body.expiresInMs ?? 60_000) }
}

/**
 * A ticket asked for ahead, so opening a document does not wait on one: the
 * request was a third of the time a file took to become editable. Each one
 * used is replaced at once; one about to expire is not used.
 */
let spareTicket: Promise<{ ticket: string; expiresAt: number }> | null = null
const TICKET_MARGIN_MS = 30_000

function refillTicket(): void {
  const next = fetchTicket()
  // Unhandled otherwise when nothing asks for it before it fails.
  next.catch(() => {
    if (spareTicket === next) spareTicket = null
  })
  spareTicket = next
}

async function collabTicket(): Promise<string> {
  const ready = spareTicket
  refillTicket()
  if (ready) {
    try {
      const { ticket, expiresAt } = await ready
      if (expiresAt - Date.now() > TICKET_MARGIN_MS) return ticket
    } catch {
      // Asked for again below.
    }
  }
  return (await fetchTicket()).ticket
}

const NOTHING: CollabState = { shown: null, failed: false }

/**
 * One connection to the collab service for the whole tab, carrying every
 * open document. A socket per document cost a handshake for each file
 * opened, and a reconnect for each tab switched back to.
 *
 * Each document still signs in on its own, with its own ticket, and is
 * session-aware: two copies of one document (the same file open in two
 * sessions' panels, or a fresh copy replacing an old one) travel under
 * distinct names rather than colliding.
 */
let sharedSocket: HocuspocusProviderWebsocket | null = null

function collabSocket(): HocuspocusProviderWebsocket {
  sharedSocket ??= new HocuspocusProviderWebsocket({ url: `${websocketOrigin()}/collab` })
  return sharedSocket
}

/**
 * Opens the connection and asks for a ticket before any document is opened,
 * so the first file opened pays for neither. Called when the file tree
 * shows; calling it again does nothing.
 */
export function primeCollab(): void {
  if (typeof window === "undefined" || sharedSocket) return
  collabSocket()
  refillTicket()
}

function openProvider(name: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    websocketProvider: collabSocket(),
    name,
    token: collabTicket,
    sessionAwareness: true,
  })
  // A provider on a shared socket does not join it by itself.
  provider.attach()
  return provider
}

/**
 * Documents opened ahead, while the pointer rests on a file, for the editor
 * to take over when it is clicked. One not taken in time is closed.
 */
const WARM_MS = 20_000
const warm = new Map<string, { provider: HocuspocusProvider; failed: boolean; timer: number }>()

/** Starts opening `name` now, so a click finds it synced. */
export function warmCollabDocument(name: string): void {
  if (typeof window === "undefined" || warm.has(name)) return
  const provider = openProvider(name)
  const entry = {
    provider,
    failed: false,
    timer: window.setTimeout(() => {
      warm.delete(name)
      provider.destroy()
    }, WARM_MS),
  }
  provider.on("authenticationFailed", () => {
    entry.failed = true
  })
  warm.set(name, entry)
}

/** The provider warmed for `name`, handed over once, or null for none (or a refused one). */
function takeWarm(name: string): HocuspocusProvider | null {
  const entry = warm.get(name)
  if (!entry) return null
  warm.delete(name)
  window.clearTimeout(entry.timer)
  if (entry.failed) {
    entry.provider.destroy()
    return null
  }
  // What it was listening for is the editor's to hear now.
  entry.provider.off("authenticationFailed")
  return entry.provider
}

/** Opens `name` (null opens nothing). See `CollabDocument`. */
export function useCollabDocument(name: string | null, options: CollabOptions = {}): CollabState {
  const { fresh = false, giveUpAfterMs } = options
  const [state, setState] = React.useState<CollabState>(NOTHING)

  React.useEffect(() => {
    setState(NOTHING)
    if (!name) return
    let gone = false
    let generation = 0
    let shown: CollabDocument | null = null
    let failed = false
    const open = new Set<HocuspocusProvider>()
    const publish = () => {
      if (!gone) setState({ shown, failed })
    }

    const connect = () => {
      // Only the first copy: a fresh one after a reconnect must be new.
      const provider = (generation === 0 ? takeWarm(name) : null) ?? openProvider(name)
      open.add(provider)
      const mine = ++generation
      let synced = false
      // A warmed copy may be connected already, with no status event to come.
      let status: string = collabSocket().status
      const describe = (): CollabDocument => ({
        provider,
        generation: mine,
        connected: synced && status === "connected",
        unsynced: provider.unsyncedChanges,
        readOnly: provider.authorizedScope === "readonly",
      })
      const update = () => {
        if (shown?.provider !== provider) return
        shown = describe()
        publish()
      }
      const drop = (old: HocuspocusProvider) => {
        old.destroy()
        open.delete(old)
      }

      const onSynced = ({ state: done }: { state: boolean }) => {
        if (!done) return
        if (!synced) {
          // `isSynced` drops back while reconnecting; once a copy has been
          // shown it stays shown, with `connected` saying it is out of touch.
          synced = true
          window.clearTimeout(giveUp)
          const old = shown?.provider
          shown = describe()
          if (old && old !== provider) drop(old)
          publish()
          return
        }
        update()
      }
      provider.on("synced", onSynced)
      provider.on("status", ({ status: next }: { status: string }) => {
        status = next
        update()
        if (fresh && synced && next === "disconnected" && shown?.provider === provider) {
          // Stays on screen, read-only, until a fresh copy has synced.
          provider.destroy()
          open.delete(provider)
          connect()
        }
      })
      provider.on("unsyncedChanges", update)
      provider.on("authenticated", update)
      provider.on("authenticationFailed", () => {
        if (synced) return
        failed = true
        drop(provider)
        publish()
      })
      // Warmed, and synced before it was handed over: its event has gone.
      if (provider.isSynced) onSynced({ state: true })
    }

    const giveUp =
      giveUpAfterMs === undefined
        ? undefined
        : window.setTimeout(() => {
            if (shown) return
            failed = true
            for (const provider of open) provider.destroy()
            open.clear()
            publish()
          }, giveUpAfterMs)
    connect()
    return () => {
      gone = true
      window.clearTimeout(giveUp)
      for (const provider of open) provider.destroy()
      // A hidden view keeps its state: shown again, it must not find the
      // closed document in it.
      setState(NOTHING)
    }
  }, [name, fresh, giveUpAfterMs])

  return state
}

/**
 * Who this tab is to the others in a shared document: the name and colour
 * their editors draw its caret with -- the same colour as this person's
 * ring in a presence stack.
 */
export function useCollabUser(): { name: string; color: string; colorLight: string } {
  const me = useMe()
  const userId = useRealtime().client?.userId ?? ""
  const name = me?.name ?? me?.login ?? "Someone"
  return React.useMemo(() => {
    const color = personColor(userId)
    return { name, color, colorLight: `color-mix(in oklch, ${color} 25%, transparent)` }
  }, [name, userId])
}

/** A file's document: `file:{projectId}:{worktreeId}:{path}`, the worktree "" for the checkout. */
export function fileDocumentName(projectId: string, worktreeId: string | null | undefined, path: string): string {
  return `file:${projectId}:${worktreeId ?? ""}:${path}`
}

/** The `Y.Text` a file's document keeps its text in. */
export const FILE_FIELD = "text"
