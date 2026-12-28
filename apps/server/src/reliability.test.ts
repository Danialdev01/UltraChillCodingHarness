import { events, type Database } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventBus } from "./bus.js";
import { alertOnNeed, needsPerson, Reliability, sessionLink, summarise, type ReliabilityRow } from "./reliability.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";

const MIN = 60_000;
const failed = (at: number, over: Partial<ReliabilityRow> = {}): ReliabilityRow => ({ threadId: "a", at: at * MIN, type: "agent.turn_failed", error: "API Error: 529", ...over });
const completed = (at: number, over: Partial<ReliabilityRow> = {}): ReliabilityRow => ({ threadId: "a", at: at * MIN, type: "agent.turn_completed", stopReason: "end_turn", ...over });
const retry = { willRetry: true };
const sum = (rows: ReliabilityRow[]) => summarise(rows, 0, 1_000 * MIN);

describe("summarise", () => {
  it("counts a failure that recovered by itself as one turn nobody had to look at", () => {
    expect(sum([failed(1, retry), failed(2, retry), completed(6)])).toMatchObject({
      turns: 1, neededPerson: 0, per100: 0, retried: 1, recovered: 1, medianRecoveryMs: 5 * MIN, failures: { transient: 2 },
    });
  });

  it("counts a failure nothing retried, from before kinds were recorded too, but not a usage limit", () => {
    expect(sum([completed(1), failed(2), failed(3, { limit: true, error: "limit" }), completed(4)])).toMatchObject({ turns: 4, neededPerson: 1, per100: 25, failures: { transient: 1, limit: 1 } });
  });

  it("counts tries that ran out, unless the server moved the session itself", () => {
    expect(sum([failed(1, retry), failed(2), completed(300)])).toMatchObject({ neededPerson: 1, retried: 1, recovered: 0 });
    expect(sum([failed(1, retry), failed(2)])).toMatchObject({ neededPerson: 1, retried: 1, recovered: 0 });
    const moved: ReliabilityRow = { threadId: "a", at: 3 * MIN, type: "thread.harness_switched", auto: true, reason: "provider" };
    expect(sum([failed(1, retry), failed(2), moved, completed(11)])).toMatchObject({ neededPerson: 0, retried: 1, recovered: 1, medianRecoveryMs: 10 * MIN });
  });

  it("keeps sessions apart, and counts a stuck one and a cancelled wait", () => {
    expect(
      sum([
        failed(1, retry),
        completed(2, { threadId: "b" }),
        { threadId: "b", at: 3 * MIN, type: "agent.supervised", action: "gave_up" },
        { threadId: "b", at: 3 * MIN, type: "agent.supervised", action: "stopped" },
        { threadId: "a", at: 4 * MIN, type: "thread.resume_cancelled" },
      ]),
    ).toMatchObject({ turns: 1, neededPerson: 1, retried: 1, recovered: 0 });
    expect(sum([])).toMatchObject({ turns: 0, per100: null, medianRecoveryMs: null });
  });
});

describe("alerts", () => {
  const THREAD = "44444444-4444-4444-8444-444444444444";
  it("says when a session needs a person, and nothing for the rest", () => {
    expect(needsPerson({ type: "agent.choice_requested", kind: "provider_down" })).toContain("not responding");
    expect(needsPerson({ type: "run.waiting", reason: "no_progress" })).toContain("no progress");
    for (const event of [{ type: "agent.choice_requested", kind: "harness_limit" }, { type: "run.waiting", reason: "provider" }, { type: "agent.supervised", action: "nudged" }]) expect(needsPerson(event)).toBeNull();
  });

  it("goes out with the session's link even though its title does not", async () => {
    const bus = new EventBus();
    const sent: unknown[] = [];
    alertOnNeed({ bus, link: async () => "https://ucch.test/w/p/x/y", notify: async (notice) => void sent.push(notice), onError: () => {} });
    bus.publish({ seq: 1, projectId: THREAD, threadId: THREAD, event: { type: "agent.supervised", threadId: THREAD, turnId: THREAD, problem: "loop", action: "gave_up", detail: "secret plan" } as DomainEvent });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sent).toEqual([{ key: THREAD, alert: "agent_needs_person", text: expect.not.stringContaining("secret"), url: "https://ucch.test/w/p/x/y" }]);
  });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("read from the log", () => {
  let test: TestDatabase;
  let db: Database;
  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
  }, 180_000);
  afterAll(async () => {
    await test?.close();
  });

  it("compares now with the two weeks before kinds were recorded", async () => {
    const { threadId, projectId } = await seedThread(db);
    const now = Date.now() + 20 * 24 * 60 * MIN;
    const day = 24 * 60 * MIN;
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    const rows: [number, object][] = [
      [now - 16 * day, { type: "agent.turn_failed", error: "API Error: 529" }],
      [now - 15 * day, { type: "agent.turn_completed", stopReason: "end_turn", usage, costUsd: 0 }],
      [now - 3 * day, { type: "agent.turn_failed", error: "API Error: 529", category: "transient", willRetry: true }],
      [now - 3 * day + 2 * MIN, { type: "agent.turn_completed", stopReason: "end_turn", usage, costUsd: 0 }],
    ];
    await db.insert(events).values(rows.map(([at, event], seq) => ({
      projectId, threadId, seq, type: (event as { type: string }).type, createdAt: new Date(at), payload: { threadId, turnId: threadId, ...event } as unknown as DomainEvent,
    })));
    const { threads } = await import("@ucch/db");
    await db.update(threads).set({ lastActivityAt: new Date(now) });
    const view = await new Reliability({ db, now: () => now, boots: () => [{ at: new Date(now - day / 2).toISOString(), crashed: true }, { at: new Date(now - day / 3).toISOString(), crashed: false }] }).view();
    expect(view.before).toMatchObject({ turns: 2, neededPerson: 1, per100: 50, crashes: 0 });
    expect(view.fortnight).toMatchObject({ turns: 1, neededPerson: 0, recovered: 1, medianRecoveryMs: 2 * MIN, crashes: 1 });
    expect(view.day).toMatchObject({ turns: 0, crashes: 1 });
    expect(await sessionLink(db, "https://ucch.test/", threadId)).toMatch(/^https:\/\/ucch\.test\/ws\w+\/p\/pr\w+\/th\w+$/);
  });
});
