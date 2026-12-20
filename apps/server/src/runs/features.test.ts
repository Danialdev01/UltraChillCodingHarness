import { describe, expect, it } from "vitest";
import { toolsFor } from "@ucch/agent";
import { RUN_TOOL_NAMES, type RunFeature } from "@ucch/protocol";
import { featuresFromChecklist, featuresFromTasks, missingCapabilities, nextFeature, renderFeatures, splitProposal } from "./features.js";
import { budgetLeft, sessionStartMessage } from "./session-start.js";

const feature = (id: string, patch: Partial<RunFeature> = {}): RunFeature => ({
  id,
  title: `Feature ${id}`,
  category: "platform",
  priority: 2,
  steps: [],
  acceptance: { commands: [], browser: false },
  requires: [],
  status: "open",
  attempts: 0,
  evidence: null,
  notes: [],
  claimCheckpoint: null,
  position: Number(id.slice(2)),
  ...patch,
});

describe("the next feature", () => {
  it("is claimed work first, then what failed, then the highest priority open one", () => {
    const list = [feature("f-1", { priority: 1 }), feature("f-2", { status: "failing", priority: 5 }), feature("f-3", { status: "passing" })];
    expect(nextFeature(list)?.id).toBe("f-2");
    expect(nextFeature([...list, feature("f-4", { status: "in_progress", priority: 9 })])?.id).toBe("f-4");
    expect(nextFeature([feature("f-5", { priority: 3 }), feature("f-6", { priority: 1 })])?.id).toBe("f-6");
    expect(nextFeature([feature("f-7", { status: "needs_person" }), feature("f-8", { status: "submitted" })])).toBeNull();
  });
});

describe("a proposal", () => {
  it("asks the person for the whole first list", () => {
    const split = splitProposal([{ op: "add", title: "A" }, { op: "add", title: "B", id: "custom" }], [], { everythingNeedsApproval: true });
    expect("error" in split ? split : split.approval.map((change) => (change.op === "add" ? change.feature.id : ""))).toEqual(["f-001", "custom"]);
  });

  it("applies adds and plain edits at once, and keeps steps, acceptance and removals for the person", () => {
    const existing = [feature("f-001")];
    const split = splitProposal(
      [
        { op: "add", title: "New" },
        { op: "edit", id: "f-001", title: "Renamed", steps: ["new step"], acceptance_commands: ["pnpm test"] },
        { op: "remove", id: "f-001", reason: "dup" },
      ],
      existing,
      { everythingNeedsApproval: false },
    );
    if ("error" in split) throw new Error(split.error);
    expect(split.direct).toEqual([
      expect.objectContaining({ op: "add", feature: expect.objectContaining({ id: "f-002", title: "New" }) }),
      { op: "edit", featureId: "f-001", patch: { title: "Renamed" } },
    ]);
    expect(split.approval).toEqual([
      { op: "edit", featureId: "f-001", patch: { steps: ["new step"], acceptance: { commands: ["pnpm test"], browser: false } } },
      { op: "remove", featureId: "f-001", reason: "dup" },
    ]);
  });

  it("carries no status: a proposal cannot pass a feature", () => {
    const split = splitProposal([{ op: "add", title: "A", status: "passing" } as never], [], { everythingNeedsApproval: false });
    if ("error" in split) throw new Error(split.error);
    expect(JSON.stringify(split)).not.toContain("passing");
  });

  it("refuses an edit of a feature that is not there", () => {
    expect(splitProposal([{ op: "edit", id: "nope", title: "x" }], [], { everythingNeedsApproval: false })).toEqual({ error: 'change 1: there is no feature "nope"' });
  });
});

describe("imports", () => {
  it("takes a plan's open checklist items, in order, with their section", () => {
    const changes = featuresFromChecklist("# Plan 14\n## Phase 3\n- [x] done\n- [ ] Pair a device\n  - [ ] Sign the installer\n- [~] skipped\n");
    expect(changes.map((change) => (change.op === "add" ? [change.feature.id, change.feature.title, change.feature.steps] : null))).toEqual([
      ["f-001", "Pair a device", ['From the section "Phase 3".']],
      ["f-002", "Sign the installer", ['From the section "Phase 3".']],
    ]);
  });

  it("takes Tasks board cards with their description as steps", () => {
    const [change] = featuresFromTasks([{ title: "Card", description: "first\n\nsecond", priority: 1 }]);
    expect(change).toMatchObject({ op: "add", feature: { title: "Card", priority: 1, steps: ["first", "second"] } });
  });
});

describe("capabilities", () => {
  it("counts windows, gpu and signing as missing until a node reports them; the main server stands in for the rest", () => {
    expect(missingCapabilities(feature("f-1", { requires: ["Windows", "docker"] }), new Set())).toEqual(["Windows"]);
    expect(missingCapabilities(feature("f-1", { requires: ["windows", "gpu"] }), new Set(["windows"]))).toEqual(["gpu"]);
  });
});

describe("features.json", () => {
  it("is rendered in a stable order and says who writes it", () => {
    const text = renderFeatures("r", "goal", [feature("f-2"), feature("f-1")]);
    expect(text).toContain("Do not edit: use the run_feature_* tools");
    expect((JSON.parse(text) as { features: { id: string }[] }).features.map((f) => f.id)).toEqual(["f-1", "f-2"]);
    expect(renderFeatures("r", "goal", [feature("f-1"), feature("f-2")])).toBe(text);
  });
});

describe("the session start", () => {
  const base = {
    runId: "r",
    goal: "Make it fast",
    index: 3,
    budget: { maxHours: 4, maxUsd: null, maxSessions: 40 },
    spent: { seconds: 3600, costUsd: 1, sessions: 2 },
    planning: false,
    featuresFile: ".agent/runs/r/features.json",
    progressFile: ".agent/progress/abc.md",
    gitLog: "abc123 first",
    smoke: { command: "pnpm smoke", cwd: "." },
    feature: feature("f-001", { steps: ["Open it"], acceptance: { commands: ["pnpm test"], browser: true } }),
    counts: { open: 2, in_progress: 0, submitted: 0, passing: 1, failing: 0, needs_person: 0 },
  };

  it("names the goal, the budget left, where the state is, the smoke test first, and one feature only", () => {
    const text = sessionStartMessage(base);
    expect(text).toContain("Make it fast");
    expect(text).toContain("Budget left: 3 h 0 min, 38 sessions.");
    expect(text).toContain(".agent/runs/r/features.json");
    expect(text).toContain(".agent/progress/abc.md");
    expect(text).toContain("abc123 first");
    expect(text).toContain("run `pnpm smoke` before anything else");
    expect(text).toContain('This session: f-001 "Feature f-001" only');
    expect(text).toContain("pnpm test");
    expect(text).toContain("in a browser");
  });

  it("plans in the first session instead", () => {
    const text = sessionStartMessage({ ...base, planning: true, feature: null, smoke: null });
    expect(text).toContain("This is the planning session");
    expect(text).toContain("run_features_propose");
    expect(text).not.toContain("Smoke test");
  });

  it("counts a money cap when there is one", () => {
    expect(budgetLeft({ maxHours: 1, maxUsd: 10, maxSessions: 5 }, { seconds: 0, costUsd: 2.5, sessions: 1 })).toBe("1 h 0 min, 4 sessions, $7.50");
  });
});

describe("the runs tool group", () => {
  const coordination = async () => ({ content: "", isError: false });

  it("is offered on a run's turns alone, and no tool in it takes a status", () => {
    expect(toolsFor("standard", { coordination }).map((tool) => tool.name)).not.toContain("run_status");
    const names = toolsFor("standard", { coordination, runs: true }).map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith("run_"))).toEqual([...RUN_TOOL_NAMES]);
    for (const tool of toolsFor("standard", { coordination, runs: true }).filter((t) => t.name.startsWith("run_"))) {
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/"status"|passing/);
    }
    expect(toolsFor("readonly", { coordination, runs: true }).map((tool) => tool.name).filter((name) => name.startsWith("run_"))).toEqual(["run_status"]);
  });

  it("starts deferred to run_status until the thread has used it", () => {
    const names = toolsFor("standard", { coordination, runs: true, deferred: ["runs"] }).map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith("run_"))).toEqual(["run_status"]);
  });
});
