import { isRetryableFailure, type DomainEvent, type FailureCategory, type ProviderId } from "@ucch/protocol";

/**
 * Whether a failed turn is tried again by itself, and when.
 *
 * Everything is read from the thread's own log -- the tries so far are its
 * `thread.resume_scheduled` events with the reason `provider` -- so the
 * count survives a restart. Pure: the reactor schedules what it decides.
 */

const MINUTE = 60_000;
/** The waits before each try after a provider failure: about two hours in all. */
export const PROVIDER_RETRY_MS: readonly number[] = [0.5, 1, 2, 5, 10, 15, 25, 30, 30].map((minutes) => minutes * MINUTE);
/** A subagent's tries: a parent may be waiting on it. */
export const SUBAGENT_RETRIES = 5;
/** An agent program that keeps dying will not get better by waiting. */
export const CRASH_RETRIES = 2;
/** The most automatic tries of one session within `RETRY_CAP_WINDOW_MS`, whatever progress it makes between them. */
export const RETRY_CAP = 24;
export const RETRY_CAP_WINDOW_MS = 24 * 60 * MINUTE;
/** A provider that failed within this long is not one to switch to; nor is a longer wait than this worth keeping. */
export const RECENT_FAILURE_MS = 2 * 60 * MINUTE;
const JITTER = 0.2;

export type RetryDecision =
  | { kind: "retry"; attempt: number; maxAttempts: number; delayMs: number }
  /** Worth another try, but there have been enough. */
  | { kind: "exhausted" }
  /** Trying again would not help. */
  | { kind: "no" };

export function decideRetry(
  history: readonly DomainEvent[],
  input: {
    category: FailureCategory;
    retryAfterMs?: number | null | undefined;
    subagent?: boolean | undefined;
    now?: number;
    random?: () => number;
    /** The waits, when not `PROVIDER_RETRY_MS`: tests shorten them. */
    waits?: readonly number[] | undefined;
  },
): RetryDecision {
  if (!isRetryableFailure(input.category)) return { kind: "no" };
  const now = input.now ?? Date.now();
  const waits = input.waits ?? PROVIDER_RETRY_MS;
  const tries = input.subagent ? Math.min(SUBAGENT_RETRIES, waits.length) : waits.length;
  const maxAttempts = input.category === "crash" ? CRASH_RETRIES : tries;
  const done = retriesInARow(history);
  if (done >= maxAttempts || retriesSince(history, now - RETRY_CAP_WINDOW_MS) >= RETRY_CAP) return { kind: "exhausted" };
  const asked = input.retryAfterMs ?? 0;
  if (asked > RECENT_FAILURE_MS) return { kind: "exhausted" };
  // Spread out, so sessions one outage stopped do not all come back at once.
  const spread = 1 + ((input.random ?? Math.random)() * 2 - 1) * JITTER;
  return { kind: "retry", attempt: done + 1, maxAttempts, delayMs: Math.round(Math.max(waits[done]! * spread, asked)) };
}

/**
 * The tries since the session last got anywhere: a turn that completed, a
 * tool call that finished, a message or a choice of the person's, or a move
 * to another harness starts the count afresh. The message a scheduled turn
 * sends is told from the person's by its text.
 */
export function retriesInARow(history: readonly DomainEvent[]): number {
  let sent: string | null = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i]!;
    switch (event.type) {
      case "agent.turn_completed":
        if (event.stopReason !== "interrupted" && event.stopReason !== "paused") return 0;
        break;
      case "agent.tool_result":
        if (!event.isError) return 0;
        break;
      case "agent.choice_resolved":
      case "thread.harness_switched":
        return 0;
      case "user.message":
        if (sent !== null) return 0;
        sent = event.text;
        break;
      case "thread.resume_scheduled":
        if (sent !== null && sent !== event.turn.message) return 0;
        if (event.reason === "provider") return event.attempts ?? 0;
        sent = null;
        break;
    }
  }
  return 0;
}

function retriesSince(history: readonly DomainEvent[], since: number): number {
  return history.filter((event) => event.type === "thread.resume_scheduled" && event.reason === "provider" && (event.attempts ?? 0) > 0 && Date.parse(event.at) > since).length;
}

/** The providers this session has been waiting for lately: switching to one would only fail again. */
export function recentlyFailed(history: readonly DomainEvent[], now = Date.now()): Set<ProviderId> {
  return new Set(
    history.flatMap((event) =>
      event.type === "thread.resume_scheduled" && event.reason === "provider" && Date.parse(event.at) > now - RECENT_FAILURE_MS ? [event.provider] : [],
    ),
  );
}

/**
 * A failed turn is about to be tried again and nothing has overtaken it: a
 * message now would take the place of that try.
 */
export function retryPending(history: readonly DomainEvent[]): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i]!;
    if (event.type === "agent.turn_failed") return event.willRetry === true;
    if (event.type === "turn.started" || event.type === "thread.resume_cancelled" || event.type === "thread.harness_switched") return false;
  }
  return false;
}

/** Whether the last turn got far enough that its session has something to carry on from. */
export function lastTurnWorked(history: readonly DomainEvent[]): boolean {
  const opened = history.findLastIndex((event) => event.type === "turn.started");
  return history.slice(opened + 1).some((event) => event.type === "agent.tool_use");
}
