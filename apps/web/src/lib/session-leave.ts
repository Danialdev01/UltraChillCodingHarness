import type { DelegationMoveStatus, SessionDestinations } from "@ucch/protocol"

import { call } from "@/lib/delegation-api"

/**
 * Moving a session between a person's computer and the cloud
 * (`delegation/move-routes.ts`, plan17 D8). One copy at most can be written
 * in: which one, and what may be done now, is the server's word (`can`).
 */

const url = (hash: string) => `/api/sessions/${encodeURIComponent(hash)}/leave`

/** `files`: also where it can go, and what git ignores in its folder. */
export const fetchSessionLeave = (hash: string, files = false) => call<SessionDestinations>(`${url(hash)}${files ? "?files=1" : ""}`)
export const startSessionLeave = (hash: string, input: { to: string; files: string[]; confirmed: boolean }) => call(url(hash), "POST", input)
/** "Stop the move", and "Continue here". */
export const stopSessionLeave = (hash: string) => call(url(hash), "DELETE")
export const copySessionHere = (hash: string) => call<{ hash: string }>(`${url(hash)}/copy`, "POST", {})

export interface LeaveStatus {
  text: string
  tone: "quiet" | "wait" | "bad"
  /** It still goes on: looked at again. */
  open: boolean
  /** This copy only shows its conversation: no message box. */
  readOnly: boolean
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const sentence = (text: string) => capital(text) + (/[.!?]$/.test(text) ? "" : ".")

/** What the session's page says of its last move; null for nothing. */
export function leaveStatus(move: Pick<DelegationMoveStatus, "state" | "machine" | "nodeId" | "online" | "waitsForTurn" | "message" | "can" | "lost">): LeaveStatus | null {
  const { machine } = move
  // A computer's name stays as its owner wrote it.
  const there = move.nodeId === null ? capital(machine) : machine
  // On a computer, a cloud that cannot be reached is this computer's own connection.
  const back = move.nodeId === null ? "when this computer is connected again" : `when ${machine} is back online`
  const wait = (text: string, readOnly = false): LeaveStatus => ({ text, tone: "wait", open: true, readOnly })
  if (move.lost) {
    return { text: `${there} knows nothing of this session any more, and may have worked on it. This copy stays read-only. Make a copy to go on here.`, tone: "bad", open: false, readOnly: true }
  }
  switch (move.state) {
    case "requested":
      if (move.waitsForTurn) return wait(`Moves to ${machine} when this turn ends.`)
      return wait(move.online ? `Getting this session ready to move to ${machine}.` : `Moves to ${machine} ${back}.`)
    case "waiting_consent":
      return wait(`Allow the move in UCCH on ${machine}. The request ends after 10 minutes.`)
    case "sending":
      return wait(move.online ? `Sending this session to ${machine}.` : `Goes on sending to ${machine} ${back}.`)
    case "prepared":
      return wait(move.online ? `${there} has everything. Handing over.` : `Moves to ${machine} ${back}.`)
    case "source_sealed":
      return wait(move.online ? `${there} has everything. Handing over.` : `${there} has everything and takes over ${back}. This copy is read-only until then.`, true)
    case "committing":
      return wait(
        move.can.includes("copy")
          ? `${there} may have taken over, but its answer has not arrived. This copy stays read-only, so that two agents never work on one session. UCCH keeps asking.`
          : `Handing over to ${machine}.`,
        true,
      )
    case "active":
      return { text: `This session is on ${machine} now. This copy is read-only.`, tone: "quiet", open: false, readOnly: true }
    case "failed":
    case "refused":
    case "expired":
      return { text: `This session was not moved. ${move.message ? sentence(move.message) : `${there} did not take it.`}`, tone: "bad", open: false, readOnly: false }
    default:
      return null
  }
}

/** The session at an address such as `/{workspace}/p/{project}/{session}`. */
export function sessionAt(path: string | null): { project: string; session: string } | null {
  const found = path?.match(/^\/[a-z0-9]+\/p\/([a-z0-9]+)\/([a-z0-9]+)$/i)
  return found ? { project: found[1]!, session: found[2]! } : null
}
