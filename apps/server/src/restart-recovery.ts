import { and, desc, eq, inArray, not, sql } from "drizzle-orm";
import { isMirror } from "./delegation/store.js";
import { threads, turns, type Database } from "@ucch/db";
import type { DomainEvent, TokenUsage } from "@ucch/protocol";
import { applyProjection } from "./engine.js";
import type { EventStore } from "./eventstore.js";

/** Restart continues of one thread within this window... */
export const RESTART_WINDOW_MS = 30 * 60_000;
/** ...that stop the automatic continue: a crash loop must not spend tokens forever. */
export const MAX_RESTART_CONTINUES = 3;

const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

/** A thread whose turn a restart cut off, to be continued once the server is up. */
export interface InterruptedThread {
  id: string;
  /** Restart continues in a row, this one included. */
  attempts: number;
  firstAttemptAt: string;
}

export interface RecoveredTurns {
  /** Every thread that was reset. */
  reset: { id: string }[];
  /** Those to continue by themselves (`AgentTurnReactor.scheduleContinue`). */
  continues: InterruptedThread[];
  /** Those that crashed too often in a row to continue again. */
  gaveUp: string[];
}

/**
 * A turn lives in this process, so nothing that was running before a
 * restart is running now (plan2 §4.1, plan6 §4). For each thread left
 * `running`, `paused` or `cancelling`, the open turn -- the latest, with no
 * stop reason and no error -- is closed so its context is kept:
 *
 * - what it had streamed and not yet stored (`threads.inflight`) is stored
 *   as a partial `agent.message`, so the chat and the next turn both see it;
 * - the turn is closed `interrupted` (completed, not failed: the crash is
 *   the harness's, not the conversation's) and the thread set `idle`;
 * - it is listed to continue on its own session, unless the person had
 *   asked it to stop (`cancelling`) or it has been cut off
 *   `MAX_RESTART_CONTINUES` times within `RESTART_WINDOW_MS`.
 *
 * A subagent's session whose run is still open (`agent_runs.status =
 * 'running'`) is closed the same way but not listed: its run decides
 * (`AgentMessaging.recover`, plan15 L3a). A background one is continued
 * there under the same cap, counted on the run; a foreground one is its
 * parent's to start again, since the parent's tool call is what ran it.
 *
 * A turn already closed has nothing to close; its thread is reset all the same.
 */
export async function recoverInterruptedTurns(
  db: Database,
  store: EventStore,
  onError: (error: unknown) => void,
  now: () => number = Date.now,
): Promise<RecoveredTurns> {
  const stuck = await db
    .select({
      id: threads.id,
      projectId: threads.projectId,
      status: threads.status,
      inflight: threads.inflight,
      resume: threads.scheduledResume,
      // Qualified by hand: Drizzle leaves a one-table select's columns bare.
      subagentRun: sql<boolean>`exists (select 1 from "agent_runs" r where r."child_thread_id" = "threads"."id" and r."status" = 'running')`,
    })
    .from(threads)
    // A session that shows another machine's work was not cut off by this restart.
    .where(and(inArray(threads.status, ["running", "paused", "cancelling"]), not(isMirror)));
  const continues: InterruptedThread[] = [];
  const gaveUp: string[] = [];
  for (const thread of stuck) {
    const [turn] = await db
      .select({ id: turns.id, stopReason: turns.stopReason, error: turns.error })
      .from(turns)
      .where(eq(turns.threadId, thread.id))
      .orderBy(desc(turns.seq))
      .limit(1);
    if (!turn || turn.stopReason !== null || turn.error !== null) continue;
    const cancelled = thread.status === "cancelling";
    const events: DomainEvent[] = [];
    const partial = thread.inflight?.turnId === turn.id ? thread.inflight.text.trim() : "";
    if (partial) {
      events.push({ type: "agent.message", threadId: thread.id, turnId: turn.id, content: [{ type: "text", text: partial }], partial: true });
    }
    events.push({
      type: "agent.turn_completed",
      threadId: thread.id,
      turnId: turn.id,
      stopReason: cancelled ? "cancelled" : "interrupted",
      usage: ZERO_USAGE,
      costUsd: 0,
    });
    const stored = await store
      .append({ projectId: thread.projectId, threadId: thread.id }, events, (tx) => applyProjection(tx, events, null))
      .then(() => true, (error: unknown) => {
        onError(error);
        return false;
      });
    if (!stored || cancelled || thread.subagentRun) continue;
    const streak = await restartStreak(store, thread.id, now());
    if (streak.attempts >= MAX_RESTART_CONTINUES) {
      gaveUp.push(thread.id);
      continue;
    }
    continues.push({ id: thread.id, attempts: streak.attempts + 1, firstAttemptAt: streak.firstAttemptAt ?? new Date(now()).toISOString() });
  }
  if (stuck.length === 0) return { reset: [], continues, gaveUp };
  const ids = stuck.map((thread) => thread.id);
  await db.update(threads).set({ inflight: null }).where(inArray(threads.id, ids));
  // A turn that could not be closed still leaves its thread usable.
  const reset = await db
    .update(threads)
    .set({ status: "idle" })
    // `idle` too: closing the turn above already moved most of them there.
    .where(and(inArray(threads.id, ids), inArray(threads.status, ["idle", "running", "paused", "cancelling", "error"])))
    .returning({ id: threads.id });
  return { reset, continues, gaveUp };
}

/**
 * Checks a finished turn left running (`turns.gate_after`) end with the
 * process: each is closed as cancelled, so the chat does not wait for it.
 */
export async function closePendingChecks(db: Database, store: EventStore, onError: (error: unknown) => void): Promise<number> {
  const pending = await db
    .select({ turnId: turns.id, threadId: threads.id, projectId: threads.projectId })
    .from(turns)
    .innerJoin(threads, eq(turns.threadId, threads.id))
    // Another machine's checks, shown here, are its own to end.
    .where(and(eq(turns.gateAfter, "pending"), not(isMirror)));
  for (const { turnId, threadId, projectId } of pending) {
    const event: DomainEvent = { type: "agent.checks_finished", threadId, turnId, cancelled: true };
    await store.append({ projectId, threadId }, [event], (tx) => applyProjection(tx, [event], null)).catch(onError);
  }
  return pending.length;
}

/**
 * The next restart continue of a subagent's run (plan15 L3a), under the cap
 * a main session's continues have: `attempts` in a row, the last at
 * `resumedAt`. A streak whose last continue is older than the window starts
 * afresh. Null: cut off too often in a row to continue again.
 */
export function nextRestartAttempt(run: { attempts: number; resumedAt: Date | null }, now: number): number | null {
  const fresh = !run.resumedAt || now - run.resumedAt.getTime() > RESTART_WINDOW_MS;
  const attempts = fresh ? 0 : run.attempts;
  return attempts >= MAX_RESTART_CONTINUES ? null : attempts + 1;
}

/**
 * The restart continues this thread had in a row: its scheduled resumes
 * for a restart since the window opened, counted back from the newest to the
 * person's next message, which starts the count afresh.
 */
async function restartStreak(store: EventStore, threadId: string, now: number): Promise<{ attempts: number; firstAttemptAt: string | null }> {
  const history = (await store.threadHistory(threadId)).map((row) => row.event);
  let attempts = 0;
  let firstAttemptAt: string | null = null;
  let sent = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const event = history[i]!;
    if (event.type === "user.message") sent++;
    if (event.type !== "thread.resume_scheduled") continue;
    // The continue is one message; a second is the person's, and starts afresh.
    if (event.reason !== "restart" || sent > 1) break;
    const at = event.firstAttemptAt ?? event.at;
    if (now - Date.parse(at) > RESTART_WINDOW_MS) break;
    attempts = Math.max(attempts, event.attempts ?? 1);
    firstAttemptAt = at;
    break;
  }
  return { attempts, firstAttemptAt };
}
