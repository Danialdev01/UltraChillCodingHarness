import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { decideRetry, PROVIDER_RETRY_MS, recentlyFailed, retriesInARow, retryPending } from "./turn-retry.js";

const THREAD = "44444444-4444-4444-8444-444444444444";
const TURN = "55555555-5555-4555-8555-555555555555";
const NOW = Date.parse("2026-12-27T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const said = (text: string): DomainEvent => ({ type: "user.message", threadId: THREAD, text });
const started: DomainEvent = { type: "turn.started", threadId: THREAD, turnId: TURN, provider: "claude", model: "m" } as DomainEvent;
const failed: DomainEvent = { type: "agent.turn_failed", threadId: THREAD, turnId: TURN, error: "529", willRetry: true };
const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
const completed = (stopReason: string): DomainEvent => ({ type: "agent.turn_completed", threadId: THREAD, turnId: TURN, stopReason, usage, costUsd: 0 });
const result = (isError: boolean): DomainEvent => ({ type: "agent.tool_result", threadId: THREAD, turnId: TURN, toolUseId: "t", content: "", isError, durationMs: 1 });
const resume = (attempts: number, over: Partial<Extract<DomainEvent, { type: "thread.resume_scheduled" }>> = {}): DomainEvent => ({
  type: "thread.resume_scheduled",
  threadId: THREAD,
  resumeId: TURN,
  at: iso(NOW - 60_000),
  provider: "claude",
  turn: { message: "carry on" },
  scheduledBy: THREAD,
  reason: "provider",
  attempts,
  ...over,
});
const tries = (n: number) => [said("go"), started, failed, ...Array.from({ length: n }, (_, i) => [resume(i + 1), said("carry on"), started, failed]).flat()];
const decide = (history: DomainEvent[], over: Partial<Parameters<typeof decideRetry>[1]> = {}) =>
  decideRetry(history, { category: "transient", now: NOW, random: () => 0.5, ...over });

describe("decideRetry", () => {
  it("waits longer each time, for about two hours, then stops", () => {
    expect(PROVIDER_RETRY_MS.reduce((sum, ms) => sum + ms, 0)).toBe(118.5 * 60_000);
    PROVIDER_RETRY_MS.forEach((delayMs, i) => expect(decide(tries(i))).toEqual({ kind: "retry", attempt: i + 1, maxAttempts: 9, delayMs }));
    expect(decide(tries(9))).toEqual({ kind: "exhausted" });
  });

  it("gives a subagent five tries and a dead agent program two", () => {
    expect(decide(tries(4), { subagent: true }).kind).toBe("retry");
    expect(decide(tries(5), { subagent: true }).kind).toBe("exhausted");
    expect(decide(tries(1), { category: "crash" })).toMatchObject({ kind: "retry", attempt: 2, maxAttempts: 2 });
    expect(decide(tries(2), { category: "crash" }).kind).toBe("exhausted");
  });

  it("does not try what trying again cannot fix", () => {
    for (const category of ["auth", "limit", "request", "unknown"] as const) expect(decide(tries(0), { category }).kind).toBe("no");
  });

  it("spreads the waits by a fifth and honours a longer wait the provider asked for", () => {
    expect(decide(tries(0), { random: () => 0 })).toMatchObject({ delayMs: 24_000 });
    expect(decide(tries(0), { random: () => 1 })).toMatchObject({ delayMs: 36_000 });
    expect(decide(tries(0), { retryAfterMs: 300_000 })).toMatchObject({ delayMs: 300_000 });
    expect(decide(tries(0), { retryAfterMs: 3 * 60 * 60_000 }).kind).toBe("exhausted");
  });

  it("stops at 24 tries in a day even when each one gets somewhere", () => {
    const flapping = Array.from({ length: 24 }, () => [resume(1), said("carry on"), started, result(false), failed]).flat();
    expect(retriesInARow(flapping)).toBe(0);
    expect(decide(flapping).kind).toBe("exhausted");
    expect(decide(flapping, { now: NOW + 25 * 60 * 60_000 }).kind).toBe("retry");
  });
});

describe("retriesInARow", () => {
  it("starts afresh after progress or the person", () => {
    expect(retriesInARow(tries(3))).toBe(3);
    expect(retriesInARow([...tries(3), result(true)])).toBe(3);
    expect(retriesInARow([...tries(3), result(false)])).toBe(0);
    expect(retriesInARow([...tries(3), completed("end_turn")])).toBe(0);
    // Their message overtook the try that was waiting.
    expect(retriesInARow([...tries(3), resume(4), said("something else"), started])).toBe(0);
  });

  it("is kept across a restart", () => {
    const restart = resume(1, { reason: "restart", turn: { message: "server restarted" } });
    expect(retriesInARow([...tries(3), resume(4), said("carry on"), started, completed("interrupted"), restart, said("server restarted"), started])).toBe(4);
  });
});

it("knows a try is on its way until something takes its place", () => {
  expect(retryPending(tries(0))).toBe(true);
  expect(retryPending([...tries(0), started])).toBe(false);
  expect(retryPending([...tries(0), { type: "thread.resume_cancelled", threadId: THREAD, resumeId: TURN }])).toBe(false);
  expect(retryPending([started, { ...failed, willRetry: undefined } as DomainEvent])).toBe(false);
});

it("names the providers that failed lately", () => {
  expect([...recentlyFailed([resume(1), resume(2, { provider: "codex", at: iso(NOW - 3 * 60 * 60_000) })], NOW)]).toEqual(["claude"]);
});
