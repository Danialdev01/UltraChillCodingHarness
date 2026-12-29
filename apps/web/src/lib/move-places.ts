import type { SessionDestinations } from "@ucch/protocol"

import type { ServerChoice } from "@/lib/project-server"
import type { SessionMove } from "@/lib/session-move"

/** Somewhere a session can go: another server of this UCCH, or another UCCH (a computer, the cloud). */
export interface MovePlace {
  /** For the list: servers and computers have ids of their own kinds. */
  key: string
  id: string
  kind: "server" | "computer" | "cloud"
  name: string
  online: boolean
  blocked: string | null
}

/**
 * Both kinds of move in one list. What stands in the way of one does not
 * hide the other: `stopped` is a reason only when there is nowhere to go.
 */
export function movePlaces(
  leave: Pick<SessionDestinations, "machines" | "refusal" | "move"> | null,
  move: Pick<SessionMove, "server" | "canMove" | "refusal" | "progress"> | null,
  servers: readonly Pick<ServerChoice, "id" | "name" | "online" | "blocked">[],
): { places: MovePlace[]; stopped: string | null } {
  const under = (move?.progress && !["done", "failed", "cancelled"].includes(move.progress.phase)) || (leave?.move && !leave.move.lost && ["requested", "waiting_consent", "sending", "prepared", "source_sealed", "committing"].includes(leave.move.state))
  if (under) return { places: [], stopped: "This session is already being moved." }
  if (leave?.move?.state === "active") return { places: [], stopped: `This session is on ${leave.move.machine} now. Move it from there.` }
  if (leave?.move?.lost) return { places: [], stopped: "This copy is read-only. Make a copy of it first." }
  const computers = leave && !leave.refusal
    ? leave.machines.map((m): MovePlace => ({ ...m, key: `computer:${m.id}`, kind: m.id === "cloud" ? "cloud" : "computer" }))
    : []
  const others = move?.canMove && !move.refusal
    ? servers.filter((s) => s.id !== move.server.id).map((s): MovePlace => ({ id: s.id, name: s.name, online: s.online, blocked: s.blocked ?? null, key: `server:${s.id}`, kind: "server" }))
    : []
  const places = [...computers, ...others]
  if (places.length) return { places, stopped: null }
  return {
    places,
    stopped:
      leave?.refusal ??
      move?.refusal ??
      "There is nowhere to move it to. Link a computer by signing in to UCCH's desktop app, or ask an admin to add a server.",
  }
}
