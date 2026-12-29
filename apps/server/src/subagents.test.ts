import { describe, expect, it, vi } from "vitest";
import type { Database } from "@ucch/db";
import type { Command, DomainEvent } from "@ucch/protocol";
import type { Principal } from "./auth.js";
import type { Publication } from "./bus.js";
import { ChoiceWaiters, type HarnessAvailability } from "./choices.js";
import type { EngineResult } from "./engine.js";
import type { EventStore } from "./eventstore.js";
import type { DelegateRequestInput } from "./delegation/client.js";
import { SubagentRunner, type SubagentDeps, type SubagentMachines } from "./subagents.js";

const PARENT = "44444444-4444-4444-4444-444444444444";
const CHILD = "66666666-6666-4666-8666-666666666666";
const PROJECT = "33333333-3333-3333-3333-333333333333";
const USER = "11111111-1111-1111-1111-111111111111";
const TURN = "55555555-5555-4555-8555-555555555555";

const usage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

const harnesses: HarnessAvailability[] = [
  { provider: "claude", label: "Claude Code", usable: true, blocker: null, custom: false },
  { provider: "codex", label: "Codex", usable: true, blocker: null, custom: false },
  { provider: "omp", label: "Custom (OpenRouter)", usable: true, blocker: null, custom: true },
];

/**
 * A runner whose child session answers each turn it is started with by the
 * next of `turns`: the events its bus would carry.
 */
const PARENT_ROW = [{ id: PARENT, projectId: PROJECT, provider: "claude", createdByUserId: USER, parentThreadId: null, creator: USER }];

function runner(turns: DomainEvent[][], overrides: Partial<SubagentDeps> = {}, extraRows: unknown[][] = []) {
  const rows: unknown[][] = [
    PARENT_ROW,
    [{ model: "claude-sonnet-5-5" }],
    ...extraRows,
  ];
  const chain: Record<string, unknown> = {};
  for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
  chain.limit = () => Promise.resolve(rows.shift() ?? []);
  const onParent: DomainEvent[] = [];
  const store = {
    append: async (_target: unknown, batch: DomainEvent[]) => {
      onParent.push(...batch);
      return [];
    },
  } as unknown as EventStore;
  const listeners = new Set<(p: Publication) => void>();
  const bus = {
    subscribe: (_topic: unknown, listener: (p: Publication) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const commands: Command[] = [];
  const play = (events: DomainEvent[]) =>
    setTimeout(() => {
      for (const event of events) for (const listener of [...listeners]) listener({ seq: null, projectId: PROJECT, threadId: CHILD, event });
    }, 5);
  const dispatch = async (_principal: Principal, command: Command): Promise<EngineResult> => {
    commands.push(command);
    if (command.type === "thread.create") {
      return {
        ok: true,
        events: [
          {
            id: "1",
            threadId: CHILD,
            projectId: PROJECT,
            seq: 0,
            createdAt: "",
            event: { type: "thread.created", threadId: CHILD, projectId: PROJECT, title: "x", hash: "child1234567" },
          },
        ],
      };
    }
    if (command.type === "thread.send" || command.type === "thread.switch_harness") play(turns.shift() ?? []);
    return { ok: true, events: [] };
  };
  const choices = new ChoiceWaiters();
  const allowed: string[] = [];
  const run = new SubagentRunner({
    db: { select: () => chain } as unknown as Database,
    store,
    bus,
    dispatch,
    harnesses: async () => harnesses,
    catalogue: async () => [{ id: "moonshotai/kimi-k2", name: "Kimi K2" }],
    customProvider: "omp",
    claimCall: async () => ({ turnId: TURN, toolUseId: "toolu_1" }),
    choices,
    allowAllFor: (threadId) => allowed.push(threadId),
    onError: (error) => {
      throw error;
    },
    ...overrides,
  });
  return { run, onParent, commands, choices, allowed, emit: play };
}

const reply = (text: string): DomainEvent[] => [
  { type: "agent.text_delta", threadId: CHILD, turnId: TURN, text: "Looking…" },
  { type: "agent.tool_use", threadId: CHILD, turnId: TURN, toolUseId: "t", name: "Read", input: {} },
  { type: "agent.text_delta", threadId: CHILD, turnId: TURN, text },
  { type: "agent.turn_completed", threadId: CHILD, turnId: TURN, stopReason: "end_turn", usage, costUsd: 0.01 },
];

describe("SubagentRunner", () => {
  it("runs a Codex model on Codex in a child session, and reports to the parent", async () => {
    const { run, onParent, commands, allowed } = runner([reply("Found the race in retry.ts.")]);
    const outcome = await run.spawn(PARENT, USER, { description: "Research", task: "Find the bug", model: "gpt6 sol" }, new AbortController().signal);
    expect(outcome).toEqual({ text: "Found the race in retry.ts." });
    expect(commands[0]).toMatchObject({ type: "thread.create", parentThreadId: PARENT, title: "Research" });
    expect(commands[1]).toMatchObject({ type: "thread.send", threadId: CHILD, provider: "codex", model: "gpt-6-sol" });
    expect((commands[1] as { text: string }).text).toContain("<task>\nFind the bug\n</task>");
    expect(allowed).toEqual([CHILD]);
    expect(onParent[0]).toMatchObject({
      type: "agent.subagent_started",
      threadId: PARENT,
      turnId: TURN,
      parentToolUseId: "toolu_1",
      provider: "codex",
      model: "gpt-6-sol",
      childThreadId: CHILD,
      childHash: "child1234567",
    });
    expect(onParent.at(-1)).toMatchObject({
      type: "agent.subagent_finished",
      status: "completed",
      result: "Found the race in retry.ts.",
      toolCalls: 1,
      usage,
      costUsd: 0.01,
    });
  });

  it("inherits the parent's harness and model when none is named", async () => {
    const { run, commands } = runner([reply("done")]);
    await run.spawn(PARENT, USER, { description: "Dev", task: "Do it" }, new AbortController().signal);
    expect(commands[1]).toMatchObject({ type: "thread.send", provider: "claude", model: "claude-sonnet-5-5" });
  });

  it("answers why when the model routes nowhere, starting nothing", async () => {
    const { run, commands } = runner([]);
    const outcome = await run.spawn(PARENT, USER, { description: "x", task: "y", model: "no such model" }, new AbortController().signal);
    expect(outcome).toMatchObject({ error: expect.stringContaining("no OpenRouter model matches") });
    expect(commands).toEqual([]);
  });

  it("asks the parent how to carry on after a limit no subscription can carry, and switches the child to the answer", async () => {
    const limited: DomainEvent[] = [
      { type: "agent.turn_failed", threadId: CHILD, turnId: TURN, error: "You've hit your usage limit", limit: true },
    ];
    const { run, onParent, commands, choices } = runner([limited, reply("Carried on and finished.")], {
      harnesses: async () => harnesses.map((h) => (h.provider === "codex" ? { ...h, usable: false, blocker: "Sign in to Codex in Settings" } : h)),
    });
    const done = run.spawn(PARENT, USER, { description: "Dev", task: "Build it", model: "opus 5.5" }, new AbortController().signal);
    const deadline = Date.now() + 2_000;
    while (!onParent.some((e) => e.type === "agent.choice_requested") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    const card = onParent.find((e) => e.type === "agent.choice_requested");
    expect(card).toMatchObject({ kind: "subagent_limit", childThreadId: CHILD, provider: "claude" });
    if (card?.type !== "agent.choice_requested") throw new Error("no card");
    expect(card.options.map((option) => option.id)).toEqual(["codex", "custom"]);
    expect(choices.answer(card.requestId, { optionId: "custom", model: "moonshotai/kimi-k2" })).toBe(true);
    expect(await done).toEqual({ text: "Carried on and finished." });
    expect(commands.at(-1)).toMatchObject({
      type: "thread.switch_harness",
      threadId: CHILD,
      targetProvider: "omp",
      model: "moonshotai/kimi-k2",
      reason: "limit",
    });
    expect(onParent).toContainEqual(
      expect.objectContaining({ type: "agent.choice_resolved", requestId: card.requestId, optionId: "custom" }),
    );
  });

  it("stops the child when the parent's call goes away", async () => {
    const { run, commands } = runner([[]]);
    const controller = new AbortController();
    const done = run.spawn(PARENT, USER, { description: "x", task: "y" }, controller.signal);
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    expect(await done).toEqual({ error: "the subagent was stopped" });
    expect(commands.at(-1)).toEqual({ type: "thread.cancel", threadId: CHILD });
  });
});

describe("background subagents", () => {
  it("returns an ID before completion and survives the spawn connection closing", async () => {
    const { run, commands, onParent } = runner([reply("Background result")]);
    const signal = new AbortController();
    const outcome = await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "gpt6 sol", background: true }, signal.signal);
    expect(outcome).toHaveProperty("text");
    const info = JSON.parse((outcome as { text: string }).text);
    expect(info).toMatchObject({ sessionId: CHILD, provider: "codex", status: "running" });
    expect(onParent.some((e) => e.type === "agent.subagent_finished")).toBe(false);
    signal.abort();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(commands.some((c) => c.type === "thread.cancel")).toBe(false);
    expect(onParent.at(-1)).toMatchObject({ type: "agent.subagent_finished", status: "completed", result: "Background result" });
  });
  it("stops a background child when its parent is explicitly cancelled", async () => {
    const { run, onParent, commands } = runner([]);
    await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "gpt6 sol", background: true }, new AbortController().signal);
    run.cancel(PARENT);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(commands).toContainEqual({ type: "thread.cancel", threadId: CHILD });
    expect(onParent.at(-1)).toMatchObject({ type: "agent.subagent_finished", status: "aborted" });
  });
});

describe("subscription-first fallback", () => {
  const catalogue = async () => [{ id: "anthropic/claude-opus-5.5" }];
  const limited: DomainEvent[] = [{ type: "agent.turn_failed", threadId: CHILD, turnId: TURN, error: "subscription limit", limit: true }];
  const over = (...providers: string[]) => async () => harnesses.map((h) => (providers.includes(h.provider) ? { ...h, usedPercent: 95 } : h));

  const signedOut = (...providers: string[]) => async () => harnesses.map((h) => (providers.includes(h.provider) ? { ...h, usable: false, blocker: "Sign in" } : h));
  const card = async (onParent: DomainEvent[]) => {
    const deadline = Date.now() + 1_000;
    while (!onParent.some((e) => e.type === "agent.choice_requested") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    const found = onParent.find((e) => e.type === "agent.choice_requested");
    if (found?.type !== "agent.choice_requested") throw new Error("no card");
    return found;
  };

  it("runs a named Claude model on Claude Code above the quota threshold: the session runs there", async () => {
    const { run, commands } = runner([reply("done")], { catalogue, harnesses: over("claude") });
    expect(await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "sonnet 5.5" }, new AbortController().signal)).toEqual({ text: "done" });
    expect(commands[1]).toMatchObject({ type: "thread.send", provider: "claude", model: "claude-sonnet-5-5" });
  });
  it("starts on the other subscription when the named model's cannot run it, not OpenRouter", async () => {
    const { run, commands, onParent } = runner([reply("done")], { catalogue, harnesses: signedOut("claude") });
    expect(await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5" }, new AbortController().signal)).toEqual({ text: "done" });
    expect(commands[1]).toMatchObject({ type: "thread.send", provider: "codex" });
    expect(onParent[0]).toMatchObject({ routing: expect.stringContaining("other subscription") });
  });
  it("asks the person before OpenRouter, and runs there only when they allow it", async () => {
    const { run, commands, onParent, choices } = runner([reply("done")], { catalogue, harnesses: signedOut("claude", "codex") });
    const spawned = run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5" }, new AbortController().signal);
    const asked = await card(onParent);
    expect(asked).toMatchObject({ kind: "subagent_openrouter", options: [expect.objectContaining({ id: "allow", model: "anthropic/claude-opus-5.5" })] });
    expect(commands).toEqual([]);
    expect(choices.answer(asked.requestId, { optionId: "allow" })).toBe(true);
    expect(await spawned).toEqual({ text: "done" });
    expect(commands[1]).toMatchObject({ type: "thread.send", provider: "omp", model: "anthropic/claude-opus-5.5" });
  });
  it("starts nothing on OpenRouter when the person declines", async () => {
    const { run, commands, onParent, choices } = runner([], { catalogue, harnesses: signedOut("claude", "codex") });
    const spawned = run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5" }, new AbortController().signal);
    choices.answer((await card(onParent)).requestId, { optionId: null });
    expect(await spawned).toMatchObject({ error: expect.stringContaining("did not allow") });
    expect(commands).toEqual([]);
  });
  it("uses OpenRouter without asking when the request names it", async () => {
    const { run, commands, onParent } = runner([reply("done")], { catalogue });
    await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5 via openrouter" }, new AbortController().signal);
    expect(commands[1]).toMatchObject({ type: "thread.send", provider: "omp", model: "anthropic/claude-opus-5.5" });
    expect(onParent.some((e) => e.type === "agent.choice_requested")).toBe(false);
  });
  it("carries an established child on to Codex by itself after a Claude Code limit, with the brief", async () => {
    const { run, commands, onParent } = runner([limited, reply("continued")], { catalogue }, [[{ provider: "claude" }]]);
    expect(await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5" }, new AbortController().signal)).toEqual({ text: "continued" });
    expect(commands.at(-1)).toMatchObject({ type: "thread.switch_harness", targetProvider: "codex", reason: "limit", message: expect.stringContaining("handoff brief") });
    expect(onParent).toEqual(expect.arrayContaining([expect.objectContaining({ type: "agent.subagent_routed", provider: "codex" })]));
    expect(onParent.some((e) => e.type === "agent.choice_requested")).toBe(false);
  });
  const SECOND = { id: "88888888-8888-4888-8888-888888888888", label: "Second" };
  it("moves to the person's other account first, on the same harness and model", async () => {
    const { run, commands, onParent } = runner([limited, reply("continued")], { catalogue, freeAccount: async () => SECOND });
    expect(await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5" }, new AbortController().signal)).toEqual({ text: "continued" });
    const sent = commands.find((c) => c.type === "thread.send");
    expect(commands.at(-1)).toMatchObject({ type: "thread.switch_harness", targetProvider: "claude", targetProfileId: SECOND.id, model: (sent as { model: string }).model, reason: "limit", auto: true });
    expect(onParent).toContainEqual(expect.objectContaining({ type: "agent.subagent_routed", provider: "claude", routing: expect.stringContaining("account Second") }));
    expect(onParent.some((e) => e.type === "agent.choice_requested")).toBe(false);
  });
  it("goes on to Codex when the other account is spent too, or cannot be moved to", async () => {
    const failed: DomainEvent[] = [{ type: "thread.harness_switch_failed", threadId: CHILD, error: "no login" }];
    for (const second of [limited, failed]) {
      const { run, commands } = runner([limited, second, reply("continued")], { catalogue, freeAccount: async () => SECOND }, [[{ provider: "claude" }]]);
      expect(await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5" }, new AbortController().signal)).toEqual({ text: "continued" });
      expect(commands.filter((c) => c.type === "thread.switch_harness").map((c) => (c as { targetProvider: string }).targetProvider)).toEqual(["claude", "codex"]);
    }
  });
  it("starts a new one on the free account when the parent's is spent", async () => {
    const { run, commands } = runner([reply("done")], { harnesses: async () => harnesses.map((h) => (h.provider === "claude" ? { ...h, profileId: SECOND.id } : h)) });
    await run.spawn(PARENT, USER, { description: "Dev", task: "Build it" }, new AbortController().signal);
    expect(commands[0]).toMatchObject({ type: "thread.create", profileId: SECOND.id });
  });
  it("lets a background one wait for the reset, then carry on in its own session", async () => {
    const at = new Date(Date.now() + 30).toISOString();
    const { run, commands, onParent, choices } = runner([limited, reply("after the reset")], { harnesses: signedOut("codex"), limitReset: async () => at });
    await run.spawn(PARENT, USER, { description: "Dev", task: "Build it", background: true }, new AbortController().signal);
    const asked = await card(onParent);
    expect(asked.options.map((o) => o.id)).toEqual(["wait", "codex", "custom"]);
    expect(asked.resetsAt).toBe(at);
    expect(run.running(PARENT)).toEqual(new Set([CHILD]));
    choices.answer(asked.requestId, { optionId: "wait", at });
    const deadline = Date.now() + 2_000;
    while (!onParent.some((e) => e.type === "agent.subagent_finished") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(commands.at(-1)).toMatchObject({ type: "thread.send", threadId: CHILD, provider: "claude", text: expect.stringContaining("has reset") });
    expect(onParent.at(-1)).toMatchObject({ type: "agent.subagent_finished", status: "completed", result: "after the reset" });
  });
  it("carries a Codex child on to Claude Code after a Codex limit", async () => {
    const { run, commands } = runner([limited, reply("continued")], {}, [[{ provider: "codex" }]]);
    expect(await run.spawn(PARENT, USER, { description: "Research", task: "Compare queue libraries", model: "gpt6 sol" }, new AbortController().signal)).toEqual({ text: "continued" });
    expect(commands.at(-1)).toMatchObject({ type: "thread.switch_harness", targetProvider: "claude" });
  });
  it("retries on the other subscription when the CLI rejected the model before creating a session", async () => {
    const rejected: DomainEvent[] = [{ type: "agent.turn_failed", threadId: CHILD, turnId: TURN, error: "model is not available" }];
    const { run, commands } = runner([rejected, reply("done")], { catalogue }, [[{ provider: null }]]);
    await run.spawn(PARENT, USER, { description: "Review", task: "Inspect", model: "opus 5.5" }, new AbortController().signal);
    expect(commands.at(-1)).toMatchObject({ type: "thread.send", provider: "codex" });
  });
  it("falls back to OpenRouter by itself when the request names it and both subscriptions are spent", async () => {
    const { run, commands } = runner([limited, limited, reply("done")], { catalogue }, [[{ provider: "claude" }], [{ provider: "codex" }]]);
    await run.spawn(PARENT, USER, { description: "Review on OpenRouter if needed", task: "Inspect", model: "opus 5.5" }, new AbortController().signal);
    expect(commands.filter((c) => c.type === "thread.switch_harness").map((c) => (c as { targetProvider: string }).targetProvider)).toEqual(["codex", "omp"]);
  });
  it("routes new subagents away from a harness that just hit its limit", async () => {
    const { run, commands } = runner([limited, reply("one"), reply("two")], {}, [[{ provider: "claude" }], PARENT_ROW, [{ model: "claude-sonnet-5-5" }]]);
    await run.spawn(PARENT, USER, { description: "Dev", task: "Build it" }, new AbortController().signal);
    await run.spawn(PARENT, USER, { description: "Dev 2", task: "Build the other part" }, new AbortController().signal);
    expect(commands.filter((c) => c.type === "thread.send").at(-1)).toMatchObject({ provider: "codex" });
  });
});

describe("task-sized models", () => {
  it("runs a search on a cheaper model than the session's", async () => {
    const { run, commands } = runner([reply("found")], {}, []);
    await run.spawn(PARENT, USER, { description: "Find callers", task: "List every caller of fetchUser" }, new AbortController().signal);
    // The parent runs claude-sonnet-5-5, already a cheap one: kept.
    expect(commands[1]).toMatchObject({ provider: "claude", model: "claude-sonnet-5-5" });
  });
  it("runs debugging on the frontier model", async () => {
    const { run, commands } = runner([reply("fixed")]);
    await run.spawn(PARENT, USER, { description: "Debug the retry", task: "Find the root cause of the flaky retry test" }, new AbortController().signal);
    expect(commands[1]).toMatchObject({ provider: "claude", model: "opus" });
  });
});

describe("duplicate subagents", () => {
  it("joins a running subagent doing the same work instead of starting another", async () => {
    const { run, commands } = runner([reply("Plan written.")]);
    const task = "Write plan 2 covering delivery tracking, analytics dashboards and the reporting API.";
    const first = run.spawn(PARENT, USER, { description: "Plan 2 · delivery & analytics", task }, new AbortController().signal);
    const second = run.spawn(PARENT, USER, { description: "Plan 2 · clone", task: `${task} Carry on where the other left off.` }, new AbortController().signal);
    expect(await first).toEqual({ text: "Plan written." });
    expect(await second).toMatchObject({ text: expect.stringContaining("Plan written.") });
    expect(commands.filter((c) => c.type === "thread.create")).toHaveLength(1);
  });
  it("gives a background duplicate the running one's handle", async () => {
    const { run, commands } = runner([[]]);
    const one = await run.spawn(PARENT, USER, { description: "Review", task: "Inspect the module", background: true }, new AbortController().signal);
    const two = await run.spawn(PARENT, USER, { description: "Review", task: "Inspect the module", background: true }, new AbortController().signal);
    expect(JSON.parse((two as { text: string }).text)).toMatchObject({ sessionId: JSON.parse((one as { text: string }).text).sessionId, duplicate: true });
    expect(commands.filter((c) => c.type === "thread.create")).toHaveLength(1);
    run.cancel(PARENT);
  });
});

describe("startManaged", () => {
  const request = { parentThreadId: PARENT, subject: USER, turnId: TURN, deliberationId: "d", description: "Reviewer", model: "gpt6 sol", author: { provider: "claude" as const, model: null } };

  it("runs turn after turn in one read-only session that is allowed nothing", async () => {
    const { run, onParent, commands, allowed } = runner([reply("One."), reply("Two.")]);
    const agent = await run.startManaged({ ...request, signal: new AbortController().signal });
    if ("error" in agent) throw new Error(agent.error);
    expect(commands[0]).toMatchObject({ type: "thread.create", readOnly: true, parentThreadId: PARENT });
    expect(onParent[0]).toMatchObject({ type: "agent.subagent_started", deliberationId: "d", background: false });
    expect(await agent.turn("First")).toMatchObject({ kind: "done", text: "One.", costUsd: 0.01 });
    expect(await agent.turn("Second")).toMatchObject({ kind: "done", text: "Two.", costUsd: 0.01 });
    const sends = commands.filter((command) => command.type === "thread.send");
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({ threadId: CHILD, text: "Second" });
    await agent.end();
    await agent.end();
    expect(onParent.filter((event) => event.type === "agent.subagent_finished")).toMatchObject([{ status: "completed", costUsd: 0.02 }]);
    expect(allowed).toEqual([]);
  });

  it("says why a model cannot run", async () => {
    const { run } = runner([]);
    expect(await run.startManaged({ ...request, model: "nonesuch-9", signal: new AbortController().signal })).toMatchObject({ error: expect.any(String) });
  });
});

describe("SubagentRunner across pauses and restarts (plan15 L3a, L3c)", () => {
  const paused: DomainEvent[] = [
    { type: "agent.text_delta", threadId: CHILD, turnId: TURN, text: "Half way" },
    { type: "agent.turn_completed", threadId: CHILD, turnId: TURN, stopReason: "paused", usage, costUsd: 0.01 },
  ];

  it("waits through a governor stop for the continue, rather than taking the paused turn as its answer", async () => {
    const { run, onParent, emit } = runner([paused]);
    let outcome: unknown = null;
    const done = run.spawn(PARENT, USER, { description: "Dev", task: "Build it" }, new AbortController().signal).then((o) => (outcome = o));
    await new Promise((r) => setTimeout(r, 30));
    expect(outcome).toBeNull();
    expect(onParent.some((e) => e.type === "agent.subagent_finished")).toBe(false);
    // The continue `scheduleContinue(…, "cpu")` sends, on the same session.
    emit(reply("Built it after the pause."));
    expect(await done).toEqual({ text: "Built it after the pause." });
    expect(onParent.at(-1)).toMatchObject({ type: "agent.subagent_finished", status: "completed" });
  });

  it("follows a run a restart cut off to its end, closes its card and tells its parent", async () => {
    const notes: string[] = [];
    const managed: string[] = [];
    const { run, onParent, emit, allowed } = runner([], {
      notify: async (_parent, _child, text) => { notes.push(text); },
      manage: (id) => managed.push(id),
      release: (id) => managed.push(`released:${id}`),
    });
    run.adopt({ id: "sub-1", parentThreadId: PARENT, childThreadId: CHILD, projectId: PROJECT, turnId: TURN, description: "Write the parser", subject: USER });
    // Named as still running in a switch's brief, and its inbox held while it works.
    expect(run.running(PARENT)).toEqual(new Set([CHILD]));
    expect(run.runs(CHILD)).toEqual({ adopted: true });
    expect(allowed).toEqual([CHILD]);
    expect(managed).toEqual([CHILD]);
    // Paused once more on the way, then done.
    emit(paused);
    await new Promise((r) => setTimeout(r, 20));
    expect(onParent).toEqual([]);
    emit(reply("Parser written."));
    const deadline = Date.now() + 2_000;
    while (notes.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(onParent).toEqual([expect.objectContaining({ type: "agent.subagent_finished", threadId: PARENT, turnId: TURN, subagentId: "sub-1", status: "completed", result: "Parser written.", toolCalls: 1 })]);
    expect(notes[0]).toContain("(Write the parser) completed after a server restart continued it:\nParser written.");
    expect(run.running(PARENT)).toEqual(new Set());
    expect(managed).toEqual([CHILD, `released:${CHILD}`]);
  });

  it("ends an adopted run that cannot go on as failed, and one its parent stops as stopped", async () => {
    const { run, onParent, commands } = runner([]);
    run.adopt({ id: "sub-1", parentThreadId: PARENT, childThreadId: CHILD, projectId: PROJECT, turnId: TURN, description: "x", subject: USER });
    expect(run.fail(CHILD, "no reset known")).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(onParent).toEqual([expect.objectContaining({ type: "agent.subagent_finished", status: "failed", result: "no reset known" })]);
    expect(run.fail(CHILD, "again")).toBe(false);

    run.adopt({ id: "sub-2", parentThreadId: PARENT, childThreadId: CHILD, projectId: PROJECT, turnId: TURN, description: "x", subject: USER });
    run.cancel(PARENT);
    await new Promise((r) => setTimeout(r, 10));
    expect(commands).toContainEqual({ type: "thread.cancel", threadId: CHILD });
    expect(onParent.at(-1)).toMatchObject({ subagentId: "sub-2", status: "aborted" });
  });

  it("leaves an adopted run open when the server shuts down, for the next boot to continue", async () => {
    const { run, onParent, commands } = runner([]);
    run.adopt({ id: "sub-1", parentThreadId: PARENT, childThreadId: CHILD, projectId: PROJECT, turnId: TURN, description: "x", subject: USER });
    run.shutdown();
    await new Promise((r) => setTimeout(r, 10));
    expect(onParent).toEqual([]);
    expect(commands).toEqual([]);
  });
});

describe("a subagent on a named server", () => {
  const servers = (over: Partial<NonNullable<SubagentDeps["servers"]>> = {}) => ({
    find: async () => ({ nodeId: "node-2", name: "worker-2" }),
    bringBack: async () => "Its changes are on the branch ucch/child.",
    ...over,
  });

  it("is made there, waits for its folder, and tells the parent about its branch", async () => {
    // The third read is the folder's state: still being made.
    const { run, commands, onParent, emit } = runner([reply("Done.")], { servers: servers() }, [[{ state: "creating", error: null }]]);
    const spawned = run.spawn(PARENT, USER, { description: "Build", task: "Run the build", server: "worker-2" }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 30));
    expect(commands.map((c) => c.type)).toEqual(["thread.create"]);
    expect(commands[0]).toMatchObject({ serverNodeId: "node-2" });
    emit([{ type: "thread.worktree_ready", threadId: CHILD }]);
    expect(await spawned).toEqual({ text: "Done.\n\nIts changes are on the branch ucch/child." });
    expect(onParent[0]).toMatchObject({ type: "agent.subagent_started", routing: expect.stringContaining(" on worker-2") });
  });

  it("starts nothing, anywhere, when the server cannot take it", async () => {
    const { run, commands } = runner([], { servers: servers({ find: async () => ({ error: "worker-2 cannot take it: offline" }) }) });
    expect(await run.spawn(PARENT, USER, { description: "Build", task: "Run the build", server: "worker-2" }, new AbortController().signal)).toEqual({ error: "worker-2 cannot take it: offline" });
    expect(commands).toEqual([]);
  });

  it("chosen by UCCH: says why and what its folder goes without, and gives its place back", async () => {
    const kept = { threadId: null as string | null, release: vi.fn() };
    const auto = servers({
      find: async () => ({ nodeId: "node-2", name: "worker-2", reason: "3.8 idle cores", kept }),
      leftOut: async () => "Files git ignores were not copied: .env.",
      bringBack: async () => "",
    });
    const { run, commands, onParent } = runner([reply("Done.")], { servers: auto }, [[{ state: "ready", error: null }]]);
    const outcome = await run.spawn(PARENT, USER, { description: "Build", task: "Run the build", server: "auto" }, new AbortController().signal);
    expect(outcome).toEqual({ text: "Done.\n\nIt ran on worker-2, chosen by UCCH: 3.8 idle cores." });
    expect(onParent[0]).toMatchObject({ routing: expect.stringContaining("on worker-2 (chosen: 3.8 idle cores)") });
    expect(commands.find((c) => c.type === "thread.send")).toMatchObject({ text: expect.stringContaining("Files git ignores were not copied: .env.") });
    expect(kept.threadId).toBe(CHILD);
    expect(kept.release).toHaveBeenCalled();
  });

  it("gives its place back when its session could not be made", async () => {
    const release = vi.fn();
    const { run } = runner([], { servers: servers({ find: async () => ({ nodeId: "node-2", name: "worker-2", kept: { threadId: null, release } }) }), harnesses: async () => { throw new Error("no database"); } });
    await expect(run.spawn(PARENT, USER, { description: "Build", task: "Run the build", server: "auto" }, new AbortController().signal)).rejects.toThrow("no database");
    expect(release).toHaveBeenCalled();
  });

  it("says so when its folder could not be made, and never sends the task", async () => {
    const { run, commands } = runner([], { servers: servers({ bringBack: async () => "" }) }, [[{ state: "error", error: "disk full" }]]);
    const outcome = await run.spawn(PARENT, USER, { description: "Build", task: "Run the build", server: "worker-2" }, new AbortController().signal);
    expect(outcome).toEqual({ error: "could not start on worker-2: disk full" });
    expect(commands.map((c) => c.type)).not.toContain("thread.send");
  });

  it("waits for the answer of one whose provider failed for a moment", async () => {
    const { run } = runner([[
      { type: "agent.text_delta", threadId: CHILD, turnId: TURN, text: "Half an ans" },
      { type: "agent.turn_failed", threadId: CHILD, turnId: TURN, error: "529", willRetry: true },
      { type: "agent.text_delta", threadId: CHILD, turnId: TURN, text: "Found it." },
      { type: "agent.turn_completed", threadId: CHILD, turnId: TURN, stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, costUsd: 0 },
    ]], { servers: servers() }, [[{ state: "ready", error: null }]]);
    const outcome = await run.spawn(PARENT, USER, { description: "Look", task: "Find it", server: "worker-2" }, new AbortController().signal);
    expect(JSON.stringify(outcome)).toContain("Found it.");
    expect(JSON.stringify(outcome)).not.toContain("Half an ans");
  });

  it("brings back what a failed one changed too", async () => {
    const { run } = runner([[{ type: "agent.turn_failed", threadId: CHILD, turnId: TURN, error: "it broke" }]], { servers: servers() }, [[{ state: "ready", error: null }]]);
    expect(await run.spawn(PARENT, USER, { description: "Build", task: "Run the build", server: "worker-2" }, new AbortController().signal)).toEqual({ error: "it broke\n\nIts changes are on the branch ucch/child." });
  });
});

describe("a subagent on another machine", () => {
  const SESSION = { id: "d1", threadId: CHILD, hash: "child1234567", subagentId: "s1" };
  function machines(over: Partial<SubagentMachines> = {}): SubagentMachines & { started: DelegateRequestInput[]; stopped: string[] } {
    const started: DelegateRequestInput[] = [];
    const stopped: string[] = [];
    return {
      started,
      stopped,
      find: async (_parent, _subject, name) => (name === "worker-1" ? { nodeId: null, name: "the cloud server", server: name } : name === "gone" ? { error: "not signed in" } : null),
      folder: async () => ({ projectId: PROJECT, tree: "/w", secrets: [] }),
      accessOf: async () => "strict",
      start: async (input) => { started.push(input); return SESSION; },
      wait: async () => ({ kind: "done", text: "All pass." }),
      over: async () => {},
      cancel: async (id) => void stopped.push(id),
      cancelFor: async (id) => void stopped.push(id),
      running: () => ["mirror"],
      ...over,
    };
  }
  const ask = { description: "Test", task: "Run the tests", server: "worker-1" };

  it("sends the parent's folder and mode there, starts nothing here, and answers with its result", async () => {
    const there = machines();
    const { run, commands } = runner([], { machines: there });
    expect(await run.spawn(PARENT, USER, ask, new AbortController().signal)).toEqual({ text: "All pass." });
    expect(there.started).toMatchObject([{ server: "worker-1", access: "strict", parentTree: "/w", turnId: TURN, parentToolUseId: "toolu_1", background: false }]);
    expect(commands).toEqual([]);
    expect(await run.spawn(PARENT, USER, { ...ask, server: "gone" }, new AbortController().signal)).toEqual({ error: "not signed in" });
  });

  it("gives a background one's handle at once, and joins a second call for the same work", async () => {
    let end!: () => void;
    const wait = vi.fn();
    const there = machines({ over: () => new Promise<void>((resolve) => { end = resolve; }), wait });
    const { run } = runner([], { machines: there });
    const first = await run.spawn(PARENT, USER, { ...ask, background: true }, new AbortController().signal);
    expect(JSON.parse((first as { text: string }).text)).toMatchObject({ sessionId: CHILD, status: "running" });
    const second = await run.spawn(PARENT, USER, { ...ask, background: true }, new AbortController().signal);
    expect(JSON.parse((second as { text: string }).text)).toMatchObject({ duplicate: true });
    expect(there.started).toHaveLength(1);
    // Waiting would take the message that wakes the parent.
    expect(wait).not.toHaveBeenCalled();
    expect(run.running(PARENT)).toEqual(new Set(["mirror"]));
    end();
  });

  it("stops it with its call, but not because this server goes down", async () => {
    for (const closing of [false, true]) {
      const there = machines({ wait: () => new Promise(() => {}) });
      const { run } = runner([], { machines: there });
      const abort = new AbortController();
      const outcome = run.spawn(PARENT, USER, ask, abort.signal);
      await vi.waitFor(() => expect(there.started).toHaveLength(1));
      if (closing) run.shutdown();
      abort.abort();
      expect(await outcome).toEqual({ error: "the subagent was stopped" });
      expect(there.stopped).toEqual(closing ? [] : ["d1"]);
    }
  });

  it("sends files that look like secrets only when a person says so", async () => {
    for (const allow of [false, true]) {
      const there = machines({ folder: async () => ({ projectId: PROJECT, tree: "/w", secrets: [".env.local"] }) });
      const { run, onParent, choices } = runner([], { machines: there });
      const outcome = run.spawn(PARENT, USER, ask, new AbortController().signal);
      const card = await vi.waitFor(() => { const event = onParent.find((e) => e.type === "agent.choice_requested"); if (event?.type !== "agent.choice_requested") throw new Error("not yet"); return event; });
      expect(card).toMatchObject({ kind: "delegation_secrets" });
      expect(card.detail).toContain(".env.local");
      choices.answer(card.requestId, { optionId: allow ? "allow" : null });
      if (allow) expect(await outcome).toEqual({ text: "All pass." });
      else expect(JSON.stringify(await outcome)).toContain("nothing was sent");
      expect(there.started).toHaveLength(allow ? 1 : 0);
      if (allow) expect(there.started[0]!.secrets).toEqual([".env.local"]);
    }
  });
});
