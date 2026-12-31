import type { DelegationAccess, SessionDelegation } from "@ucch/protocol"
import { DELEGATION_ACCESS_LABELS } from "@ucch/protocol/plain"

/** What each level lets an agent do, in a person's words (plan17 D5). */
export const ACCESS_HELP: Record<DelegationAccess, string> = {
  readOnly: "It reads and searches. It changes nothing.",
  strict: "Every change and every command asks you first.",
  normal: "It edits files and runs ordinary commands. Risky ones ask first.",
  allow_all: "It does everything without asking, with your user's rights.",
}
export const ACCESS_LEVELS = (Object.keys(DELEGATION_ACCESS_LABELS) as DelegationAccess[]).map((value) => ({ value, label: DELEGATION_ACCESS_LABELS[value] }))

/** What a session's banner says, and whether it still goes on. */
export function sessionStatus(d: Pick<SessionDelegation, "kind" | "state" | "machine" | "online" | "message" | "files" | "branch">): { text: string; tone: "quiet" | "wait" | "bad"; open: boolean } {
  const away = !d.online
  // Works in the project's own folder there: nothing is sent over or brought back.
  if (d.kind === "place") {
    if (d.state === "requested" || d.state === "sending") return { text: away ? `${d.machine} is offline. This starts when it is back.` : `Starting on ${d.machine}.`, tone: "wait", open: true }
    if (d.state === "running" || d.state === "waiting_answer") {
      return away
        ? { text: `${d.machine} is offline. Messages you send wait until it is back.`, tone: "wait", open: true }
        : { text: `Runs on ${d.machine}.`, tone: "quiet", open: true }
    }
    if (d.state === "done" || d.state === "cancelled" || d.state === "cancelling" || d.state === "returning") return { text: `Runs on ${d.machine}.`, tone: "quiet", open: false }
  }
  switch (d.state) {
    case "requested":
    case "sending":
      return { text: away ? `Starts when ${d.machine} is back online.` : `Sending the project to ${d.machine}.`, tone: "wait", open: true }
    case "waiting_consent":
      return { text: `Waiting for you to allow it on ${d.machine}. The request ends after 10 minutes.`, tone: "wait", open: true }
    case "running":
    case "waiting_answer":
      return away
        ? { text: `${d.machine} is away. Its agent may still be working; news arrives when it is back.`, tone: "wait", open: true }
        : { text: `Runs on ${d.machine}.`, tone: "quiet", open: true }
    case "cancelling":
    case "returning":
      return { text: away ? `Finishes when ${d.machine} is back online.` : `Bringing the changes back from ${d.machine}.`, tone: "wait", open: false }
    case "done":
      return { text: d.branch ? `Finished on ${d.machine}. ${d.files === 1 ? "One changed file is" : `${d.files} changed files are`} on the branch ${d.branch}.` : `Finished on ${d.machine}. It changed no files.`, tone: "quiet", open: false }
    case "cancelled":
      return { text: `Stopped on ${d.machine}.`, tone: "quiet", open: false }
    default:
      return { text: `${d.machine} did not run this${d.message ? `: ${d.message}` : ""}.`.replace(/\.\.$/, "."), tone: "bad", open: false }
  }
}
