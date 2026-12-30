import { describe, expect, it } from "vitest";
import type { OpenAsks } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { awaitsPerson, reduceAsks, touchesAsks } from "./open-asks.js";

const threadId = "44444444-4444-4444-8444-444444444444";
const turnId = "66666666-6666-4666-8666-666666666666";
const runId = "77777777-7777-4777-8777-777777777777";
const at = "2026-12-30T00:00:00.000Z";
const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

const started: DomainEvent = { type: "turn.started", threadId, turnId };
const ended: DomainEvent = { type: "agent.turn_completed", threadId, turnId, stopReason: "end_turn", usage, costUsd: 0 };
const failed: DomainEvent = { type: "agent.turn_failed", threadId, turnId, error: "x" };
const said = (text: string): DomainEvent => ({ type: "agent.message", threadId, turnId, content: [{ type: "thinking", thinking: "" }, { type: "text", text }] });
const wrote = (plan?: "draft" | "run"): DomainEvent => ({ type: "user.message", threadId, text: "ok", ...(plan ? { plan } : {}) });
const card = (kind: "harness_limit" | "subagent_limit"): DomainEvent => ({ type: "agent.choice_requested", threadId, requestId: "c", kind, title: "t", options: [] });
const PLAN = said("<proposed_plan>Steps</proposed_plan>");
const QUESTIONS = said('<plan_questions>[{"question":"Which?","type":"text"}]</plan_questions>');

const fold = (...events: DomainEvent[]) => events.reduce<OpenAsks | null>(reduceAsks, null);

describe("what a session waits on its person for", () => {
  it("is a plan or a draft's questions, once the turn has ended", () => {
    for (const asked of [PLAN, QUESTIONS]) {
      expect(awaitsPerson(fold(started, asked), true)).toBe(false);
      expect(awaitsPerson(fold(started, asked, ended), false)).toBe(true);
      expect(fold(started, asked, ended, wrote("draft"))).toBeNull();
      expect(fold(started, asked, failed)).toBeNull();
    }
  });

  it("is not a plan repeated by the run that carries it out, nor text that only names the tags", () => {
    expect(awaitsPerson(fold(wrote("run"), started, PLAN, ended), false)).toBe(false);
    expect(awaitsPerson(fold(wrote("run"), started, PLAN, ended, wrote("draft"), started, PLAN, ended), false)).toBe(true);
    expect(fold(started, said("The tag is </plan_questions>."), ended)).toBeNull();
  });

  it("is a card until it is answered or overtaken", () => {
    expect(awaitsPerson(fold(started, card("subagent_limit")), true)).toBe(true);
    expect(awaitsPerson(fold(started, failed, card("harness_limit")), false)).toBe(true);
    expect(fold(card("harness_limit"), wrote())).toBeNull();
    expect(fold(card("harness_limit"), { type: "agent.choice_resolved", threadId, requestId: "c", optionId: null })).toBeNull();
  });

  it("is a run that needs the person, not one waiting for a limit, and outlasts a turn", () => {
    const waiting = (reason: "needs_person" | "limit"): DomainEvent => ({ type: "run.waiting", threadId, runId, reason, at });
    expect(awaitsPerson(fold(waiting("needs_person"), started, ended), false)).toBe(true);
    expect(fold(waiting("needs_person"), { type: "run.resumed", threadId, runId, at })).toBeNull();
    expect(fold(waiting("limit"))).toBeNull();
  });

  it("keeps the same object when nothing changes, and names every event it reads", () => {
    const asks = fold(card("subagent_limit"));
    expect(reduceAsks(asks, card("subagent_limit"))).toBe(asks);
    for (const event of [started, ended, failed, PLAN, wrote(), card("harness_limit")]) expect(touchesAsks(event)).toBe(true);
    expect(touchesAsks(said("hello"))).toBe(false);
  });
});
