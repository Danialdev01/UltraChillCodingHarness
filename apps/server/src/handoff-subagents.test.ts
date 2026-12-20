import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { LIMIT_RESUME_JITTER_MS, limitResumeAt, subagentsToRecreate } from "./handoff-subagents.js";

const threadId = "44444444-4444-4444-8444-444444444444";
const EARLIER = "11111111-1111-4111-8111-111111111111";
const TURN = "55555555-5555-4555-8555-555555555555";
const CHILD = "66666666-6666-4666-8666-666666666666";

const turn = (turnId: string): DomainEvent => ({ type: "turn.started", threadId, turnId });
const call = (id: string, input: object): DomainEvent => ({ type: "agent.tool_use", threadId, turnId: TURN, toolUseId: id, name: "Agent", input }) as DomainEvent;
const started = (id: string, description: string, over: object = {}): DomainEvent =>
  ({ type: "agent.subagent_started", threadId, turnId: TURN, subagentId: id, parentToolUseId: id, agent: "general-purpose", description, model: null, ...over }) as DomainEvent;
const finished = (id: string, status: "completed" | "aborted", result: string | null = null): DomainEvent =>
  ({ type: "agent.subagent_finished", threadId, turnId: TURN, subagentId: id, status, result }) as DomainEvent;

const codex = { provider: "codex" as const, models: [{ id: "gpt-6" }, { id: "gpt-6-sol" }], running: new Set<string>() };

describe("subagentsToRecreate", () => {
  it("lists what the limit stopped, with its task and the equivalent model", () => {
    const note = subagentsToRecreate(
      [turn(TURN), call("a", { prompt: "Write the parser", model: "sonnet" }), started("a", "Parser"), finished("a", "aborted", "Half done"), call("b", {}), started("b", "Docs"), finished("b", "completed")],
      codex,
    );
    expect(note).toContain('"Parser", which ran on sonnet. Use gpt-6-sol.');
    expect(note).toContain("Its task: Write the parser");
    expect(note).toContain("It last said: Half done");
    expect(note).not.toContain("Docs");
  });

  it("keeps the model on another account of the same provider", () => {
    const events = [turn(TURN), started("a", "Parser", { model: "claude-sonnet-5-5" }), finished("a", "aborted")];
    expect(subagentsToRecreate(events, { provider: "claude", running: new Set() })).toContain("Use claude-sonnet-5-5.");
  });

  it("says not to repeat one still running in the background, whichever turn started it", () => {
    const note = subagentsToRecreate([turn(EARLIER), started("a", "Audit", { turnId: EARLIER, childThreadId: CHILD, background: true }), turn(TURN)], { ...codex, running: new Set([CHILD]) });
    expect(note).toContain("Do not start them again");
    expect(note).toContain(CHILD);
    expect(note).not.toContain("to start again\n");
  });

  it("is null when the limit stopped none: finished, an earlier turn's, or the council's", () => {
    const events = [
      turn(EARLIER), started("old", "Old", { turnId: EARLIER }), finished("old", "aborted"),
      turn(TURN), started("a", "Done"), finished("a", "completed"), started("r", "Reviewer", { deliberationId: CHILD }), finished("r", "aborted"),
    ];
    expect(subagentsToRecreate(events, codex)).toBeNull();
  });
});

describe("limitResumeAt (plan15 L3b)", () => {
  const reset = "2026-12-20T06:00:00.000Z";
  it("resumes at the reset plus up to a minute at random, never before it", () => {
    expect(limitResumeAt(reset, () => 0)).toBe(reset);
    expect(limitResumeAt(reset, () => 0.5)).toBe("2026-12-20T06:00:30.000Z");
    const latest = Date.parse(limitResumeAt(reset, () => 1));
    expect(latest - Date.parse(reset)).toBeLessThan(LIMIT_RESUME_JITTER_MS);
    expect(LIMIT_RESUME_JITTER_MS).toBe(60_000);
  });
  it("spreads sessions limited together over the minute", () => {
    const times = new Set(Array.from({ length: 20 }, () => limitResumeAt(reset)));
    expect(times.size).toBeGreaterThan(1);
    for (const at of times) {
      const delay = Date.parse(at) - Date.parse(reset);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(LIMIT_RESUME_JITTER_MS);
    }
  });
});
