import type { DomainEvent } from "@ucch/protocol";
import { describe, expect, it } from "vitest";
import { cpuLoad, TurnClock } from "./turn-timing.js";

const threadId = "abcdef12-0000-4000-8000-000000000000";
const turnId = "abcdef12-0000-4000-8000-000000000001";
const started = { type: "turn.started", threadId, turnId, provider: "claude" } as DomainEvent;
const use = (id: string) => ({ type: "agent.tool_use", threadId, turnId, toolUseId: id, name: "Bash", input: {} }) as DomainEvent;
const result = (id: string) => ({ type: "agent.tool_result", threadId, turnId, toolUseId: id, content: "", isError: false }) as DomainEvent;
const end = { type: "agent.turn_completed", threadId, turnId, stopReason: "end_turn", usage: {}, costUsd: 0 } as unknown as DomainEvent;

describe("TurnClock", () => {
  it("splits a turn into model, tools and gate, counting each moment once", async () => {
    let now = 0;
    const clock = new TurnClock(() => now);
    expect(clock.summary()).toBeUndefined();
    clock.admitted(0.5);
    clock.observe(started);
    now = 2_000; // the model thinks
    clock.observe(use("a"));
    now = 3_000;
    clock.observe(use("b")); // two tools at once count as one
    now = 5_000;
    clock.observe(result("a"));
    now = 6_000;
    clock.observe(result("b"));
    now = 7_000; // the model again
    clock.observe(use("gate"));
    // The native done_gate tool: its time is the gate's, not a tool's.
    await clock.gate(async () => {
      now = 10_000;
    });
    now = 10_500;
    clock.observe(result("gate"));
    now = 11_000;
    clock.check({ label: "lint", run: "now", seconds: 3, queuedSeconds: 0, load: 0.7 });
    expect(clock.observe(end)).toBe(true);
    now = 20_000;
    expect(clock.observe(end)).toBe(false);
    expect(clock.summary()).toEqual({
      modelSeconds: 3.5,
      toolSeconds: 4.5,
      gateSeconds: 3,
      admitLoad: 0.5,
      checks: [{ label: "lint", run: "now", seconds: 3, queuedSeconds: 0, load: 0.7 }],
    });
  });

  it("records nothing for a turn that never started", () => {
    const clock = new TurnClock(() => 0);
    expect(clock.observe(end)).toBe(false);
    clock.record("claude");
    expect(clock.summary()).toBeUndefined();
  });
});

it("reads the load per core", () => {
  expect(cpuLoad("admit")).toBeGreaterThanOrEqual(0);
});
