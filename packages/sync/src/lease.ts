/**
 * The runner lease of a Sync session (plan14 D7, Spec §3): one place runs a
 * thread's turns at a time.
 *
 * The holder is a device's node id, or `null` for main (`threads.runner_node_id`
 * null). A device renews every 10 s and its lease lasts 30 s; main's never
 * lapses. Every change of holder increments `epoch`, and a write is accepted
 * only from the holder with the current epoch, so a device that slept through
 * its lease cannot write over the place that took over.
 *
 * The lease moves at a turn boundary: a handover asked for during a turn
 * waits for the turn to end, unless it is forced (after the person confirmed
 * cancelling the turn). A device lease that lapses mid-turn returns the
 * thread to main and marks the turn interrupted on that device; the next
 * message asks whether to rerun it on the server or wait for the device.
 *
 * Pure functions over a state and `now` (ms). Each first settles expiry.
 */

export const RENEW_EVERY_MS = 10_000;
export const LEASE_MS = 30_000;

/** `null`: main. */
export type Runner = string | null;

export interface LeaseState {
  holder: Runner;
  epoch: number;
  /** When a device's lease lapses; null while main holds it. */
  leaseUntil: number | null;
  /** The turn the holder is running. */
  runningTurn: string | null;
  /** A handover waiting for the running turn to end. */
  pending: { to: Runner; requestedAt: number } | null;
  /** A turn whose device lease lapsed under it, until someone decides. */
  interrupted: { turnId: string; nodeId: string; at: number } | null;
}

export type LeaseEvent =
  | { type: "owner-changed"; from: Runner; to: Runner; epoch: number; why: "acquire" | "handover" | "expired" }
  | { type: "interrupted"; turnId: string; nodeId: string }
  /** A forced handover: the runner must cancel this turn. */
  | { type: "cancel-turn"; turnId: string; nodeId: Runner }
  | { type: "handover-pending"; to: Runner }
  | { type: "resumed"; turnId: string; nodeId: string };

export type LeaseRefusal = "held" | "not-holder" | "stale-epoch" | "expired" | "turn-running" | "handover-pending" | "no-such-turn";

export type LeaseResult = { ok: true; state: LeaseState; events: LeaseEvent[] } | { ok: false; state: LeaseState; events: LeaseEvent[]; reason: LeaseRefusal };

/** A thread no device has claimed: main runs it, epoch 0. */
export function initialLease(): LeaseState {
  return { holder: null, epoch: 0, leaseUntil: null, runningTurn: null, pending: null, interrupted: null };
}

function live(state: LeaseState, now: number): boolean {
  return state.holder === null || (state.leaseUntil !== null && now < state.leaseUntil);
}

function moveTo(state: LeaseState, to: Runner, now: number, why: "acquire" | "handover" | "expired", events: LeaseEvent[]): LeaseState {
  const epoch = state.epoch + 1;
  events.push({ type: "owner-changed", from: state.holder, to, epoch, why });
  return { ...state, holder: to, epoch, leaseUntil: to === null ? null : now + LEASE_MS, runningTurn: null, pending: null };
}

/**
 * Applies a lapsed device lease: main holds the thread again (a new epoch),
 * and a turn that was running is marked interrupted on that device.
 */
export function settle(state: LeaseState, now: number): { state: LeaseState; events: LeaseEvent[] } {
  const events: LeaseEvent[] = [];
  if (live(state, now)) return { state, events };
  const device = state.holder!;
  const turn = state.runningTurn;
  let next = moveTo(state, null, now, "expired", events);
  if (turn) {
    next = { ...next, interrupted: { turnId: turn, nodeId: device, at: now } };
    events.push({ type: "interrupted", turnId: turn, nodeId: device });
  }
  return { state: next, events };
}

/** Who runs the thread at `now`, with expiry applied. */
export function currentRunner(state: LeaseState, now: number): { holder: Runner; epoch: number } {
  const s = settle(state, now).state;
  return { holder: s.holder, epoch: s.epoch };
}

/**
 * `nodeId` claims the lease: granted when it already holds it (renewal
 * with no epoch change), or when main holds it with no turn running (a
 * lapsed device lease counts as main). A device that held the interrupted
 * turn and reclaims it gets it back as `resumed`.
 */
export function acquire(state: LeaseState, nodeId: string, now: number): LeaseResult {
  const { state: s, events } = settle(state, now);
  if (s.holder === nodeId) return { ok: true, state: { ...s, leaseUntil: now + LEASE_MS }, events };
  if (s.holder !== null) return { ok: false, state: s, events, reason: "held" };
  if (s.runningTurn) return { ok: false, state: s, events, reason: "turn-running" };
  let next = moveTo(s, nodeId, now, "acquire", events);
  if (next.interrupted?.nodeId === nodeId) {
    events.push({ type: "resumed", turnId: next.interrupted.turnId, nodeId });
    next = { ...next, interrupted: null };
  }
  return { ok: true, state: next, events };
}

/** The holder extends its lease. A lapsed lease is gone: acquire again, under a new epoch. */
export function renew(state: LeaseState, nodeId: string, epoch: number, now: number): LeaseResult {
  if (state.holder === nodeId && !live(state, now)) {
    const { state: s, events } = settle(state, now);
    return { ok: false, state: s, events, reason: "expired" };
  }
  const { state: s, events } = settle(state, now);
  if (s.holder !== nodeId) return { ok: false, state: s, events, reason: "not-holder" };
  if (s.epoch !== epoch) return { ok: false, state: s, events, reason: "stale-epoch" };
  return { ok: true, state: { ...s, leaseUntil: now + LEASE_MS }, events };
}

/** True once a device holder should renew: a renewal period has passed since the last. */
export function needsRenewal(state: LeaseState, now: number): boolean {
  return state.holder !== null && state.leaseUntil !== null && state.leaseUntil - now <= LEASE_MS - RENEW_EVERY_MS;
}

/**
 * **Run here** / **Run on server**: move the lease to `to`. With no turn
 * running it moves now. With one running it waits for the turn to end
 * (`handover-pending`), unless `force` -- the person confirmed cancelling
 * the turn -- which moves it now and asks the old runner to cancel.
 */
export function requestHandover(state: LeaseState, to: Runner, now: number, options: { force?: boolean } = {}): LeaseResult {
  const { state: s, events } = settle(state, now);
  if (s.holder === to) return { ok: true, state: { ...s, pending: null, leaseUntil: to === null ? null : now + LEASE_MS }, events };
  if (s.runningTurn && !options.force) {
    events.push({ type: "handover-pending", to });
    return { ok: true, state: { ...s, pending: { to, requestedAt: now } }, events };
  }
  if (s.runningTurn) events.push({ type: "cancel-turn", turnId: s.runningTurn, nodeId: s.holder });
  return { ok: true, state: moveTo(s, to, now, "handover", events), events };
}

/** May this writer write turn events now? Only the live holder with the current epoch. */
export function checkWrite(state: LeaseState, writer: { nodeId: Runner; epoch: number }, now: number): { ok: true } | { ok: false; reason: LeaseRefusal } {
  if (writer.nodeId !== null && state.holder === writer.nodeId && !live(state, now)) return { ok: false, reason: "expired" };
  const s = settle(state, now).state;
  if (s.holder !== writer.nodeId) return { ok: false, reason: "not-holder" };
  if (s.epoch !== writer.epoch) return { ok: false, reason: "stale-epoch" };
  return { ok: true };
}

/** The holder starts a turn. Refused while another runs or a handover waits (the next turn belongs to the new holder). */
export function turnStarted(state: LeaseState, writer: { nodeId: Runner; epoch: number }, turnId: string, now: number): LeaseResult {
  const check = checkWrite(state, writer, now);
  const { state: s, events } = settle(state, now);
  if (!check.ok) return { ok: false, state: s, events, reason: check.reason };
  if (s.runningTurn) return { ok: false, state: s, events, reason: "turn-running" };
  if (s.pending) return { ok: false, state: s, events, reason: "handover-pending" };
  return { ok: true, state: { ...s, runningTurn: turnId, interrupted: null }, events };
}

/** The holder's turn ended: the turn boundary, where a waiting handover happens. */
export function turnEnded(state: LeaseState, writer: { nodeId: Runner; epoch: number }, turnId: string, now: number): LeaseResult {
  const check = checkWrite(state, writer, now);
  const { state: s, events } = settle(state, now);
  if (!check.ok) return { ok: false, state: s, events, reason: check.reason };
  if (s.runningTurn !== turnId) return { ok: false, state: s, events, reason: "no-such-turn" };
  const ended = { ...s, runningTurn: null };
  if (ended.pending) return { ok: true, state: moveTo(ended, ended.pending.to, now, "handover", events), events };
  return { ok: true, state: ended, events };
}

/**
 * The person's answer to an interrupted turn: `server` reruns it on main
 * (main must hold the lease; the turn id is returned to rerun), `wait`
 * leaves it for the device to resume when it reclaims the lease.
 */
export function resolveInterrupted(state: LeaseState, choice: "server" | "wait", now: number): { state: LeaseState; events: LeaseEvent[]; rerun: string | null } {
  const { state: s, events } = settle(state, now);
  if (!s.interrupted || choice === "wait" || s.holder !== null) return { state: s, events, rerun: null };
  return { state: { ...s, interrupted: null }, events, rerun: s.interrupted.turnId };
}
