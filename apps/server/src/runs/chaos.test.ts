import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { HostExecutor } from "@ucch/agent";
import { runs, threads, type Database } from "@ucch/db";
import type { Command, DomainEvent } from "@ucch/protocol";
import { treeFor } from "@ucch/workspace-fs/layout";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentTurnReactor, type AgentOptions } from "../agent.js";
import type { Principal } from "../auth.js";
import { EventBus } from "../bus.js";
import { applyProjection, OrchestrationEngine } from "../engine.js";
import { EventStore } from "../eventstore.js";
import { recoverInterruptedTurns } from "../restart-recovery.js";
import { RunDriver } from "./driver.js";
import { HarnessEvaluator } from "./evaluator.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./test-db.js";

/**
 * L3e (plan15): a run of three features, with the server killed and booted
 * again on the same database at random points -- in the middle of a turn,
 * while the harness checks a submitted feature (the run's gate), between two
 * sessions, while the run waits for a usage limit, and while it waits to try
 * a failing provider again. Each "server" is the
 * real engine, agent reactor and run driver; the model is a fake CLI that
 * plays the session it is given through the `run_*` tools. Killing one makes
 * its database handle refuse every further query, as a dead process's would,
 * and the next boot runs the same recovery `index.ts` does.
 *
 * It asserts that the run finishes, that no session index starts twice, and
 * that no passing feature goes back to open. 20 seeds; `UCCH_CHAOS_SEEDS`
 * sets how many, `UCCH_CHAOS_SEED` runs one, `UCCH_CHAOS_DEBUG=1` prints each
 * seed's run events.
 *
 * Not covered here: a background subagent across the kill. Its resume is L3a's
 * (`agent-messaging.test.ts`, `restart-recovery.test.ts`), and running one
 * needs the subagent runner's harness routing, which this fake does not stand up.
 */

const SEEDS = process.env.UCCH_CHAOS_SEED ? [Number(process.env.UCCH_CHAOS_SEED)] : Array.from({ length: Number(process.env.UCCH_CHAOS_SEEDS ?? 20) }, (_, i) => i + 1);
const ZERO = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
const KINDS = ["mid_turn", "mid_gate", "between_sessions", "limit_wait", "provider_wait"] as const;
type Kind = (typeof KINDS)[number];

/** Small and seeded: the same seed kills at the same points. */
function random(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** One line of a seed's story for `UCCH_CHAOS_DEBUG`: the run's events and the turns' ends. */
function storyLine(event: DomainEvent): string {
  if (event.type === "run.session_started") return `${event.type} #${event.index}`;
  if (event.type === "run.session_ended") return `${event.type} #${event.index} ${event.outcome}`;
  if (event.type === "run.waiting") return `${event.type} ${event.reason}`;
  if (event.type === "run.feature_changed") return `${event.type} ${event.change} ${event.feature.id}`;
  if (event.type.startsWith("run.") || event.type === "turn.started" || event.type === "agent.turn_completed" || event.type === "agent.turn_failed") return event.type;
  return "";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The database as a killed process has it: every new query fails. */
function mortal(db: Database, dead: () => boolean): Database {
  return new Proxy(db, {
    get(target, property) {
      if (dead()) throw new Error("this server is dead");
      const value = (target as unknown as Record<PropertyKey, unknown>)[property];
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe.skipIf(!TEST_DATABASE_AVAILABLE || SEEDS.length === 0)("a run that survives the server dying (plan15 L3e)", () => {
  let test: TestDatabase;
  let db: Database;
  let root: string;
  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
    root = await mkdtemp(join(tmpdir(), "ucch-chaos-"));
  }, 180_000);
  afterAll(async () => {
    await test?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it.each(SEEDS)("seed %i: finishes, starts no session twice, and never reopens a passing feature", async (seed) => {
    const rand = random(seed);
    const kind: Kind = KINDS[seed % KINDS.length]!;
    const seeded = await seedThread(db);
    const { threadId, projectId, userId } = seeded;
    const [row] = await db.select().from(threads).where(eq(threads.id, threadId));
    const tree = treeFor(root, projectId, row!);
    await mkdir(tree, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: tree });
    git("init", "-q");
    await writeFile(join(tree, "README.md"), "toy\n");
    git("add", "-A");
    git("commit", "-qm", "first");
    const person: Principal = { userId, sessionId: "person", scopes: ["read", "write", "exec"] };

    /** What the next kill waits for, set by the scenario; a random kill comes on top. */
    const trigger: { armed: Kind | null; fire?: () => void } = { armed: kind };
    let limited = false;
    let outages = 0;
    /** The feature the last session was given: its message is still in the conversation a continue resumes. */
    let given: string | undefined;
    const errors: unknown[] = [];

    interface Server {
      dead: boolean;
      store: EventStore;
      engine: OrchestrationEngine;
      agent: AgentTurnReactor;
      driver: RunDriver;
    }
    let server: Server;

    /** The fake CLI: plays the session in its prompt through the run tools, and dies with its server. */
    const providers = (owner: () => Server) => ({
      resolve: async () => ({
        ctx: () => ({}),
        provider: {
          run: (input: { turnId: string; threadId: string; prompt: string }) => {
            const self = owner();
            let killed = false;
            const tool = async (name: string, args: Record<string, unknown> = {}) => {
              if (killed || self.dead) throw new Error("killed");
              const outcome = await self.agent.collaboration({ threadId: input.threadId, turnId: input.turnId }, name, args);
              return "text" in outcome ? outcome.text : `error: ${outcome.error}`;
            };
            const events = async function* (): AsyncGenerator<DomainEvent> {
              const { turnId } = input;
              const prompt = input.prompt;
              if (prompt.includes("This is the planning session")) {
                await tool("run_features_propose", {
                  changes: [1, 2, 3].map((n) => ({ op: "add", title: `Feature ${n}`, priority: n, acceptance_commands: ["sleep 0.15"] })),
                });
                yield { type: "agent.turn_completed", threadId: input.threadId, turnId, stopReason: "end_turn", usage: ZERO, costUsd: 0.01 };
                return;
              }
              // Once a seed, a usage limit with no other account: the run waits for the reset.
              if (kind === "limit_wait" && !limited && !prompt.includes("planning")) {
                limited = true;
                const resetsAt = new Date(Date.now() + 60_000).toISOString();
                yield { type: "agent.rate_limit", threadId: input.threadId, turnId, provider: "claude", status: "rejected", resetsAt, windows: [] };
                yield { type: "agent.turn_failed", threadId: input.threadId, turnId, error: "usage limit", limit: true };
                return;
              }
              // The provider is down for a while: tried again by itself, across the kill too.
              if (kind === "provider_wait" && outages < 3) {
                outages++;
                yield { type: "agent.turn_failed", threadId: input.threadId, turnId, error: "API Error: 529 Overloaded" };
                return;
              }
              const named = /This session: (f-\d+)/.exec(prompt)?.[1];
              const status = await tool("run_status");
              // A session's own feature, or on a continue the one it had in hand: one feature a session.
              // Killed before it claimed that one, the feature is still open.
              if (named) given = named;
              const id = named ?? /- (f-\d+) \[in_progress\]/.exec(status)?.[1] ?? (given && status.includes(`- ${given} [open]`) ? given : undefined);
              if (!id) {
                yield { type: "agent.turn_completed", threadId: input.threadId, turnId, stopReason: "end_turn", usage: ZERO, costUsd: 0.01 };
                return;
              }
              await tool("run_feature_claim", { id });
              for (let step = 0; step < 3; step++) {
                const toolUseId = `${turnId.slice(0, 8)}-${step}`;
                yield { type: "agent.tool_use", threadId: input.threadId, turnId, toolUseId, name: "Bash", input: { command: "work" } };
                if (trigger.armed === "mid_turn" && step === 1) trigger.fire?.();
                await sleep(20 + Math.floor(rand() * 40));
                if (killed) return;
                yield { type: "agent.tool_result", threadId: input.threadId, turnId, toolUseId, content: "ok", isError: false, durationMs: 20 };
              }
              if (trigger.armed === "mid_gate") setTimeout(() => trigger.fire?.(), 60);
              await tool("run_feature_submit", { id, summary: "done" });
              // The session is over once this goes out: soon after, the driver is between sessions.
              if (trigger.armed === "between_sessions") setTimeout(() => trigger.fire?.(), 5 + Math.floor(rand() * 40));
              yield { type: "agent.turn_completed", threadId: input.threadId, turnId, stopReason: "end_turn", usage: ZERO, costUsd: 0.01 };
            };
            const stream = events();
            return {
              events: (async function* () {
                try {
                  for await (const event of stream) {
                    if (killed) return;
                    yield event;
                  }
                } catch (error) {
                  if (!killed) throw error;
                }
              })(),
              interrupt: async () => {
                killed = true;
              },
              kill: async () => {
                killed = true;
              },
            };
          },
        },
      }),
    });

    const boot = async (first: boolean): Promise<Server> => {
      const self = { dead: false } as Server;
      const live = mortal(db, () => self.dead);
      const store = new EventStore(live, new EventBus());
      const onError = (error: unknown) => {
        if (!self.dead && !String(error).includes("dead") && !String(error).includes("killed")) errors.push(error);
      };
      if (!first) {
        // As `index.ts` boots: close what the restart cut off, release what was queued.
        const recovered = await recoverInterruptedTurns(live, store, onError);
        const [queued] = await live.select({ status: threads.status }).from(threads).where(eq(threads.id, threadId));
        if (queued?.status === "queued") {
          const event: DomainEvent[] = [{ type: "turn.dequeued", threadId, reason: "restart" }];
          await store.append({ projectId, threadId }, event, (tx) => applyProjection(tx, event, null));
        }
        self.store = store;
        Object.assign(self, wire(self, live, store, onError));
        await Promise.allSettled(recovered.continues.map((thread) =>
          self.agent.scheduleContinue(thread.id, "restart", {}, { attempts: thread.attempts, firstAttemptAt: thread.firstAttemptAt })));
        await self.agent.rearmResumes();
        await self.driver.recover();
        self.driver.start();
        return self;
      }
      self.store = store;
      Object.assign(self, wire(self, live, store, onError));
      self.driver.start();
      return self;
    };

    const wire = (self: Server, live: Database, store: EventStore, onError: (error: unknown) => void) => {
      const driver = new RunDriver({
        db: live,
        store,
        workspace: async () => new HostExecutor(tree),
        dispatch: (principal, command) => engine.dispatch(principal, command),
        evaluator: new HarnessEvaluator(),
        onError,
        tickMs: 150,
        tickGraceMs: 300,
      });
      const agent = new AgentTurnReactor(live, store, {
        cliEnabled: true,
        workspaceRoot: root,
        providers: providers(() => self),
        dispatch: (principal: Principal, command: Command) => engine.dispatch(principal, command),
        runs: driver,
        supervisor: false,
        providerRetryMs: Array.from({ length: 9 }, () => 150),
        defaultModel: "test/model",
        secretKey: undefined,
      } as unknown as AgentOptions, onError);
      const engine: OrchestrationEngine = new OrchestrationEngine(live, store, {
        react: (command, events, principal) => {
          agent.react(command, events, principal);
          driver.react(command, events, principal);
        },
      });
      driver.bind(agent);
      return { engine, agent, driver };
    };

    const kill = async () => {
      server.dead = true;
      server.driver.stop();
      await server.agent.killAll().catch(() => {});
      await sleep(30);
    };

    server = await boot(true);
    const started = await server.engine.dispatch(person, { type: "run.start", threadId, goal: "Three small features", autoApprove: true });
    expect(started.ok).toBe(true);

    let kills = 0;
    let scenarioKilled = false;
    const deadline = Date.now() + 90_000;
    let killNow = false;
    trigger.fire = () => {
      killNow = true;
    };
    for (;;) {
      const [run] = await db.select().from(runs).where(eq(runs.threadId, threadId));
      if (run?.status === "done" || run?.status === "failed" || run?.status === "stopped") break;
      if (Date.now() > deadline) throw new Error(`seed ${seed}: the run did not finish (${run?.status} ${run?.waitReason ?? ""}, ${kills} kills): ${errors.map(String).join("; ")}`);
      const [thread] = await db.select({ status: threads.status, resume: threads.scheduledResume }).from(threads).where(eq(threads.id, threadId));
      // The scenario's own point the fake cannot fire: the limit's wait.
      if (trigger.armed === "limit_wait" && thread?.resume?.reason === "limit") killNow = true;
      if (trigger.armed === "provider_wait" && thread?.resume?.reason === "provider") killNow = true;
      // And now and then anywhere at all.
      if (!killNow && !trigger.armed && kills < 4 && rand() < 0.04) killNow = true;
      if (killNow) {
        killNow = false;
        if (trigger.armed) {
          trigger.armed = null;
          scenarioKilled = true;
        }
        await kill();
        kills++;
        server = await boot(false);
        // The person answers the limit card's question for it: carry on now rather than at the reset.
        const [after] = await db.select({ resume: threads.scheduledResume }).from(threads).where(eq(threads.id, threadId));
        if (after?.resume?.reason === "limit") {
          await server.engine.dispatch(person, { type: "thread.resume_update", threadId, resumeId: after.resume.resumeId, at: new Date(Date.now() + 100).toISOString() });
        }
        continue;
      }
      // A limit wait no kill came for: the person moves it to now the same way.
      if (thread?.resume?.reason === "limit" && Date.parse(thread.resume.at) - Date.now() > 1_000) {
        await server.engine.dispatch(person, { type: "thread.resume_update", threadId, resumeId: thread.resume.resumeId, at: new Date(Date.now() + 100).toISOString() });
      }
      await sleep(25);
    }
    await kill();

    const history = (await new EventStore(db, new EventBus()).threadHistory(threadId)).map((stored) => stored.event);
    const [run] = await db.select().from(runs).where(eq(runs.threadId, threadId));
    expect(run!.status, `seed ${seed} (${kind}, ${kills} kills)`).toBe("done");
    if (process.env.UCCH_CHAOS_DEBUG) console.log(`seed ${seed} (${kind}, ${kills} kills)\n${history.map(storyLine).filter(Boolean).join("\n")}`);
    expect(scenarioKilled, `seed ${seed}: the ${kind} kill came`).toBe(true);

    const indices = history.filter((event) => event.type === "run.session_started").map((event) => (event as { index: number }).index);
    expect(new Set(indices).size, `seed ${seed}: session indices ${indices.join(",")}`).toBe(indices.length);

    const passed = new Set<string>();
    for (const event of history) {
      if (event.type !== "run.feature_changed") continue;
      if (passed.has(event.feature.id)) expect(event.feature.status, `seed ${seed}: ${event.feature.id} after passing`).not.toBe("open");
      if (event.feature.status === "passing") passed.add(event.feature.id);
    }
    expect(passed.size).toBe(3);
    expect(errors.filter((error) => !/conflict|already has a turn|not live|already started|has already run/i.test(String(error)))).toEqual([]);
  }, 120_000);
});
