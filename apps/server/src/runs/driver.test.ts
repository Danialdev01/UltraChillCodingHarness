import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { HostExecutor } from "@ucch/agent";
import { runFeatures, runs, threads, type Database } from "@ucch/db";
import { runFeaturesFile, type Command, type DomainEvent } from "@ucch/protocol";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import type { Principal } from "../auth.js";
import { EventBus } from "../bus.js";
import { applyProjection, OrchestrationEngine } from "../engine.js";
import { EventStore } from "../eventstore.js";
import { budgetSpent, questionOpen, RunDriver, waitReasonOf } from "./driver.js";
import { HarnessEvaluator } from "./evaluator.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./test-db.js";

/**
 * The RunDriver's decisions (plan15 L1, L2) against a real Postgres
 * (`test-db.ts`): the engine, the projections and the driver are the
 * server's own; only the agent's turns are played by the test, which opens
 * and closes them with the events a turn appends.
 */

const ZERO = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

describe.skipIf(!TEST_DATABASE_AVAILABLE)("RunDriver", () => {
  let test: TestDatabase;
  let db: Database;
  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
  }, 180_000);
  afterAll(async () => {
    await test?.close();
  });

  let repo: string;
  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "ucch-run-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git("init", "-q");
    await writeFile(join(repo, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  /** The server's engine and driver, with a stand-in for the agent reactor that queues each session's turn at once. */
  async function harness(options: { provider?: string | null; capabilities?: string[] } = {}) {
    const seeded = await seedThread(db, { provider: options.provider === undefined ? "claude" : options.provider });
    const store = new EventStore(db, new EventBus());
    const errors: unknown[] = [];
    const scheduled: { message: string; run: { runId: string; index: number } }[] = [];
    const principal: Principal = { userId: seeded.userId, sessionId: "test", scopes: ["read", "write", "exec"] };
    const internal: Principal = { ...principal, internal: true };
    // eslint-disable-next-line prefer-const
    let engine: OrchestrationEngine;
    const driver = new RunDriver({
      db,
      store,
      workspace: async () => new HostExecutor(repo),
      dispatch: (who, command) => engine.dispatch(who, command),
      evaluator: new HarnessEvaluator(),
      capabilities: async () => new Set(options.capabilities ?? []),
      onError: (error) => errors.push(error),
    });
    engine = new OrchestrationEngine(db, store, { react: (command, events, who) => driver.react(command, events, who) });
    driver.bind({
      scheduleContinue: async (threadId, _reason, _turn, { message, run }) => {
        scheduled.push({ message, run });
        const result = await engine.dispatch(internal, { type: "thread.send", threadId, text: message, run });
        if (!result.ok) errors.push(new Error(result.message));
        return result.ok;
      },
    });
    const { threadId } = seeded;
    const send = async (command: Command, who: Principal = principal) => {
      const result = await engine.dispatch(who, command);
      if (!result.ok) throw new Error(`${command.type}: ${result.message}`);
      return result;
    };
    const run = async () => (await db.select().from(runs).where(eq(runs.threadId, threadId)))[0]!;
    const features = async () => db.select().from(runFeatures).where(eq(runFeatures.runId, (await run()).id));
    const history = async () => (await store.threadHistory(threadId)).map((row) => row.event);
    /** Settles what the driver does in the background. */
    const idle = () => driver.settled();
    /** Plays the queued turn: it starts, does `work`, and ends; then the driver hears of it. */
    const turn = async (work: (tools: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<void> = async () => {}, end: { stoppedByPerson?: boolean } = {}) => {
      const opened = (await history()).findLast((event) => event.type === "run.session_started");
      const turnId = opened?.type === "run.session_started" ? opened.turnId : crypto.randomUUID();
      const append = (events: DomainEvent[]) => store.append({ projectId: seeded.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
      await append([{ type: "turn.started", threadId, turnId, provider: "claude", credentialUserId: seeded.userId }]);
      await work(async (name, args = {}) => {
        const outcome = await driver.call(threadId, name, args);
        return "text" in outcome ? outcome.text : `error: ${outcome.error}`;
      });
      await append([{ type: "agent.turn_completed", threadId, turnId, stopReason: end.stoppedByPerson ? "cancelled" : "end_turn", usage: ZERO, costUsd: 0.25 }]);
      await driver.afterTurn(threadId, { turnId, stoppedByPerson: end.stoppedByPerson === true });
      await idle();
    };
    const plan = (count: number, extra: Record<string, unknown> = {}) =>
      Array.from({ length: count }, (_, i) => ({ op: "add", title: `Feature ${i + 1}`, priority: i + 1, steps: [`step ${i + 1}`], acceptance_commands: ["true"], ...extra }));
    const sessionStarts = async () => (await history()).filter((event) => event.type === "run.session_started").map((event) => (event as { index: number }).index);
    return { ...seeded, store, driver, engine, errors, scheduled, send, run, features, history, turn, plan, idle, sessionStarts, internal };
  }

  it("plans, waits for approval, then takes one feature per session until every one passes and the run is done", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "Ship three features" });
    await h.idle();
    expect(h.scheduled).toHaveLength(1);
    expect(h.scheduled[0]!.message).toContain("This is the planning session");
    expect((await h.run()).status).toBe("planning");

    await h.turn(async (tool) => {
      expect(await tool("run_features_propose", { changes: h.plan(3) })).toContain("wait for the person's approval");
    });
    let run = await h.run();
    expect(run).toMatchObject({ status: "waiting", waitReason: "question", sessionOpen: false });
    expect(run.pendingProposals).toHaveLength(1);
    expect(await h.features()).toHaveLength(0);

    await h.send({ type: "run.features_decide", threadId: h.threadId, runId: run.id, proposalId: run.pendingProposals[0]!.proposalId, approve: true });
    await h.idle();
    expect(await h.features()).toHaveLength(3);
    expect(h.scheduled).toHaveLength(2);
    expect(h.scheduled[1]!.message).toContain('This session: f-001 "Feature 1" only');
    expect(h.scheduled[1]!.message).not.toContain("f-002");

    for (const id of ["f-001", "f-002", "f-003"]) {
      await h.turn(async (tool) => {
        expect(await tool("run_feature_claim", { id })).toContain(`${id} is yours`);
        expect(await tool("run_feature_submit", { id, summary: "done" })).toContain("passes");
      });
    }
    run = await h.run();
    expect(run.status).toBe("done");
    expect(run.summary).toContain("All 3 features pass");
    expect(await h.sessionStarts()).toEqual([1, 2, 3, 4]);
    expect(run.spent.sessions).toBe(4);
    expect(run.spent.costUsd).toBeCloseTo(1);
    const file = JSON.parse(await readFile(join(repo, runFeaturesFile(run.id)), "utf8")) as { features: { status: string }[] };
    expect(file.features.map((feature) => feature.status)).toEqual(["passing", "passing", "passing"]);
    expect(h.errors).toEqual([]);
  }, 60_000);

  it("waits on its budget, and carries on when the person extends it", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true, budget: { maxSessions: 2 } });
    await h.idle();
    await h.turn(async (tool) => void (await tool("run_features_propose", { changes: h.plan(2) })));
    expect((await h.run()).status).toBe("running");
    await h.turn(async (tool) => {
      await tool("run_feature_claim", { id: "f-001" });
      await tool("run_feature_submit", { id: "f-001", summary: "" });
    });
    let run = await h.run();
    expect(run).toMatchObject({ status: "waiting", waitReason: "budget" });
    expect(run.waitDetail).toContain("2 sessions");
    expect(h.scheduled).toHaveLength(2);

    await h.send({ type: "run.extend", threadId: h.threadId, runId: run.id, addSessions: 1 });
    await h.idle();
    run = await h.run();
    expect(run.budget.maxSessions).toBe(3);
    expect(h.scheduled).toHaveLength(3);
    expect(h.scheduled[2]!.message).toContain("f-002");
  }, 60_000);

  it("waits no_progress after two sessions that change nothing, and counts afresh when the person resumes it", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => void (await tool("run_features_propose", { changes: h.plan(1) })));
    await h.turn();
    expect((await h.run()).stalledSessions).toBe(1);
    await h.turn();
    let run = await h.run();
    expect(run).toMatchObject({ status: "waiting", waitReason: "no_progress", stalledSessions: 2 });
    const before = h.scheduled.length;
    await h.send({ type: "run.resume", threadId: h.threadId, runId: run.id });
    await h.idle();
    run = await h.run();
    expect(run.stalledSessions).toBe(0);
    expect(h.scheduled).toHaveLength(before + 1);
  }, 60_000);

  it("sends a feature no machine can try to the person unattempted, and waits once for all of them", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => {
      await tool("run_features_propose", {
        changes: [
          { op: "add", title: "Windows installer", requires: ["windows"], acceptance_commands: ["true"] },
          { op: "add", title: "GPU path", requires: ["gpu"], acceptance_commands: ["true"] },
        ],
      });
    });
    const run = await h.run();
    expect(run).toMatchObject({ status: "waiting", waitReason: "needs_person" });
    expect(run.waitDetail).toContain("Windows installer");
    expect(run.waitDetail).toContain("GPU path");
    expect((await h.features()).map((feature) => feature.status)).toEqual(["needs_person", "needs_person"]);
    // Only the planning session ran.
    expect(await h.sessionStarts()).toEqual([1]);
  }, 60_000);

  it("tries such a feature when a node of the project reports the capability", async () => {
    const h = await harness({ capabilities: ["windows"] });
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => void (await tool("run_features_propose", { changes: [{ op: "add", title: "Windows installer", requires: ["windows"] }] })));
    expect(h.scheduled.at(-1)!.message).toContain("Windows installer");
  }, 60_000);

  it("pauses on the person's stop, and waits while a question is open", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => void (await tool("run_features_propose", { changes: h.plan(1) })), { stoppedByPerson: true });
    expect((await h.run()).status).toBe("paused");
    const scheduled = h.scheduled.length;
    await h.send({ type: "run.resume", threadId: h.threadId, runId: (await h.run()).id });
    await h.idle();
    expect(h.scheduled).toHaveLength(scheduled + 1);

    expect(questionOpen([{ type: "agent.choice_requested", threadId: h.threadId, requestId: "r", kind: "harness_limit", title: "t", options: [] }])).toBe(true);
    expect(questionOpen([
      { type: "agent.choice_requested", threadId: h.threadId, requestId: "r", kind: "harness_limit", title: "t", options: [] },
      { type: "agent.choice_resolved", threadId: h.threadId, requestId: "r", optionId: null },
    ])).toBe(false);
  }, 60_000);

  it("puts features.json back when a session edits it, and says so in the next session", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => void (await tool("run_features_propose", { changes: h.plan(2) })));
    const run = await h.run();
    const path = join(repo, runFeaturesFile(run.id));
    const rendered = await readFile(path, "utf8");
    await h.turn(async () => {
      await writeFile(path, rendered.replaceAll('"open"', '"passing"'));
    });
    expect(await readFile(path, "utf8")).toBe(rendered);
    expect((await h.history()).filter((event) => event.type === "run.features_restored")).toHaveLength(1);
    expect(h.scheduled.at(-1)!.message).toContain("features.json is written by the harness; use run_feature_* tools.");
    expect((await h.features()).every((feature) => feature.status === "open")).toBe(true);
  }, 60_000);

  it("lets no tool mark a feature passing: only a verdict from its acceptance commands does", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => {
      await tool("run_features_propose", {
        changes: [
          { op: "add", title: "No command", status: "passing" },
          { op: "add", title: "Fails", acceptance_commands: ["exit 3"] },
          { op: "add", title: "Browser", acceptance_commands: ["true"], acceptance_browser: true },
        ],
      });
    });
    await h.turn(async (tool) => {
      expect(await tool("run_feature_submit", { id: "f-001", summary: "" })).toContain("waits for the evaluator");
      expect(await tool("run_feature_submit", { id: "f-002", summary: "" })).toContain("exited 3");
      expect(await tool("run_feature_submit", { id: "f-003", summary: "" })).toContain("waits for the evaluator");
      expect(await tool("run_feature_claim", { id: "f-001" })).toContain("submitted and waiting");
      expect(await tool("run_feature_block", { id: "f-001", reason: "" })).toContain("error");
    });
    const statuses = Object.fromEntries((await h.features()).map((feature) => [feature.featureId, [feature.status, feature.attempts]]));
    expect(statuses).toEqual({ "f-001": ["submitted", 0], "f-002": ["failing", 1], "f-003": ["submitted", 0] });
    // Two more failed verdicts and it is the person's.
    for (let i = 0; i < 2; i++) {
      await h.turn(async (tool) => void (await tool("run_feature_submit", { id: "f-002", summary: "" })));
    }
    const failed = (await h.features()).find((feature) => feature.featureId === "f-002")!;
    expect(failed).toMatchObject({ status: "needs_person", attempts: 3 });
    const run = await h.run();
    expect(run).toMatchObject({ status: "waiting", waitReason: "needs_person" });
    // The person may: theirs is the other way a feature passes.
    await h.send({ type: "run.feature_settle", threadId: h.threadId, runId: run.id, featureId: "f-001", status: "passing", note: "checked by hand" });
    await h.idle();
    expect((await h.features()).find((feature) => feature.featureId === "f-001")).toMatchObject({ status: "passing" });
  }, 60_000);

  it("gives no strike to a session whose wait was over but whose turn a restart kept from starting", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => void (await tool("run_features_propose", { changes: h.plan(1) })));
    await h.turn();
    const run = await h.run();
    expect(run).toMatchObject({ stalledSessions: 1, sessionOpen: true });
    const { threadId } = h;
    const append = (events: DomainEvent[]) => h.store.append({ projectId: h.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
    const turnId = crypto.randomUUID();
    const at = new Date().toISOString();
    // The provider fails, the run waits, the wait ends -- and the server dies before the next turn starts.
    await append([{ type: "turn.started", threadId, turnId, provider: "claude", credentialUserId: h.userId }]);
    await append([{ type: "agent.turn_failed", threadId, turnId, error: "API Error: 529 Overloaded" }]);
    await append([{ type: "run.waiting", threadId, runId: run.id, reason: "provider", at }]);
    await append([{ type: "run.resumed", threadId, runId: run.id, at }]);
    await h.driver.recover();
    await h.idle();
    expect(await h.run()).toMatchObject({ status: "running", stalledSessions: 1, sessionIndex: run.sessionIndex + 1 });
  }, 60_000);

  it("starts each session index once: a send for one already started is refused, and so is a second start in the log", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    const run = await h.run();
    await h.turn();
    const again = await h.engine.dispatch(h.internal, { type: "thread.send", threadId: h.threadId, text: "again", run: { runId: run.id, index: 1 } });
    expect(again).toMatchObject({ ok: false, code: "conflict" });
    const duplicate: DomainEvent[] = [{ type: "run.session_started", threadId: h.threadId, runId: run.id, index: 1, turnId: crypto.randomUUID(), at: new Date().toISOString() }];
    await expect(h.store.append({ projectId: h.projectId, threadId: h.threadId }, duplicate, (tx) => applyProjection(tx, duplicate, null))).rejects.toThrow(/already started/);
    // Nobody but the server opens a session.
    const person = await h.engine.dispatch({ userId: h.userId, sessionId: "s", scopes: ["exec"] }, { type: "thread.send", threadId: h.threadId, text: "x", run: { runId: run.id, index: 9 } });
    expect(person).toMatchObject({ ok: false, code: "forbidden" });
  }, 60_000);

  it("carries a session whose turn never began on under the same index after a restart", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g" });
    await h.idle();
    // The process died with the message queued: the next boot releases the thread.
    const released: DomainEvent[] = [{ type: "turn.dequeued", threadId: h.threadId, reason: "restart" }];
    await h.store.append({ projectId: h.projectId, threadId: h.threadId }, released, (tx) => applyProjection(tx, released, null));
    expect((await h.run()).sessionOpen).toBe(true);
    await h.driver.recover();
    await h.idle();
    expect(h.scheduled.map((entry) => entry.run.index)).toEqual([1, 1]);
    expect(await h.sessionStarts()).toEqual([1]);
    const [thread] = await db.select({ status: threads.status }).from(threads).where(eq(threads.id, h.threadId));
    expect(thread!.status).toBe("queued");
  }, 60_000);

  it("waits `restart` for every run in a session when the server drains", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g" });
    await h.idle();
    await h.driver.drain();
    expect(await h.run()).toMatchObject({ status: "waiting", waitReason: "restart" });
  }, 60_000);

  it("names the first session's harness on a thread that has not run", async () => {
    const h = await harness({ provider: null });
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", provider: "codex" });
    await h.idle();
    expect(h.scheduled).toHaveLength(0);
    expect(await h.sessionStarts()).toEqual([1]);
    const message = (await h.history()).find((event) => event.type === "user.message");
    expect(message).toMatchObject({ type: "user.message" });
  }, 60_000);

  it("answers the gate with the features this session claimed and has not submitted", async () => {
    const h = await harness();
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", autoApprove: true });
    await h.idle();
    await h.turn(async (tool) => void (await tool("run_features_propose", { changes: h.plan(2) })));
    await h.driver.call(h.threadId, "run_feature_claim", { id: "f-001" });
    const items = await h.driver.gateItems(h.threadId);
    expect(items?.file).toBe(runFeaturesFile((await h.run()).id));
    expect(items?.open).toEqual(["f-001 Feature 1 (claimed, not submitted)"]);
  }, 60_000);

  it("imports the first list from a plan's checklist, for the person to approve", async () => {
    const h = await harness();
    await mkdir(dirname(join(repo, "plan.md")), { recursive: true });
    await writeFile(join(repo, "plan.md"), "# Plan\n## Phase 1\n- [x] done already\n- [ ] Pair a device\n- [ ] Sign the installer\n");
    await h.send({ type: "run.start", threadId: h.threadId, goal: "g", import: { planFile: "plan.md" } });
    await h.idle();
    const run = await h.run();
    expect(run).toMatchObject({ status: "waiting", waitReason: "question" });
    expect(run.pendingProposals[0]!.source).toBe("plan");
    expect(run.pendingProposals[0]!.changes.map((change) => (change.op === "add" ? change.feature.title : ""))).toEqual(["Pair a device", "Sign the installer"]);
    // No planning session: the list is there to approve.
    expect(h.scheduled).toHaveLength(0);
  }, 60_000);
});

describe("budgetSpent and waitReasonOf", () => {
  const budget = { maxHours: 1, maxUsd: 2, maxSessions: 3 };
  it("says which part of the budget ran out", () => {
    expect(budgetSpent({ budget, spent: { seconds: 0, costUsd: 0, sessions: 0 }, sessionIndex: 0 })).toBeNull();
    expect(budgetSpent({ budget, spent: { seconds: 3600, costUsd: 0, sessions: 1 }, sessionIndex: 1 })).toContain("1 h");
    expect(budgetSpent({ budget, spent: { seconds: 0, costUsd: 2.5, sessions: 1 }, sessionIndex: 1 })).toContain("$2.00");
    expect(budgetSpent({ budget, spent: { seconds: 0, costUsd: 0, sessions: 2 }, sessionIndex: 3 })).toContain("3 sessions");
    expect(budgetSpent({ budget: { ...budget, maxUsd: null }, spent: { seconds: 0, costUsd: 1e6, sessions: 0 }, sessionIndex: 0 })).toBeNull();
  });
  it("maps a continue's reason to the run's wait", () => {
    expect(waitReasonOf("cpu")).toBe("cpu");
    expect(waitReasonOf("memory")).toBe("cpu");
    expect(waitReasonOf("restart")).toBe("restart");
    expect(waitReasonOf("limit")).toBe("limit");
    expect(waitReasonOf(undefined)).toBe("limit");
  });
});
