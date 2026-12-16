import { describe, expect, it } from "vitest";
import type { RoutingHarness } from "./model-routing.js";
import { routeSubagent, sameSubagentWork, subagentEffort, subagentModel, wantsOpenRouter, type SubagentRouteInput } from "./subagent-routing.js";

const both: RoutingHarness[] = [
  { provider: "claude", usable: true },
  { provider: "codex", usable: true, models: [{ id: "gpt-6" }, { id: "gpt-6-sol" }] },
  { provider: "omp", usable: true },
];

function input(over: Partial<SubagentRouteInput> = {}): SubagentRouteInput {
  return {
    harnesses: both,
    catalogue: [{ id: "anthropic/claude-opus-5.5" }, { id: "moonshotai/kimi-k2" }],
    parent: { provider: "claude", model: "claude-opus-5-5" },
    customProvider: "omp",
    description: "Dev",
    task: "Build the settings page",
    ...over,
  };
}

const limited = (provider: string) => both.map((h) => (h.provider === provider ? { ...h, usedPercent: 100 } : h));

describe("subagentEffort", () => {
  it("reserves light routing for lookups and summaries", () => {
    expect(subagentEffort("Find usages", "Find every caller of fetchUser")).toBe("light");
    expect(subagentEffort("Follow the plan", "Apply the steps below")).toBe("standard");
    expect(subagentEffort("Search", "Find usages and edit each file")).toBe("standard");
    expect(subagentEffort("Read", "Summarize the README")).toBe("light");
    expect(subagentEffort("Find usages", "Review the implementation")).toBe("standard");
    expect(subagentEffort("Research", "Compare queue libraries")).toBe("deep");
    expect(subagentEffort("Find the bug", "Locate why retry fails")).toBe("deep");
    expect(subagentEffort("Dev", "Build the settings page")).toBe("standard");
  });
});

describe("subagentModel", () => {
  it("uses a cheaper model for light work, never a dearer one", () => {
    expect(subagentModel("claude", "light", "claude-opus-5-5")).toBe("sonnet");
    expect(subagentModel("claude", "light", "claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(subagentModel("codex", "light", "gpt-6", [{ id: "gpt-6" }, { id: "gpt-6-sol" }])).toBe("gpt-6-sol");
    expect(subagentModel("codex", "light", "gpt-6")).toBeNull();
  });
  it("keeps the session's model for standard work and the frontier for deep", () => {
    expect(subagentModel("claude", "standard", "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(subagentModel("claude", "deep", "claude-sonnet-5-5")).toBe("opus");
    expect(subagentModel("claude", "deep", "claude-opus-5-5")).toBe("claude-opus-5-5");
  });
  it("maps a model across vendors by strength", () => {
    expect(subagentModel("claude", "standard", "gpt-6")).toBe("opus");
    expect(subagentModel("codex", "standard", "claude-opus-5-5")).toBeNull();
    expect(subagentModel("claude", "standard", "gpt-6-mini")).toBe("sonnet");
    // Sonnet and Sol stand in for each other.
    expect(subagentModel("codex", "standard", "claude-sonnet-5-5", [{ id: "gpt-6" }, { id: "gpt-6-sol" }])).toBe("gpt-6-sol");
    expect(subagentModel("claude", "standard", "gpt-6-sol")).toBe("sonnet");
  });
});

describe("routeSubagent", () => {
  it("sizes the parent's harness model to the task", () => {
    expect(routeSubagent(undefined, input({ description: "Search", task: "Find all TODOs" }))).toMatchObject({ provider: "claude", model: "sonnet", effort: "light" });
    expect(routeSubagent(undefined, input())).toMatchObject({ provider: "claude", model: "claude-opus-5-5", effort: "standard" });
  });
  it("moves to the other subscription when the parent's is at its limit, both ways", () => {
    expect(routeSubagent(undefined, input({ harnesses: limited("claude") }))).toMatchObject({ provider: "codex", model: null });
    expect(routeSubagent(undefined, input({ harnesses: limited("codex"), parent: { provider: "codex", model: "gpt-6" } }))).toMatchObject({ provider: "claude", model: "opus" });
  });
  it("keeps a named Claude model on Claude Code while the session runs there, whatever its plan reading", () => {
    // The session asking is on Claude Code: Sonnet is there, a lagging 100% reading notwithstanding.
    expect(routeSubagent("sonnet 5.5", input({ harnesses: limited("claude") }))).toMatchObject({ ok: true, provider: "claude", model: "claude-sonnet-5-5" });
    const over = both.map((h) => (h.provider === "claude" ? { ...h, usedPercent: 95 } : h));
    expect(routeSubagent("sonnet 5.5", input({ harnesses: over, parent: { provider: "codex", model: "gpt-6" } }))).toMatchObject({ provider: "claude", model: "claude-sonnet-5-5" });
  });
  it("carries a named model on the other subscription before OpenRouter", () => {
    const routed = routeSubagent("opus 5.5", input({ harnesses: limited("claude"), parent: { provider: "codex", model: "gpt-6" } }));
    expect(routed).toMatchObject({ ok: true, provider: "codex" });
    expect(routed.ok && routed.label).toContain("other subscription");
  });
  it("uses OpenRouter when asked for, for a model only it has, or as the only way", () => {
    expect(routeSubagent("opus 5.5 via openrouter", input())).toMatchObject({ provider: "omp", model: "anthropic/claude-opus-5.5" });
    expect(routeSubagent("kimi k2", input())).toMatchObject({ provider: "omp", model: "moonshotai/kimi-k2" });
    const spent = both.map((h) => (h.provider === "omp" ? h : { ...h, usedPercent: 100 }));
    expect(routeSubagent("opus 5.5", input({ harnesses: spent, parent: { provider: "omp", model: null } }))).toMatchObject({ provider: "omp", via: "openrouter" });
    // The session's own harness still runs its turns: it is tried before a key is billed.
    expect(routeSubagent(undefined, input({ harnesses: spent }))).toMatchObject({ provider: "claude" });
    const signedOut = both.map((h) => (h.provider === "omp" ? h : { ...h, usable: false }));
    expect(routeSubagent(undefined, input({ harnesses: signedOut }))).toMatchObject({ provider: "omp", model: "anthropic/claude-opus-5.5" });
  });
  it("prefers a subscription over an OpenRouter parent's model when none is named", () => {
    expect(routeSubagent(undefined, input({ parent: { provider: "omp", model: "moonshotai/kimi-k2" } }))).toMatchObject({ provider: "claude" });
  });
});

describe("wantsOpenRouter", () => {
  it("reads the name in any of the texts", () => {
    expect(wantsOpenRouter(undefined, "use AnonRouter for this")).toBe(true);
    expect(wantsOpenRouter("open-router kimi")).toBe(true);
    expect(wantsOpenRouter("opus", "route the request")).toBe(false);
  });
});

describe("sameSubagentWork", () => {
  const plan = { description: "Plan 2 · delivery & analytics", task: "Write plan 2 covering delivery tracking, analytics dashboards and the reporting API for the bakery app." };
  it("treats a clone or retry of the same work as a duplicate", () => {
    expect(sameSubagentWork(plan, { ...plan })).toBe(true);
    expect(sameSubagentWork(plan, { description: "Plan 2 · clone", task: `${plan.task} Continue where the other left off.` })).toBe(true);
    expect(sameSubagentWork(plan, { description: "Plan 2 · delivery & analytics (retry)", task: "Write plan 2: delivery tracking, analytics dashboards, reporting API." })).toBe(true);
  });
  it("keeps different work, and the same task on two named models, apart", () => {
    expect(sameSubagentWork(plan, { description: "Plan 3 · payments", task: "Write plan 3 covering checkout, refunds and invoices." })).toBe(false);
    expect(sameSubagentWork({ ...plan, model: "opus" }, { ...plan, model: "gpt6 sol" })).toBe(false);
  });
});
