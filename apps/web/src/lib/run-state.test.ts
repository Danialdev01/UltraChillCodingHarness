import { describe, expect, it } from "vitest";
import type { DomainEvent, RunFeature } from "@ucch/protocol";
import type { ClientEvent } from "./client.js";
import { ThreadStore } from "./thread-store.js";
import {
  currentRun,
  deriveRuns,
  describeRunEvent,
  describeRunState,
  featureCounts,
  formatDuration,
  needsPersonFeatures,
  proposalLines,
  spentSeconds,
} from "./run-state.js";

const THREAD = "44444444-4444-4444-4444-444444444444";
const RUN = "66666666-6666-6666-6666-666666666666";
const RUN2 = "77777777-7777-7777-7777-777777777777";
const USER = "88888888-8888-8888-8888-888888888888";
const PROPOSAL = "99999999-9999-9999-9999-999999999999";
const AT = "2026-12-20T10:00:00.000Z";
const base = { threadId: THREAD, runId: RUN, at: AT };

const feature = (id: string, extra: Partial<RunFeature> = {}): RunFeature => ({
  id,
  title: `Feature ${id}`,
  category: "ui",
  priority: 2,
  steps: [],
  acceptance: { commands: [], browser: false },
  requires: [],
  status: "open",
  attempts: 0,
  evidence: null,
  notes: [],
  claimCheckpoint: null,
  position: 0,
  ...extra,
});
const add = (id: string, position = 0) => {
  const { status: _s, attempts: _a, evidence: _e, notes: _n, claimCheckpoint: _c, ...rest } = feature(id, { position });
  return { op: "add" as const, feature: rest };
};

const started: DomainEvent = {
  type: "run.started",
  ...base,
  goal: "Ship the desktop app",
  budget: { maxHours: 4, maxUsd: 20, maxSessions: 40 },
  contextPolicy: "auto",
  evaluate: "end",
  autoApprove: false,
  createdByUserId: USER,
};
const firstList = [add("f-1", 0), add("f-2", 1), add("f-3", 2)];
const proposed: DomainEvent = {
  type: "run.features_proposed",
  ...base,
  proposalId: PROPOSAL,
  source: "planner",
  changes: firstList,
  needsApproval: true,
};
const approved: DomainEvent = { type: "run.features_decided", ...base, proposalId: PROPOSAL, approved: true, changes: firstList };
const rows = (...events: DomainEvent[]) => events.map((event) => ({ event }));

describe("deriveRuns", () => {
  it("starts in planning with a proposal waiting, and runs once it is approved", () => {
    const [planning] = deriveRuns(rows(started, proposed));
    expect(planning).toMatchObject({ goal: "Ship the desktop app", status: "planning", partial: false });
    expect(planning!.pendingProposals).toHaveLength(1);
    expect(planning!.features).toHaveLength(0);

    const [run] = deriveRuns(rows(started, proposed, approved));
    expect(run!.status).toBe("running");
    expect(run!.pendingProposals).toHaveLength(0);
    expect(run!.features.map((f) => f.id)).toEqual(["f-1", "f-2", "f-3"]);
    expect(featureCounts(run!)).toEqual({ passing: 0, total: 3, needsPerson: 0 });
  });

  it("stays in planning when the proposal is declined", () => {
    const [run] = deriveRuns(rows(started, proposed, { ...approved, approved: false } as DomainEvent));
    expect(run!.status).toBe("planning");
    expect(run!.features).toHaveLength(0);
    expect(run!.pendingProposals).toHaveLength(0);
  });

  it("applies edits and removals, and takes a feature whole from feature_changed", () => {
    const [run] = deriveRuns(
      rows(
        started,
        proposed,
        approved,
        { type: "run.features_proposed", ...base, proposalId: RUN2, source: "agent", changes: [{ op: "edit", featureId: "f-2", patch: { title: "Renamed" } }, { op: "remove", featureId: "f-3" }], needsApproval: false },
        { type: "run.feature_changed", ...base, change: "passed", feature: feature("f-1", { status: "passing" }) },
      ),
    );
    expect(run!.features.map((f) => [f.id, f.title, f.status])).toEqual([
      ["f-1", "Feature f-1", "passing"],
      ["f-2", "Renamed", "open"],
    ]);
  });

  it("follows sessions, waits, pauses, budget and the end", () => {
    const events: DomainEvent[] = [
      started,
      proposed,
      approved,
      { type: "run.session_started", ...base, index: 1, turnId: RUN2 },
    ];
    let [run] = deriveRuns(rows(...events));
    expect(run).toMatchObject({ status: "running", sessionIndex: 1, sessionOpen: true });
    expect(describeRunState(run!)).toBe("Running session 1");

    events.push({ type: "run.session_ended", ...base, index: 1, outcome: "completed", featuresPassed: 1, checkpoint: null, stalled: 0, spent: { seconds: 600, costUsd: 1.5, sessions: 1 } });
    events.push({ type: "run.waiting", ...base, reason: "limit", resumeAt: "2026-12-20T12:00:00.000Z" });
    [run] = deriveRuns(rows(...events));
    expect(run).toMatchObject({ status: "waiting", waitReason: "limit", resumeAt: "2026-12-20T12:00:00.000Z", sessionOpen: false });
    expect(run!.spent.costUsd).toBe(1.5);
    expect(describeRunState(run!)).toBe("Waiting for the usage limit to reset");
    expect(describeRunState({ ...run!, waitReason: "budget" })).toBe("Waiting: the budget is spent");

    events.push({ type: "run.paused", ...base });
    [run] = deriveRuns(rows(...events));
    expect(run).toMatchObject({ status: "paused", waitReason: null, resumeAt: null });

    events.push({ type: "run.resumed", ...base }, { type: "run.budget_extended", ...base, budget: { maxHours: 6, maxUsd: 30, maxSessions: 50 } });
    [run] = deriveRuns(rows(...events));
    expect(run!.status).toBe("running");
    expect(run!.budget.maxHours).toBe(6);
    expect(currentRun(deriveRuns(rows(...events)))?.runId).toBe(RUN);

    events.push({ type: "run.finished", ...base, status: "stopped", summary: "Stopped by the person." });
    // A finished run never moves again.
    events.push({ type: "run.waiting", ...base, reason: "cpu" });
    [run] = deriveRuns(rows(...events));
    expect(run).toMatchObject({ status: "stopped", summary: "Stopped by the person.", waitReason: null });
    expect(currentRun(deriveRuns(rows(...events)))).toBeNull();
  });

  it("never opens a session index twice", () => {
    const [run] = deriveRuns(
      rows(
        started,
        { type: "run.session_started", ...base, index: 2, turnId: RUN2 },
        { type: "run.session_ended", ...base, index: 2, outcome: "completed", featuresPassed: 0, checkpoint: null, stalled: 0, spent: { seconds: 60, costUsd: 0, sessions: 1 } },
        { type: "run.session_started", ...base, index: 2, turnId: RUN2 },
      ),
    );
    expect(run).toMatchObject({ sessionIndex: 2, sessionOpen: false });
  });

  it("draws a run whose start fell outside the window as partial", () => {
    const [run] = deriveRuns(rows({ type: "run.feature_changed", ...base, change: "claimed", feature: feature("f-9", { status: "in_progress" }) }));
    expect(run).toMatchObject({ goal: null, partial: true, status: "running" });
    expect(run!.features).toHaveLength(1);
  });

  it("shows the newest live run", () => {
    const second = { ...started, runId: RUN2 } as DomainEvent;
    const runs = deriveRuns(rows(started, { type: "run.finished", ...base, status: "done", summary: "All done" }, second));
    expect(runs).toHaveLength(2);
    expect(currentRun(runs)?.runId).toBe(RUN2);
  });

  it("gives the same answer when older turns are backfilled after the newest", () => {
    const all: DomainEvent[] = [
      started,
      proposed,
      approved,
      { type: "run.session_started", ...base, index: 1, turnId: RUN2 },
      { type: "run.waiting", ...base, reason: "budget" },
    ];
    const clientRows = all.map((event, seq) => ({ seq, event, receivedAt: 0 }) as ClientEvent);
    const store = new ThreadStore(THREAD);
    // The newest turns first, then the older ones, newest of them back.
    for (const row of clientRows.slice(3)) store.push(row);
    expect(deriveRuns(store.durable)[0]).toMatchObject({ partial: true });
    store.backfill(clientRows.slice(1, 3), false);
    store.backfill(clientRows.slice(0, 1), true);
    expect(deriveRuns(store.durable)).toEqual(deriveRuns(rows(...all)));
    expect(deriveRuns(store.durable)[0]).toMatchObject({ status: "waiting", waitReason: "budget", partial: false });
    store.dispose();
  });
});

describe("proposalLines", () => {
  it("lists adds, edits and removals by title", () => {
    const [run] = deriveRuns(rows(started, proposed, approved));
    const lines = proposalLines(run!, {
      proposalId: RUN2,
      source: "agent",
      at: AT,
      changes: [
        { op: "remove", featureId: "f-3", reason: "Covered by f-2" },
        { op: "edit", featureId: "f-2", patch: { steps: ["Open it", "Check it"], acceptance: { commands: ["pnpm test"], browser: true } } },
        add("f-4"),
      ],
    });
    expect(lines).toEqual([
      { op: "add", featureId: "f-4", title: "Feature f-4", details: [] },
      { op: "edit", featureId: "f-2", title: "Feature f-2", details: ["steps → Open it; Check it", "acceptance → pnpm test; checked in a browser"] },
      { op: "remove", featureId: "f-3", title: "Feature f-3", details: ["Covered by f-2"] },
    ]);
  });
});

describe("needsPersonFeatures", () => {
  const withFeatures = (features: RunFeature[], extra: DomainEvent[] = []) =>
    deriveRuns(rows(started, ...features.map((f) => ({ type: "run.feature_changed", ...base, change: "blocked", feature: f }) as DomainEvent), ...extra))[0]!;

  it("lists them once only they remain", () => {
    const run = withFeatures([feature("a", { status: "passing" }), feature("b", { status: "needs_person" }), feature("c", { status: "needs_person" })]);
    expect(needsPersonFeatures(run).map((f) => f.id)).toEqual(["b", "c"]);
  });

  it("stays hidden while other work is open, unless the run waits for them", () => {
    const features = [feature("a", { status: "open" }), feature("b", { status: "needs_person" })];
    expect(needsPersonFeatures(withFeatures(features))).toEqual([]);
    const waiting = withFeatures(features, [{ type: "run.waiting", ...base, reason: "needs_person" }]);
    expect(needsPersonFeatures(waiting).map((f) => f.id)).toEqual(["b"]);
  });

  it("is empty when none needs the person", () => {
    expect(needsPersonFeatures(withFeatures([feature("a", { status: "passing" })]))).toEqual([]);
  });
});

describe("time and words", () => {
  it("counts the open session's time", () => {
    const [run] = deriveRuns(
      rows(
        started,
        { type: "run.session_ended", ...base, index: 1, outcome: "completed", featuresPassed: 0, checkpoint: null, stalled: 0, spent: { seconds: 600, costUsd: 0, sessions: 1 } },
        { type: "run.session_started", ...base, index: 2, turnId: RUN2, at: "2026-12-20T11:00:00.000Z" },
      ),
    );
    expect(spentSeconds(run!, Date.parse("2026-12-20T11:05:00.000Z"))).toBe(900);
    expect(formatDuration(900)).toBe("15 min");
    expect(formatDuration(3_900)).toBe("1 h 05 min");
    expect(formatDuration(20)).toBe("<1 min");
  });

  it("describes the events the transcript would drop", () => {
    expect(
      describeRunEvent({ type: "run.session_ended", ...base, index: 3, outcome: "completed", featuresPassed: 2, checkpoint: null, stalled: 0, spent: { seconds: 0, costUsd: 0, sessions: 3 } }),
    ).toBe("Run session 3 ended — 2 features passing");
    expect(describeRunEvent(started)).toBe("Run started: Ship the desktop app");
    expect(describeRunEvent({ type: "run.waiting", ...base, reason: "budget" })).toBe("Run waits: the budget is spent");
    expect(describeRunEvent({ type: "run.waiting", ...base, reason: "cpu" })).toBe("Run waiting for room on the server");
    expect(describeRunEvent({ type: "run.finished", ...base, status: "done", summary: "All 3 features pass" })).toBe("Run done: All 3 features pass");
    expect(describeRunEvent(proposed)).toBe("Run feature list: 3 changes to approve");
    expect(describeRunEvent({ type: "run.session_started", ...base, index: 1, turnId: RUN2 })).toBeNull();
    expect(describeRunEvent({ type: "agent.turn_completed", threadId: THREAD, turnId: RUN2 } as DomainEvent)).toBeNull();
  });
});
