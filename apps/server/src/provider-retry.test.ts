import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { HostExecutor } from "@ucch/agent";
import { runs, threads, type Database } from "@ucch/db";
import type { Command, DomainEvent } from "@ucch/protocol";
import { treeFor } from "@ucch/workspace-fs/layout";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentTurnReactor, type AgentOptions } from "./agent.js";
import type { Principal } from "./auth.js";
import { EventBus } from "./bus.js";
import { OrchestrationEngine } from "./engine.js";
import { EventStore } from "./eventstore.js";
import { recoverInterruptedTurns } from "./restart-recovery.js";
import { RunDriver } from "./runs/driver.js";
import { HarnessEvaluator } from "./runs/evaluator.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";

/**
 * A provider that fails, through the real engine, reactor, run driver and
 * database: only the CLI is a fake, which fails or answers as each test says.
 */

const ZERO = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
const DOWN = "API Error: 529 Overloaded";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Asked {
  provider: string;
  prompt: string;
}
/** What the fake does with a turn: an error to fail with, "work" to fail after a tool call, or null to answer. */
type Script = (turn: Asked, n: number) => string | { after: string } | null;

describe.skipIf(!TEST_DATABASE_AVAILABLE)("a turn its provider failed", () => {
  let test: TestDatabase;
  let db: Database;
  let root: string;
  const agents: AgentTurnReactor[] = [];
  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
    root = await mkdtemp(join(tmpdir(), "ucch-retry-"));
  }, 180_000);
  afterEach(async () => {
    for (const agent of agents.splice(0)) await agent.killAll();
  });
  afterAll(async () => {
    await test?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function open(script: Script, waits: number[] = [20, 20, 20], wrap: (db: Database) => Database = (real) => real, reconnectMs?: number) {
    const seeded = await seedThread(db);
    const { threadId, projectId, userId } = seeded;
    const [row] = await db.select().from(threads).where(eq(threads.id, threadId));
    const tree = treeFor(root, projectId, row!);
    await mkdir(tree, { recursive: true });
    const person: Principal = { userId, sessionId: "person", scopes: ["read", "write", "exec"] };
    const asked: Asked[] = [];
    const errors: unknown[] = [];
    const card = (label: string) => ({ label, enabled: true, installed: true, authenticated: true, authMode: "subscription", models: [], modelsAuthoritative: false });
    const cards = { claude: card("Claude Code"), codex: card("Codex"), native: { ...card("Custom"), authenticated: false } };
    const providers = {
      cards: async () => cards,
      health: async () => cards,
      quotas: { get: async () => ({ status: "unavailable" }), record: () => {}, refused: () => {} },
      resolve: async (_subject: string, provider: string) => ({
        ctx: () => ({}),
        provider: {
          run: (input: { turnId: string; threadId: string; prompt: string }) => {
            const turn = { provider, prompt: input.prompt };
            asked.push(turn);
            const ids = { threadId: input.threadId, turnId: input.turnId };
            const outcome = script(turn, asked.length);
            return {
              events: (async function* (): AsyncGenerator<DomainEvent> {
                if (typeof outcome === "string" && outcome.startsWith("slow")) await sleep(150);
                yield { type: "session.opened", ...ids, provider, providerSessionId: "s1" } as unknown as DomainEvent;
                if (outcome && typeof outcome === "object") {
                  yield { type: "agent.tool_use", ...ids, toolUseId: `${input.turnId}-1`, name: "Bash", input: { command: "make" } };
                  yield { type: "agent.tool_result", ...ids, toolUseId: `${input.turnId}-1`, content: "no", isError: true, durationMs: 1 };
                }
                const error = outcome && typeof outcome === "object" ? outcome.after : outcome;
                if (error) yield { type: "agent.turn_failed", ...ids, error };
                else yield { type: "agent.turn_completed", ...ids, stopReason: "end_turn", usage: ZERO, costUsd: 0 };
              })(),
              interrupt: async () => {},
              kill: async () => {},
            };
          },
        },
      }),
    };
    const live = wrap(db);
    const store = new EventStore(live, new EventBus(), reconnectMs === undefined ? {} : { reconnectMs });
    const boot = () => {
      const driver = new RunDriver({
        db: live,
        store,
        workspace: async () => new HostExecutor(tree),
        dispatch: (principal, command) => engine.dispatch(principal, command),
        evaluator: new HarnessEvaluator(),
        onError: (error) => errors.push(error),
      });
      const agent = new AgentTurnReactor(live, store, {
        cliEnabled: true,
        workspaceRoot: root,
        providers,
        dispatch: (principal: Principal, command: Command) => engine.dispatch(principal, command),
        runs: driver,
        supervisor: false,
        defaultModel: "test/model",
        providerRetryMs: waits,
        saveRetryMs: 50,
      } as unknown as AgentOptions, (error) => errors.push(error));
      agents.push(agent);
      const engine: OrchestrationEngine = new OrchestrationEngine(live, store, {
        react: (command, events, principal) => {
          agent.react(command, events, principal);
          driver.react(command, events, principal);
        },
      });
      driver.bind(agent);
      return { agent, engine, driver };
    };
    const server = boot();
    const plain = new EventStore(db, new EventBus());
    const history = async () => (await plain.threadHistory(threadId)).map(({ event }) => event);
    const until = async (what: string, test: (events: DomainEvent[]) => boolean) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const events = await history();
        if (test(events)) return events;
        if (Date.now() > deadline) throw new Error(`never: ${what}; ${events.map((event) => event.type).join(" ")}; ${errors.map(String).join("; ")}`);
        await sleep(15);
      }
    };
    const send = (command: Command) => server.engine.dispatch(person, command);
    const say = (text: string, over: object = {}) => send({ type: "thread.send", threadId, text, provider: "claude", ...over });
    const thread = async () => (await db.select().from(threads).where(eq(threads.id, threadId)))[0]!;
    return { threadId, asked, errors, server, boot, until, history, send, say, thread };
  }

  const resumes = (events: DomainEvent[]) =>
    events.filter((event): event is Extract<DomainEvent, { type: "thread.resume_scheduled" }> => event.type === "thread.resume_scheduled");
  const ended = (events: DomainEvent[]) => events.some((event) => event.type === "agent.turn_completed");
  const cardOf = (events: DomainEvent[]) =>
    events.find((event): event is Extract<DomainEvent, { type: "agent.choice_requested" }> => event.type === "agent.choice_requested");

  it("is asked again, unchanged, until the provider answers", async () => {
    const run = await open((_turn, n) => (n < 3 ? DOWN : null));
    await run.say("Add the retry test", { plan: "draft" });
    const events = await run.until("the answer", ended);
    expect(events.filter((event) => event.type === "agent.turn_failed")).toMatchObject([
      { category: "transient", willRetry: true },
      { category: "transient", willRetry: true },
    ]);
    expect(resumes(events)).toMatchObject([
      { reason: "provider", attempts: 1, maxAttempts: 3, turn: { message: "Add the retry test", plan: "draft" } },
      { reason: "provider", attempts: 2, turn: { message: "Add the retry test", plan: "draft" } },
    ]);
    expect(run.asked).toHaveLength(3);
    expect(run.errors).toEqual([]);
  });

  it("carries on in its session, rather than starting over, once it had done something", async () => {
    const run = await open((_turn, n) => (n === 1 ? { after: DOWN } : null));
    await db.update(threads).set({ providerSessionId: "s1" }).where(eq(threads.id, run.threadId));
    await run.say("Deploy it");
    const events = await run.until("the answer", ended);
    expect(resumes(events)[0]!.turn.message).toContain("check whether it already went through");
  });

  it("asks the person when the tries run out, and tries again when they say so", async () => {
    let up = false;
    const run = await open(() => (up ? null : DOWN));
    await run.say("Go");
    const events = await run.until("the card", (all) => Boolean(cardOf(all)));
    expect(run.asked).toHaveLength(4);
    expect(events.findLast((event) => event.type === "agent.turn_failed")).not.toHaveProperty("willRetry");
    expect(cardOf(events)).toMatchObject({ kind: "provider_down", provider: "claude", options: [{ id: "again" }, { id: "codex" }, { id: "custom" }] });
    // Nothing more starts by itself.
    await sleep(150);
    expect(run.asked).toHaveLength(4);
    up = true;
    await run.send({ type: "thread.choice_reply", threadId: run.threadId, requestId: cardOf(events)!.requestId, optionId: "again" });
    await run.until("the answer", ended);
    expect(run.asked).toHaveLength(5);
  });

  it("is not tried again when that cannot help", async () => {
    for (const [error, category] of [["Invalid API key · Please run /login", "auth"], ["API Error: 400 invalid_request_error", "request"], ["something odd", "unknown"]] as const) {
      const run = await open(() => error);
      await run.say("Go");
      const events = await run.until("the failure", (all) => all.some((event) => event.type === "agent.turn_failed"));
      await sleep(80);
      expect(events.find((event) => event.type === "agent.turn_failed")).toMatchObject({ category });
      expect(run.asked).toHaveLength(1);
      expect(resumes(await run.history())).toEqual([]);
    }
  });

  it("does not start later once the person cancelled it, or said something else", async () => {
    const run = await open((_turn, n) => (n === 1 ? DOWN : null), [250]);
    await run.say("Go");
    const [resume] = resumes(await run.until("the wait", (all) => resumes(all).length > 0));
    expect((await run.send({ type: "thread.resume_update", threadId: run.threadId, resumeId: resume!.resumeId, at: null })).ok).toBe(true);
    await sleep(500);
    expect(run.asked).toHaveLength(1);

    const other = await open((_turn, n) => (n === 1 ? DOWN : null), [250]);
    await other.say("Go");
    await other.until("the wait", (all) => resumes(all).length > 0);
    await other.say("Do this instead");
    await other.until("the answer", ended);
    await sleep(500);
    expect(other.asked).toHaveLength(2);
    expect(other.asked[1]!.prompt).toContain("Do this instead");
  });

  it("still happens, with the same count, when the server restarts during the wait", async () => {
    const run = await open((_turn, n) => (n < 3 ? DOWN : null), [10, 400, 10]);
    await run.say("Go");
    await run.until("the second wait", (all) => resumes(all).length === 2);
    await run.server.agent.killAll();
    await run.boot().agent.rearmResumes();
    const events = await run.until("the answer", ended);
    expect(resumes(events).map((event) => event.attempts)).toEqual([1, 2]);
    expect(run.asked).toHaveLength(3);
  });

  it("is left for the next boot to carry on, not failed, when the server going down killed its agent", async () => {
    const run = await open(() => "slow: claude exited with signal SIGTERM");
    await run.say("Go");
    await run.until("the turn", (all) => all.some((event) => event.type === "turn.started"));
    await run.server.agent.killAll();
    await sleep(300);
    expect((await run.history()).some((event) => event.type === "agent.turn_failed")).toBe(false);
    const recovered = await recoverInterruptedTurns(db, new EventStore(db, new EventBus()), () => {});
    expect(recovered.continues.map((thread) => thread.id)).toContain(run.threadId);
  });

  it("leaves \"running\" and carries on when the database was away for longer than a write waits", async () => {
    let away = false;
    const outage = (real: Database) =>
      new Proxy(real, {
        get(target, property) {
          if (away && (property === "transaction" || property === "select" || property === "update")) {
            throw Object.assign(new Error("write CONNECTION_CLOSED db:5432"), { code: "CONNECTION_CLOSED" });
          }
          const value = (target as unknown as Record<PropertyKey, unknown>)[property];
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    const run = await open((_turn, n) => {
      if (n > 1) return null;
      away = true;
      setTimeout(() => (away = false), 700);
      return null;
    }, [20, 20, 20], outage, 100);
    await run.say("Go");
    await sleep(400);
    expect((await run.thread()).status).toBe("running");
    const events = await run.until("the answer", (all) => away === false && ended(all));
    // Its first answer was never stored: it failed, was closed, and went again.
    expect(events.filter((event) => event.type === "agent.turn_failed")).toMatchObject([{ category: "transient", willRetry: true }]);
    expect(run.asked).toHaveLength(2);
    expect((await run.thread()).status).toBe("idle");
  });

  it("moves a run to the other subscription once, then asks", async () => {
    const run = await open(() => DOWN, [10, 10]);
    expect((await run.send({ type: "run.start", threadId: run.threadId, goal: "Build it", autoApprove: true })).ok).toBe(true);
    const events = await run.until("the card", (all) => Boolean(cardOf(all)));
    const switched = events.filter((event) => event.type === "thread.harness_switched");
    expect(switched).toMatchObject([{ fromProvider: "claude", toProvider: "codex", reason: "provider", auto: true }]);
    expect(run.asked.map((turn) => turn.provider)).toEqual(["claude", "claude", "claude", "codex", "codex", "codex"]);
    const deadline = Date.now() + 5_000;
    let row = (await db.select().from(runs).where(eq(runs.threadId, run.threadId)))[0]!;
    while (row.waitReason !== "question" && Date.now() < deadline) {
      await sleep(20);
      row = (await db.select().from(runs).where(eq(runs.threadId, run.threadId)))[0]!;
    }
    // Not the work's fault: no strike towards the no-progress stop.
    expect(row).toMatchObject({ status: "waiting", waitReason: "question", stalledSessions: 0 });
    await sleep(150);
    expect(run.asked).toHaveLength(6);
  }, 30_000);
});
