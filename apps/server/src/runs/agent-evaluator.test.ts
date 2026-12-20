import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { and, eq } from "drizzle-orm";
import { HostExecutor } from "@ucch/agent";
import { agentDeliberations, runFeatures, runs, threads, type Database } from "@ucch/db";
import { runContractFile, type Command, type DomainEvent, type PickHarness, type RunFeature, type RunEvaluate } from "@ucch/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentOutputs } from "../agent-outputs.js";
import type { Principal } from "../auth.js";
import { EventBus } from "../bus.js";
import { applyProjection, OrchestrationEngine } from "../engine.js";
import { EventStore } from "../eventstore.js";
import type { ManagedAgent } from "../subagents.js";
import { AgentEvaluator, judgedAtEnd, judgedOnSubmit, pickEvaluator, type EvaluatorStart } from "./agent-evaluator.js";
import { lastVerdict, RunDriver } from "./driver.js";
import { HarnessEvaluator, type FeatureVerdict } from "./evaluator.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./test-db.js";

/**
 * The separate evaluator (plan15 L5): which model judges, when, and how its
 * verdict lands -- against the server's engine, projections and driver on a
 * real Postgres. The evaluator's child session is played by the test: its
 * "turn" calls the evaluator's tools the way a model would.
 */

const ZERO = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

describe("pickEvaluator", () => {
  const author = { provider: "claude" as const, model: "claude-opus-5-5" };
  it("prefers another vendor's model when the person has that provider ready", () => {
    const available: PickHarness[] = [
      { provider: "claude", usable: true, models: [{ id: "claude-opus-5-5" }] },
      { provider: "codex", usable: true, models: [{ id: "gpt-5.5" }] },
    ];
    expect(pickEvaluator(author, available, [])).toEqual({ model: "gpt-5.5", reason: "different vendor from the author", crossVendor: true });
  });
  it("falls back to the same model, with a fresh context, without a second provider", () => {
    const available: PickHarness[] = [
      { provider: "claude", usable: true, models: [{ id: "claude-opus-5-5" }] },
      { provider: "codex", usable: false, models: [{ id: "gpt-5.5" }] },
    ];
    expect(pickEvaluator(author, available, [])).toEqual({ model: "claude-opus-5-5", reason: "the same model, with a fresh context", crossVendor: false });
  });
});

describe("when the evaluator runs", () => {
  const feature = (category: RunFeature["category"], browser = false): RunFeature => ({
    id: "f-001", title: "t", category, priority: 1, steps: [], acceptance: { commands: ["true"], browser }, requires: [],
    status: "submitted", attempts: 0, evidence: null, notes: [], claimCheckpoint: null, position: 0,
  });
  const pass: FeatureVerdict = { verdict: "pass", evidence: { by: "harness", at: "", checkpoint: null } };
  const pending: FeatureVerdict = { verdict: "pending", reason: "" };
  const fail: FeatureVerdict = { verdict: "fail", repro: "" };
  it("judges ui and browser features on submission under `end`, the rest at the end", () => {
    expect(judgedOnSubmit("end", feature("ui"), pass)).toBe(true);
    expect(judgedOnSubmit("end", feature("api", true), pass)).toBe(true);
    expect(judgedOnSubmit("end", feature("api"), pass)).toBe(false);
    expect(judgedAtEnd("end")).toBe(true);
  });
  it("judges every feature on submission under `per_feature` and `both`; only `both` and `end` judge at the end", () => {
    for (const evaluate of ["per_feature", "both"] as RunEvaluate[]) expect(judgedOnSubmit(evaluate, feature("infra"), pass)).toBe(true);
    expect(judgedAtEnd("per_feature")).toBe(false);
    expect(judgedAtEnd("both")).toBe(true);
  });
  it("never asks a model about a feature whose commands failed, and always about one nothing else can decide", () => {
    expect(judgedOnSubmit("both", feature("ui"), fail)).toBe(false);
    expect(judgedOnSubmit("end", feature("infra"), pending)).toBe(true);
  });
});

describe("lastVerdict", () => {
  it("finds the evaluator's latest verdict on a feature, skipping contracts and other runs", () => {
    const rows = [
      { id: "a", directive: { runId: "r", scope: "feature" }, result: { verdicts: { "f-1": { verdict: "fail", at: "2026-01-01" } } } },
      { id: "b", directive: { runId: "r", scope: "contract" }, result: { verdicts: { "f-1": { verdict: "pass", at: "2026-01-02" } } } },
      { id: "c", directive: { runId: "other", scope: "feature" }, result: { verdicts: { "f-1": { verdict: "pass", at: "2026-01-03" } } } },
      { id: "d", directive: { runId: "r", scope: "end" }, result: { verdicts: { "f-1": { verdict: "pass", at: "2026-01-04" } } } },
    ];
    expect(lastVerdict(rows, "r", "f-1")).toEqual({ id: "d", verdict: "pass" });
    expect(lastVerdict(rows.slice(0, 3), "r", "f-1")).toEqual({ id: "a", verdict: "fail" });
    expect(lastVerdict(rows, "r", "f-2")).toBeNull();
  });
});

/** What the evaluator's session does in one turn, given its brief and its tools. */
type Script = (input: { brief: string; turn: number; childThreadId: string; tool: (name: string, args: Record<string, unknown>) => Promise<string> }) => Promise<string>;

describe.skipIf(!TEST_DATABASE_AVAILABLE)("AgentEvaluator in a run", () => {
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
    repo = await mkdtemp(join(tmpdir(), "ucch-eval-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git("init", "-q");
    await writeFile(join(repo, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function harness(script: Script, options: { codex?: boolean } = {}) {
    const seeded = await seedThread(db);
    const store = new EventStore(db, new EventBus());
    const errors: unknown[] = [];
    const scheduled: { message: string }[] = [];
    const started: EvaluatorStart[] = [];
    const briefs: string[] = [];
    const principal: Principal = { userId: seeded.userId, sessionId: "test", scopes: ["read", "write", "exec"] };
    const internal: Principal = { ...principal, internal: true };
    const evaluator = new AgentEvaluator({ store, harness: new HarnessEvaluator(), outputs: new AgentOutputs({ db }), onError: (error) => errors.push(error) });
    // eslint-disable-next-line prefer-const
    let engine: OrchestrationEngine;
    const driver = new RunDriver({
      db,
      store,
      workspace: async () => new HostExecutor(repo),
      dispatch: (who, command) => engine.dispatch(who, command),
      evaluator,
      onError: (error) => errors.push(error),
    });
    engine = new OrchestrationEngine(db, store, { react: (command, events, who) => driver.react(command, events, who) });
    driver.bind({
      scheduleContinue: async (threadId, _reason, _turn, { message, run }) => {
        scheduled.push({ message });
        const result = await engine.dispatch(internal, { type: "thread.send", threadId, text: message, run });
        if (!result.ok) errors.push(new Error(result.message));
        return result.ok;
      },
    });
    evaluator.bind({
      harnesses: async () => [
        { provider: "claude", usable: true, models: [{ id: "claude-opus-5-5" }] },
        { provider: "codex", usable: options.codex !== false, models: [{ id: "gpt-5.5" }] },
      ],
      catalogue: async () => [],
      start: async (request) => {
        started.push(request);
        // The child's session: a read-only thread under the run's.
        const [child] = await db.insert(threads).values({
          projectId: seeded.projectId, hash: `ev${randomBytes(4).toString("hex")}00`, createdByUserId: seeded.userId,
          credentialUserId: seeded.userId, parentThreadId: seeded.threadId, readOnly: true, provider: "codex",
        }).returning();
        const childThreadId = child!.id;
        let turns = 0;
        const agent: ManagedAgent = {
          subagentId: randomUUID(), childThreadId, childHash: child!.hash, provider: "codex", model: request.model ?? null, routing: "test",
          turn: async (text) => {
            briefs.push(text);
            const reply = await script({
              brief: text,
              turn: turns++,
              childThreadId,
              tool: async (name, args) => {
                const outcome = await driver.call(childThreadId, name, args);
                return "text" in outcome ? outcome.text : `error: ${outcome.error}`;
              },
            });
            return { kind: "done", text: reply, costUsd: 0.5 };
          },
          stop: () => {},
          end: async () => {},
        };
        return agent;
      },
    });
    const { threadId } = seeded;
    const send = async (command: Command) => {
      const result = await engine.dispatch(principal, command);
      if (!result.ok) throw new Error(`${command.type}: ${result.message}`);
    };
    const run = async () => (await db.select().from(runs).where(eq(runs.threadId, threadId)))[0]!;
    const feature = async (id: string) => (await db.select().from(runFeatures).where(and(eq(runFeatures.runId, (await run()).id), eq(runFeatures.featureId, id))))[0]!;
    const history = async () => (await store.threadHistory(threadId)).map((row) => row.event);
    const idle = () => driver.settled();
    const turn = async (work: (tool: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<void> = async () => {}) => {
      const opened = (await history()).findLast((event) => event.type === "run.session_started");
      const turnId = opened?.type === "run.session_started" ? opened.turnId : randomUUID();
      const append = (events: DomainEvent[]) => store.append({ projectId: seeded.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
      await append([{ type: "turn.started", threadId, turnId, provider: "claude", model: "claude-opus-5-5", credentialUserId: seeded.userId }]);
      await work(async (name, args = {}) => {
        const outcome = await driver.call(threadId, name, args);
        return "text" in outcome ? outcome.text : `error: ${outcome.error}`;
      });
      await append([{ type: "agent.turn_completed", threadId, turnId, stopReason: "end_turn", usage: ZERO, costUsd: 0.25 }]);
      await driver.afterTurn(threadId, { turnId, stoppedByPerson: false });
      await idle();
    };
    const start = async (evaluate: RunEvaluate, changes: Record<string, unknown>[]) => {
      await send({ type: "run.start", threadId, goal: "Ship it", autoApprove: true, evaluate });
      await idle();
      await turn(async (tool) => void (await tool("run_features_propose", { changes })));
    };
    const evaluations = async () => db.select().from(agentDeliberations).where(and(eq(agentDeliberations.threadId, threadId), eq(agentDeliberations.kind, "evaluation")));
    return { ...seeded, driver, evaluator, errors, scheduled, started, briefs, send, run, feature, history, idle, turn, start, evaluations };
  }

  /** The features a brief asks verdicts for. */
  const asked = (brief: string) => {
    const end = /once for each of: (.+)\.$/m.exec(brief);
    if (end) return end[1]!.split(", ");
    const one = /^Judge (\S+) only\.$/m.exec(brief);
    return one ? [one[1]!] : [];
  };
  /** Runs a command that passes and cites its output: what an honest pass looks like. */
  const honestPass: Script = async ({ brief, tool }) => {
    for (const featureId of asked(brief)) {
      const ran = await tool("run_evidence_command", { command: "true" });
      const id = /^(out_[a-z2-7]{10}): exited 0/.exec(ran)?.[1];
      expect(id, ran).toBeTruthy();
      const verdict = await tool("run_feature_verdict", { featureId, verdict: "pass", criteria: [{ name: "functionality", score: 5, threshold: 4, evidence: [id] }, { name: "no regressions", score: 4, threshold: 4, evidence: [id] }] });
      expect(verdict).toContain("Recorded");
    }
    return "Done.";
  };

  it("judges a ui feature on submission in a session of another vendor's model; refuses a pass without evidence; its cost is the run's", async () => {
    const h = await harness(async (input) => {
      // An unearned pass first: refused.
      const refused = await input.tool("run_feature_verdict", { featureId: "f-001", verdict: "pass", criteria: [{ name: "functionality", score: 5, threshold: 4, evidence: ["out_aaaaaaaaaa"] }] });
      if (asked(input.brief).length === 1) expect(refused).toMatch(/error: a pass must rest on evidence/);
      // Not the builder's tools, and not a run thread.
      expect(await input.tool("run_feature_submit", { id: "f-001", summary: "" })).toMatch(/error: an evaluator does not change/);
      expect(await h.driver.isRunThread(input.childThreadId)).toBe(false);
      expect(h.driver.evaluatorSession(input.childThreadId)).toMatchObject({ browser: false });
      return honestPass(input);
    });
    await h.start("end", [{ op: "add", title: "Pair page", category: "ui", steps: ["open /pair"], acceptance_commands: ["true"] }]);
    await h.turn(async (tool) => {
      expect(await tool("run_feature_claim", { id: "f-001" })).not.toContain("contract");
      expect(await tool("run_feature_verdict", { featureId: "f-001", verdict: "pass", criteria: [] })).toMatch(/error: this session is not a run's evaluator/);
      expect(await tool("run_feature_submit", { id: "f-001", summary: "built" })).toContain("the evaluator passed it");
    });
    const feature = await h.feature("f-001");
    expect(feature.status).toBe("passing");
    expect(feature.evidence?.by).toBe("evaluator:codex/gpt-5.5");
    expect(h.started[0]).toMatchObject({ model: "gpt-5.5", browser: false, parentThreadId: h.threadId });
    // The feature brief carries the entry, the diff and the harness's own command run.
    expect(h.briefs[0]).toContain('"title": "Pair page"');
    expect(h.briefs[0]).toMatch(/`true` exited 0 \(out_[a-z2-7]{10}, citable\)/);
    // The end-of-run batch then judged it again, and the run is done.
    const run = await h.run();
    expect(run.status).toBe("done");
    expect(h.started.map((start) => start.description)).toEqual(["Evaluator: f-001", "Evaluator: end of run"]);
    const rows = await h.evaluations();
    expect(rows.map((row) => row.status)).toEqual(["completed", "completed"]);
    expect(rows.every((row) => row.costUsd === 0.5)).toBe(true);
    // Two sessions of the run at $0.25, and two evaluations at $0.50.
    expect(run.spent.costUsd).toBeCloseTo(1.5);
    expect(h.errors).toEqual([]);
  }, 90_000);

  it("passes a platform feature on its commands under `end`, and the end-of-run batch fails it again with a repro", async () => {
    let ends = 0;
    const h = await harness(async (input) => {
      if (/end-of-run pass/.test(input.brief) && ends++ === 0) {
        await input.tool("run_feature_verdict", { featureId: "f-001", verdict: "fail", criteria: [{ name: "no regressions", score: 1, threshold: 4, evidence: [] }], repro: "f-002 broke the login form" });
        return "Failed.";
      }
      return honestPass(input);
    });
    await h.start("end", [{ op: "add", title: "Login", category: "platform", acceptance_commands: ["true"] }]);
    await h.turn(async (tool) => {
      await tool("run_feature_claim", { id: "f-001" });
      expect(await tool("run_feature_submit", { id: "f-001", summary: "" })).toContain("every acceptance command exited 0");
    });
    // The batch ran once every feature passed: it failed f-001, and the next session is for it.
    expect(h.started.map((start) => start.description)).toEqual(["Evaluator: end of run"]);
    expect((await h.feature("f-001")).status).toBe("failing");
    expect(h.scheduled.at(-1)!.message).toContain("f-002 broke the login form");
    await h.turn(async (tool) => {
      await tool("run_feature_claim", { id: "f-001" });
      await tool("run_feature_submit", { id: "f-001", summary: "fixed" });
    });
    expect((await h.run()).status).toBe("done");
  }, 90_000);

  it("leaves a feature submitted when the evaluator ends without a verdict, after one nudge", async () => {
    const h = await harness(async () => "Looks fine to me.");
    await h.start("per_feature", [{ op: "add", title: "Infra", category: "infra", acceptance_commands: ["true"] }]);
    await h.turn(async (tool) => {
      await tool("run_feature_claim", { id: "f-001" });
      await tool("run_feature_submit", { id: "f-001", summary: "" });
    });
    expect(h.briefs).toHaveLength(2);
    expect(h.briefs[1]).toContain("You ended without a verdict for f-001");
    expect((await h.feature("f-001")).status).toBe("submitted");
    expect((await h.evaluations()).map((row) => row.status)).toEqual(["failed"]);
    expect(await h.run()).toMatchObject({ status: "waiting", waitReason: "needs_person" });
  }, 90_000);

  it("sends a fail back with its repro, and gives the feature to the person after three", async () => {
    const h = await harness(async ({ tool, turn }) => {
      await tool("run_feature_verdict", { featureId: "f-001", verdict: "fail", criteria: [{ name: "functionality", score: 1, threshold: 4, evidence: [] }], repro: `Empty list after sign-in (${turn})` });
      return "Failed.";
    });
    await h.start("per_feature", [{ op: "add", title: "List", category: "api", acceptance_commands: ["true"] }]);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await h.turn(async (tool) => {
        await tool("run_feature_claim", { id: "f-001" });
        await tool("run_feature_submit", { id: "f-001", summary: "" });
      });
      const feature = await h.feature("f-001");
      expect(feature.attempts).toBe(attempt);
      if (attempt < 3) {
        expect(feature.status).toBe("failing");
        expect(h.scheduled.at(-1)!.message).toContain("It failed its last evaluation:");
        expect(h.scheduled.at(-1)!.message).toContain("Empty list after sign-in");
      } else {
        expect(feature.status).toBe("needs_person");
      }
    }
    expect(await h.run()).toMatchObject({ status: "waiting", waitReason: "needs_person" });

    // The person passes it anyway: an override of the evaluator's fail, kept on its row.
    const run = await h.run();
    await h.send({ type: "run.feature_settle", threadId: h.threadId, runId: run.id, featureId: "f-001", status: "passing", note: "works on my machine" });
    await h.idle();
    const overridden = (await h.history()).filter((event) => event.type === "agent.evaluation_overridden");
    expect(overridden).toHaveLength(1);
    expect(overridden[0]).toMatchObject({ featureId: "f-001", verdict: "fail", to: "passing", byUserId: h.userId, note: "works on my machine" });
    const rows = await h.evaluations();
    const row = rows.find((candidate) => candidate.id === (overridden[0] as { deliberationId: string }).deliberationId)!;
    expect(row.result).toMatchObject({ overrides: { "f-001": { verdict: "fail", to: "passing" } } });
  }, 120_000);

  it("has the evaluator approve or amend a ui feature's contract once, before any code", async () => {
    const h = await harness(async (input) => {
      if (input.brief.includes("wrote a contract")) {
        return 'Needs a test.\n\n```ucch-contract\n{"decision":"amend","contract":"# Contract\\n\\n- `pnpm test pair` passes\\n- the device shows under Settings","notes":"Added a command that fails without the feature."}\n```';
      }
      return honestPass(input);
    });
    await h.start("end", [{ op: "add", title: "Pair a device", category: "ui", steps: ["open /pair", "sign in"], acceptance_commands: ["true"] }]);
    const run = await h.run();
    expect(h.scheduled.at(-1)!.message).toContain(`Contract first: after claiming it, write ${runContractFile(run.id, "f-001")}`);
    await h.turn(async (tool) => {
      expect(await tool("run_feature_claim", { id: "f-001" })).toContain("Before any code: write its contract");
      expect(await tool("run_feature_contract", { id: "f-001" })).toMatch(/error: write the contract to .* first/);
      const file = join(repo, runContractFile(run.id, "f-001"));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "# Contract\n\nIt works.\n");
      expect(await tool("run_feature_contract", { id: "f-001" })).toContain("The evaluator amended the contract");
      expect(await readFile(file, "utf8")).toContain("`pnpm test pair` passes");
      expect(await tool("run_feature_contract", { id: "f-001" })).toContain("already agreed");
      await tool("run_feature_submit", { id: "f-001", summary: "" });
    });
    const feature = await h.feature("f-001");
    expect(feature.notes.some((note) => note.by === "evaluator" && note.text.startsWith("Contract agreed with the evaluator (amended)"))).toBe(true);
    // The feature's evaluator was given the agreed contract.
    const judged = h.briefs.find((brief) => brief.includes("Judge f-001 only."))!;
    expect(judged).toContain("`pnpm test pair` passes");
    const contract = (await h.evaluations()).find((row) => (row.directive as { scope?: string }).scope === "contract");
    expect(contract?.result).toMatchObject({ verdicts: { "f-001": { verdict: "pass", contract: "amended" } } });
  }, 120_000);

  it("uses the same model with a fresh context when no second provider is ready", async () => {
    const h = await harness(honestPass, { codex: false });
    await h.start("per_feature", [{ op: "add", title: "Infra", category: "infra", acceptance_commands: ["true"] }]);
    await h.turn(async (tool) => {
      await tool("run_feature_claim", { id: "f-001" });
      await tool("run_feature_submit", { id: "f-001", summary: "" });
    });
    expect(h.started[0]).toMatchObject({ model: "claude-opus-5-5" });
    const started = (await h.history()).find((event) => event.type === "agent.evaluation_started");
    expect(started).toMatchObject({ evaluator: { reason: "the same model, with a fresh context" } });
    expect((await h.run()).status).toBe("done");
  }, 90_000);
});
