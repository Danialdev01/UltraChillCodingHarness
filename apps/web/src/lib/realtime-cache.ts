import type { DomainEvent, LiveResource } from "@ucch/protocol"
import { PROJECT_COMMANDS_FILE, RUNTIMES_FILE } from "@ucch/protocol/plain"
import type { QueryKey } from "@tanstack/react-query"

import { removeRow, upsertRow } from "./field-edit"
import { qk } from "./query-keys"
import { dropRow, settleRow } from "./session-rows"

/**
 * What a realtime event makes stale in the client cache: the one place an
 * event is mapped to the views it changes, so no component has to register
 * its own refetch for data another person changed.
 *
 * Invalidating marks every cached copy stale -- the open views refetch at
 * once, the rest when next shown -- so a page visited later never paints a
 * version older than the event. No event renders the page again: what a
 * page shows that an event can change is in the cache (the shell's
 * bootstrap, the project's own copy).
 */
export interface CacheEffect {
  invalidate: QueryKey[]
  /**
   * Keys stale too, but refetched only after `HERD_MS` and some jitter
   * (`cacheSink`): changes every tab of a workspace hears at once and
   * none needs that instant. The sidebar shows a turn's start and end from
   * the events themselves (`useAgentActivity`), not from the bootstrap.
   */
  deferred?: QueryKey[]
  /**
   * Rows the event carries whole, put straight into every cached copy of
   * the family (`setQueriesData`) instead of refetching the lists: a card
   * someone else moved replaces that one card, and leaves alone the one
   * this tab is in the middle of changing.
   */
  patch?: { key: QueryKey; update: (data: unknown) => unknown }[]
}

const RESOURCES: Record<LiveResource, CacheEffect> = {
  // A rename is one of these: the project's own copy is stale too.
  projects: { invalidate: [qk.bootstrap(), qk.projects.all, qk.project.all, qk.sessions.all] },
  database_connections: { invalidate: [qk.bootstrap(), qk.connections.all, qk.database.all] },
  ssh_hosts: { invalidate: [qk.sshHosts.all] },
  database_data: { invalidate: [qk.database.all] },
  workspace_members: { invalidate: [qk.members.all, qk.bootstrap()] },
  project_placement: { invalidate: [qk.placement.all, qk.bootstrap(), qk.project.all, qk.hostLoad.all] },
  session_placement: { invalidate: [qk.placement.all] },
  workspace_placement: { invalidate: [qk.placement.all, qk.bootstrap(), qk.hostLoad.all] },
  keys: { invalidate: [qk.keys.all] },
  git: { invalidate: [qk.git.all] },
  account_settings: { invalidate: [qk.bootstrap()] },
  project_settings: { invalidate: [qk.bootstrap(), qk.project.all] },
  // The diagram view follows its job itself (diagram-editor.tsx).
  diagrams: { invalidate: [] },
  // Too many files changed to name: every tree read again. The git status
  // follows from the server's own `git` notice.
  files: { invalidate: [qk.files.all] },
  // A session renamed (by hand, or by its first message), pinned, archived
  // or moved. In a session workspace the project carries the title too.
  sessions: { invalidate: [qk.sessions.all], deferred: [qk.bootstrap()] },
  commands: { invalidate: [qk.commands.all] },
  // A computer came or went, too: the dots beside its projects follow.
  delegation: { invalidate: [qk.delegation.all, qk.placement.all] },
  runtimes: { invalidate: [qk.runtimes.all] },
  // A terminal opened or closed, or a command button's command ended: the
  // header's Dev and Build buttons read the list again.
  terminals: { invalidate: [qk.terminals.all] },
  // An agent or a person opened, closed, navigated or took a tab.
  browser: { invalidate: [qk.browser.all] },
  // A new device waits for approval, one was let in, or a pairing link was used.
  devices: { invalidate: [qk.devices.all] },
  connect: { invalidate: [qk.connect.all] },
}

const NONE: CacheEffect = { invalidate: [] }

export function cacheEffect(event: DomainEvent): CacheEffect {
  switch (event.type) {
    case "resource.changed":
      return RESOURCES[event.resource] ?? NONE
    // A saved or deleted task is put in place in every list holding it at
    // once. Which lists (Inbox, Planned, a workspace's) it belongs
    // in follows from its stage and assignee, so they read themselves again
    // too.
    case "task.changed":
      if (event.change === "deleted") {
        return { invalidate: [qk.tasks.all], patch: [{ key: qk.tasks.all, update: removeRow(event.taskId) }] }
      }
      if (event.task) return { invalidate: [qk.tasks.all], patch: [{ key: qk.tasks.all, update: upsertRow(event.task) }] }
      return { invalidate: [qk.tasks.all] }
    case "note.changed":
      return { invalidate: [qk.notes.all] }
    // The git status follows from the server's own `resource.changed{git}`,
    // once per burst rather than once per file.
    case "file.changed":
      // The command buttons are a file an agent or a person may edit by hand.
      if (event.path === PROJECT_COMMANDS_FILE && !event.worktreeId) {
        return { invalidate: [qk.files.all, qk.commands.all] }
      }
      // So is the runtime choice, and the server links whatever it now says.
      if (event.path === RUNTIMES_FILE && !event.worktreeId) {
        return { invalidate: [qk.files.all, qk.runtimes.all] }
      }
      return { invalidate: [qk.files.all] }
    case "git.committed":
    case "git.pushed":
      return { invalidate: [qk.git.all] }
    // An attachment placed in the project arrives as its own `file.changed`;
    // one thrown away is only a chip, which the chat drops (project-chat.tsx).
    // A port opening or closing is read by the preview dialog straight off
    // the event: nothing cached shows it.
    case "upload.changed":
    case "port.opened":
    case "port.closed":
      return NONE
    // Turn edges reach every member's tab at once: their bootstrap refetch,
    // for the project list's counts and dots, waits and spreads out.
    case "thread.created":
      return { invalidate: [qk.sessions.all], deferred: [qk.bootstrap()] }
    // A turn's end also moves its account's usage.
    case "agent.turn_completed":
    case "agent.turn_failed":
      return { invalidate: [qk.sessions.all], deferred: [qk.bootstrap(), qk.quotas.all] }
    // The CLI reported the plan's usage mid-turn: the meters follow it.
    case "agent.rate_limit":
      return { invalidate: [], deferred: [qk.quotas.all] }
    // The same edges for every project in the workspace, open here or not:
    // the sidebar's counts and dots. A project open here hears the turn's
    // own events too; the sink folds the two into one refetch.
    case "project.activity":
      if (event.state === "queued" || event.state === "running" || (event.state === "waiting" && !event.ended)) return NONE
      return { invalidate: [qk.sessions.all], deferred: [qk.bootstrap()] }
    // A message that never became a turn: the session's status is idle again.
    case "turn.dequeued":
      return { invalidate: [qk.sessions.all] }
    // Moved to Settled, or gone, in the lists at once; then they read again.
    case "thread.removed":
      return {
        invalidate: [qk.sessions.all, qk.bootstrap()],
        patch: [{ key: qk.sessions.all, update: dropRow((row) => row.id === event.threadId) }],
      }
    case "thread.settled":
      return {
        invalidate: [qk.sessions.all, qk.bootstrap()],
        patch: [{ key: qk.sessions.all, update: settleRow((row) => row.id === event.threadId, event) }],
      }
    case "thread.worktree_ready":
    case "thread.worktree_failed":
      return { invalidate: [qk.sessions.all, qk.bootstrap()] }
    case "thread.arrived":
      return { invalidate: [qk.sessions.all, qk.bootstrap()] }
    // Its files, git state and previews are another server's from now on.
    case "thread.moved":
      return { invalidate: [qk.sessions.all, qk.placement.all, qk.files.all, qk.git.all, qk.hostLoad.all] }
    default:
      return NONE
  }
}

/**
 * The bootstrap key is `["bootstrap", ws]`; invalidating by its first part
 * reaches every workspace's copy. Each key is reduced to its family prefix.
 */
export function prefixOf(key: QueryKey): QueryKey {
  return key[0] === "bootstrap" ? ["bootstrap"] : key
}

/** Other invalidations wait this long for the rest of their burst. */
export const BURST_MS = 200

/**
 * Deferred invalidations wait this long, plus up to `HERD_JITTER_MS`, so
 * the tabs of a busy workspace neither refetch on every turn edge nor all
 * in the same moment.
 */
export const HERD_MS = 3000
export const HERD_JITTER_MS = 2000

/**
 * Collects events' cache effects and invalidates their keys, each family
 * once per burst.
 *
 * `invalidate` keys go after `BURST_MS` of quiet. `deferred` keys go once
 * per window: the first one opens a window of `HERD_MS` plus jitter, and
 * the keys arriving inside it go with it. The window does not restart, so
 * a steady stream of turn ends still refetches every few seconds, never
 * more often than every `HERD_MS`.
 */
export function cacheSink(invalidate: (key: QueryKey) => void, random: () => number = Math.random) {
  const soon = new Map<string, QueryKey>()
  const later = new Map<string, QueryKey>()
  let soonTimer: ReturnType<typeof setTimeout> | undefined
  let laterTimer: ReturnType<typeof setTimeout> | undefined

  const add = (into: Map<string, QueryKey>, keys: QueryKey[] | undefined) => {
    for (const key of (keys ?? []).map(prefixOf)) into.set(JSON.stringify(key), key)
  }
  const flushSoon = () => {
    for (const [id, key] of soon) {
      invalidate(key)
      // Refetched now: the window has nothing left to do for it.
      later.delete(id)
    }
    soon.clear()
  }
  const flushLater = () => {
    laterTimer = undefined
    for (const key of later.values()) invalidate(key)
    later.clear()
  }

  return {
    push(effect: CacheEffect): void {
      if (effect.invalidate.length) {
        add(soon, effect.invalidate)
        clearTimeout(soonTimer)
        soonTimer = setTimeout(flushSoon, BURST_MS)
      }
      if (effect.deferred?.length) {
        add(later, effect.deferred)
        laterTimer ??= setTimeout(flushLater, HERD_MS + random() * HERD_JITTER_MS)
      }
    },
    dispose(): void {
      clearTimeout(soonTimer)
      clearTimeout(laterTimer)
    },
  }
}
