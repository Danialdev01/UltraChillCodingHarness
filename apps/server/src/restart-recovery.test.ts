import { describe, expect, it } from "vitest";
import type { Database } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import type { EventStore } from "./eventstore.js";
import { closePendingChecks, MAX_RESTART_CONTINUES, nextRestartAttempt, recoverInterruptedTurns, RESTART_WINDOW_MS } from "./restart-recovery.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const T1 = "22222222-2222-4222-8222-222222222222";
const T2 = "33333333-3333-4333-8333-333333333333";
const TURN1 = "44444444-4444-4444-8444-444444444444";
const TURN2 = "55555555-5555-4555-8555-555555555555";
const NOW = Date.parse("2026-11-28T12:00:00.000Z");

/** A chain every query method returns, resolving to the next queued select result. */
function fakeDb(selects: unknown[][]) {
  const updates: unknown[] = [];
  const chain = (result: () => unknown): unknown =>
    new Proxy(
      {},
      {
        get(_target, key) {
          if (key === "then") return (resolve: (value: unknown) => void, reject: (error: unknown) => void) => Promise.resolve(result()).then(resolve, reject);
          return () => chain(result);
        },
      },
    );
  const db = {
    select: () => chain(() => selects.shift() ?? []),
    update: () => ({
      set: (values: unknown) => {
        updates.push(values);
        return chain(() => [{ id: T1 }, { id: T2 }]);
      },
    }),
  } as unknown as Database;
  return { db, updates };
}

function fakeStore(history: Record<string, DomainEvent[]> = {}) {
  const appended: DomainEvent[][] = [];
  const store = {
    append: async (_target: unknown, events: DomainEvent[]) => {
      appended.push(events);
      return [];
    },
    threadHistory: async (threadId: string) => (history[threadId] ?? []).map((event) => ({ event })),
  } as unknown as EventStore;
  return { store, appended };
}

const inflight = (turnId: string, text: string) => ({ turnId, text, at: new Date(NOW - 1_000).toISOString() });

describe("recoverInterruptedTurns", () => {
  it("keeps the streamed text as a partial message, closes the turn interrupted, and lists it to continue", async () => {
    const { db, updates } = fakeDb([
      [{ id: T1, projectId: PROJECT, status: "running", inflight: inflight(TURN1, "Half of the answer"), resume: null }],
      [{ id: TURN1, stopReason: null, error: null }],
    ]);
    const { store, appended } = fakeStore();
    const result = await recoverInterruptedTurns(db, store, (error) => {
      throw error;
    }, () => NOW);
    expect(appended).toEqual([
      [
        { type: "agent.message", threadId: T1, turnId: TURN1, content: [{ type: "text", text: "Half of the answer" }], partial: true },
        expect.objectContaining({ type: "agent.turn_completed", threadId: T1, turnId: TURN1, stopReason: "interrupted" }),
      ],
    ]);
    expect(result.continues).toEqual([{ id: T1, attempts: 1, firstAttemptAt: new Date(NOW).toISOString() }]);
    expect(result.gaveUp).toEqual([]);
    // Inflight cleared, then the thread set idle.
    expect(updates).toEqual([{ inflight: null }, { status: "idle" }]);
  });

  it("drops inflight text from another turn, and does not continue a turn the person was stopping", async () => {
    const { db } = fakeDb([
      [{ id: T1, projectId: PROJECT, status: "cancelling", inflight: inflight(TURN2, "stale"), resume: null }],
      [{ id: TURN1, stopReason: null, error: null }],
    ]);
    const { store, appended } = fakeStore();
    const result = await recoverInterruptedTurns(db, store, () => {}, () => NOW);
    expect(appended).toEqual([[expect.objectContaining({ type: "agent.turn_completed", stopReason: "cancelled" })]]);
    expect(result.continues).toEqual([]);
  });

  it("counts restart continues in a row, and gives up after the third", async () => {
    const at = new Date(NOW - 10 * 60_000).toISOString();
    const first = new Date(NOW - 20 * 60_000).toISOString();
    const resume = (attempts: number): DomainEvent => ({
      type: "thread.resume_scheduled",
      threadId: T1,
      resumeId: "66666666-6666-4666-8666-666666666666",
      at,
      provider: "claude",
      turn: { message: "continue" },
      scheduledBy: "77777777-7777-4777-8777-777777777777",
      reason: "restart",
      attempts,
      firstAttemptAt: first,
    });
    const continued: DomainEvent = { type: "user.message", threadId: T1, text: "continue" };
    const stuck = (id: string) => [{ id, projectId: PROJECT, status: "running", inflight: null, resume: null }];
    const open = [{ id: TURN1, stopReason: null, error: null }];

    let { db } = fakeDb([stuck(T1), open]);
    let result = await recoverInterruptedTurns(db, fakeStore({ [T1]: [resume(1), continued] }).store, () => {}, () => NOW);
    expect(result.continues).toEqual([{ id: T1, attempts: 2, firstAttemptAt: first }]);

    ({ db } = fakeDb([stuck(T1), open]));
    result = await recoverInterruptedTurns(db, fakeStore({ [T1]: [resume(MAX_RESTART_CONTINUES), continued] }).store, () => {}, () => NOW);
    expect(result.continues).toEqual([]);
    expect(result.gaveUp).toEqual([T1]);

    // A message of the person's own since starts the count afresh.
    ({ db } = fakeDb([stuck(T1), open]));
    const theirs: DomainEvent = { type: "user.message", threadId: T1, text: "now do the tests" };
    result = await recoverInterruptedTurns(db, fakeStore({ [T1]: [resume(MAX_RESTART_CONTINUES), continued, theirs] }).store, () => {}, () => NOW);
    expect(result.continues).toEqual([{ id: T1, attempts: 1, firstAttemptAt: new Date(NOW).toISOString() }]);
  });

  it("leaves a turn already closed alone, and still resets its thread", async () => {
    const { db, updates } = fakeDb([
      [{ id: T1, projectId: PROJECT, status: "running", inflight: null, resume: null }],
      [{ id: TURN1, stopReason: "end_turn", error: null }],
    ]);
    const { store, appended } = fakeStore();
    const result = await recoverInterruptedTurns(db, store, () => {}, () => NOW);
    expect(appended).toEqual([]);
    expect(result.continues).toEqual([]);
    expect(updates).toContainEqual({ status: "idle" });
  });

  it("closes a subagent session whose run is still open, but leaves its continue to the run (plan15 L3a)", async () => {
    const { db, updates } = fakeDb([
      [{ id: T1, projectId: PROJECT, status: "running", inflight: null, resume: null, subagentRun: true }],
      [{ id: TURN1, stopReason: null, error: null }],
    ]);
    const { store, appended } = fakeStore();
    const result = await recoverInterruptedTurns(db, store, () => {}, () => NOW);
    expect(appended).toEqual([[expect.objectContaining({ type: "agent.turn_completed", stopReason: "interrupted" })]]);
    expect(result.continues).toEqual([]);
    expect(result.gaveUp).toEqual([]);
    expect(updates).toContainEqual({ status: "idle" });
  });
});

describe("nextRestartAttempt (a subagent run's restart continues, plan15 L3a)", () => {
  const recent = new Date(NOW - 5 * 60_000);
  it("counts continues in a row under the cap a main session has", () => {
    expect(nextRestartAttempt({ attempts: 0, resumedAt: null }, NOW)).toBe(1);
    expect(nextRestartAttempt({ attempts: 1, resumedAt: recent }, NOW)).toBe(2);
    expect(nextRestartAttempt({ attempts: MAX_RESTART_CONTINUES - 1, resumedAt: recent }, NOW)).toBe(MAX_RESTART_CONTINUES);
  });
  it("gives up at the cap within the window", () => {
    expect(nextRestartAttempt({ attempts: MAX_RESTART_CONTINUES, resumedAt: recent }, NOW)).toBeNull();
  });
  it("starts afresh once the last continue is older than the window", () => {
    expect(nextRestartAttempt({ attempts: MAX_RESTART_CONTINUES, resumedAt: new Date(NOW - RESTART_WINDOW_MS - 1) }, NOW)).toBe(1);
  });
});

describe("closePendingChecks", () => {
  it("closes checks a restart cut off as cancelled", async () => {
    const { db } = fakeDb([[{ turnId: TURN1, threadId: T1, projectId: PROJECT }]]);
    const { store, appended } = fakeStore();
    expect(await closePendingChecks(db, store, () => {})).toBe(1);
    expect(appended).toEqual([[{ type: "agent.checks_finished", threadId: T1, turnId: TURN1, cancelled: true }]]);
  });
});
