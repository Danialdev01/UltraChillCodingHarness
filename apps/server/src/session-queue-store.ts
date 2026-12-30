import { and, asc, eq, gt, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { events, sessionQueues, threads, type Database } from "@ucch/db";
import type { DomainEventType } from "@ucch/protocol";
import type { QueueAgent, QueueItem, QueueStatus, SessionQueueStore } from "./session-queue.js";

/** How long an ended queue is kept, for the chat to show how it went. */
export const ENDED_KEPT_MS = 7 * 24 * 60 * 60_000;

/** What `SessionQueue` reads a task's end from. */
const TELLING = [
  "user.message", "agent.turn_completed", "agent.turn_failed", "thread.resume_cancelled", "turn.dequeued", "agent.supervised", "steer.delivered",
] as const satisfies readonly DomainEventType[];

/** Session queues in the database, and what the event log says of their sessions. */
export function sessionQueueStore(db: Database, now: () => number = Date.now): SessionQueueStore {
  return {
    async load() {
      await db.delete(sessionQueues).where(and(isNotNull(sessionQueues.endedAt), lt(sessionQueues.endedAt, new Date(now() - ENDED_KEPT_MS))));
      const rows = await db.select().from(sessionQueues);
      return rows.map((row) => ({
        view: {
          threadId: row.threadId,
          status: row.status as QueueStatus,
          items: row.items as unknown as QueueItem[],
          startedBy: row.startedByUserId,
          startedAt: row.startedAt.toISOString(),
          endedAt: row.endedAt?.toISOString() ?? null,
          ...(row.reason ? { reason: row.reason } : {}),
        },
        messages: row.messages ?? {},
        agent: row.agent as unknown as QueueAgent,
        failures: row.failures,
        sentAfter: row.sentAfter,
      }));
    },

    async create({ view, messages, agent, failures, sentAfter }) {
      const values = {
        status: view.status,
        items: view.items as unknown as Record<string, unknown>[],
        messages,
        agent: { ...agent },
        startedByUserId: view.startedBy,
        failures,
        sentAfter,
        reason: view.reason ?? null,
        startedAt: new Date(view.startedAt),
        endedAt: view.endedAt ? new Date(view.endedAt) : null,
      };
      await db.insert(sessionQueues).values({ threadId: view.threadId, ...values }).onConflictDoUpdate({ target: sessionQueues.threadId, set: values });
    },

    async update({ view, failures, sentAfter }) {
      await db
        .update(sessionQueues)
        .set({
          status: view.status,
          items: view.items as unknown as Record<string, unknown>[],
          failures,
          sentAfter,
          reason: view.reason ?? null,
          endedAt: view.endedAt ? new Date(view.endedAt) : null,
          ...(view.endedAt ? { messages: null } : {}),
        })
        .where(eq(sessionQueues.threadId, view.threadId));
    },

    async remove(threadId) {
      await db.delete(sessionQueues).where(eq(sessionQueues.threadId, threadId));
    },

    async position(threadId) {
      const [row] = await db.select({ seq: sql<number>`coalesce(max(${events.seq}), -1)::int` }).from(events).where(eq(events.threadId, threadId));
      return row?.seq ?? 0;
    },

    async since(threadId, seq) {
      return db
        .select({ seq: events.seq, event: events.payload })
        .from(events)
        .where(and(eq(events.threadId, threadId), gt(events.seq, seq), inArray(events.type, [...TELLING])))
        .orderBy(asc(events.seq));
    },

    async idle(threadId) {
      const [thread] = await db.select({ status: threads.status, resume: threads.scheduledResume }).from(threads).where(eq(threads.id, threadId)).limit(1);
      return !thread || ((thread.status === "idle" || thread.status === "error") && !thread.resume);
    },
  };
}
