import type { DelegationAccess, DelegationKind, DelegationState } from "./delegation.js";

/** The parts of `delegation.ts` the web app needs: words and shapes, no schemas. */

export const DELEGATION_ACCESS_LABELS: Record<DelegationAccess, string> = {
  readOnly: "Read only",
  strict: "Ask",
  normal: "Edit",
  allow_all: "Full",
};

/** What a session's page says of the machine its work runs on. */
export interface SessionDelegation {
  id: string;
  kind: DelegationKind;
  machine: string;
  state: DelegationState;
  access: DelegationAccess;
  online: boolean;
  /** The caller started it: only they may finish it. */
  mine: boolean;
  /** Why it ended, when not well. */
  message: string | null;
  /** The first message, until the session there shows it itself. */
  task: string | null;
  /** Messages that wait until the computer is back, oldest first. */
  queued: string[];
  files: number;
  /** Where its changes are, once they are back. */
  branch: string | null;
  base: string | null;
}

/** A session's last move between a computer and the cloud, as its page on the side it left shows it (plan17 D8). */
export interface DelegationMoveStatus {
  id: string;
  machine: string;
  /** The computer it goes to; null for the cloud. */
  nodeId: string | null;
  state: DelegationState;
  online: boolean;
  /** Nothing is sent yet: a turn is running. */
  waitsForTurn: boolean;
  /** Why it did not move. */
  message: string | null;
  /** `stop`: nothing was switched. `continue`: this copy is sealed, and the other never took over. `copy`: nobody can tell whether it did. */
  can: ("stop" | "continue" | "copy")[];
  /** The other side knows nothing of it any more. */
  lost: boolean;
  /** Its page there, a path on that side's own address. */
  path: string | null;
  /** The session made here from the copy that stayed, by its address. */
  copiedTo: string | null;
}

/** Where a session can go, and what goes with it. */
export interface SessionDestinations {
  /** `cloud`, or the caller's own computers. */
  machines: { id: string; name: string; online: boolean; blocked: string | null }[];
  /** Why it cannot leave now, or null. */
  refusal: string | null;
  busy: boolean;
  move: DelegationMoveStatus | null;
  /** What git ignores in its folder, when asked for: `rebuilt` is made again there, not copied. */
  ignored: { files: string[]; rebuilt: string[]; more: number } | null;
}
