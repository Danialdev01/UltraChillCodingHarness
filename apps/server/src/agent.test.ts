import { memorySkillStore } from "./skills.test-support.js";
import { hashSkill } from "./skills.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@ucch/db";
import { DEFAULT_MODE_RULES, DESIGN_QUALITY_RULES, TOKEN_RULES, DomainEvent, LONG_TASK_RULES, HANDOFF_CAP_TOKENS, UCCH_SUBAGENT_RULES, UCCH_WORKING_RULES, WIDGET_PROMPT, WIDGET_TURN_NUDGE, UCCH_AGENT_GUIDE, UCCH_AGENT_UNAVAILABLE_NOTE, type Command } from "@ucch/protocol";
import {
  ClaudeNormaliser,
  createProviders,
  forbiddenEnvFor,
  forbiddenEnvPresent,
  HostProcessHost,
  ompBridgeGuide,
  OmpProvider,
  type AgentProvider,
  type AgentRun,
  type OmpAskInput,
  type ProviderRunInput,
  type WarmRun,
} from "@ucch/providers";
import {
  AgentTurnReactor,
  antigravityPromptNeedsPerson,
  claudePromptNeedsPerson,
  latestProposedPlan,
  planRoundIn,
  ompInstructions,
  resolveModel,
  resolveProvider,
  shouldRecheckStack,
  sinceCleared,
  turnKindOf,
  type AgentOptions,
} from "./agent.js";
import type { Principal } from "./auth.js";
import { SessionQueue, type FollowupRequest } from "./session-queue.js";
import type { Config } from "./config.js";
import { encryptSecret } from "./crypto.js";
import { RETAIN_PROMPT } from "./omp-memory.js";
import { readProjectKnowledge } from "./dev-database.js";
import type { EventStore } from "./eventstore.js";
import { ProviderService } from "./providers.js";
import { TurnScheduler } from "./turn-scheduler.js";
import { registry as metrics } from "./metrics.js";

describe("resolveModel", () => {
  const SERVER = "anthropic/claude-sonnet-5";
  const ACCOUNT = "openai/gpt-5";

  it("uses what the turn asked for, over both defaults", () => {
    expect(resolveModel("x-ai/grok-4", ACCOUNT, SERVER)).toBe("x-ai/grok-4");
  });

  it("falls back to the account's default from Settings", () => {
    // A turn that names no model -- another client, or one the harness starts.
    expect(resolveModel(undefined, ACCOUNT, SERVER)).toBe(ACCOUNT);
  });

  it("falls back to the server's default when the account has chosen none", () => {
    expect(resolveModel(undefined, null, SERVER)).toBe(SERVER);
  });

  it("treats an empty choice as no choice", () => {
    // A cleared field arrives as "", and a turn billed to the model id "" fails
    // at OpenRouter with an error nobody can place.
    expect(resolveModel("", ACCOUNT, SERVER)).toBe(ACCOUNT);
    expect(resolveModel("   ", "", SERVER)).toBe(SERVER);
    expect(resolveModel(undefined, "  ", SERVER)).toBe(SERVER);
  });

  it("trims a model id rather than sending one with spaces on it", () => {
    expect(resolveModel(" openai/gpt-5 ", null, SERVER)).toBe("openai/gpt-5");
  });
});

describe("Antigravity provider resolution (plan11)", () => {
  it("keeps an Antigravity thread on Antigravity", () => {
    expect(resolveProvider(undefined, "antigravity", "claude")).toBe("antigravity");
    expect(resolveProvider("claude", "antigravity", null, { antigravityEnabled: false })).toBe("antigravity");
  });

  it("uses an Antigravity default only while the pilot is on, and falls back as before when it is not", () => {
    expect(resolveProvider(undefined, null, "antigravity", { antigravityEnabled: true })).toBe("antigravity");
    expect(resolveProvider(undefined, null, "antigravity", { antigravityEnabled: false })).toBe("native");
    expect(resolveProvider(undefined, null, "antigravity", { antigravityEnabled: false, ompEnabled: true })).toBe("omp");
    expect(resolveProvider(undefined, null, "claude", { antigravityEnabled: false })).toBe("claude");
  });
});

describe("antigravityPromptNeedsPerson", () => {
  const ask = (kind: string, input?: unknown) => ({ kind, title: "t", input: input ?? null });

  it("asks about every edit unless all is allowed", () => {
    for (const kind of ["edit", "delete", "move"]) {
      expect(antigravityPromptNeedsPerson("strict", ask(kind))).toBe(true);
      expect(antigravityPromptNeedsPerson("normal", ask(kind))).toBe(true);
      expect(antigravityPromptNeedsPerson("allow_all", ask(kind))).toBe(false);
    }
  });

  it("judges a command by what it runs", () => {
    expect(antigravityPromptNeedsPerson("normal", ask("execute", { CommandLine: "ls -la" }))).toBe(false);
    expect(antigravityPromptNeedsPerson("normal", ask("execute", { CommandLine: "rm -rf /" }))).toBe(true);
    expect(antigravityPromptNeedsPerson("strict", ask("execute", { command: "ls" }))).toBe(true);
  });

  it("never asks about reads, and asks under Strict about anything it does not know", () => {
    expect(antigravityPromptNeedsPerson("strict", ask("read"))).toBe(false);
    expect(antigravityPromptNeedsPerson("normal", ask("search"))).toBe(false);
    expect(antigravityPromptNeedsPerson("strict", ask("fetch"))).toBe(true);
    expect(antigravityPromptNeedsPerson("strict", null)).toBe(true);
  });
});

describe("resolveProvider", () => {
  it("keeps a bound thread on its provider whatever was asked", () => {
    expect(resolveProvider("codex", "claude", "native")).toBe("claude");
    expect(resolveProvider(undefined, "codex", "claude")).toBe("codex");
  });

  it("takes the turn's request over the account default", () => {
    expect(resolveProvider("codex", null, "claude")).toBe("codex");
  });

  it("falls back to the account default, then the native loop", () => {
    expect(resolveProvider(undefined, null, "claude")).toBe("claude");
    expect(resolveProvider(undefined, null, null)).toBe("native");
  });

  it("ignores a value it does not know", () => {
    // A column written by a future version, or a hand-edited row.
    expect(resolveProvider(undefined, "gemini", null)).toBe("native");
  });

  describe("with OMP_ENABLED", () => {
    // bound, requested, account default -> without the flag, with it.
    const table: [string | null, "native" | "claude" | "codex" | "omp" | undefined, string | null, string, string][] = [
      // Unbound: whatever would start on the native loop starts on OMP.
      [null, undefined, null, "native", "omp"],
      [null, "native", null, "native", "omp"],
      [null, undefined, "native", "native", "omp"],
      [null, "native", "claude", "native", "omp"],
      [null, undefined, "gemini", "native", "omp"],
      // Unbound, and something else chosen: the flag changes nothing.
      [null, "claude", null, "claude", "claude"],
      [null, "codex", "native", "codex", "codex"],
      [null, undefined, "claude", "claude", "claude"],
      [null, undefined, "omp", "omp", "omp"],
      [null, "omp", null, "omp", "omp"],
      // Bound: the binding wins, a native thread included.
      ["native", undefined, null, "native", "native"],
      ["native", "native", "omp", "native", "native"],
      ["claude", undefined, "native", "claude", "claude"],
      ["codex", "codex", null, "codex", "codex"],
      ["omp", undefined, "native", "omp", "omp"],
      // A binding it does not know is no binding.
      ["gemini", undefined, null, "native", "omp"],
    ];

    it.each(table)("bound %s, asked %s, default %s: %s, or %s with the flag", (bound, requested, fallback, off, on) => {
      expect(resolveProvider(requested, bound, fallback)).toBe(off);
      expect(resolveProvider(requested, bound, fallback, { ompEnabled: false })).toBe(off);
      expect(resolveProvider(requested, bound, fallback, { ompEnabled: true })).toBe(on);
    });
  });
});

describe("turnKindOf", () => {
  it("counts each provider's turns against its own limit", () => {
    expect(["native", "claude", "codex", "omp"].map((id) => turnKindOf(id as never))).toEqual(["native", "cli", "cli", "omp"]);
  });
});

describe("ompInstructions", () => {
  it("puts the project's knowledge first, then UCCH's rules", () => {
    const text = ompInstructions("# Project\nUses pnpm.\n");
    expect(text.startsWith(`# Project\nUses pnpm.\n\n${UCCH_WORKING_RULES}\n\n${DEFAULT_MODE_RULES}`)).toBe(true);
    expect(text).toContain("Never commit or push");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("is UCCH's rules alone when the project has no knowledge", () => {
    expect(ompInstructions(null).startsWith("## Working in UCCH\n")).toBe(true);
  });

  it("leaves the default-mode rules off a plan draft, and adds the subagent's rules to a subagent", () => {
    expect(ompInstructions(null, undefined, { planDraft: true })).not.toContain(DEFAULT_MODE_RULES);
    expect(ompInstructions(null, undefined, { subagent: true })).toContain(UCCH_SUBAGENT_RULES);
    expect(ompInstructions(null)).not.toContain(UCCH_SUBAGENT_RULES);
  });
});

describe("shouldRecheckStack", () => {
  it("looks again after every fifth turn of the project", () => {
    expect([1, 2, 3, 4, 5, 6, 9, 10, 15].filter(shouldRecheckStack)).toEqual([5, 10, 15]);
  });

  it("never on a project with no turns", () => {
    expect(shouldRecheckStack(0)).toBe(false);
  });
});

const USER = "11111111-1111-1111-1111-111111111111";
const PROJECT = "33333333-3333-3333-3333-333333333333";
const THREAD = "44444444-4444-4444-4444-444444444444";
const thread = {
  id: THREAD,
  projectId: PROJECT,
  hash: "abcdef123456",
  branch: null,
  createdByUserId: USER,
  credentialUserId: USER,
  credentialSource: null,
  provider: null,
  providerSessionId: null,
};
const owner = { creator: USER, workspaceId: "w", policy: "member", workspaceKey: null };
const person = { id: USER, openrouterKeyEncrypted: null, defaultModel: null, defaultProvider: null, agentPermissionMode: null };

/**
 * The reactor against a database that answers its selects in order, and
 * a store that records what is appended instead of writing it.
 */
/** A `db.update` that writes nothing. */
const noUpdate = () => ({ set: () => ({ where: () => Promise.resolve([]) }) });

function reactor(...rows: unknown[][]) {
  return reactorWith({}, ...rows);
}

function reactorWith(extra: Partial<AgentOptions>, ...rows: unknown[][]) {
  const appended: DomainEvent[][] = [];
  const next = () => Promise.resolve(rows.shift() ?? []);
  const chain: Record<string, unknown> = {};
  for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
  chain.limit = next;
  chain.then = (resolve: (value: unknown) => void, reject: (error: unknown) => void) => next().then(resolve, reject);
  // Writes the reactor makes on its own (a session's prefix, an idle compaction's due time) go nowhere.
  const db = { select: () => chain, update: noUpdate } as unknown as Database;
  /** The thread's log as `threadHistory` reads it; empty unless a test fills it. */
  const history: DomainEvent[] = [];
  const store = {
    append: async (_target: unknown, batch: DomainEvent[]) => {
      appended.push(batch);
      return [];
    },
    threadHistory: async () => history.map((event, i) => ({ id: String(i), threadId: THREAD, projectId: PROJECT, seq: i, createdAt: "", event })),
  } as unknown as EventStore;
  const options = { workspaceRoot: "/nonexistent-ucch-test-root", ...extra } as unknown as AgentOptions;
  const errors: unknown[] = [];
  return { rows, agent: new AgentTurnReactor(db, store, options, (error) => errors.push(error)), appended, errors, history };
}

const send: Command = { type: "thread.send", threadId: THREAD, text: "hi" };
const message: DomainEvent = { type: "user.message", threadId: THREAD, text: "hi" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a queued message that never becomes a turn", () => {
  it("is released when the agent cannot start it", async () => {
    // The thread is there; its project is not.
    const { agent, appended } = reactor([thread], []);
    agent.react(send, [message]);
    await settle();
    expect(appended).toEqual([[{ type: "turn.dequeued", threadId: THREAD, reason: "error" }]]);
  });

  it("is released, and never opened, when it is cancelled while it waits", async () => {
    const { agent, appended } = reactor([thread], [{ stack: null }], [owner], [person]);
    agent.react(send, [message]);
    // Straight after the send, before the turn has read anything.
    agent.react({ type: "thread.cancel", threadId: THREAD }, []);
    await settle();
    expect(appended).toEqual([[{ type: "turn.dequeued", threadId: THREAD, reason: "cancelled" }]]);
    expect(agent.activeTurns).toBe(0);
  });

  it("leaves nothing to release when the thread itself is gone", async () => {
    const { agent, appended } = reactor([]);
    agent.react(send, [message]);
    await settle();
    expect(appended).toEqual([]);
  });
});

describe("a turn over the server's limits", () => {
  /** A scheduler with its one CLI slot taken by somebody else's turn. */
  async function full() {
    const scheduler = new TurnScheduler({ cliPerUser: 2, cliTotal: 1, nativeTotal: 1 });
    const release = await scheduler.acquire({ ownerId: "someone-else", kind: "cli", threadId: "elsewhere" });
    return { scheduler, release };
  }
  const claude: Command = { type: "thread.send", threadId: THREAD, text: "hi", provider: "claude" };
  const completed = (turnId: string): DomainEvent => ({
    type: "agent.turn_completed",
    threadId: THREAD,
    turnId,
    stopReason: "end_turn",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    costUsd: 0,
  });

  it("waits, saying how many are ahead, and is never opened if cancelled meanwhile", async () => {
    const { scheduler } = await full();
    const { agent, appended } = reactorWith({ scheduler, cliEnabled: true }, [thread], [{ stack: null }], [owner], [person]);
    agent.react(claude, [message]);
    await settle();
    expect(appended).toEqual([[{ type: "agent.queued", threadId: THREAD, ahead: 0, reason: "server" }]]);
    expect(scheduler.aheadOf(THREAD)).toBe(0);
    agent.react({ type: "thread.cancel", threadId: THREAD }, []);
    await settle();
    expect(appended.slice(1)).toEqual([[{ type: "turn.dequeued", threadId: THREAD, reason: "cancelled" }]]);
    expect(scheduler.stats().waiting.cli).toBe(0);
  });

  it("opens when a slot frees, and gives it back when it ends", async () => {
    const { scheduler, release } = await full();
    const root = await mkdtemp(join(tmpdir(), "ucch-agent-"));
    try {
      const providers = {
        resolve: async () => ({
          ctx: () => ({}),
          provider: {
            run: (input: { turnId: string }) => ({
              events: (async function* () {
                yield completed(input.turnId);
              })(),
              interrupt: async () => {},
              kill: async () => {},
            }),
          },
        }),
      } as unknown as AgentOptions["providers"];
      const { agent, appended } = reactorWith(
        { scheduler, cliEnabled: true, workspaceRoot: root, providers },
        [thread],
        [{ stack: null }],
        [owner],
        [person],
      );
      agent.react(claude, [message]);
      await settle();
      expect(appended.flat().map((event) => event.type)).toEqual(["agent.queued"]);
      release();
      const deadline = Date.now() + 2_000;
      while (!appended.flat().some((event) => event.type === "agent.turn_completed") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(appended.flat().map((event) => event.type)).toEqual([
        "agent.queued",
        "turn.started",
        // UCCH's rules, the widget rules and the runtime info (`cli-instructions.ts`),
        // and the session prefix's hash (plan2 §2.3).
        "context.injected",
        "context.injected",
        "context.injected",
        "context.injected",
        "agent.turn_completed",
      ]);
      expect(scheduler.stats().running.cli).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("steering a turn", () => {
  const claude: Command = { type: "thread.send", threadId: THREAD, text: "hi", provider: "claude" };
  const steer = (text: string): [Command, DomainEvent[]] => [
    { type: "thread.steer", threadId: THREAD, text },
    [{ type: "user.steered", threadId: THREAD, messageId: `9999999${text.length}-9999-4999-8999-999999999999`.slice(-36), text }],
  ];
  const completed = (turnId: string): DomainEvent => ({
    type: "agent.turn_completed",
    threadId: THREAD,
    turnId,
    stopReason: "end_turn",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    costUsd: 0,
  });

  /**
   * A CLI turn that runs until `finish` is called, against a database that
   * answers the turn's selects in order and every later one with the thread.
   */
  async function steerable(options: { takesInput: boolean; governor?: unknown; finishesAnyway?: boolean; tool?: Promise<void>; skillStore?: AgentOptions["skillStore"]; prompts?: string[]; envUse?: AgentOptions["envUse"] }) {
    const root = await mkdtemp(join(tmpdir(), "ucch-agent-"));
    const steered: string[] = [];
    let finish = () => {};
    const done = new Promise<void>((resolve) => (finish = resolve));
    let interrupted = false;
    const providers = {
      resolve: async () => ({
        ctx: () => ({}),
        provider: {
          run: (input: { turnId: string; prompt?: string }) => ({
            ...(options.prompts?.push(input.prompt ?? ""), {}),
            events: (async function* () {
              if (options.tool) {
                yield { type: "agent.tool_use", threadId: THREAD, turnId: input.turnId, toolUseId: "tool-1", name: "Bash", input: {} } as DomainEvent;
                await options.tool;
                yield { type: "agent.tool_result", threadId: THREAD, turnId: input.turnId, toolUseId: "tool-1", content: "ok", isError: false } as DomainEvent;
              }
              await done;
              yield { ...completed(input.turnId), ...(interrupted && !options.finishesAnyway ? { stopReason: "cancelled" } : {}) };
            })(),
            ...(options.takesInput ? { steer: (text: string) => (steered.push(text), true) } : {}),
            interrupt: async () => {
              interrupted = true;
              finish();
            },
            kill: async () => {},
          }),
        },
      }),
    } as unknown as AgentOptions["providers"];
    const dispatched: Command[] = [];
    const dispatch = async (_principal: unknown, command: Command) => {
      dispatched.push(command);
      return { ok: true, events: [] };
    };
    const rows: unknown[][] = [[thread], [{ stack: null }], [owner], [person]];
    const appended: DomainEvent[][] = [];
    const chain: Record<string, unknown> = {};
    const next = () => Promise.resolve(rows.shift() ?? [options.governor ? { ...thread, ...person, provider: "claude" } : thread]);
    for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
    chain.limit = next;
    chain.then = (resolve: (value: unknown) => void, reject: (error: unknown) => void) => next().then(resolve, reject);
    const db = { select: () => chain, update: noUpdate } as unknown as Database;
    const store = {
      append: async (_target: unknown, batch: DomainEvent[]) => {
        appended.push(batch);
        return [];
      },
      threadHistory: async () => [],
    } as unknown as EventStore;
    const errors: unknown[] = [];
    const agent = new AgentTurnReactor(db, store, { cliEnabled: true, workspaceRoot: root, providers, dispatch, governor: options.governor, skillStore: options.skillStore, envUse: options.envUse } as unknown as AgentOptions, (error) => errors.push(error));
    const until = async (seen: (events: DomainEvent[]) => boolean) => {
      const deadline = Date.now() + 2_000;
      while (!seen(appended.flat()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const delivered = () => appended.flat().filter((event) => event.type === "steer.delivered");
    return { agent, steered, finish, dispatched, appended, until, delivered, errors, cleanup: () => rm(root, { recursive: true, force: true }) };
  }

  it.each([
    { finishesAnyway: false, stopReason: "paused", continues: 1 },
    // It was done before the stop reached it: nothing to continue, so nothing waits as "Paused".
    { finishesAnyway: true, stopReason: "end_turn", continues: 0 },
  ])("stopped for the server's resources: ends $stopReason, $continues continue scheduled", async ({ finishesAnyway, stopReason, continues }) => {
    let governed: { checkpointStop: (reason: "cpu") => void } | undefined;
    const governor = {
      register: (turn: typeof governed) => ((governed = turn), () => {}),
      roomToContinue: () => false,
    };
    const t = await steerable({ takesInput: false, governor, finishesAnyway });
    try {
      t.agent.react(claude, [message]);
      await t.until((events) => events.some((event) => event.type === "turn.started"));
      governed!.checkpointStop("cpu");
      await t.until((events) => events.some((event) => event.type === "agent.turn_completed"));
      await settle();
      expect(t.appended.flat().find((event) => event.type === "agent.turn_completed")).toMatchObject({ stopReason });
      expect(t.appended.flat().filter((event) => event.type === "thread.resume_scheduled")).toHaveLength(continues);
    } finally {
      await t.agent.killAll();
      await t.cleanup();
    }
  });

  it("drains on shutdown: waits for an open tool call to end, then reports the turn left running (plan15 L3d)", async () => {
    let toolDone = () => {};
    const tool = new Promise<void>((resolve) => (toolDone = resolve));
    const t = await steerable({ takesInput: false, tool });
    try {
      expect(await t.agent.drain(50)).toEqual({ running: [], atBoundary: true });
      t.agent.react(claude, [message]);
      await t.until((events) => events.some((event) => event.type === "agent.tool_use"));
      // Out of time with the command still open: not at a boundary.
      expect(await t.agent.drain(50)).toEqual({ running: [THREAD], atBoundary: false });
      setTimeout(toolDone, 100);
      const started = Date.now();
      // The command ends within the window: the drain returns then, not at its deadline.
      expect(await t.agent.drain(10_000)).toEqual({ running: [THREAD], atBoundary: true });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      t.finish();
      await t.agent.killAll();
      await t.cleanup();
    }
  });

  it("attaches the skills a person's /word and trigger words ask for, to a CLI's prompt and its steering", async () => {
    const { store } = memorySkillStore();
    for (const [name, trigger] of [["deploy", "shipit"], ["review", "lgtm"]] as const) {
      const fields = { name, description: name, body: `${name} body` };
      await store.insert(USER, { ...fields, trigger, auditStatus: "passed", contentHash: hashSkill(fields, []) }, []);
    }
    const prompts: string[] = [];
    const t = await steerable({ takesInput: true, skillStore: store, prompts });
    const who = { userId: USER, sessionId: "web", scopes: ["exec" as const] };
    try {
      t.agent.react(claude, [{ type: "user.message", threadId: THREAD, text: "/shipit to staging" }], who);
      await t.until((events) => events.some((event) => event.type === "turn.started"));
      for (let i = 0; i < 50 && !prompts.length; i++) await settle();
      expect(prompts[0]).toContain("deploy body");
      expect(prompts[0]).toContain('Use the skill "deploy": to staging');
      expect(prompts[0]).not.toContain("/shipit");
      const [command, events] = steer("then lgtm");
      t.agent.react(command, events, who);
      await t.until((all) => all.some((event) => event.type === "steer.delivered"));
      expect(t.steered[0]).toContain("review body");
      expect(t.steered[0]).toContain("then lgtm");
    } finally {
      t.finish();
      await t.agent.killAll();
      await t.cleanup();
    }
  });

  it("finds a task's skills in the plan the pipeline hands over, and not in the rest of its prompt", async () => {
    const { store } = memorySkillStore();
    for (const name of ["deploy", "review"]) {
      const fields = { name, description: name, body: `${name} body` };
      await store.insert(USER, { ...fields, trigger: null, auditStatus: "passed", contentHash: hashSkill(fields, []) }, []);
    }
    const prompts: string[] = [];
    const t = await steerable({ takesInput: true, skillStore: store, prompts });
    const plan = "# Task: Ship\n\n## Plan\nBuild it, then /deploy";
    const pipeline = { userId: USER, sessionId: "task-pipeline", scopes: ["exec" as const], skillText: plan };
    try {
      t.agent.react(claude, [{ type: "user.message", threadId: THREAD, text: `${plan}\n\n## Project documentation\nAlways /review` }], pipeline);
      await t.until((events) => events.some((event) => event.type === "turn.started"));
      for (let i = 0; i < 50 && !prompts.length; i++) await settle();
      expect(prompts[0]).toContain("deploy body");
      expect(prompts[0]).not.toContain("review body");
      expect(prompts[0]).toContain("Build it, then /deploy\n\n## Project documentation");
    } finally {
      t.finish();
      await t.agent.killAll();
      await t.cleanup();
    }
  });

  it("answers a skill's card without allowing anything else", async () => {
    const { store, grants } = memorySkillStore();
    const fields = { name: "deploy", description: "d", body: "deploy body" };
    await store.insert(USER, { ...fields, auditStatus: "passed", contentHash: hashSkill(fields, []) }, []);
    await store.setUserMode(USER, "permission");
    const built = reactorWith({ skillStore: store }, ...Array.from({ length: 8 }, () => [thread]));
    const call = built.agent.collaboration({ threadId: THREAD, turnId: "55555555-5555-4555-8555-555555555555", ownerId: USER }, "use_skill", { name: "deploy" });
    const card = () => built.appended.flat().find((event) => event.type === "agent.permission_requested");
    for (let i = 0; i < 50 && !card(); i++) await settle();
    const asked = card();
    expect(asked).toMatchObject({ toolName: "use_skill", input: { skill: "deploy", description: "d", trigger: null } });
    const requestId = asked?.type === "agent.permission_requested" ? asked.requestId : "";
    built.agent.react({ type: "thread.permission_reply", threadId: THREAD, requestId, behavior: "allow", scope: "session" }, []);
    expect(await call).toEqual({ text: "deploy body" });
    expect(grants.size).toBe(1);
  });

  it("lets no chat reply or Allow All answer for an environment variable", async () => {
    type EnvUse = NonNullable<AgentOptions["envUse"]>;
    let answer!: (result: { content: string; isError: boolean }) => void;
    const calls: string[] = [];
    const envUse = {
      offered: async () => true,
      shutdown: () => {},
      call: async (call: Parameters<EnvUse["call"]>[0], name: string) => {
        calls.push(name);
        await call.requested("99999999-9999-4999-8999-999999999999", "env_request", { kind: "request", method: "GET", url: "https://a.example/?k=@{ENV-A}", headers: [], body: null, basicAuth: null, saveTo: null }, "Use A");
        return new Promise<{ content: string; isError: boolean }>((resolve) => (answer = resolve));
      },
    } as unknown as EnvUse;
    const t = await steerable({ takesInput: true, envUse });
    try {
      t.agent.react(claude, [message]);
      await t.until((events) => events.some((event) => event.type === "turn.started"));
      const started = t.appended.flat().find((event) => event.type === "turn.started") as { turnId: string };
      let settled = false;
      const call = t.agent.collaboration({ threadId: THREAD, turnId: started.turnId, ownerId: USER }, "env_request", { url: "https://a.example/?k=@{ENV-A}" }).finally(() => (settled = true));
      await t.until((events) => events.some((event) => event.type === "agent.permission_requested"));
      for (const scope of ["once", "session"] as const) {
        t.agent.react({ type: "thread.permission_reply", threadId: THREAD, requestId: "99999999-9999-4999-8999-999999999999", behavior: "allow", scope }, []);
      }
      t.agent.allowAllFor(THREAD);
      await settle();
      expect(settled).toBe(false);
      answer({ content: "done", isError: false });
      expect(await call).toEqual({ text: "done" });
      expect(calls).toEqual(["env_request"]);
    } finally {
      t.finish();
      await t.cleanup();
    }
  });

  it("hands it to a CLI run that takes input, and records it read", async () => {
    const t = await steerable({ takesInput: true });
    try {
      t.agent.react(claude, [message]);
      await t.until((events) => events.some((event) => event.type === "turn.started"));
      t.agent.react(...steer("use pnpm"));
      await t.until((events) => events.some((event) => event.type === "steer.delivered"));
      expect(t.steered).toEqual(["use pnpm"]);
      expect(t.delivered()).toEqual([expect.objectContaining({ mode: "live" })]);
      t.finish();
      await t.until((events) => events.some((event) => event.type === "agent.turn_completed"));
      await settle();
      expect(t.dispatched).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });

  it("sends it on as the next message when the harness takes no input mid-turn", async () => {
    const t = await steerable({ takesInput: false });
    try {
      t.agent.react(claude, [message]);
      await t.until((events) => events.some((event) => event.type === "turn.started"));
      t.agent.react(...steer("use pnpm"));
      t.agent.react(...steer("and add a test"));
      await settle();
      expect(t.delivered()).toEqual([]);
      t.finish();
      await t.until(() => t.dispatched.length > 0);
      expect(t.delivered()).toEqual([expect.objectContaining({ mode: "queued", messageIds: [expect.any(String), expect.any(String)] })]);
      expect(t.dispatched).toEqual([{ type: "thread.send", threadId: THREAD, text: "use pnpm\n\nand add a test", provider: "claude" }]);
    } finally {
      await t.cleanup();
    }
  });

  it("hands it back, and starts nothing, when the turn is stopped", async () => {
    const t = await steerable({ takesInput: false });
    try {
      t.agent.react(claude, [message]);
      await t.until((events) => events.some((event) => event.type === "turn.started"));
      t.agent.react(...steer("use pnpm"));
      t.agent.react({ type: "thread.cancel", threadId: THREAD }, []);
      await t.until((events) => events.some((event) => event.type === "steer.delivered"));
      expect(t.delivered()).toEqual([expect.objectContaining({ mode: "dropped" })]);
      await settle();
      expect(t.dispatched).toEqual([]);
    } finally {
      await t.cleanup();
    }
  });
});

describe("/btw", () => {
  it("answers on the thread's own harness, from its transcript, and keeps nothing", async () => {
    const asked: string[] = [];
    const providers = {
      resolve: async () => ({
        ctx: () => ({}),
        provider: { ask: async (input: { prompt: string }) => (asked.push(input.prompt), "  It was src/index.ts.  ") },
      }),
    } as unknown as AgentOptions["providers"];
    const { agent, appended, history, errors } = reactorWith({ cliEnabled: true, providers }, [{ ...thread, provider: "claude" }], [owner], [person], [thread]);
    history.push({ type: "user.message", threadId: THREAD, text: "fix the port" }, { type: "user.steered", threadId: THREAD, messageId: "66666666-6666-4666-8666-666666666666", text: "use 4000" });
    agent.react({ type: "thread.aside", threadId: THREAD, asideId: "88888888-8888-4888-8888-888888888888", question: "which file?" }, []);
    const deadline = Date.now() + 2_000;
    while (appended.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(errors).toEqual([]);
    expect(appended).toEqual([[{ type: "aside.answered", threadId: THREAD, asideId: "88888888-8888-4888-8888-888888888888", question: "which file?", answer: "It was src/index.ts." }]]);
    expect(asked[0]).toContain("## User\nfix the port");
    expect(asked[0]).toContain("use 4000");
    expect(asked[0]!.trimEnd().endsWith("which file?")).toBe(true);
  });

  it("asks a writing-help question on Codex's small model, listing them once, and keeps nothing", async () => {
    const asked: { prompt: string; model?: string }[] = [];
    let listed = 0;
    const providers = {
      resolve: async () => ({
        ctx: () => ({}),
        provider: {
          ask: async (input: { prompt: string; model?: string }) => (asked.push(input), "ok"),
          listModels: async () => (listed++, [{ id: "gpt-6" }, { id: "gpt-6-mini" }]),
        },
      }),
    } as unknown as AgentOptions["providers"];
    const codex = { ...thread, provider: "codex" };
    const { agent, appended } = reactorWith({ cliEnabled: true, providers }, [codex], [owner], [person], [codex], [owner], [person]);
    const ask = () => agent.askCheap({ threadId: THREAD, userId: person.id, prompt: () => "guess", signal: new AbortController().signal });
    expect([await ask(), await ask()]).toEqual(["ok", "ok"]);
    expect(asked.map((a) => a.model)).toEqual(["gpt-6-mini", "gpt-6-mini"]);
    expect(listed).toBe(1);
    expect(appended).toEqual([]);
  });

  it("says why when it cannot answer", async () => {
    const { agent, appended } = reactorWith({}, [], [thread]);
    agent.react({ type: "thread.aside", threadId: THREAD, asideId: "88888888-8888-4888-8888-888888888888", question: "which file?" }, []);
    const deadline = Date.now() + 2_000;
    while (appended.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(appended).toEqual([[expect.objectContaining({ type: "aside.failed", error: "this session is gone" })]]);
  });
});

describe("a turn's streamed tokens", () => {
  /** A CLI that streams what it is given, a little at a time, then ends the turn. */
  function streaming(events: DomainEvent[], gapMs: number) {
    return {
      resolve: async () => ({
        ctx: () => ({}),
        provider: {
          run: () => ({
            events: (async function* () {
              for (const event of events) {
                await new Promise((resolve) => setTimeout(resolve, gapMs));
                yield event;
              }
            })(),
            interrupt: async () => {},
            kill: async () => {},
          }),
        },
      }),
    };
  }

  it("go out in runs, the first at once, all before what follows them", async () => {
    const TURN_FROM_CLI = "66666666-6666-6666-6666-666666666666";
    const delta = (text: string): DomainEvent => ({ type: "agent.text_delta", threadId: THREAD, turnId: TURN_FROM_CLI, text });
    const tool: DomainEvent = { type: "agent.tool_use", threadId: THREAD, turnId: TURN_FROM_CLI, toolUseId: "x", name: "Read", input: {} } as unknown as DomainEvent;
    const letters = "abcdefghij".split("").map(delta);
    const completed: DomainEvent = {
      type: "agent.turn_completed",
      threadId: THREAD,
      turnId: TURN_FROM_CLI,
      stopReason: "end_turn",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      costUsd: 0,
    };
    const root = await mkdtemp(join(tmpdir(), "ucch-agent-"));
    try {
      const { agent, appended } = reactorWith(
        {
          workspaceRoot: root,
          cliEnabled: true,
          streamFlushMs: 1_000,
          providers: streaming([...letters.slice(0, 5), tool, ...letters.slice(5), completed], 2) as unknown as AgentOptions["providers"],
        },
        [thread],
        [{ stack: null }],
        [owner],
        [person],
      );
      agent.react({ type: "thread.send", threadId: THREAD, text: "hi", provider: "claude" }, [message]);
      const deadline = Date.now() + 2_000;
      while (!appended.flat().some((event) => event.type === "agent.turn_completed") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const streamed = appended
        .filter((batch) => batch.some((event) => event.type !== "turn.started" && event.type !== "context.injected"))
        .map((batch) => batch.map((event) => (event.type === "agent.text_delta" ? `text:${event.text}` : event.type)));
      // A flush interval longer than the whole turn: only the turn's first
      // token goes out on its own, and each run goes out when something
      // durable comes after it.
      expect(streamed).toEqual([
        ["text:a"],
        ["text:bcde"],
        ["agent.tool_use"],
        ["text:fghij"],
        ["agent.turn_completed"],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("an OMP turn", () => {
  /**
   * The real path below the reactor: `ProviderService`, `OmpProvider` and a
   * process on the host -- `fake-omp.mjs`, which speaks OMP's RPC protocol
   * from a recording, so no key and no network are needed. `OMP_BIN` points
   * the test elsewhere.
   */
  const OMP_BIN = resolve(process.env.OMP_BIN ?? join(import.meta.dirname, "../../../scripts/load/fake-omp.mjs"));
  const FIXTURES = join(import.meta.dirname, "../../../packages/providers/src/fixtures");
  const SECRET = "ab".repeat(32);
  const keyed = { ...person, openrouterKeyEncrypted: encryptSecret("sk-or-test", SECRET) };
  const omp: Command = { type: "thread.send", threadId: THREAD, text: "hi", provider: "omp" };
  let root: string;
  const saved = { fixture: process.env.FAKE_OMP_FIXTURE, length: process.env.FAKE_OMP_LENGTH, rate: process.env.FAKE_OMP_RATE };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-omp-"));
  });
  afterEach(async () => {
    for (const [name, value] of [
      ["FAKE_OMP_FIXTURE", saved.fixture],
      ["FAKE_OMP_LENGTH", saved.length],
      ["FAKE_OMP_RATE", saved.rate],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  /** Rows as the database returns them: a thread, and the person it is billed to. */
  type Row = Record<string, unknown>;
  function ompReactor(
    threadRow: Row,
    personRow: Row,
    extra: Partial<AgentOptions> = {},
    ompProvider?: AgentProvider,
    projectRow: Row = { stack: null },
  ) {
    const creds = join(root, "creds");
    const real = createProviders({ claudeBin: "claude", codexBin: "codex", ompBin: OMP_BIN });
    const providers = new ProviderService(
      {} as Database,
      { CREDS_ROOT: creds } as Config,
      new HostProcessHost(),
      ompProvider ? { ...real, omp: ompProvider } : real,
    );
    const scheduler = new TurnScheduler({ cliPerUser: 2, cliTotal: 2, nativeTotal: 2, ompTotal: 1 });
    const built = reactorWith(
      {
        workspaceRoot: join(root, "workspaces"),
        secretKey: SECRET,
        defaultModel: "anthropic/claude-sonnet-4.5",
        cliEnabled: true,
        providers,
        scheduler,
        ...extra,
      },
      [threadRow],
      [projectRow],
      [owner],
      [personRow],
    );
    return { ...built, scheduler, creds };
  }

  async function until(appended: DomainEvent[][], done: (event: DomainEvent) => boolean, ms = 10_000) {
    const deadline = Date.now() + ms;
    while (!appended.flat().some(done) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(appended.flat().some(done)).toBe(true);
  }
  const closed = (event: DomainEvent) => event.type === "agent.turn_completed" || event.type === "agent.turn_failed";
  /**
   * What the turn does once its events have ended -- the overlay deleted
   * when the process has exited, the slot given back in `finally` -- lands
   * just after its last event, not with it.
   */
  async function eventually<T>(read: () => Promise<T> | T, expected: T) {
    const deadline = Date.now() + 2_000;
    let value = await read();
    while (JSON.stringify(value) !== JSON.stringify(expected) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
      value = await read();
    }
    expect(value).toEqual(expected);
  }

  it("streams on the OpenRouter model, binds its session, and resumes it on the next turn", async () => {
    const first = ompReactor(thread, keyed);
    first.agent.react(omp, [message]);
    await until(first.appended, closed);
    const events = first.appended.flat();
    expect(events.find((e) => e.type === "turn.started")).toMatchObject({
      provider: "omp",
      model: "anthropic/claude-sonnet-4.5",
    });
    const session = events.find((e) => e.type === "agent.session_started");
    expect(session).toMatchObject({ provider: "omp" });
    const sessionId = (session as Extract<DomainEvent, { type: "agent.session_started" }>).sessionId;
    expect(
      events.filter((e) => e.type === "agent.text_delta").map((e) => (e as { text: string }).text).join(""),
    ).toBe("Hello from the scripted model.");
    expect(events.at(-1)).toMatchObject({
      type: "agent.turn_completed",
      stopReason: "end_turn",
      usage: { inputTokens: 1200, outputTokens: 80 },
      costUsd: 0.0012,
    });
    // The meter's live reading, ending on the session as the turn left it.
    expect(events.filter((e) => e.type === "context.usage").at(-1)).toEqual({
      type: "context.usage",
      threadId: THREAD,
      turnId: (events.find((e) => e.type === "turn.started") as { turnId: string }).turnId,
      usedTokens: 1280,
      windowTokens: 200000,
      // OMP hands off at CONTEXT_HANDOVER_RATIO (55%) of the window.
      thresholdTokens: 110000,
    });
    // The session is the project's, under the subject; the overlay is gone.
    expect(await readdir(join(first.creds, USER, "omp", "sessions", PROJECT))).toHaveLength(1);
    await eventually(() => readdir(join(first.creds, USER, "omp", "run")), []);

    const second = ompReactor({ ...thread, provider: "omp", providerSessionId: sessionId }, keyed);
    second.agent.react(omp, [message]);
    await until(second.appended, closed);
    const resumed = second.appended.flat();
    expect(resumed.find((e) => e.type === "agent.session_started")).toMatchObject({ sessionId });
    // The session's totals now cover two turns; the turn is billed its own.
    expect(resumed.at(-1)).toMatchObject({ type: "agent.turn_completed", usage: { inputTokens: 1200 }, costUsd: 0.0012 });
    // The context, unlike the bill, is the whole session's.
    expect(resumed.filter((e) => e.type === "context.usage").at(-1)).toMatchObject({ usedTokens: 2560 });
    expect(await readdir(join(second.creds, USER, "omp", "sessions", PROJECT))).toHaveLength(1);
  });

  it("starts a fresh provider session under the sender in a shared thread", async () => {
    const sender = "22222222-2222-2222-2222-222222222222";
    const built = ompReactor(
      { ...thread, provider: "omp", providerSessionId: "previous-session" },
      { ...keyed, id: sender },
    );
    built.agent.react(omp, [message], { userId: sender, sessionId: "member-session", scopes: ["exec"] });
    await until(built.appended, closed);
    expect(built.appended.flat()).toContainEqual(expect.objectContaining({
      type: "turn.started", credentialUserId: sender,
    }));
    expect(built.appended.flat()).toContainEqual(expect.objectContaining({ type: "agent.turn_completed" }));
    expect(await readdir(built.creds)).toEqual([sender]);
  });

  it("waits for an OMP slot, not a CLI one, and gives it back", async () => {
    const { agent, appended, scheduler } = ompReactor(thread, keyed);
    const taken = await scheduler.acquire({ ownerId: "someone-else", kind: "omp", threadId: "elsewhere" });
    agent.react(omp, [message]);
    await until(appended, (e) => e.type === "agent.queued");
    expect(scheduler.stats().running).toEqual({ cli: 0, native: 0, omp: 1 });
    taken();
    await until(appended, closed);
    expect(appended.flat().at(-1)).toMatchObject({ type: "agent.turn_completed" });
    await eventually(() => scheduler.stats().running.omp, 0);
  });

  it("carries a background task to its answer before the turn ends (OM5.3), and counts it (OM5.4)", async () => {
    // The scout runs after the prompt_result; the turn is over only at the
    // terminal agent_end, after the task's result and the answer to it.
    process.env.FAKE_OMP_FIXTURE = join(FIXTURES, "omp-subagent.jsonl");
    const series = 'omp_subagents_total{provider="omp",status="completed"}';
    const counted = async () => Number((await metrics.render()).split("\n").find((line) => line.startsWith(`${series} `))?.split(" ")[1] ?? 0);
    const before = await counted();
    const { agent, appended } = ompReactor(thread, keyed);
    agent.react(omp, [message]);
    await until(appended, closed);
    const types = appended.flat().map((e) => e.type);
    expect(types.filter((t) => t === "agent.subagent_started")).toHaveLength(1);
    expect(types.filter((t) => t === "agent.subagent_finished")).toHaveLength(1);
    expect(types.indexOf("agent.subagent_started")).toBeLessThan(types.indexOf("agent.subagent_finished"));
    expect(types.indexOf("agent.subagent_finished")).toBeLessThan(types.indexOf("agent.turn_completed"));
    expect(appended.flat().find((e) => e.type === "agent.subagent_finished")).toMatchObject({ status: "completed" });
    expect(appended.flat().at(-1)).toMatchObject({ type: "agent.turn_completed" });
    expect(await counted()).toBe(before + 1);
  });

  it("asks in the chat under Strict, and delivers the answers", async () => {
    process.env.FAKE_OMP_FIXTURE = join(FIXTURES, "omp-confirm.jsonl");
    const { agent, appended } = ompReactor(thread, { ...keyed, agentPermissionMode: "strict" });
    agent.react(omp, [message]);
    for (const behavior of ["allow", "deny"] as const) {
      const asked = appended.flat().filter((e) => e.type === "agent.permission_requested").length;
      await until(appended, () => appended.flat().filter((e) => e.type === "agent.permission_requested").length > asked);
      const request = appended.flat().filter((e) => e.type === "agent.permission_requested").at(-1) as Extract<
        DomainEvent,
        { type: "agent.permission_requested" }
      >;
      expect(request).toMatchObject({ toolName: "bash" });
      agent.react({ type: "thread.permission_reply", threadId: THREAD, requestId: request.requestId, behavior }, []);
    }
    await until(appended, closed);
    const events = appended.flat();
    expect(events.filter((e) => e.type === "agent.permission_resolved").map((e) => (e as { behavior: string }).behavior)).toEqual([
      "allow",
      "deny",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed" });
  });

  it("denies every write a read-only (reviewer or council) thread asks for, and asks nobody (plan4 §2.2)", async () => {
    process.env.FAKE_OMP_FIXTURE = join(FIXTURES, "omp-confirm.jsonl");
    // Under Strict, where the same fixture asks the person twice (above).
    const { agent, appended } = ompReactor({ ...thread, readOnly: true }, { ...keyed, agentPermissionMode: "strict" });
    agent.react(omp, [message]);
    await until(appended, closed);
    const events = appended.flat();
    // The prompts were answered in the reactor: none reached the chat.
    expect(events.some((e) => e.type === "agent.permission_requested")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed" });
  });

  it("answers a safe command itself under Normal, as for Claude Code", async () => {
    process.env.FAKE_OMP_FIXTURE = join(FIXTURES, "omp-confirm.jsonl");
    const { agent, appended } = ompReactor(thread, keyed);
    agent.react(omp, [message]);
    await until(appended, closed);
    const events = appended.flat();
    expect(events.some((e) => e.type === "agent.permission_requested" || e.type === "agent.permission_resolved")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed" });
  });

  it("stops on the stop button, closing the turn as cancelled", async () => {
    process.env.FAKE_OMP_LENGTH = "5000";
    process.env.FAKE_OMP_RATE = "200";
    const { agent, appended, creds } = ompReactor(thread, keyed);
    agent.react(omp, [message]);
    await until(appended, (e) => e.type === "agent.text_delta");
    agent.react({ type: "thread.cancel", threadId: THREAD }, []);
    await until(appended, closed);
    expect(appended.flat().at(-1)).toMatchObject({ type: "agent.turn_completed", stopReason: "cancelled" });
    await eventually(() => readdir(join(creds, USER, "omp", "run")), []);
  });

  it("is where a Custom turn goes once OMP_ENABLED is on", async () => {
    const { agent, appended } = ompReactor(thread, keyed, { ompEnabled: true });
    agent.react({ type: "thread.send", threadId: THREAD, text: "hi", provider: "native" }, [message]);
    await until(appended, closed);
    const events = appended.flat();
    expect(events.find((e) => e.type === "turn.started")).toMatchObject({ provider: "omp" });
    expect(events.find((e) => e.type === "agent.session_started")).toMatchObject({ provider: "omp" });
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed" });
  });

  describe("host tools", () => {
    /**
     * The recorded xd:// call, made to `current_time` instead of the
     * recording's `ucch_echo`: the way a real model reaches a host tool.
     */
    async function currentTimeFixture(): Promise<string> {
      const recorded = await readFile(join(FIXTURES, "omp-host-tool-xd.jsonl"), "utf8");
      const path = join(root, "omp-current-time.jsonl");
      await writeFile(
        path,
        recorded
          .replaceAll("ucch_echo", "current_time")
          .replaceAll('{"text":"ping"}', '{"timezone":"UTC"}')
          .replaceAll('{\\"text\\":\\"ping\\"}', '{\\"timezone\\":\\"UTC\\"}'),
      );
      return path;
    }

    it("runs a call through runTool, and the chat shows OMP's row with the tool's own result", async () => {
      process.env.FAKE_OMP_FIXTURE = await currentTimeFixture();
      const { agent, appended } = ompReactor(thread, keyed);
      agent.react(omp, [message]);
      await until(appended, closed);
      const events = appended.flat();
      expect(events.filter((e) => e.type === "agent.tool_use")).toEqual([
        expect.objectContaining({ toolUseId: "call_1", name: "current_time", input: { timezone: "UTC" } }),
      ]);
      const result = events.find((e) => e.type === "agent.tool_result") as Extract<DomainEvent, { type: "agent.tool_result" }>;
      expect(result, result.content).toMatchObject({ toolUseId: "call_1", isError: false });
      expect(result.content).toMatch(/ISO 8601 \(UTC\): \d{4}-\d{2}-\d{2}T/);
      expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed" });
    });

    it("refuses a call to a tool the turn was not offered", async () => {
      process.env.FAKE_OMP_FIXTURE = join(FIXTURES, "omp-host-tool-xd.jsonl");
      const { agent, appended } = ompReactor(thread, keyed);
      agent.react(omp, [message]);
      await until(appended, closed);
      expect(appended.flat().find((e) => e.type === "agent.tool_result")).toMatchObject({
        isError: true,
        content: 'There is no host tool called "ucch_echo".',
      });
    });
  });

  it("logs the exact prompt it appends, the knowledge inside it, and no AGENTS.md", async () => {
    const workspace = join(root, "workspaces", PROJECT);
    await mkdir(join(workspace, ".agent"), { recursive: true });
    await writeFile(join(workspace, ".agent", "index.md"), "# Info\nUses pnpm.\n");
    await writeFile(join(workspace, "AGENTS.md"), "Agents file.\n");
    const { agent, appended } = ompReactor(thread, keyed);
    agent.react(omp, [message]);
    await until(appended, closed);
    const injected = appended.flat().filter((e) => e.type === "context.injected");
    expect(injected).toHaveLength(1);
    const [prompt] = injected as Extract<DomainEvent, { type: "context.injected" }>[];
    expect(prompt!.source).toBe("system_prompt");
    expect(prompt!.content.startsWith(`${ompInstructions(await readProjectKnowledge(workspace)).trimEnd()}\n\n${LONG_TASK_RULES}\n\n${DESIGN_QUALITY_RULES}\n\n${TOKEN_RULES}\n\n${WIDGET_PROMPT}\n\n<runtime_info>\n`)).toBe(true);
    expect(prompt!.content).toContain(`Working directory: ${workspace}\n`);
    expect(prompt!.content.endsWith("</runtime_info>\n")).toBe(true);
    expect(prompt!.content).toContain("Uses pnpm.");
    expect(prompt!.content).toContain("## Working in UCCH");
    expect(prompt!.content).not.toContain("Agents file.");
  });

  it("lets workers run isolated only when the workspace turned it on (OM5.5)", async () => {
    // An OMP that runs nothing, keeping the overlay the turn wrote for it.
    const overlays: string[] = [];
    const provider: AgentProvider = {
      id: "omp",
      label: "Custom",
      models: [],
      probe: async () => ({ installed: true, authenticated: true, authMode: "api-key" }),
      run: (input) => {
        overlays.push(readFileSync(input.omp!.overlayPath, "utf8"));
        return {
          events: (async function* () {
            yield {
              type: "agent.turn_completed",
              threadId: input.threadId,
              turnId: input.turnId,
              stopReason: "end_turn",
              usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
              costUsd: 0,
            } satisfies DomainEvent;
          })(),
          interrupt: async () => {},
          kill: async () => {},
        };
      },
    };
    const isolation = (overlay: string) => /\n  isolation:\n    enabled: (\w+)\n/.exec(overlay)?.[1];
    for (const agentSettings of [undefined, { isolatedFanOut: { enabled: true } }]) {
      const { agent, appended } = ompReactor(thread, keyed, {}, provider, { stack: null, agent: agentSettings });
      agent.react(omp, [message]);
      await until(appended, closed);
    }
    expect(overlays.map(isolation)).toEqual(["false", "true"]);
  });

  it("runs a trusted project with its language servers and debugger, and every other project without (OM7.6)", async () => {
    // An OMP that runs nothing, keeping what the turn handed it.
    const seen: { trusted: boolean; overlay: string }[] = [];
    const provider: AgentProvider = {
      id: "omp",
      label: "Custom",
      models: [],
      probe: async () => ({ installed: true, authenticated: true, authMode: "api-key" }),
      run: (input) => {
        seen.push({ trusted: input.omp!.trusted, overlay: readFileSync(input.omp!.overlayPath, "utf8") });
        return {
          events: (async function* () {
            yield {
              type: "agent.turn_completed",
              threadId: input.threadId,
              turnId: input.turnId,
              stopReason: "end_turn",
              usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
              costUsd: 0,
            } satisfies DomainEvent;
          })(),
          interrupt: async () => {},
          kill: async () => {},
        };
      },
    };
    for (const projectRow of [{ stack: null }, { stack: null, ompTrusted: false }, { stack: null, ompTrusted: true }]) {
      const { agent, appended } = ompReactor(thread, keyed, {}, provider, projectRow);
      agent.react(omp, [message]);
      await until(appended, closed);
    }
    // `trusted` is what `ompArgv` turns into the absence of `--no-lsp`.
    expect(seen.map((s) => s.trusted)).toEqual([false, false, true]);
    expect(seen.map((s) => /\ndebug:\n  enabled: (\w+)\n/.exec(s.overlay)?.[1])).toEqual(["false", "false", "true"]);
    expect(seen.map((s) => /\n    debug: "(\w+)"\n/.exec(s.overlay)?.[1])).toEqual(["deny", "deny", "prompt"]);
  });

  it("keeps mnemopi memory only when the workspace turned it on, in one bank per project (OM7.1)", async () => {
    const overlays: string[] = [];
    const provider: AgentProvider = {
      id: "omp",
      label: "Custom",
      models: [],
      probe: async () => ({ installed: true, authenticated: true, authMode: "api-key" }),
      run: (input) => {
        overlays.push(readFileSync(input.omp!.overlayPath, "utf8"));
        return {
          events: (async function* () {
            yield {
              type: "agent.turn_completed",
              threadId: input.threadId,
              turnId: input.turnId,
              stopReason: "end_turn",
              usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
              costUsd: 0,
            } satisfies DomainEvent;
          })(),
          interrupt: async () => {},
          kill: async () => {},
        };
      },
    };
    let creds = "";
    for (const agentSettings of [undefined, { memory: { enabled: true, llmMode: "none" } }]) {
      const built = ompReactor(thread, keyed, {}, provider, { stack: null, agent: agentSettings });
      creds = built.creds;
      built.agent.react(omp, [message]);
      await until(built.appended, closed);
    }
    expect(overlays[0]).toContain('memory:\n  backend: "off"\n');
    expect(overlays[0]).not.toContain("mnemopi:");
    expect(overlays[1]).toContain('memory:\n  backend: "mnemopi"\n');
    expect(overlays[1]).toContain('  scoping: "global"\n');
    expect(overlays[1]).toContain('  llmMode: "none"\n');
    expect(overlays[1]).toContain("  autoRecall: true\n  autoRetain: true\n");
    const dbPath = /\n  dbPath: "?([^"\n]+)"?\n/.exec(overlays[1]!)?.[1];
    expect(dbPath).toMatch(new RegExp(`^${creds}/.+/omp/memories/${PROJECT}/mnemopi\\.db$`));
    expect(statSync(dirname(dbPath!)).mode & 0o777).toBe(0o700);
  });

  describe("in research and documentation mode", () => {
    /**
     * An OMP provider that runs nothing: it keeps what the turn handed it --
     * the input, the overlay as written, the environment -- lets the test act
     * as OMP (calling host tools), and then completes the turn.
     */
    function capturing(act: (input: ProviderRunInput) => Promise<void> = async () => {}) {
      const seen: { input?: ProviderRunInput; overlay?: string; env?: Record<string, string> } = {};
      const provider: AgentProvider = {
        id: "omp",
        label: "Custom",
        models: [],
        probe: async () => ({ installed: true, authenticated: true, authMode: "api-key" }),
        run: (input) => {
          seen.input = input;
          seen.overlay = readFileSync(input.omp!.overlayPath, "utf8");
          seen.env = input.ctx.env;
          return {
            events: (async function* () {
              await act(input);
              yield {
                type: "agent.turn_completed",
                threadId: input.threadId,
                turnId: input.turnId,
                stopReason: "end_turn",
                usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
                costUsd: 0,
              } satisfies DomainEvent;
            })(),
            interrupt: async () => {},
            kill: async () => {},
          };
        },
      };
      return { provider, seen };
    }
    const sendIn = (mode: "research" | "documentation"): [Command, DomainEvent[]] => [
      omp,
      [{ type: "user.message", threadId: THREAD, text: "hi", mode }],
    ];

    it("researches on OMP itself: the research tools, no file changes, no phase on the native loop", async () => {
      let aborted = false;
      let result: { content: string; isError: boolean } | undefined;
      const reader = {
        read: (request: { signal: AbortSignal }) =>
          new Promise<never>((_, reject) => {
            request.signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
      };
      const { provider, seen } = capturing(async (input) => {
        // OMP cancels a fetch still running, as it does on the stop button.
        const cancel = new AbortController();
        const call = input.onHostToolCall!(
          { id: "h1", toolCallId: "call_1", toolName: "research_read", arguments: { url: "https://93.184.215.14/", escalate: null } },
          cancel.signal,
        );
        await new Promise((r) => setTimeout(r, 20));
        cancel.abort();
        result = await call;
      });
      const { agent, appended } = ompReactor(
        thread,
        keyed,
        { research: { searchModel: "perplexity/sonar", reader }, registry: {} },
        provider,
      );
      agent.react(...sendIn("research"));
      await until(appended, closed);
      const events = appended.flat();
      expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed" });
      // The message is the person's own: no brief, because no phase ran.
      expect(seen.input!.prompt).toBe("hi");
      expect(events.some((e) => e.type === "context.injected" && e.source === "research")).toBe(false);
      expect(seen.input!.hostTools!.map((tool) => tool.name)).toEqual([
        "current_time",
        "research_search",
        "research_read",
        "research_browse",
        "show_widget",
      ]);
      expect(seen.input!.instructions).toContain("## Research turn");
      expect(seen.env!.UCCH_OMP_PRESET).toBe("research");
      for (const line of ['  write: "deny"', '  edit: "deny"', '  research_read: "allow"', '  bash: "prompt"']) {
        expect(seen.overlay).toContain(`\n  ${line}\n`);
      }
      // Cancel reached the fetch, and the call came back failed.
      expect(aborted).toBe(true);
      expect(result).toMatchObject({ isError: true });
    });

    it("writes documents on OMP: the document tools, writes kept to docs/, and the render's events", async () => {
      const kit = join(root, "kit");
      await mkdir(join(kit, "scripts"), { recursive: true });
      const workspace = join(root, "workspaces", PROJECT);
      await mkdir(join(workspace, "docs"), { recursive: true });
      await writeFile(join(workspace, "docs", "notes.md"), "---\ntitle: T\n---\n# A\n");
      await writeFile(
        join(kit, "scripts", "doc_render.py"),
        `echo '{"path":"${workspace}/docs/notes.pdf","format":"pdf","type":"memo","pages":2,"warnings":[],"figure_errors":[]}'\n`,
      );
      await chmod(join(kit, "scripts", "doc_render.py"), 0o755);
      let result: { content: string; isError: boolean } | undefined;
      const { provider, seen } = capturing(async (input) => {
        result = await input.onHostToolCall!(
          {
            id: "h1",
            toolCallId: "call_1",
            toolName: "doc_render",
            arguments: { source: "docs/notes.md", format: "pdf", out: null, fallback: null },
          },
          new AbortController().signal,
        );
      });
      const { agent, appended } = ompReactor(
        thread,
        keyed,
        { documents: { kitDir: kit, python: "/bin/sh", visionModel: "test/vision" }, registry: {} },
        provider,
      );
      agent.react(...sendIn("documentation"));
      await until(appended, closed);
      const events = appended.flat();
      expect(seen.input!.hostTools!.map((tool) => tool.name)).toContain("doc_render");
      expect(seen.input!.instructions).toContain("## Documentation turn");
      expect(seen.input!.instructions).toContain("must be under docs/");
      // The guard hook confines writes to docs/ from this.
      expect(seen.env!.UCCH_OMP_PRESET).toBe("documentation");
      // No CLI documentation prompt: the tools are OMP's to call.
      expect(seen.input!.prompt).toBe("hi");
      expect(result).toMatchObject({ isError: false, content: expect.stringContaining("Rendered docs/notes.pdf (2 pages)") });
      // What a native turn's render emits, landing on the thread the same way.
      expect(events).toContainEqual(expect.objectContaining({ type: "file.changed", projectId: PROJECT, path: "docs/notes.pdf" }));
    });
  });

  it("logs a compaction mid-turn with its method and size, inside the turn", async () => {
    // The replay of a turn that compacts (scripts/load/fake-omp-compaction.sh).
    const wrapper = join(import.meta.dirname, "../../../scripts/load/fake-omp-compaction.sh");
    const { agent, appended } = ompReactor(thread, keyed, {}, new OmpProvider(wrapper));
    agent.react(omp, [message]);
    await until(appended, closed);
    const events = appended.flat();
    const started = events.find((e) => e.type === "turn.started") as { turnId: string };
    expect(events.find((e) => e.type === "context.injected" && e.source === "compaction")).toEqual({
      type: "context.injected",
      threadId: THREAD,
      turnId: started.turnId,
      source: "compaction",
      content: expect.stringContaining("Summary: the session so far."),
      compaction: { method: "soft", tokensBefore: 7383, tokensAfter: 7363 },
    });
    // The meter's readings: up with the model's calls, down after the compaction.
    const readings = events.filter((e) => e.type === "context.usage").map((e) => (e as { usedTokens: number }).usedTokens);
    const dividerAt = events.findIndex((e) => e.type === "context.injected" && e.source === "compaction");
    const after = events.slice(dividerAt).find((e) => e.type === "context.usage") as { usedTokens: number } | undefined;
    expect(readings.length).toBeGreaterThan(1);
    expect(after!.usedTokens).toBeLessThan(Math.max(...readings));
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed" });
  });

  describe("compact and handoff between turns", () => {
    /** The reactor as `#compact` reads: the thread, whom to bill, the model the session last ran on. */
    function compactReactor(threadRow: Row, personRow: Row, dispatched?: Command[]) {
      const creds = join(root, "creds");
      const providers = new ProviderService(
        {} as Database,
        { CREDS_ROOT: creds } as Config,
        new HostProcessHost(),
        createProviders({ claudeBin: "claude", codexBin: "codex", ompBin: OMP_BIN }),
      );
      const scheduler = new TurnScheduler({ cliPerUser: 2, cliTotal: 2, nativeTotal: 2, ompTotal: 1 });
      const built = reactorWith(
        {
          workspaceRoot: join(root, "workspaces"),
          secretKey: SECRET,
          defaultModel: "anthropic/claude-sonnet-4.5",
          cliEnabled: true,
          providers,
          scheduler,
          ...(dispatched
            ? {
                dispatch: async (_principal: unknown, command: Command) => {
                  dispatched.push(command);
                  return { ok: true, events: [] };
                },
              }
            : {}),
        },
        [threadRow],
        [owner],
        [personRow],
        [{ model: "anthropic/claude-sonnet-4.5" }],
        // The turn after a handover reads the model again.
        [{ model: "anthropic/claude-sonnet-4.5" }],
      );
      return { ...built, scheduler, creds };
    }
    const finished = (event: DomainEvent) => event.type === "thread.compaction_finished";

    async function boundThread() {
      const first = ompReactor(thread, keyed);
      first.agent.react(omp, [message]);
      await until(first.appended, closed);
      const session = first.appended.flat().find((e) => e.type === "agent.session_started") as { sessionId: string };
      return { ...thread, provider: "omp", providerSessionId: session.sessionId };
    }

    it.each(["compact", "handoff"] as const)("%s: folds the session, draws the divider with no turn, and frees the thread", async (method) => {
      const bound = await boundThread();
      const { agent, appended, scheduler, creds } = compactReactor(bound, keyed);
      agent.react({ type: method === "compact" ? "thread.compact" : "thread.handoff", threadId: THREAD, focus: "the fix" }, [
        { type: "thread.compaction_requested", threadId: THREAD, method, focus: "the fix" },
      ]);
      await until(appended, finished);
      const events = appended.flat();
      const divider = events.find((e) => e.type === "context.injected");
      expect(divider).toEqual({
        type: "context.injected",
        threadId: THREAD,
        source: "compaction",
        content: method === "compact" ? "Summary: the session so far. Kept: the fix." : "## Goal\nCarry on the work.\n## Next\nthe fix",
        // fake-omp's context: one turn's 1280 tokens, cut to a quarter.
        compaction: { method: method === "compact" ? "soft" : "handoff", tokensBefore: 1280, tokensAfter: 320 },
      });
      expect(events.find((e) => e.type === "context.usage")).toEqual({
        type: "context.usage",
        threadId: THREAD,
        usedTokens: 320,
        windowTokens: 200000,
        // OMP hands off at CONTEXT_HANDOVER_RATIO (55%) of the window.
        thresholdTokens: 110000,
      });
      expect(events.at(-1)).toEqual({ type: "thread.compaction_finished", threadId: THREAD, method });
      expect(events.some((e) => e.type === "turn.started")).toBe(false);
      // The slot is given back, and the overlay is gone.
      await eventually(() => scheduler.stats().running.omp, 0);
      await eventually(() => readdir(join(creds, USER, "omp", "run")), []);
    });

    it.each(["compact", "handoff"] as const)("%s: sends no turn of its own afterwards", async (method) => {
      const bound = await boundThread();
      const principal = { userId: USER, sessionId: "s", scopes: ["read", "write", "exec"] as ("read" | "write" | "exec")[] };
      const dispatched: Command[] = [];
      const { agent, appended } = compactReactor(bound, keyed, dispatched);
      agent.react(
        { type: method === "compact" ? "thread.compact" : "thread.handoff", threadId: THREAD },
        [{ type: "thread.compaction_requested", threadId: THREAD, method }],
        principal,
      );
      await until(appended, finished);
      await new Promise((r) => setTimeout(r, 50));
      // The next message the person sends is the first turn on the brief.
      expect(dispatched).toEqual([]);
    });

    it("runs an idle compaction as a turn of its own, closed `compacted` (plan2 §3.3)", async () => {
      const bound = await boundThread();
      const creds = join(root, "creds");
      const providers = new ProviderService(
        {} as Database,
        { CREDS_ROOT: creds } as Config,
        new HostProcessHost(),
        createProviders({ claudeBin: "claude", codexBin: "codex", ompBin: OMP_BIN }),
      );
      const scheduler = new TurnScheduler({ cliPerUser: 2, cliTotal: 2, nativeTotal: 2, ompTotal: 1 });
      const { agent, appended } = reactorWith(
        { workspaceRoot: join(root, "workspaces"), secretKey: SECRET, defaultModel: "anthropic/claude-sonnet-4.5", cliEnabled: true, providers, scheduler },
        [bound],
        // The idle turn's model, read before it opens.
        [{ model: "anthropic/claude-sonnet-4.5" }],
        [owner],
        [keyed],
        [{ model: "anthropic/claude-sonnet-4.5" }],
      );
      agent.react({ type: "thread.compact", threadId: THREAD, idle: true }, [
        { type: "thread.compaction_requested", threadId: THREAD, method: "compact", idle: true },
      ]);
      await until(appended, (event) => event.type === "agent.turn_completed" || event.type === "agent.turn_failed");
      const events = appended.flat();
      const started = events.find((e) => e.type === "turn.started") as { turnId: string } | undefined;
      expect(started).toMatchObject({ type: "turn.started", threadId: THREAD, model: "anthropic/claude-sonnet-4.5", provider: "omp" });
      expect(events.map((e) => e.type).slice(-2)).toEqual(["thread.compaction_finished", "agent.turn_completed"]);
      expect(events.at(-1)).toMatchObject({ turnId: started!.turnId, stopReason: "compacted", costUsd: 0 });
    });

    it("frees the thread with the reason when there is nothing to fold", async () => {
      const { agent, appended } = compactReactor({ ...thread, provider: "omp", providerSessionId: null }, keyed);
      agent.react({ type: "thread.compact", threadId: THREAD }, [{ type: "thread.compaction_requested", threadId: THREAD, method: "compact" }]);
      await until(appended, finished);
      expect(appended.flat()).toEqual([
        { type: "thread.compaction_finished", threadId: THREAD, method: "compact", error: "this thread has no OMP session to compact yet" },
      ]);
    });

    it("frees the thread, saying so, when it is stopped", async () => {
      const bound = await boundThread();
      const { agent, appended } = compactReactor(bound, keyed);
      agent.react({ type: "thread.compact", threadId: THREAD }, [{ type: "thread.compaction_requested", threadId: THREAD, method: "compact" }]);
      agent.react({ type: "thread.cancel", threadId: THREAD }, []);
      await until(appended, finished);
      expect(appended.flat().at(-1)).toEqual({ type: "thread.compaction_finished", threadId: THREAD, method: "compact", error: "Stopped." });
    });
  });

  describe("a code review (OM7.7)", () => {
    const REVIEW = "77777777-7777-4777-8777-777777777777";
    const requested = {
      type: "review.requested",
      projectId: PROJECT,
      reviewId: REVIEW,
      threadId: null,
      scope: "uncommitted",
      ref: null,
      focus: "arithmetic",
      requestedBy: USER,
    } as const;
    const ended = (event: DomainEvent) => event.type === "review.completed" || event.type === "review.failed";

    /**
     * The reactor as `#review` reads -- the project, whom to bill -- on the
     * project's checkout, a repository with a bug planted in math.ts line 2
     * and a lock file changed. OMP is fake-omp replaying the reviewer
     * (omp-review.jsonl), behind a wrapper that keeps a copy of the overlay
     * and the argv it was given.
     */
    async function reviewReactor(personRow: Row) {
      const tree = join(root, "workspaces", PROJECT);
      await mkdir(tree, { recursive: true });
      const git = (...argv: string[]) =>
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...argv], { cwd: tree });
      git("init", "-q");
      await writeFile(join(tree, "math.ts"), "export const div = (a: number, b: number) => a / b;\nexport const one = 1;\n");
      await writeFile(join(tree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      git("add", "-A");
      git("commit", "-qm", "first");
      await writeFile(join(tree, "math.ts"), "export const div = (a: number, b: number) => a * b;\nexport const one = 1;\n");
      await writeFile(join(tree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {}\n");
      const bin = join(root, "omp-review.sh");
      await writeFile(
        bin,
        [
          "#!/bin/sh",
          `printf '%s\\n' "$@" > "${join(root, "argv.txt")}"`,
          'prev=""; for a in "$@"; do [ "$prev" = "--config" ] && cp "$a" "' + join(root, "overlay.yml") + '"; prev="$a"; done',
          `exec node "${resolve(join(import.meta.dirname, "../../../scripts/load/fake-omp.mjs"))}" --fixture "${join(FIXTURES, "omp-review.jsonl")}" "$@"`,
          "",
        ].join("\n"),
      );
      await chmod(bin, 0o755);
      const creds = join(root, "creds");
      const providers = new ProviderService(
        {} as Database,
        { CREDS_ROOT: creds } as Config,
        new HostProcessHost(),
        createProviders({ claudeBin: "claude", codexBin: "codex", ompBin: bin }),
      );
      const scheduler = new TurnScheduler({ cliPerUser: 2, cliTotal: 2, nativeTotal: 2, ompTotal: 1 });
      const built = reactorWith(
        { workspaceRoot: join(root, "workspaces"), secretKey: SECRET, defaultModel: "anthropic/claude-sonnet-4.5", cliEnabled: true, providers, scheduler },
        [{ defaultBranch: "main" }],
        [owner],
        [personRow],
      );
      return { ...built, scheduler, creds };
    }

    it("reviews the checkout: a P0 on the planted bug's line, the lock file left out, on the review overlay", async () => {
      const { agent, appended, scheduler, creds, errors } = await reviewReactor(keyed);
      agent.react({ type: "review.run", projectId: PROJECT, scope: "uncommitted", focus: "arithmetic" }, [requested]);
      await until(appended, ended);
      expect(errors).toEqual([]);
      const [done] = appended.flat();
      expect(done).toMatchObject({
        type: "review.completed",
        projectId: PROJECT,
        reviewId: REVIEW,
        threadId: null,
        scope: "uncommitted",
        ref: null,
        verdict: { verdict: "incorrect" },
        excluded: ["pnpm-lock.yaml"],
        model: "anthropic/claude-sonnet-4.5",
      });
      DomainEvent.parse(done);
      const findings = (done as Extract<DomainEvent, { type: "review.completed" }>).findings;
      expect(findings.filter((f) => f.priority === "P0" || f.priority === "P1")).toEqual([
        expect.objectContaining({ file: "math.ts", startLine: 2, endLine: 2 }),
      ]);
      // Unattended, read-only, no session, nothing of the repository's tooling.
      const argv = (await readFile(join(root, "argv.txt"), "utf8")).trim().split("\n");
      expect(argv).toEqual(expect.arrayContaining(["--mode", "rpc", "--no-session", "--approval-mode", "yolo", "--no-lsp", "--no-extensions", "--no-rules"]));
      expect(argv[argv.indexOf("--tools") + 1]).toBe("read,grep,glob,task");
      expect(argv[argv.indexOf("--model") + 1]).toBe("openrouter/anthropic/claude-sonnet-4.5");
      const overlay = await readFile(join(root, "overlay.yml"), "utf8");
      expect(overlay).toMatch(/^ {2}structured: true$/m);
      expect(overlay).toMatch(/^ {4}bash: "deny"$/m);
      expect(overlay).toMatch(/^ {4}write: "deny"$/m);
      expect(overlay).toMatch(/^ {4}task: "allow"$/m);
      expect(overlay).toMatch(/^ {2}enabled: false$/m);
      // The slot is given back, and the overlay is gone.
      await eventually(() => scheduler.stats().running.omp, 0);
      await eventually(() => readdir(join(creds, USER, "omp", "run")), []);
    });

    it("fails the review with where to add a key, and never starts OMP", async () => {
      const { agent, appended } = await reviewReactor(person);
      agent.react({ type: "review.run", projectId: PROJECT, scope: "uncommitted" }, [requested]);
      await until(appended, ended);
      expect(appended.flat()).toEqual([
        expect.objectContaining({ type: "review.failed", reviewId: REVIEW, scope: "uncommitted", error: expect.stringMatching(/^No OpenRouter API key is set/) }),
      ]);
      expect(existsSync(join(root, "argv.txt"))).toBe(false);
    });
  });

  describe("a handoff to another provider (solution §5.4)", () => {
    const NEW_THREAD = "99999999-9999-4999-8999-999999999999";
    const NEW_HASH = "n3wsess10n00";
    const principal = { userId: USER, sessionId: "s", scopes: ["read", "write", "exec"] as ("read" | "write" | "exec")[] };
    const handedOff = (event: DomainEvent) => event.type === "thread.handed_off" && event.threadId === THREAD;
    const ended = (event: DomainEvent) => handedOff(event) || event.type === "thread.handoff_failed";

    /** The source's log, in its provider's vocabulary: what every provider's normaliser emits. */
    function history(provider: string): DomainEvent[] {
      const turnId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      return [
        { type: "user.message", threadId: THREAD, text: `Fix the parser bug (on ${provider}).` },
        { type: "turn.started", threadId: THREAD, turnId, provider: provider as "claude" },
        { type: "agent.tool_use", threadId: THREAD, turnId, toolUseId: "t1", name: "edit_file", input: { path: "src/parser.ts" } },
        { type: "agent.tool_result", threadId: THREAD, turnId, toolUseId: "t1", content: "ok", isError: false, durationMs: 3 },
        { type: "file.changed", projectId: PROJECT, path: "src/parser.ts", change: "modified" },
        { type: "agent.message", threadId: THREAD, turnId, content: [{ type: "text", text: "Fixed the off-by-one." }] },
      ];
    }

    /**
     * The reactor as `#handoffTo` reads -- the thread, whom to bill -- with
     * the thread's log in the store and the engine's answers to the new
     * thread and its message recorded.
     */
    async function handoffReactor(threadRow: Row, log: DomainEvent[], options: { refuseSend?: string; briefWaitMs?: number } = {}) {
      // The project's checkout, which the brief's process runs in.
      await mkdir(join(root, "workspaces", PROJECT), { recursive: true });
      const creds = join(root, "creds");
      const providers = new ProviderService(
        {} as Database,
        { CREDS_ROOT: creds } as Config,
        new HostProcessHost(),
        createProviders({ claudeBin: "claude", codexBin: "codex", ompBin: OMP_BIN }),
      );
      const scheduler = new TurnScheduler({ cliPerUser: 2, cliTotal: 2, nativeTotal: 2, ompTotal: 1 });
      const dispatched: Command[] = [];
      const appendedTo: { threadId: string | null; batch: DomainEvent[] }[] = [];
      const rows: unknown[][] = [[threadRow], [owner], [keyed]];
      const next = () => Promise.resolve(rows.shift() ?? []);
      const chain: Record<string, unknown> = {};
      for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
      chain.limit = next;
      chain.then = (resolve: (value: unknown) => void, reject: (error: unknown) => void) => next().then(resolve, reject);
      const store = {
        append: async (target: { threadId: string | null }, batch: DomainEvent[]) => {
          appendedTo.push({ threadId: target.threadId, batch });
          return [];
        },
        threadHistory: async () => log.map((event, i) => ({ id: String(i), threadId: THREAD, projectId: PROJECT, seq: i, createdAt: "", event })),
      } as unknown as EventStore;
      const errors: unknown[] = [];
      const agent = new AgentTurnReactor(
        { select: () => chain, update: noUpdate } as unknown as Database,
        store,
        {
          workspaceRoot: join(root, "workspaces"),
          secretKey: SECRET,
          defaultModel: "anthropic/claude-sonnet-4.5",
          searchModel: "google/gemini-flash",
          cliEnabled: true,
          providers,
          scheduler,
          ...(options.briefWaitMs !== undefined ? { briefWaitMs: options.briefWaitMs } : {}),
          dispatch: async (_principal: unknown, command: Command) => {
            dispatched.push(command);
            if (command.type === "thread.create") {
              return {
                ok: true,
                events: [
                  {
                    id: "1",
                    threadId: NEW_THREAD,
                    projectId: PROJECT,
                    seq: 0,
                    createdAt: "",
                    event: { type: "thread.created", threadId: NEW_THREAD, projectId: PROJECT, title: "t", hash: NEW_HASH, worktreeOf: THREAD },
                  },
                ],
              };
            }
            if (options.refuseSend) return { ok: false, code: "conflict", message: options.refuseSend };
            return { ok: true, events: [] };
          },
        } as unknown as AgentOptions,
        (error) => errors.push(error),
      );
      return { agent, dispatched, appendedTo, scheduler, creds, errors };
    }

    it.each([
      ["claude", "codex"],
      ["codex", "omp"],
      ["omp", "claude"],
    ] as const)("%s -> %s: writes the brief on OMP, opens the new thread in the same folder, and sends it the brief", async (from, to) => {
      const log = join(root, "print.jsonl");
      const saved = process.env.FAKE_OMP_PRINT_LOG;
      process.env.FAKE_OMP_PRINT_LOG = log;
      try {
        // The folder the work is in, which the handoff must leave as it was.
        const tree = join(root, "workspaces", PROJECT);
        await mkdir(join(tree, "src"), { recursive: true });
        await writeFile(join(tree, "src", "parser.ts"), "export const fixed = true;\n");
        const before = await readdir(tree, { recursive: true });

        const source = { ...thread, title: "Fix the parser", provider: from, providerSessionId: "sess-1" };
        const { agent, dispatched, appendedTo, scheduler, creds, errors } = await handoffReactor(source, history(from));
        agent.react(
          { type: "thread.handoff_to", threadId: THREAD, targetProvider: to, focus: "the tests" },
          [{ type: "thread.handoff_requested", threadId: THREAD, targetProvider: to, focus: "the tests" }],
          principal,
        );
        const flat = () => appendedTo.flatMap((entry) => entry.batch);
        const deadline = Date.now() + 10_000;
        while (!flat().some(ended) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        expect(errors).toEqual([]);

        // The brief, from the masked transcript, on the compaction model's smol role, with no tools and no session.
        const [asked] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { argv: string[]; stdin: string });
        expect(asked!.argv).toEqual(expect.arrayContaining(["-p", "--no-session", "--no-tools", "--model", "@smol"]));
        expect(asked!.stdin).toContain(`Fix the parser bug (on ${from}).`);
        expect(asked!.stdin).toContain("## Files changed\n- src/parser.ts (modified)");
        // The fake echoes what follows "Focus on:" -- the focus, then the length the new session can take (plan2 §3.5).
        const brief = `## Goal\nFix the parser bug (on ${from}).\n## Done\nRead ${asked!.stdin.length} characters of transcript.\n## Next\nthe tests\n\nKeep the brief under ${Math.floor(HANDOFF_CAP_TOKENS * 0.9)} tokens.`;

        // A new thread in this one's folder, then the brief as its first message, on the target.
        expect(dispatched).toEqual([
          { type: "thread.create", projectId: PROJECT, title: "Continued: Fix the parser", worktreeOf: THREAD },
          { type: "thread.send", threadId: NEW_THREAD, text: `<handoff-brief>\n${brief}\n</handoff-brief>\n\nContinue from here.`, provider: to },
        ]);
        const link = { type: "thread.handed_off", fromThreadId: THREAD, fromHash: "abcdef123456", toThreadId: NEW_THREAD, toHash: NEW_HASH, targetProvider: to, brief };
        // Linked from both ends: the new thread first, before its message is sent.
        expect(appendedTo).toEqual([
          { threadId: NEW_THREAD, batch: [{ ...link, threadId: NEW_THREAD }] },
          { threadId: THREAD, batch: [{ ...link, threadId: THREAD }] },
        ]);

        // The files are as they were, and nothing is left behind.
        expect(await readdir(tree, { recursive: true })).toEqual(before);
        expect(await readFile(join(tree, "src", "parser.ts"), "utf8")).toBe("export const fixed = true;\n");
        await eventually(() => scheduler.stats().running.omp, 0);
        await eventually(() => readdir(join(creds, USER, "omp", "run")), []);
      } finally {
        if (saved === undefined) delete process.env.FAKE_OMP_PRINT_LOG;
        else process.env.FAKE_OMP_PRINT_LOG = saved;
      }
    });

    it("asks the new thread the message a limit stopped, and says why on both links", async () => {
      const { agent, dispatched, appendedTo, errors } = await handoffReactor({ ...thread, title: "t", provider: "claude" }, history("claude"));
      const requested = { type: "thread.handoff_requested", threadId: THREAD, targetProvider: "codex", message: "Add the retry test", reason: "limit" } as const;
      agent.react({ type: "thread.handoff_to", threadId: THREAD, targetProvider: "codex", message: "Add the retry test", reason: "limit" }, [requested], principal);
      const deadline = Date.now() + 10_000;
      while (!appendedTo.flatMap((entry) => entry.batch).some(ended) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(errors).toEqual([]);
      const sent = dispatched.find((command) => command.type === "thread.send");
      expect(sent).toMatchObject({ provider: "codex", text: expect.stringMatching(/<\/handoff-brief>\n\nAdd the retry test$/) });
      expect(appendedTo.map((entry) => entry.batch[0])).toEqual([
        expect.objectContaining({ type: "thread.handed_off", threadId: NEW_THREAD, reason: "limit" }),
        expect.objectContaining({ type: "thread.handed_off", threadId: THREAD, reason: "limit" }),
      ]);
    });

    it("hands the conversation over as it was said when no brief can be written, and says why (plan2 §3.5)", async () => {
      const saved = process.env.FAKE_OMP_PRINT_FAIL;
      process.env.FAKE_OMP_PRINT_FAIL = "No API key found for openrouter.";
      try {
        const { agent, dispatched, appendedTo } = await handoffReactor({ ...thread, title: "t", provider: "claude" }, history("claude"));
        agent.react({ type: "thread.handoff_to", threadId: THREAD, targetProvider: "omp" }, [
          { type: "thread.handoff_requested", threadId: THREAD, targetProvider: "omp" },
        ], principal);
        const deadline = Date.now() + 10_000;
        while (!appendedTo.some((entry) => entry.threadId === THREAD) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        const sent = dispatched.find((command) => command.type === "thread.send");
        expect(sent).toMatchObject({ type: "thread.send", provider: "omp" });
        expect(sent?.type === "thread.send" && sent.text).toContain("Fix the parser bug (on claude).");
        expect(sent?.type === "thread.send" && sent.text).toContain("Fixed the off-by-one.");
        const [handed] = appendedTo.find((entry) => entry.threadId === THREAD)!.batch;
        expect(handed).toMatchObject({ type: "thread.handed_off", targetProvider: "omp" });
        // Why it is not a brief: OMP failed, and so did the thread's own harness.
        expect(handed?.type === "thread.handed_off" && handed.briefNote).toMatch(/OMP could not write it: error: No API key found for openrouter\./);
        expect(handed?.type === "thread.handed_off" && handed.briefNote).toMatch(/Claude Code could not either/);
      } finally {
        if (saved === undefined) delete process.env.FAKE_OMP_PRINT_FAIL;
        else process.env.FAKE_OMP_PRINT_FAIL = saved;
      }
    });

    it("does not wait for ever for room to write the brief: it says what it waits for, then hands the conversation over as it was said", async () => {
      const { agent, dispatched, appendedTo, scheduler } = await handoffReactor({ ...thread, title: "t", provider: "claude" }, history("claude"), { briefWaitMs: 50 });
      scheduler.setAdmissionGate(() => false, () => "memory");
      agent.react({ type: "thread.handoff_to", threadId: THREAD, targetProvider: "codex" }, [
        { type: "thread.handoff_requested", threadId: THREAD, targetProvider: "codex" },
      ], principal);
      const own = () => appendedTo.filter((entry) => entry.threadId === THREAD).flatMap((entry) => entry.batch);
      const deadline = Date.now() + 10_000;
      while (!own().some(ended) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(own()[0]).toEqual({ type: "agent.queued", threadId: THREAD, ahead: 0, reason: "memory" });
      expect(own().at(-2)).toEqual({ type: "agent.admitted", threadId: THREAD });
      expect(own().at(-1)).toMatchObject({ type: "thread.handed_off", briefNote: expect.stringContaining("the server had no room for it in time") });
      expect(dispatched.find((command) => command.type === "thread.send")).toMatchObject({ text: expect.stringContaining("Fix the parser bug (on claude).") });
      expect(scheduler.stats().waiting).toEqual({ cli: 0, native: 0, omp: 0 });
    });

    it("says why when the new thread's message is refused", async () => {
      const { agent, appendedTo } = await handoffReactor({ ...thread, title: "t", provider: "codex" }, history("codex"), { refuseSend: "the CLI is not signed in" });
      agent.react({ type: "thread.handoff_to", threadId: THREAD, targetProvider: "claude" }, [
        { type: "thread.handoff_requested", threadId: THREAD, targetProvider: "claude" },
      ], principal);
      const deadline = Date.now() + 10_000;
      while (!appendedTo.some((e) => e.threadId === THREAD) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(appendedTo.find((e) => e.threadId === THREAD)!.batch).toEqual([
        { type: "thread.handoff_failed", threadId: THREAD, error: "the new thread could not start: the CLI is not signed in" },
      ]);
    });

    it("frees the thread, saying so, when it is stopped before the brief is written", async () => {
      const { agent, dispatched, appendedTo } = await handoffReactor({ ...thread, title: "t", provider: "omp" }, history("omp"));
      agent.react({ type: "thread.handoff_to", threadId: THREAD, targetProvider: "claude" }, [
        { type: "thread.handoff_requested", threadId: THREAD, targetProvider: "claude" },
      ], principal);
      agent.react({ type: "thread.cancel", threadId: THREAD }, []);
      const deadline = Date.now() + 10_000;
      while (!appendedTo.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(dispatched).toEqual([]);
      expect(appendedTo).toEqual([{ threadId: THREAD, batch: [{ type: "thread.handoff_failed", threadId: THREAD, error: "Stopped." }] }]);
    });
  });

  it("fails the turn, spawning nothing, without an OpenRouter key", async () => {
    const { agent, appended, creds } = ompReactor(thread, person);
    agent.react(omp, [message]);
    await until(appended, closed);
    expect(appended.flat().at(-1)).toMatchObject({ type: "agent.turn_failed", error: expect.stringContaining("No OpenRouter API key") });
    await expect(readdir(join(creds, USER, "omp", "sessions"))).rejects.toThrow();
  });
});

describe("automatic switch on a usage limit (OM4.6)", () => {
  const principal = { userId: USER, sessionId: "s", scopes: ["read", "write", "exec"] as ("read" | "write" | "exec")[] };
  const FIXTURES = join(import.meta.dirname, "../../../packages/providers/src/fixtures");
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-limit-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Claude Code as the recorded limit fixture plays it, through the real normaliser. */
  const limitedClaude: AgentProvider = {
    id: "claude",
    label: "Claude Code",
    models: [],
    probe: async () => ({ installed: true, authenticated: true, authMode: "subscription" }),
    run: (input) => ({
      events: (async function* () {
        const normaliser = new ClaudeNormaliser({ ...input, workspace: input.ctx.cwd });
        for (const line of readFileSync(join(FIXTURES, "claude-limit.jsonl"), "utf8").split("\n")) yield* normaliser.push(line);
        yield* normaliser.finish({ code: 0, signal: null, interrupted: false, stderrTail: "" });
      })(),
      interrupt: async () => {},
      kill: async () => {},
    }),
  };

  /**
   * A Claude Code turn on a bound thread. The database answers by what is
   * asked: the workspace's agent settings for the handoff's read, otherwise
   * the turn's own rows in order.
   */
  function limitReactor(agentSettings: unknown, log: DomainEvent[] = [], later: unknown[][] = [], cards?: unknown, parentThreadId: string | null = null) {
    const rows: unknown[][] = [[{ ...thread, provider: "claude", providerSessionId: "s1" }], [{ stack: null }], [owner], [person], ...later];
    const select = (fields?: Record<string, unknown>) => {
      const next = () =>
        Promise.resolve(
          fields && "agent" in fields
            ? [{ agent: agentSettings, projectId: PROJECT, parentThreadId, createdByUserId: USER, credentialSource: null }]
            : // The owner's skills (`enabledSkills`): none, and out of the turn's own rows.
              fields && "description" in fields && "name" in fields
              ? []
              : (rows.shift() ?? []),
        );
      const chain: Record<string, unknown> = {};
      for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
      chain.limit = next;
      chain.then = (resolve: (value: unknown) => void, reject: (error: unknown) => void) => next().then(resolve, reject);
      return chain;
    };
    const appended: DomainEvent[][] = [];
    const store = {
      append: async (_target: unknown, batch: DomainEvent[]) => {
        appended.push(batch);
        return [];
      },
      // What came before, then what the turn appended, as the real store reads it.
      threadHistory: async () =>
        [...log, ...appended.flat()].map((event, i) => ({ id: String(i), threadId: THREAD, projectId: PROJECT, seq: i, createdAt: "", event })),
    } as unknown as EventStore;
    const dispatched: Command[] = [];
    const errors: unknown[] = [];
    const providers = {
      resolve: async () => ({ provider: limitedClaude, ctx: (cwd: string) => ({ cwd, env: {}, host: new HostProcessHost() }) }),
      health: async () => cards,
      cards: async () => cards,
    } as unknown as ProviderService;
    const agent = new AgentTurnReactor(
      { select, update: noUpdate } as unknown as Database,
      store,
      {
        workspaceRoot: join(root, "workspaces"),
        defaultModel: "anthropic/claude-sonnet-4.5",
        cliEnabled: true,
        providers,
        dispatch: async (_principal: unknown, command: Command) => {
          dispatched.push(command);
          return { ok: true, events: [] };
        },
      } as unknown as AgentOptions,
      (error) => errors.push(error),
    );
    return { agent, appended, dispatched, errors };
  }

  const on = { autoHandoff: { enabled: true, fallbackProvider: "codex" } };
  const ask = { type: "thread.send", threadId: THREAD, text: "Add the retry test", provider: "claude" } as const;
  const asked: DomainEvent = { type: "user.message", threadId: THREAD, text: "Add the retry test" };

  async function settled(run: ReturnType<typeof limitReactor>) {
    const deadline = Date.now() + 5_000;
    while (!run.appended.flat().some((e) => e.type === "agent.turn_failed") && Date.now() < deadline) await settle();
    await settle();
  }

  it("hands the recorded limit off once, to the fallback, with the message that failed", async () => {
    const run = limitReactor(on);
    run.agent.react(ask, [asked], principal);
    await settled(run);
    expect(run.appended.flat().find((e) => e.type === "agent.turn_failed")).toMatchObject({ limit: true });
    expect(run.dispatched).toEqual([
      // The same session, switched: not a new thread.
      { type: "thread.switch_harness", threadId: THREAD, targetProvider: "codex", message: "Add the retry test", reason: "limit", auto: true },
    ]);
    expect(run.errors).toEqual([]);
  });

  describe("a subagent's session no tool call is running (plan15 L3b)", () => {
    const PARENT = "99999999-9999-4999-8999-999999999999";
    afterEach(() => {
      vi.useRealTimers();
    });

    it("gets the same chain: the workspace fallback, without a card", async () => {
      const run = limitReactor(on, [], [], undefined, PARENT);
      run.agent.react(ask, [asked], principal);
      await settled(run);
      for (let i = 0; i < 20 && run.dispatched.length === 0; i++) await settle();
      expect(run.dispatched).toEqual([
        { type: "thread.switch_harness", threadId: THREAD, targetProvider: "codex", message: "Add the retry test", reason: "limit", auto: true },
      ]);
      expect(run.appended.flat().some((e) => e.type === "agent.choice_requested")).toBe(false);
    });

    it("with nothing left, waits for the reset by itself (plus up to a minute), holds its inbox and tells its parent", async () => {
      // Before the reset the recorded limit names (1793498784 s).
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-01T00:00:00.000Z"));
      const run = limitReactor({}, [], [[owner], [person]], undefined, PARENT);
      const notes: [string, string, string][] = [];
      const messaging = run.agent.messaging!;
      messaging.notify = async (parent, child, text) => { notes.push([parent, child, text]); };
      run.agent.react(ask, [asked], principal);
      await settled(run);
      const scheduled = () => run.appended.flat().find((e) => e.type === "thread.resume_scheduled");
      for (let i = 0; i < 40 && notes.length === 0; i++) await settle();
      const resume = scheduled();
      expect(resume).toMatchObject({ type: "thread.resume_scheduled", threadId: THREAD, provider: "claude", reason: "limit", turn: { message: "Add the retry test" } });
      if (resume?.type !== "thread.resume_scheduled") throw new Error("no resume");
      const delay = Date.parse(resume.at) - 1_793_498_784_000;
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(60_000);
      expect(run.appended.flat().some((e) => e.type === "agent.choice_requested")).toBe(false);
      expect(run.dispatched).toEqual([]);
      expect(notes).toEqual([[PARENT, THREAD, expect.stringContaining("carries on by itself")]]);
      // Held: a delivery now reads nothing; the resume lets it go.
      const db = (messaging as unknown as { db: { select: (...args: unknown[]) => unknown } }).db;
      const select = vi.spyOn(db, "select");
      messaging.requestDelivery(THREAD);
      await settle();
      expect(select).not.toHaveBeenCalled();
      messaging.resume(THREAD);
      messaging.requestDelivery(THREAD);
      await settle();
      expect(select).toHaveBeenCalled();
      await run.agent.killAll();
    });

    it("with nothing left and no reset known, ends and tells its parent instead of asking", async () => {
      const run = limitReactor({}, [], [[owner], [person]], undefined, PARENT);
      const notes: string[] = [];
      run.agent.messaging!.notify = async (_parent, _child, text) => { notes.push(text); };
      run.agent.react(ask, [asked], principal);
      await settled(run);
      for (let i = 0; i < 40 && notes.length === 0; i++) await settle();
      expect(notes).toEqual([expect.stringContaining("when it resets is not known")]);
      expect(run.appended.flat().some((e) => e.type === "agent.choice_requested" || e.type === "thread.resume_scheduled")).toBe(false);
    });
  });

  describe("with more than one account", () => {
    const account = (id: string, label: string, limitResetsAt: Date | null = null) => ({
      id, subject: USER, provider: "claude", label, context: "personal", dirName: label === "Default" ? "claude" : `claude-${label}`,
      authStatus: "signed_in", limitResetsAt, limitEstimated: false, lastUsedAt: null, createdAt: new Date(), warmupCron: null,
    });
    const FIRST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const SECOND = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const reactor = (settings: unknown, second: ReturnType<typeof account>) => {
      const run = limitReactor(settings);
      const agent = run.agent as unknown as { options: Record<string, unknown>; db: unknown };
      const first = account(FIRST, "Default");
      agent.options.profiles = {
        list: async () => [first, second],
        owned: async () => null,
        projectDefault: async () => null,
        defaultFor: async () => first,
        touch: async () => {},
        markLimited: async () => new Date(),
      };
      Object.assign(agent.options.providers as object, { profileHealth: async () => ({ authenticated: true, authMode: "subscription" }) });
      // Answered by what is asked: these reads come in no fixed order.
      const base = agent.db as { select(fields?: Record<string, unknown>): unknown };
      agent.db = {
        ...base,
        select: (fields?: Record<string, unknown>) => {
          const rows = !fields ? null
            : "creator" in fields ? [{ creator: USER }]
            : "openrouterKeyEncrypted" in fields ? [person]
            : "requiredContext" in fields ? [{ requiredContext: null }]
            : Object.keys(fields).join() === "profileId" ? [{ profileId: null }]
            : null;
          if (!rows) return base.select(fields);
          const chain: Record<string, unknown> = {};
          for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
          chain.limit = () => Promise.resolve(rows);
          return chain;
        },
      };
      return run;
    };

    it("moves to the other account by itself, before the workspace's fallback", async () => {
      const run = reactor(on, account(SECOND, "Second"));
      run.agent.react({ ...ask, model: "claude-opus-5-5" }, [asked], principal);
      await settled(run);
      for (let i = 0; i < 20 && run.dispatched.length === 0; i++) await settle();
      expect(run.dispatched).toEqual([
        { type: "thread.switch_harness", threadId: THREAD, targetProvider: "claude", targetProfileId: SECOND, model: "claude-opus-5-5", message: "Add the retry test", reason: "limit", auto: true },
      ]);
      expect(run.appended.flat().some((e) => e.type === "agent.choice_requested")).toBe(false);
    });

    it("asks once, saying why, when the other account is spent too", async () => {
      const run = reactor({}, account(SECOND, "Second", new Date(Date.now() + 3_600_000)));
      run.agent.react(ask, [asked], principal);
      await settled(run);
      const cards = () => run.appended.flat().filter((e) => e.type === "agent.choice_requested");
      for (let i = 0; i < 20 && cards().length === 0; i++) await settle();
      expect(run.dispatched).toEqual([]);
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toMatchObject({ detail: expect.stringContaining("Second: Limited until") });
      expect(JSON.stringify(cards()[0])).not.toContain("profile:");
    });
  });

  it("tells the harness taking over which subagents to start again", async () => {
    const turnId = "55555555-5555-4555-8555-555555555555";
    const at = { threadId: THREAD, turnId };
    const log = [
      asked,
      { type: "turn.started", ...at },
      { type: "agent.tool_use", ...at, toolUseId: "a", name: "Agent", input: { prompt: "Write the parser", model: "sonnet" } },
      { type: "agent.subagent_started", ...at, subagentId: "a", parentToolUseId: "a", agent: "general-purpose", description: "Parser", model: null },
      { type: "agent.subagent_finished", ...at, subagentId: "a", status: "aborted", result: null },
      { type: "agent.turn_failed", ...at, error: "limit", limit: true },
    ] as DomainEvent[];
    const run = limitReactor({}, log, [[owner], [person]]);
    const requested: DomainEvent = { type: "thread.harness_switch_requested", threadId: THREAD, fromProvider: "claude", targetProvider: "codex", message: "Add the retry test", reason: "limit" };
    run.agent.react({ type: "thread.switch_harness", threadId: THREAD, targetProvider: "codex", reason: "limit" }, [requested], principal);
    const ended = () => run.appended.flat().find((e) => e.type === "thread.harness_switched" || e.type === "thread.harness_switch_failed");
    for (let i = 0; i < 50 && !ended(); i++) await settle();
    expect(ended()).toMatchObject({ type: "thread.harness_switched", toProvider: "codex", brief: expect.stringMatching(/Subagents to start again[\s\S]*"Parser"[\s\S]*Write the parser/) });
  });

  it("asks in the chat which harness carries on when nothing is automatic, and switches to the answer", async () => {
    const card = (id: string, label: string, signedIn: boolean) => ({
      id,
      label,
      installed: true,
      authenticated: signedIn,
      authMode: signedIn ? "subscription" : "none",
      enabled: true,
      models: [],
    });
    const cards = {
      claude: card("claude", "Claude Code", true),
      codex: card("codex", "Codex", false),
      native: { ...card("native", "Default", true), authMode: "api-key" },
      omp: card("omp", "Custom", false),
    };
    const log: DomainEvent[] = [];
    const run = limitReactor({}, log, [[owner], [person]], cards);
    run.agent.react(ask, [asked], principal);
    await settled(run);
    const asking = run.appended.flat().find((e) => e.type === "agent.choice_requested");
    expect(asking).toMatchObject({ kind: "harness_limit", provider: "claude", message: "Add the retry test" });
    if (asking?.type !== "agent.choice_requested") throw new Error("no card");
    // Every harness but the limited one, saying why one cannot be picked.
    expect(asking.options).toEqual([
      expect.objectContaining({ id: "wait", provider: "claude", schedule: true }),
      { id: "codex", label: "Continue on Codex", provider: "codex", pickModel: true, blocker: "Sign in to Codex in Settings" },
      { id: "custom", label: "Continue on an OpenRouter model", provider: "native", pickModel: true, detail: "Billed to the OpenRouter key" },
    ]);
    expect(run.dispatched).toEqual([]);

    // The card is in the history already, after the turn that hit the limit.
    run.agent.react(
      { type: "thread.choice_reply", threadId: THREAD, requestId: asking.requestId, optionId: "custom", model: "moonshotai/kimi-k2" },
      [],
      principal,
    );
    await settle();
    expect(run.appended.flat()).toContainEqual({
      type: "agent.choice_resolved",
      threadId: THREAD,
      requestId: asking.requestId,
      optionId: "custom",
      model: "moonshotai/kimi-k2",
    });
    expect(run.dispatched).toEqual([
      {
        type: "thread.switch_harness",
        threadId: THREAD,
        targetProvider: "native",
        model: "moonshotai/kimi-k2",
        message: "Add the retry test",
        reason: "limit",
      },
    ]);

    // A card a later turn overtook is left alone.
    log.push({ type: "turn.started", threadId: THREAD, turnId: "55555555-5555-4555-8555-555555555555" });
    const before = run.dispatched.length;
    run.agent.react({ type: "thread.choice_reply", threadId: THREAD, requestId: asking.requestId, optionId: "codex" }, [], principal);
    await settle();
    expect(run.dispatched).toHaveLength(before);
  });

  const RESUME = "77777777-7777-4777-8777-777777777777";
  const CARD: DomainEvent = {
    type: "agent.choice_requested",
    threadId: THREAD,
    requestId: "wait-1",
    kind: "harness_limit",
    title: "Claude Code hit its usage limit",
    options: [{ id: "wait", label: "Continue later", provider: "claude", schedule: true }],
    provider: "claude",
    message: "Add the retry test",
    turn: { message: "Add the retry test", model: "claude-opus-5-5", plan: "draft" },
  };
  const opened: DomainEvent = { type: "turn.started", threadId: THREAD, turnId: "55555555-5555-4555-8555-555555555555" };
  const waitFor = (at?: string): Command => ({ type: "thread.choice_reply", threadId: THREAD, requestId: "wait-1", optionId: "wait", ...(at ? { at } : {}) });

  it("records the turn it stopped on the card, for asking again", async () => {
    const run = limitReactor({}, [], [[owner], [person]]);
    run.agent.react({ ...ask, model: "claude-opus-5-5" }, [asked], principal);
    await settled(run);
    expect(run.appended.flat().find((e) => e.type === "agent.choice_requested")).toMatchObject({
      turn: { message: "Add the retry test", model: "claude-opus-5-5" },
    });
  });

  it("waits until the time the person set, and leaves the card open without one", async () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const run = limitReactor({}, [opened, CARD]);
    run.agent.react(waitFor(), [], principal);
    await settle();
    expect(run.appended).toEqual([]);
    run.agent.react(waitFor(at), [], principal);
    await settle();
    expect(run.appended.flat()).toMatchObject([
      { type: "agent.choice_resolved", optionId: "wait" },
      // Nothing had been done yet: the message itself goes again, still a plan draft.
      { type: "thread.resume_scheduled", at, provider: "claude", scheduledBy: USER, turn: { message: "Add the retry test", model: "claude-opus-5-5", plan: "draft" } },
    ]);
    expect(run.dispatched).toEqual([]);
    await run.agent.killAll();
  });

  it("carries on rather than starting over when the turn had begun its work", async () => {
    const used: DomainEvent = { type: "agent.tool_use", threadId: THREAD, turnId: "55555555-5555-4555-8555-555555555555", toolUseId: "t", name: "Edit", input: {} } as DomainEvent;
    const run = limitReactor({}, [opened, used, CARD]);
    run.agent.react(waitFor(new Date(Date.now() + 3_600_000).toISOString()), [], principal);
    await settle();
    expect(run.appended.flat()[1]).toMatchObject({ turn: { message: expect.stringContaining("Carry on"), model: "claude-opus-5-5" } });
    await run.agent.killAll();
  });

  /** A reactor whose thread row, at the resume's time, is `row`. */
  async function due(row: Record<string, unknown>) {
    const run = limitReactor({});
    const resume = { resumeId: RESUME, at: new Date().toISOString(), provider: "claude", turn: { message: "Go on", model: "m", effort: "high" }, scheduledBy: USER };
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
    chain.limit = () => Promise.resolve([{ status: "error", projectId: PROJECT, archivedAt: null, settleState: null, resume, ...row }]);
    (run.agent as unknown as { db: unknown }).db = { select: () => chain };
    const event: DomainEvent = { type: "thread.resume_scheduled", threadId: THREAD, ...resume } as DomainEvent;
    run.agent.react({ type: "thread.resume_update", threadId: THREAD, resumeId: RESUME, at: resume.at }, [event], principal);
    for (let i = 0; i < 5; i++) await settle();
    await run.agent.killAll();
    return run;
  }

  it("sends the waiting turn at its time", async () => {
    const run = await due({});
    expect(run.dispatched).toEqual([
      { type: "thread.send", threadId: THREAD, text: "Go on", provider: "claude", model: "m", effort: "high" },
    ]);
  });

  it("sends nothing for a replaced, archived or busy session", async () => {
    expect((await due({ resume: null })).dispatched).toEqual([]);
    expect((await due({ status: "running" })).dispatched).toEqual([]);
    const archived = await due({ archivedAt: new Date() });
    expect(archived.dispatched).toEqual([]);
    expect(archived.appended.flat()).toMatchObject([{ type: "thread.resume_cancelled", resumeId: RESUME, error: expect.any(String) }]);
  });

  it("does not switch back on its own to a harness a limit switched away from", async () => {
    const back = {
      type: "thread.harness_switched",
      threadId: THREAD,
      fromProvider: "codex",
      toProvider: "claude",
      brief: "b",
      reason: "limit",
    } as const;
    const run = limitReactor(on, [back]);
    run.agent.react(ask, [asked], principal);
    await settled(run);
    expect(run.dispatched).toEqual([]);
  });

  it("does not loop: a thread a limit handoff started, or one that made one, fails as it would", async () => {
    const link = {
      type: "thread.handed_off",
      fromThreadId: "99999999-9999-4999-8999-999999999999",
      fromHash: "abcdef654321",
      toThreadId: THREAD,
      toHash: "abcdef123456",
      targetProvider: "claude",
      brief: "b",
      reason: "limit",
    } as const;
    for (const log of [[{ ...link, threadId: THREAD }], [{ ...link, threadId: THREAD, fromThreadId: THREAD, toThreadId: link.fromThreadId }]]) {
      const run = limitReactor(on, log);
      run.agent.react(ask, [asked], principal);
      await settled(run);
      expect(run.appended.flat().some((e) => e.type === "agent.turn_failed")).toBe(true);
      expect(run.dispatched).toEqual([]);
    }
  });

  it("does nothing with the setting off, with no fallback, or with the limited provider as the fallback", async () => {
    for (const settings of [
      {},
      { autoHandoff: { enabled: false, fallbackProvider: "codex" } },
      { autoHandoff: { enabled: true, fallbackProvider: null } },
      { autoHandoff: { enabled: true, fallbackProvider: "claude" } },
    ]) {
      const run = limitReactor(settings);
      run.agent.react(ask, [asked], principal);
      await settled(run);
      expect(run.dispatched).toEqual([]);
    }
  });
});

describe("the OMP bridge on a Claude Code turn (OM6.4)", () => {
  const SECRET = "ab".repeat(32);
  const keyed = { ...person, openrouterKeyEncrypted: encryptSecret("sk-or-bridge", SECRET), defaultModel: "openai/gpt-5" };
  const ask: Command = { type: "thread.send", threadId: THREAD, text: "hi", provider: "claude" };
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-bridge-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** What the turn handed Claude Code, read while the CLI "runs". */
  interface Seen {
    input: ProviderRunInput;
    config: { mcpServers: { omp: { command: string; args: string[]; env: Record<string, string> } } } | null;
    mode: number | null;
    overlay: string | null;
  }

  /** A Claude Code that runs nothing, through the real `ProviderService` (no token in the database). */
  function bridgeReactor(
    personRow: Record<string, unknown>,
    agentSettings: unknown,
    withBridge = true,
    id: "claude" | "codex" | "omp" = "claude",
    threadRow: Record<string, unknown> = thread,
    extra: {
      omp?: AgentProvider;
      messages?: unknown[][];
      trusted?: boolean;
      doneGate?: boolean;
      subagents?: boolean;
      verification?: AgentOptions["verification"];
      duringTurn?: (input: ProviderRunInput) => Promise<void>;
      bridgeBin?: string; outputs?: unknown; capturesOutput?: boolean;
      /** The CLI started ahead of its message; `run` is the turn on it. */
      warm?: (input: ProviderRunInput, run: (input: ProviderRunInput) => AgentRun) => WarmRun;
      /** Answers to the selects after the person's, in order. */
      rows?: unknown[][];
      /** Codex's between-turns compaction (`thread/compact/start`). */
      compact?: (input: { threadId: string; resumeToken: string }) => Promise<DomainEvent[]>;
    } = {},
  ) {
    const seen: Seen[] = [];
    const claude: AgentProvider & { compact?: (input: { threadId: string; resumeToken: string }) => Promise<DomainEvent[]> } = {
      ...(extra.compact ? { compact: extra.compact } : {}),
      capturesOutput: async () => extra.capturesOutput ?? false,
      ...(extra.warm
        ? {
            launchKey: (input: ProviderRunInput) => JSON.stringify([input.model, input.effort, input.resumeToken, input.permissionMode, input.instructions, input.mcpConfigPath, input.captureHook, input.doneHook]).replaceAll(input.turnId, "<turn>"),
            warm: (input: ProviderRunInput) => extra.warm!(input, (turnInput) => claude.run(turnInput)),
          }
        : {}),
      id,
      label: id,
      models: [],
      probe: async () => ({ installed: true, authenticated: true, authMode: "subscription" }),
      run: (input) => {
        // Codex's argv names a file with the environment in it; read it as the bridge would.
        const path = input.mcpConfigPath ?? input.codexMcp?.env.UCCH_BRIDGE_ENV_FILE;
        const read = path ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : null;
        const config = !read
          ? null
          : input.codexMcp
            ? { mcpServers: { omp: { command: input.codexMcp.command, args: [...input.codexMcp.args], env: read as Record<string, string> } } }
            : (read as unknown as Seen["config"]);
        const overlay = config?.mcpServers.omp.env.UCCH_OMP_OVERLAY;
        seen.push({
          input,
          config,
          mode: path ? statSync(path).mode & 0o777 : null,
          overlay: overlay ? readFileSync(overlay, "utf8") : null,
        });
        return {
          events: (async function* () {
            await extra.duringTurn?.(input);
            for (const content of extra.messages ?? []) {
              yield { type: "agent.message", threadId: input.threadId, turnId: input.turnId, content } satisfies DomainEvent;
            }
            yield {
              type: "agent.turn_completed",
              threadId: input.threadId,
              turnId: input.turnId,
              stopReason: "end_turn",
              usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
              costUsd: 0,
            } satisfies DomainEvent;
          })(),
          interrupt: async () => {},
          kill: async () => {},
        };
      },
    };
    const real = createProviders({ claudeBin: "claude", codexBin: "codex", ompBin: "omp" });
    const providers = new ProviderService({} as Database, { CREDS_ROOT: join(root, "creds") } as Config, new HostProcessHost(), {
      ...real,
      ...(extra.omp ? { omp: extra.omp } : {}),
      [id]: claude,
    });
    if (extra.warm) {
      const card = (installed: boolean) => ({ enabled: installed, installed, authenticated: installed, authMode: installed ? "subscription" : "none" });
      vi.spyOn(providers, "cards").mockResolvedValue({ claude: card(true), codex: card(false), omp: card(false), antigravity: card(false), native: card(false) } as never);
    }
    const tokens = new Map<string, { ownerId: string; threadId: string }>();
    const registered: string[] = [];
    const leases = {
      register(holder: { ownerId: string; threadId: string }) {
        const token = `tok-${registered.length}`;
        registered.push(token);
        tokens.set(token, holder);
        return { token, revoke: () => void tokens.delete(token) };
      },
      reserve(holder: { ownerId: string; threadId: string }) {
        const token = `tok-${registered.length}`;
        registered.push(token);
        return { token, activate: (turnId: string) => void tokens.set(token, { ...holder, turnId } as typeof holder), revoke: () => void tokens.delete(token) };
      },
    };
    const built = reactorWith(
      {
        workspaceRoot: join(root, "workspaces"),
        secretKey: SECRET,
        defaultModel: "anthropic/claude-sonnet-4.5",
        cliEnabled: true,
        providers,
        ...(withBridge ? { ompBridge: { bin: extra.bridgeBin ?? join(root, "uninstalled", "omp-bridge.mjs"), ompBin: "/usr/bin/omp", socket: "/c/omp-scheduler.sock", maxSeconds: 240, leases } } : {}),
        ...(extra.verification ? { verification: extra.verification } : {}),
        ...(extra.outputs ? { outputs: extra.outputs as never } : {}),
        ...(extra.warm ? { warm: { max: 3, idleMs: 60_000 } } : {}),
        // `ucch_agent` is offered only with a bus to follow its sessions on.
        ...(extra.subagents ? { bus: { subscribe: () => () => {} }, dispatch: async () => ({ ok: true, events: [] }) } : {}),
      },
      [threadRow],
      [{ stack: null, agent: agentSettings, ...(extra.trusted ? { ompTrusted: true } : {}), ...(extra.doneGate === false ? { doneGate: false } : {}) }],
      [owner],
      [personRow],
      ...(extra.rows ?? []),
    );
    return { ...built, seen, tokens, registered };
  }

  async function turn(run: ReturnType<typeof bridgeReactor>, command: Command = ask, said: DomainEvent = message, by?: Principal) {
    run.agent.react(command, [said], by);
    const deadline = Date.now() + 5_000;
    const done = (e: DomainEvent) => e.type === "agent.turn_completed" || e.type === "agent.turn_failed";
    while (!run.appended.flat().some(done) && Date.now() < deadline) await settle();
    await settle();
    expect(run.appended.flat().find(done)?.type).toBe("agent.turn_completed");
    expect(run.errors).toEqual([]);
  }

  describe("started while the message is typed", () => {
    const idle = { ...thread, status: "idle" };
    /** The turn's own lookups, after the preparation's. */
    const again = [[idle], [{ stack: null, agent: {} }], [owner], [keyed]];

    async function typed(draft: { model?: string; plan?: "draft" }, sent: Command, maySend = true) {
      const bridgeBin = join(root, "omp-bridge.mjs");
      await writeFile(bridgeBin, "");
      const warmed: ProviderRunInput[] = [];
      const started: ProviderRunInput[] = [];
      let disposed = 0;
      let liveWhileWaiting: unknown[] = [];
      const run = bridgeReactor(keyed, {}, true, "claude", idle, {
        bridgeBin,
        warm: (input, go) => {
          warmed.push(input);
          liveWhileWaiting = [...run.tokens.values()];
          return { lost: new Promise(() => {}), start: (turnInput) => (started.push(turnInput), go(turnInput)), dispose: async () => void disposed++ };
        },
      });
      run.agent.composing(THREAD, { provider: "claude", ...draft }, USER, async () => maySend);
      if (maySend) await vi.waitFor(() => expect([warmed.length, ...run.errors]).toEqual([1]));
      else await settle();
      // The preparation's lookups are over: the turn makes its own.
      await settle();
      if (maySend) run.rows.splice(0, run.rows.length, ...again);
      await turn(run, sent, "plan" in sent ? ({ ...message, plan: sent.plan } as DomainEvent) : message);
      await vi.waitFor(() => expect(run.tokens.size).toBe(0));
      return { run, warmed, started, disposed: () => disposed, liveWhileWaiting };
    }

    it("is the one that answers, with the message, and its tools are live only then", async () => {
      const { run, warmed, started, disposed, liveWhileWaiting } = await typed({}, ask);
      expect(warmed[0]!.prompt).not.toContain("hi");
      expect(liveWhileWaiting).toEqual([]);
      expect(started).toHaveLength(1);
      expect(started[0]!.prompt).toContain("hi");
      expect(started[0]!.turnId).not.toBe(warmed[0]!.turnId);
      expect(run.seen).toHaveLength(1);
      expect(disposed()).toBe(0);
      // The files of both are gone with the turn.
      await vi.waitFor(() => expect([warmed[0]!.mcpConfigPath!, started[0]!.mcpConfigPath!].map((path) => existsSync(path))).toEqual([false, false]));
    });

    it("is ended, and the turn starts its own, when the message asks for another model", async () => {
      const { run, warmed, started, disposed } = await typed({ model: "claude-haiku-5-5" }, { ...ask, model: "claude-opus-5-6" } as Command);
      expect(started).toEqual([]);
      expect(disposed()).toBe(1);
      expect(run.seen).toHaveLength(1);
      expect(run.seen[0]!.input.model).toBe("claude-opus-5-6");
      await vi.waitFor(() => expect(existsSync(warmed[0]!.mcpConfigPath!)).toBe(false));
    });

    it("is the one that answers when its draft named the model, or plan mode, the message asks for", async () => {
      const model = await typed({ model: "claude-opus-5-6" }, { ...ask, model: "claude-opus-5-6" } as Command);
      expect([model.started.length, model.disposed()]).toEqual([1, 0]);
      expect(model.warmed[0]!.model).toBe("claude-opus-5-6");

      const plan = await typed({ plan: "draft" }, { ...ask, plan: "draft" } as Command);
      expect([plan.started.length, plan.disposed()]).toEqual([1, 0]);
      expect(plan.warmed[0]!.readOnly).toBe(true);

      // Typed as an ordinary message, sent as a plan: that one could have written files.
      const late = await typed({}, { ...ask, plan: "draft" } as Command);
      expect([late.started.length, late.disposed()]).toEqual([0, 1]);
    });

    it("is not started for someone who may not send", async () => {
      const { run, warmed } = await typed({}, ask, false);
      expect(warmed).toEqual([]);
      expect(run.seen).toHaveLength(1);
    });
  });

  it.each([
    ["starts from a recap when its transcript stayed behind", false, false],
    ["resumes when the transcript came along", true, true],
  ])("after a move to another server %s", async (_name, transcript, resumes) => {
    const run = bridgeReactor(keyed, {}, false, "claude", { ...thread, provider: "claude", providerSessionId: "cli-session", placementGeneration: 2 });
    run.history.push(
      { type: "user.message", threadId: THREAD, text: "Name the ship Beagle" },
      { type: "agent.message", threadId: THREAD, turnId: "00000000-0000-4000-8000-0000000000f1", content: [{ type: "text", text: "The ship is the Beagle." }] },
      { type: "thread.moved", threadId: THREAD, nodeId: "vps", generation: 2, from: "main", to: "vps", transcript },
    );
    await turn(run);
    const input = run.seen[0]!.input;
    expect(input.resumeToken ?? null).toBe(resumes ? "cli-session" : null);
    expect(input.prompt.includes("The ship is the Beagle.")).toBe(!resumes);
  });

  it("starts from a recap in a session that came from another computer, and only until the agent has its own", async () => {
    const said: DomainEvent[] = [
      { type: "user.message", threadId: THREAD, text: "Name the ship Beagle" },
      { type: "agent.message", threadId: THREAD, turnId: "00000000-0000-4000-8000-0000000000f1", content: [{ type: "text", text: "The ship is the Beagle." }] },
      { type: "thread.arrived", threadId: THREAD, from: "thinkpad" },
    ];
    const first = bridgeReactor(keyed, {}, false, "claude", { ...thread, provider: "claude" });
    first.history.push(...said);
    await turn(first);
    expect(first.seen[0]!.input.resumeToken ?? null).toBeNull();
    expect(first.seen[0]!.input.prompt).toContain("The ship is the Beagle.");

    const later = bridgeReactor(keyed, {}, false, "claude", { ...thread, provider: "claude", providerSessionId: "cli-session" });
    later.history.push(...said, { type: "agent.session_started", threadId: THREAD, turnId: "00000000-0000-4000-8000-0000000000f2", provider: "claude", sessionId: "cli-session" });
    await turn(later);
    expect(later.seen[0]!.input.resumeToken).toBe("cli-session");
    expect(later.seen[0]!.input.prompt).not.toContain("The ship is the Beagle.");
  });

  it("passes a targeted worker message through the owning Codex parent session", async () => {
    const run = bridgeReactor(keyed, {}, false, "codex", { ...thread, provider: "codex", providerSessionId: "parent-session" });
    await turn(run, { type: "thread.send", threadId: THREAD, text: "Update the task", provider: "codex", subagentId: "parent-session:/root/alpha" },
      { type: "user.message", threadId: THREAD, text: "Update the task", subagentId: "parent-session:/root/alpha" });
    expect(run.seen[0]?.input).toMatchObject({ resumeToken: "parent-session", subagentId: "parent-session:/root/alpha", prompt: expect.stringContaining("Update the task") });
  });

  it("plans read-only with the plan rules, then runs the proposed plan", async () => {
    const draft = bridgeReactor(keyed, {}, false);
    await turn(draft, { ...ask, text: "add dark mode", plan: "draft" }, { type: "user.message", threadId: THREAD, text: "add dark mode", plan: "draft" });
    expect(draft.seen[0]?.input.readOnly).toBe(true);
    expect(draft.seen[0]?.input.prompt).toMatch(/<plan-mode>[\s\S]*add dark mode/);

    const run = bridgeReactor(keyed, {}, false);
    run.history.push({ type: "agent.text_delta", threadId: THREAD, turnId: "33333333-3333-4333-8333-333333333333", text: "<proposed_plan>\n1. Add tokens\n</proposed_plan>" });
    await turn(run, { ...ask, text: "Run the plan.", plan: "run" }, { type: "user.message", threadId: THREAD, text: "Run the plan.", plan: "run" });
    expect(run.seen[0]?.input.readOnly).toBeUndefined();
    expect(run.seen[0]?.input.prompt).toMatch(/<approved-plan>\n1\. Add tokens\n<\/approved-plan>[\s\S]*Run the plan\./);
  });

  it("passes a follow-up to a Claude Code subagent through its parent session, with the recorded handle", async () => {
    const run = bridgeReactor(keyed, {}, false, "claude", { ...thread, provider: "claude", providerSessionId: "parent-session" });
    await turn(run, { type: "thread.send", threadId: THREAD, text: "Check the auth routes too", provider: "claude", subagentId: "toolu_agent" },
      { type: "user.message", threadId: THREAD, text: "Check the auth routes too", subagentId: "toolu_agent", subagentHandle: "a454c450ac8feab62" });
    expect(run.seen[0]?.input).toMatchObject({ resumeToken: "parent-session", subagentId: "toolu_agent", subagentHandle: "a454c450ac8feab62" });
  });

  it("runs a Terminal agent's Claude Code or Codex turn in its scratch folder, with the ssh tools alone on the bridge", async () => {
    const CHAT = "55555555-5555-4555-8555-555555555555";
    const TURN = "66666666-6666-4666-8666-666666666666";
    const bridgeBin = join(root, "omp-bridge.mjs");
    await writeFile(bridgeBin, "");
    for (const id of ["claude", "codex"] as const) {
      let held: unknown[] = [];
      // The person is the first row the turn reads.
      const run = bridgeReactor(keyed, {}, true, id, keyed, {
        bridgeBin,
        messages: [[{ type: "text", text: "up 3 days" }]],
        duringTurn: async () => { held = [...run.tokens.values()]; },
      });
      const appended: DomainEvent[] = [];
      const result = await run.agent.runRemoteCliTurn({
        userId: USER,
        workspaceId: "w",
        chatId: CHAT,
        turnId: TURN,
        provider: id,
        text: "how long has it been up?",
        images: [],
        resumeToken: null,
        systemPrompt: "You manage web-1.",
        append: async (events) => { appended.push(...events); },
        publish: () => {},
        signal: new AbortController().signal,
      });
      expect(result).toMatchObject({ text: "up 3 days", providerSessionId: null });
      const { input, config } = run.seen[0]!;
      expect(input.ctx.cwd).toBe(join(root, "creds", USER, "remote-chats", CHAT));
      expect(input).toMatchObject({ threadId: CHAT, turnId: TURN, projectId: "00000000-0000-0000-0000-000000000000", permissionMode: "strict", prompt: "how long has it been up?" });
      expect(input.instructions).toMatch(/^You manage web-1\.\n\n[\s\S]*never run local commands/);
      if (id === "claude") {
        expect(input).toMatchObject({ noBuiltinTools: true, allowedTools: ["mcp__omp__ssh_bash", "mcp__omp__ssh_read_file", "mcp__omp__ssh_write_file", "mcp__omp__ssh_edit_file", "mcp__omp__ssh_delete_file"] });
        expect(input.readOnly).toBeUndefined();
      } else {
        expect(input.readOnly).toBe(true);
        expect(input.codexMcp?.toolTimeoutSec).toBeGreaterThanOrEqual(3600);
      }
      const env = config!.mcpServers.omp.env;
      expect(env).toMatchObject({ UCCH_BRIDGE_SSH: "1", UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BRIDGE_TOKEN: "tok-0" });
      expect(env.OPENROUTER_API_KEY).toBeUndefined();
      expect(env.UCCH_BRIDGE_SUBAGENTS).toBeUndefined();
      expect(held).toEqual([{ ownerId: USER, threadId: CHAT, turnId: TURN, remote: true }]);
      // The token is revoked with the turn.
      expect(run.tokens.size).toBe(0);
      expect(appended.map((event) => event.type)).toEqual(["agent.message", "agent.turn_completed"]);
    }
  });

  /** The task pipeline reads a turn's result as it ends, so its checks come first. */
  const pipeline: Principal = { userId: USER, sessionId: "task-pipeline", scopes: ["read", "write", "exec"] };

  it("scopes verification to the live lease and records a repair with capture disabled", async () => {
    const workspace = join(root, "workspaces", PROJECT);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const bridgeBin = join(root, "omp-bridge.mjs");
    await writeFile(bridgeBin, "");
    const check = vi.fn().mockResolvedValueOnce("fix index.ts").mockResolvedValue("");
    const diagnostics = vi.fn(async () => "unknown name");
    const invoke = async (input: ProviderRunInput) => {
      const holder = { threadId: THREAD, turnId: input.turnId };
      await writeFile(join(workspace, "index.ts"), "bad");
      expect(await run.agent.collaboration({ ...holder, threadId: "another" }, "done_gate", {})).toEqual({ text: "" });
      expect(await run.agent.collaboration(holder, "edit_diagnostics", { paths: ["index.ts"] })).toEqual({ text: "unknown name" });
      expect(await run.agent.collaboration(holder, "done_gate", {})).toEqual({ text: "fix index.ts" });
      await writeFile(join(workspace, "index.ts"), "export {}");
    };
    const run = bridgeReactor(keyed, { widgets: { enabled: false } }, true, "claude", thread, {
      bridgeBin, duringTurn: invoke, verification: { run: check, diagnose: diagnostics },
    });
    await turn(run, ask, message, pipeline);
    expect(run.seen[0]?.input).toMatchObject({ doneHook: { command: expect.stringContaining("done-hook.mjs") } });
    expect(check).toHaveBeenCalledTimes(2);
    expect(diagnostics).toHaveBeenCalledWith(workspace, ["index.ts"], check.mock.calls[0]![0].shadow);
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ paths: ["index.ts"], threadId: THREAD }));
    expect(run.appended.flat()).toContainEqual(expect.objectContaining({ type: "agent.turn_completed", gate: { rounds: 1, passed: true } }));
    expect(await run.agent.collaboration({ threadId: THREAD, turnId: run.seen[0]!.input.turnId }, "done_gate", {})).toEqual({ text: "" });
  });

  it("records where the turn's time went, the gate's queue position and what was not the turn's to fix (plan15)", async () => {
    const workspace = join(root, "workspaces", PROJECT);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const check = vi.fn<NonNullable<AgentOptions["verification"]>["run"]>(async (input) => {
      input.observe?.queued?.(2);
      input.observe?.running?.();
      input.observe?.check?.({ label: "Lint", run: "now", seconds: 1.5, queuedSeconds: 0.2, load: 0.8 });
      input.observe?.info?.("- Lint: old.ts:1 error");
      return "";
    });
    const run = bridgeReactor(keyed, {}, false, "omp", thread, {
      duringTurn: () => writeFile(join(workspace, "index.ts"), "edited"),
      verification: { run: check, diagnose: async () => "" },
    });
    await turn(run, { ...ask, provider: "omp" }, message, pipeline);
    const events = run.appended.flat();
    expect(events.filter((e) => e.type === "agent.checks_progress").map((e) => [e.stage, e.ahead])).toEqual([
      ["queued", 2], ["running", undefined], ["done", undefined],
    ]);
    const end = events.find((e) => e.type === "agent.turn_completed")!;
    expect(end).toMatchObject({
      gate: { rounds: 0, passed: true, info: "- Lint: old.ts:1 error" },
      timing: {
        modelSeconds: expect.any(Number), toolSeconds: 0, gateSeconds: expect.any(Number), admitLoad: expect.any(Number),
        checks: [{ label: "Lint", run: "now", seconds: 1.5, queuedSeconds: 0.2, load: 0.8 }],
      },
    });
  });

  it("checks an unchanged tree once, within one limit for the turn, and says what did not finish", async () => {
    const workspace = join(root, "workspaces", PROJECT);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const bridgeBin = join(root, "omp-bridge.mjs");
    await writeFile(bridgeBin, "");
    const check = vi.fn<NonNullable<AgentOptions["verification"]>["run"]>(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      input.observe?.unfinished?.(["Tests"]);
      return null;
    });
    const run = bridgeReactor(keyed, { widgets: { enabled: false } }, true, "claude", thread, {
      bridgeBin, verification: { run: check, diagnose: async () => "", budgetMs: 1000 },
      duringTurn: async (input) => {
        const holder = { threadId: THREAD, turnId: input.turnId };
        await writeFile(join(workspace, "index.ts"), "one");
        await run.agent.collaboration(holder, "done_gate", {});
        await run.agent.collaboration(holder, "done_gate", {});
        expect(check).toHaveBeenCalledTimes(1);
        await writeFile(join(workspace, "index.ts"), "two");
        await run.agent.collaboration(holder, "done_gate", {});
      },
    });
    await turn(run, ask, message, pipeline);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[0]![0].budgetMs).toBe(1000);
    expect(check.mock.calls[1]![0].budgetMs).toBeLessThan(1000);
    const end = run.appended.flat().find((e) => e.type === "agent.turn_completed")!;
    expect(end).toMatchObject({ checksUnfinished: ["Tests"] });
    expect(end).not.toHaveProperty("gate");
  });

  it("sends a failed report back where no stop hook runs, and checks the follow-up from the first turn's start", async () => {
    const workspace = join(root, "workspaces", PROJECT);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    let heard!: (message: { event: DomainEvent }) => void;
    const sent: { principal: Principal; command: Command }[] = [];
    const queue = new SessionQueue({
      bus: { subscribe: (_channel: unknown, listener: never) => ((heard = listener), () => {}) } as never,
      dispatch: async (principal, command) => (sent.push({ principal, command }), { ok: true, events: [] }) as never,
      startTask: async () => null,
      onError: (error) => { throw error; },
      sleep: async () => {},
    });
    const followUp = vi.fn((request: FollowupRequest) => queue.followUp(request));
    const check = vi.fn<NonNullable<AgentOptions["verification"]>["run"]>(async () => "fix index.ts");
    const first = bridgeReactor(keyed, {}, false, "omp", thread, {
      duringTurn: () => writeFile(join(workspace, "index.ts"), "broken"),
      verification: { run: check, diagnose: async () => "", followUp },
    });
    await turn(first, { ...ask, provider: "omp" }, message, pipeline);
    expect(followUp).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD, followups: 0, report: "fix index.ts" }));
    const end = first.appended.flat().find((e) => e.type === "agent.turn_completed")!;
    expect(end).toMatchObject({ gate: { rounds: 0, passed: false } });
    heard({ event: end });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const { principal, command } = sent[0]!;
    expect(command).toMatchObject({ type: "thread.send", provider: "omp", text: expect.stringContaining("fix index.ts") });

    // This turn opens on the broken file and leaves it: still its work to fix.
    const again = bridgeReactor(keyed, {}, false, "omp", thread, { verification: { run: check, diagnose: async () => "", followUp } });
    again.agent.react(command, [message], principal);
    await vi.waitFor(() => expect(again.appended.flat()).toContainEqual(expect.objectContaining({ gate: expect.objectContaining({ rounds: 1, passed: false }) })));
    const [before, after] = check.mock.calls.map(([input]) => input);
    expect(after).toMatchObject({ paths: ["index.ts"], shadow: before!.shadow, base: before!.base });
    expect(followUp).toHaveBeenLastCalledWith(expect.objectContaining({ followups: 1, start: { tree: before!.shadow.tree, base: before!.base } }));
  });

  describe("a person's session, whose checks run on after its turn", () => {
    const repo = async () => {
      const workspace = join(root, "workspaces", PROJECT);
      await mkdir(workspace, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: workspace });
      return workspace;
    };
    const ends = (run: ReturnType<typeof bridgeReactor>) => run.appended.flat().filter((e) => e.type === "agent.turn_completed");
    const finished = (run: ReturnType<typeof bridgeReactor>) => run.appended.flat().filter((e) => e.type === "agent.checks_finished");

    it("ends while a check that never answers still runs, then records what it found and asks for the fix", async () => {
      const workspace = await repo();
      const bridgeBin = join(root, "omp-bridge.mjs");
      await writeFile(bridgeBin, "");
      let answer!: (report: string) => void;
      const check = vi.fn<NonNullable<AgentOptions["verification"]>["run"]>((input) => {
        input.observe?.check?.({ label: "Tests", run: "now", seconds: 2 });
        return new Promise((resolve) => (answer = resolve));
      });
      const followUp = vi.fn((_request: FollowupRequest) => true);
      const run = bridgeReactor(keyed, { widgets: { enabled: false } }, true, "claude", thread, {
        bridgeBin, verification: { run: check, diagnose: async () => "", followUp },
        duringTurn: async (input) => {
          await writeFile(join(workspace, "index.ts"), "broken");
          // The stop hook gets its answer at once.
          expect(await run.agent.collaboration({ threadId: THREAD, turnId: input.turnId }, "done_gate", {})).toEqual({ text: "" });
          expect(check).not.toHaveBeenCalled();
        },
      });
      await turn(run);
      expect(ends(run)).toEqual([expect.objectContaining({ checksPending: true })]);
      expect(ends(run)[0]).not.toHaveProperty("gate");
      // The turn's end is told before its cleanup is through.
      await vi.waitFor(() => expect(run.agent.activeTurns).toBe(0));
      expect(finished(run)).toEqual([]);
      const request = followUp.mock.calls[0]![0];
      expect(request).toMatchObject({ followups: 0, agent: { provider: "claude" } });
      answer("fix index.ts");
      expect(await request.report).toBe("fix index.ts");
      expect(finished(run)).toEqual([expect.objectContaining({
        turnId: ends(run)[0]!.turnId, gate: { rounds: 0, passed: false, report: "fix index.ts" }, checks: [{ label: "Tests", run: "now", seconds: 2 }],
      })]);
    });

    it("says nothing of checks when the turn changed nothing", async () => {
      await repo();
      const check = vi.fn(async () => "");
      const run = bridgeReactor(keyed, {}, false, "omp", thread, { verification: { run: check, diagnose: async () => "" } });
      await turn(run, { ...ask, provider: "omp" });
      expect(ends(run)[0]).not.toHaveProperty("checksPending");
      expect(check).not.toHaveBeenCalled();
    });

    it("stops them for a new message, whose own checks cover both turns", async () => {
      const workspace = await repo();
      const signals: AbortSignal[] = [];
      const check = vi.fn<NonNullable<AgentOptions["verification"]>["run"]>((input) => {
        signals.push(input.signal);
        return signals.length > 1 ? Promise.resolve("") : new Promise((_resolve, reject) => input.signal.addEventListener("abort", () => reject(new Error("aborted"))));
      });
      const reports: FollowupRequest["report"][] = [];
      let n = 0;
      const run = bridgeReactor(keyed, {}, false, "omp", thread, {
        verification: { run: check, diagnose: async () => "", followUp: ({ report }) => (reports.push(report), true) },
        duringTurn: () => writeFile(join(workspace, `${["one", "two"][n++]}.ts`), "edited"),
      });
      // Answered by what is asked: two turns read in no fixed order.
      const db = (run.agent as unknown as { db: Record<string, unknown> }).db;
      const rowsFor = (fields?: Record<string, unknown>) =>
        !fields ? [thread] : "stack" in fields ? [{ stack: null, agent: {} }] : "creator" in fields ? [owner] : "openrouterKeyEncrypted" in fields ? [keyed] : [];
      db.select = (fields?: Record<string, unknown>) => {
        const chain: Record<string, unknown> = {};
        for (const step of ["from", "innerJoin", "leftJoin", "where", "orderBy", "limit"]) chain[step] = () => chain;
        chain.then = (resolve: (rows: unknown) => void) => resolve(rowsFor(fields));
        return chain;
      };
      await turn(run, { ...ask, provider: "omp" });
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      run.agent.react({ ...ask, provider: "omp" }, [message]);
      expect(signals[0]!.aborted).toBe(true);
      expect(await reports[0]).toBeNull();
      await vi.waitFor(() => expect(finished(run)).toHaveLength(2), { timeout: 5_000 });
      expect(finished(run)[0]).toMatchObject({ turnId: ends(run)[0]!.turnId, cancelled: true });
      expect(finished(run)[1]).toMatchObject({ turnId: ends(run)[1]!.turnId, gate: { rounds: 0, passed: true } });
      const [first, second] = check.mock.calls.map(([input]) => input);
      expect([...second!.paths].sort()).toEqual(["one.ts", "two.ts"]);
      expect(second!.shadow).toEqual(first!.shadow);
      expect(run.errors).toEqual([]);
    });

    it("writes nothing more to a session that is deleted, and leaves a shutdown's to the next boot", async () => {
      const workspace = await repo();
      for (const stop of [(run: ReturnType<typeof bridgeReactor>) => run.agent.stopChecks(THREAD, true), (run: ReturnType<typeof bridgeReactor>) => run.agent.killAll()]) {
        const check = vi.fn<NonNullable<AgentOptions["verification"]>["run"]>((input) => new Promise((resolve) => input.signal.addEventListener("abort", () => resolve(null))));
        const run = bridgeReactor(keyed, {}, false, "omp", thread, {
          duringTurn: () => writeFile(join(workspace, "index.ts"), String(Math.random())),
          verification: { run: check, diagnose: async () => "" },
        });
        await turn(run, { ...ask, provider: "omp" });
        await vi.waitFor(() => expect(check).toHaveBeenCalled());
        await stop(run);
        await settle();
        expect(finished(run)).toEqual([]);
      }
    });

    it("still checks a subagent's work before its parent hears of it", async () => {
      const workspace = await repo();
      const check = vi.fn(async () => "");
      const run = bridgeReactor(keyed, {}, false, "omp", { ...thread, parentThreadId: "99999999-9999-4999-8999-999999999999" }, {
        duringTurn: () => writeFile(join(workspace, "index.ts"), "edited"),
        verification: { run: check, diagnose: async () => "" },
      });
      await turn(run, { ...ask, provider: "omp" });
      expect(ends(run)[0]).toMatchObject({ gate: { rounds: 0, passed: true } });
      expect(ends(run)[0]).not.toHaveProperty("checksPending");
    });
  });

  it("leaves a project with the done gate off unchecked, and still diagnoses its edits", async () => {
    const workspace = join(root, "workspaces", PROJECT);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const bridgeBin = join(root, "omp-bridge.mjs");
    await writeFile(bridgeBin, "");
    const check = vi.fn(async () => "fix index.ts");
    const run = bridgeReactor(keyed, {}, true, "claude", thread, {
      bridgeBin, doneGate: false, verification: { run: check, diagnose: async () => "unknown name" },
      duringTurn: async (input) => {
        await writeFile(join(workspace, "index.ts"), "broken");
        const holder = { threadId: THREAD, turnId: input.turnId };
        expect(await run.agent.collaboration(holder, "edit_diagnostics", { paths: ["index.ts"] })).toEqual({ text: "unknown name" });
        expect(await run.agent.collaboration(holder, "done_gate", {})).toEqual({ text: "" });
      },
    });
    await turn(run);
    expect(check).not.toHaveBeenCalled();
    expect(run.appended.flat().find((e) => e.type === "agent.turn_completed")).not.toHaveProperty("gate");
  });

  it("hands a CLI turn the output store: the tools, the hook, and the wrapper where no hook works", async () => {
    const bin = join(root, "omp-bridge.mjs");
    writeFileSync(bin, "");
    const calls: unknown[] = [];
    const outputs = {
      store: async (input: unknown) => (calls.push(input), { id: "out_abcdefghij", bytes: 9000, lines: 3 }),
      call: async (name: string, args: unknown, context: unknown) => (calls.push({ name, args, context }), { content: "a hit", isError: false }),
    };
    const run = bridgeReactor(keyed, { widgets: { enabled: false } }, true, "claude", thread, { outputs, bridgeBin: bin, capturesOutput: false });
    await turn(run);
    const [{ input, config }] = run.seen as [Seen];
    expect(config!.mcpServers.omp.env.UCCH_BRIDGE_OUTPUTS).toBe("1");
    expect(input.captureHook?.command).toContain(join(root, "ucch-capture-hook.mjs"));
    expect(input.ctx.env.UCCH_BRIDGE_ENV_FILE).toMatch(/\.capture\.json$/);
    expect(input.ctx.env.PATH?.split(":").at(-1)).toBe(join(root, "bin"));
    // The token is in the file, not in the environment a command could print.
    expect(JSON.stringify(input.ctx.env)).not.toContain("tok-0");
    expect(input.instructions).toContain("ucch-capture --");

    const hooked = bridgeReactor(keyed, { widgets: { enabled: false } }, true, "claude", thread, { outputs, bridgeBin: bin, capturesOutput: true });
    await turn(hooked);
    expect(hooked.seen[0]!.input.instructions).toContain("output_search");
    expect(hooked.seen[0]!.input.instructions).not.toContain("ucch-capture --");

    // The bridge's requests are answered for the holder's thread alone.
    const holder = { threadId: THREAD, turnId: "33333333-3333-4333-8333-333333333333" };
    calls.length = 0;
    expect(await run.agent.collaboration(holder, "output_store", { tool: "Bash", title: "pnpm test", text: "log", raw_bytes: 9000, threadId: "other" })).toEqual({
      text: JSON.stringify({ id: "out_abcdefghij", bytes: 9000, lines: 3 }),
    });
    expect(await run.agent.collaboration(holder, "output_search", { query: "x" })).toEqual({ text: "a hit" });
    expect(calls).toEqual([
      { ...holder, tool: "Bash", title: "pnpm test", text: "log", rawBytes: 9000 },
      { name: "output_search", args: { query: "x" }, context: { threadId: THREAD } },
    ]);
  });

  it("hands Claude Code an MCP config with the bridge's environment, and keeps the key out of the CLI's own", async () => {
    const run = bridgeReactor(keyed, { ompBridge: { enabled: true } });
    await turn(run);
    const [{ input, config, mode, overlay }] = run.seen as [Seen];
    expect(input.mcpConfigPath).toBe(join(root, "creds", USER, "claude", "run", `${input.turnId}.mcp.json`));
    expect(mode).toBe(0o600);
    const server = config!.mcpServers.omp;
    expect(server.command).toBe(process.execPath);
    expect(server.args).toEqual([join(root, "uninstalled", "omp-bridge.mjs")]);
    expect(server.env).toEqual({
      UCCH_OMP_BIN: "/usr/bin/omp",
      UCCH_OMP_AGENT_DIR: join(root, "creds", USER, "omp", "agent"),
      UCCH_OMP_OVERLAY: join(root, "creds", USER, "omp", "run", `bridge-${input.turnId}.yml`),
      OPENROUTER_API_KEY: "sk-or-bridge",
      UCCH_WORKTREE: input.ctx.cwd,
      UCCH_SCHEDULER_SOCK: "/c/omp-scheduler.sock",
      UCCH_BRIDGE_TOKEN: "tok-0",
      UCCH_BRIDGE_MAX_SECONDS: "240",
      UCCH_WIDGETS: "1",
    });
    // Billing: the CLI's environment has no key of any kind; the bridge's has the OpenRouter key alone.
    expect(forbiddenEnvPresent(input.ctx.env)).toBeNull();
    expect(Object.keys(input.ctx.env).filter((name) => /_API_KEY$|_OAUTH_TOKEN$/.test(name))).toEqual([]);
    expect(forbiddenEnvFor("omp", server.env)).toBeNull();
    // The overlay: headless approvals, the account's OpenRouter model on every role, no debugger.
    expect(overlay).toContain('  default: "openrouter/openai/gpt-5"\n');
    expect(overlay).toContain('  smol: "openrouter/openai/gpt-5"\n');
    expect(overlay).toContain("  maxConcurrency: 2\n");
    expect(overlay).toContain('    bash: "allow"\n');
    expect(overlay).toContain('    debug: "deny"\n');
    // Gone with the turn: both files, and the token. The cleanup runs after
    // the turn's end is written, so a loaded machine can see it a beat later.
    await vi.waitFor(() => {
      expect(existsSync(input.mcpConfigPath!)).toBe(false);
      expect(existsSync(server.env.UCCH_OMP_OVERLAY!)).toBe(false);
      expect(run.tokens.size).toBe(0);
    });
    expect(run.registered).toEqual(["tok-0"]);
  });

  it("gives a trusted project's bridge calls the language servers and the debugger, and nobody else's (OM7.6)", async () => {
    const trusted = bridgeReactor(keyed, { ompBridge: { enabled: true } }, true, "claude", thread, { trusted: true });
    await turn(trusted);
    expect(trusted.seen[0]!.config!.mcpServers.omp.env.UCCH_OMP_TRUSTED).toBe("1");
    expect(trusted.seen[0]!.overlay).toContain("debug:\n  enabled: true\n");
    expect(trusted.seen[0]!.overlay).toContain('    debug: "allow"\n');
    const untrusted = bridgeReactor(keyed, { ompBridge: { enabled: true } });
    await turn(untrusted);
    expect(untrusted.seen[0]!.config!.mcpServers.omp.env.UCCH_OMP_TRUSTED).toBeUndefined();
    expect(untrusted.seen[0]!.overlay).toContain("debug:\n  enabled: false\n");
  });

  it("gives the bridge the project's memory when the workspace keeps it (OM7.2)", async () => {
    const run = bridgeReactor(keyed, { ompBridge: { enabled: true }, memory: { enabled: true } });
    await turn(run);
    const [{ config, overlay }] = run.seen as [Seen];
    expect(config!.mcpServers.omp.env.UCCH_OMP_MEMORY).toBe("1");
    expect(overlay).toContain('memory:\n  backend: "mnemopi"\n');
    expect(overlay).toContain(`  dbPath: "${join(root, "creds", USER, "omp", "memories", PROJECT, "mnemopi.db")}"\n`);
    // A call is not a turn: the bank only through omp_recall and omp_retain.
    expect(overlay).toContain("  autoRecall: false\n  autoRetain: false\n");
    const off = bridgeReactor(keyed, { ompBridge: { enabled: true } });
    await turn(off);
    expect(off.seen[0]!.config!.mcpServers.omp.env.UCCH_OMP_MEMORY).toBeUndefined();
    expect(off.seen[0]!.overlay).toContain('memory:\n  backend: "off"\n');
  });

  describe("end-of-turn retention (OM7.2)", () => {
    /** An OMP that only answers `ask`, keeping what it was asked with and the overlay as written. */
    function asker() {
      const asked: { input: OmpAskInput; overlay: string }[] = [];
      const omp = {
        id: "omp",
        label: "Custom",
        models: [],
        probe: async () => ({ installed: true, authenticated: true, authMode: "api-key" }),
        run: () => {
          throw new Error("not a turn");
        },
        ask: async (input: OmpAskInput) => {
          asked.push({ input, overlay: readFileSync(input.omp.overlayPath, "utf8") });
          return "Kept 1 fact.";
        },
      } as AgentProvider & { ask(input: OmpAskInput): Promise<string> };
      return { omp, asked };
    }
    const messages = [
      [{ type: "text", text: "Looking at the deploy config." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "cat fly.toml" } }],
      [{ type: "tool_result", tool_use_id: "t1", content: "SECRET_TOKEN=abc" }],
      [{ type: "text", text: "Decision: deploys go to region ams, because fra has no GPUs." }],
    ];
    const memoryOn = { enabled: true, llmMode: "smol", retainCliTurns: true };

    async function retained(asked: unknown[]) {
      const deadline = Date.now() + 3_000;
      while (asked.length === 0 && Date.now() < deadline) await settle();
    }

    it("reads the final answer alone into the project's bank, on smol with only retain", async () => {
      for (const id of ["claude", "codex"] as const) {
        const { omp, asked } = asker();
        const run = bridgeReactor(keyed, { memory: memoryOn }, false, id, thread, { omp, messages });
        await turn(run, { ...ask, provider: id });
        await retained(asked);
        expect(asked, id).toHaveLength(1);
        const [{ input, overlay }] = asked as [(typeof asked)[number]];
        expect(input.tools).toEqual(["retain"]);
        expect(input.model).toBe("@smol");
        expect(input.prompt).toBe(RETAIN_PROMPT);
        expect(input.stdin).toBe("<answer>\nDecision: deploys go to region ams, because fra has no GPUs.\n</answer>\n");
        expect(input.stdin).not.toContain("SECRET_TOKEN");
        expect(overlay).toContain(`  dbPath: "${join(root, "creds", USER, "omp", "memories", PROJECT, "mnemopi.db")}"\n`);
        expect(overlay).toContain('  smol: "openrouter/openai/gpt-5"\n');
        // Only what the model keeps: the run itself is never retained whole.
        expect(overlay).toContain("  autoRecall: false\n  autoRetain: false\n");
        // The key reaches OMP through its environment only.
        expect(input.ctx.env.OPENROUTER_API_KEY).toBe("sk-or-bridge");
      }
    });

    it("retains nothing with the toggle off, with memory off, without a key, or with no answer", async () => {
      for (const [personRow, agentSettings, msgs] of [
        [keyed, { memory: { ...memoryOn, retainCliTurns: false } }, messages],
        [keyed, { memory: { ...memoryOn, enabled: false } }, messages],
        [person, { memory: memoryOn }, messages],
        [keyed, { memory: memoryOn }, [messages[0]!.slice(1)]],
      ] as const) {
        const { omp, asked } = asker();
        const run = bridgeReactor(personRow, agentSettings, false, "claude", thread, { omp, messages: msgs as unknown[][] });
        await turn(run);
        await new Promise((r) => setTimeout(r, 50));
        expect(asked).toEqual([]);
      }
    });
  });

  it("hands Codex the server by -c flags that name a 0600 file, with the key in the file and not in argv", async () => {
    const run = bridgeReactor(keyed, { ompBridge: { enabled: true } }, true, "codex");
    await turn(run, { ...ask, provider: "codex" });
    const [{ input, config, mode }] = run.seen as [Seen];
    expect(input.mcpConfigPath).toBeUndefined();
    const file = join(root, "creds", USER, "codex", "run", `${input.turnId}.bridge.json`);
    // What Codex's argv carries (`codexMcpArgs`): paths, and a timeout past the bridge's own.
    expect(input.codexMcp).toEqual({
      command: process.execPath,
      args: [join(root, "uninstalled", "omp-bridge.mjs")],
      env: { UCCH_BRIDGE_ENV_FILE: file },
      toolTimeoutSec: 240 + 70,
      toolsApproval: "approve",
    });
    expect(JSON.stringify(input.codexMcp)).not.toContain("sk-or-bridge");
    expect(mode).toBe(0o600);
    expect(config!.mcpServers.omp.env).toMatchObject({ OPENROUTER_API_KEY: "sk-or-bridge", UCCH_BRIDGE_TOKEN: "tok-0", UCCH_WORKTREE: input.ctx.cwd });
    expect(forbiddenEnvPresent(input.ctx.env)).toBeNull();
    expect(Object.keys(input.ctx.env).filter((name) => /_API_KEY$|_OAUTH_TOKEN$/.test(name))).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(run.tokens.size).toBe(0);
  });

  /** What the log says the CLI was handed about the bridge. */
  const guides = (run: ReturnType<typeof bridgeReactor>) =>
    run.appended.flat().filter((e) => e.type === "context.injected" && e.source === "omp_bridge");

  it("hands the CLI the bridge's guide with its instructions, and logs it, only with the bridge (OM6.6)", async () => {
    const guide = ompBridgeGuide();
    expect(guide).toMatch(/^## OMP tools/);
    for (const id of ["claude", "codex"] as const) {
      const on = bridgeReactor(keyed, { ompBridge: { enabled: true } }, true, id);
      await turn(on, { ...ask, provider: id });
      expect(on.seen[0]!.input.instructions).toContain(`${guide}\n\n${WIDGET_PROMPT}\n\n<runtime_info>`);
      expect(guides(on)).toEqual([{ type: "context.injected", threadId: THREAD, source: "omp_bridge", content: guide }]);
    }
    const noWidgets = { enabled: false };
    for (const off of [
      bridgeReactor(keyed, { ompBridge: { enabled: false }, widgets: noWidgets }),
      bridgeReactor(person, { ompBridge: { enabled: true }, widgets: noWidgets }),
    ]) {
      await turn(off);
      // UCCH's rules and the runtime info alone: no guide for a tool the turn lacks.
      expect(off.seen[0]!.input.instructions).toMatch(/^## Working in UCCH\n[\s\S]*<\/runtime_info>$/);
      expect(off.seen[0]!.input.instructions).not.toContain("## OMP tools");
      expect(guides(off)).toEqual([]);
    }
  });

  it("tells a message asking for a visual to answer with a widget, on that turn's message, and logs it", async () => {
    const text = "create a visualizer of my hosting costs";
    const said: DomainEvent = { type: "user.message", threadId: THREAD, text };
    for (const id of ["claude", "codex"] as const) {
      const asked = bridgeReactor(keyed, {}, true, id);
      await turn(asked, { ...ask, provider: id, text }, said);
      expect(asked.seen[0]!.input.prompt).toBe(`${text}\n\n${WIDGET_TURN_NUDGE}`);
      expect(asked.appended.flat()).toContainEqual(
        expect.objectContaining({ type: "context.injected", source: "system_prompt", content: WIDGET_TURN_NUDGE }),
      );
    }
    const plain = bridgeReactor(keyed, {});
    await turn(plain);
    expect(plain.seen[0]!.input.prompt).toBe("hi");
    const off = bridgeReactor(keyed, { widgets: { enabled: false } });
    await turn(off, { ...ask, text }, said);
    expect(off.seen[0]!.input.prompt).toBe(text);
  });

  it("says ucch_agent is unavailable when the bridge bundle is missing, so a named model is not swapped", async () => {
    for (const id of ["claude", "codex"] as const) {
      const run = bridgeReactor(keyed, { widgets: { enabled: false } }, true, id, thread, { subagents: true, bridgeBin: "/nonexistent/omp-bridge.mjs" });
      await turn(run, { ...ask, provider: id });
      expect(run.seen[0]!.input.mcpConfigPath).toBeUndefined();
      expect(run.seen[0]!.input.codexMcp).toBeUndefined();
      expect(run.seen[0]!.input.instructions).toContain(`\n\n${UCCH_AGENT_UNAVAILABLE_NOTE}\n\n<runtime_info>`);
      expect(run.seen[0]!.input.instructions).not.toContain(UCCH_AGENT_GUIDE);
      expect(guides(run)).toEqual([{ type: "context.injected", threadId: THREAD, source: "omp_bridge", content: UCCH_AGENT_UNAVAILABLE_NOTE }]);
    }
  });

  it("does not claim the guide for a resumed Codex session, which is not handed instructions", async () => {
    const resumed = bridgeReactor(keyed, { ompBridge: { enabled: true } }, true, "codex", { ...thread, provider: "codex", providerSessionId: "th-1" });
    await turn(resumed, { ...ask, provider: "codex" });
    expect(resumed.seen[0]!.input.codexMcp).toBeDefined();
    expect(guides(resumed)).toEqual([]);
  });

  it("compacts a Codex session that starts its turn past the Auto handoff line", async () => {
    // A turn whose end was followed at once by a queued message never ran the
    // check after it; Codex alone folds only at nine tenths of its window.
    // 150k of 272k: past a 50% line, well short of not fitting.
    const reading = {
      usedTokens: 150_000,
      windowTokens: 272_000,
      compactThreshold: 244_800,
      status: "complete",
      harness: "codex",
      model: null,
      at: new Date().toISOString(),
      turnId: null,
    };
    const compact = vi.fn(async (input: { threadId: string }) => [
      { type: "context.injected", threadId: input.threadId, source: "compaction", content: "", compaction: { method: "compact", tokensBefore: 150_000, tokensAfter: 20_000 } },
      { type: "context.usage", threadId: input.threadId, usedTokens: 20_000, windowTokens: 272_000, thresholdTokens: 244_800, status: "complete", harness: "codex" },
    ] as DomainEvent[]);
    const run = bridgeReactor(keyed, undefined, false, "codex", { ...thread, provider: "codex", providerSessionId: "th-1", contextReading: reading }, { compact, rows: [[{ percent: 50 }]] });
    await turn(run, { ...ask, provider: "codex" });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0]![0]).toMatchObject({ resumeToken: "th-1" });
    const events = run.appended.flat();
    const divider = events.findIndex((e) => e.type === "context.injected" && e.source === "compaction");
    const turnEnd = events.findIndex((e) => e.type === "agent.turn_completed");
    expect(divider).toBeGreaterThanOrEqual(0);
    expect(divider).toBeLessThan(turnEnd);
  });

  it("leaves a Codex session under the line alone", async () => {
    const reading = { usedTokens: 120_000, windowTokens: 272_000, compactThreshold: 244_800, status: "complete", harness: "codex", model: null, at: new Date().toISOString(), turnId: null };
    const compact = vi.fn(async () => [] as DomainEvent[]);
    const run = bridgeReactor(keyed, undefined, false, "codex", { ...thread, provider: "codex", providerSessionId: "th-1", contextReading: reading }, { compact, rows: [[{ percent: 50 }]] });
    await turn(run, { ...ask, provider: "codex" });
    expect(compact).not.toHaveBeenCalled();
  });

  it("offers nothing with the setting off, with no bridge on the server, or with no key to bill", async () => {
    for (const run of [
      bridgeReactor(keyed, undefined),
      bridgeReactor(keyed, { ompBridge: { enabled: false } }),
      bridgeReactor(keyed, { ompBridge: { enabled: true } }, false),
      bridgeReactor(person, { ompBridge: { enabled: true } }),
    ]) {
      await turn(run);
      expect(run.seen[0]!.input.mcpConfigPath).toBeUndefined();
      expect(run.seen[0]!.input.codexMcp).toBeUndefined();
      expect(run.registered).toEqual([]);
    }
  });
});

describe("claudePromptNeedsPerson for the OMP bridge's tools", () => {
  const reads = ["omp_symbols", "omp_recall", "omp_review", "omp_task"];
  const rest = ["omp_rename", "omp_codemod", "omp_debug", "omp_retain", "omp_handoff_brief", "omp_ping"];
  it("asks under Strict, asks for all but the read-only ones under Normal, and never after Allow All", () => {
    for (const tool of [...reads, ...rest]) {
      const name = `mcp__omp__${tool}`;
      expect(claudePromptNeedsPerson("strict", name, {}), name).toBe(true);
      expect(claudePromptNeedsPerson("normal", name, {}), name).toBe(!reads.includes(tool));
      expect(claudePromptNeedsPerson("allow_all", name, {}), name).toBe(false);
    }
  });

  it("leaves Claude Code's own tools as they were", () => {
    expect(claudePromptNeedsPerson("normal", "Bash", { command: "ls" })).toBe(false);
    expect(claudePromptNeedsPerson("normal", "Bash", { command: "rm -rf /" })).toBe(true);
    expect(claudePromptNeedsPerson("normal", "Edit", {})).toBe(true);
    expect(claudePromptNeedsPerson("normal", "WebFetch", {})).toBe(false);
  });
});

describe("sinceCleared", () => {
  const ev = (type: string) => ({ type });
  it("is everything when the thread was never cleared", () => {
    expect(sinceCleared([ev("user.message"), ev("agent.message")])).toEqual([ev("user.message"), ev("agent.message")]);
  });
  it("is what follows the last clear", () => {
    expect(
      sinceCleared([ev("user.message"), ev("thread.context_cleared"), ev("agent.message"), ev("thread.context_cleared"), ev("user.message")]),
    ).toEqual([ev("user.message")]);
  });
});

describe("latestProposedPlan", () => {
  const T = "22222222-2222-4222-8222-222222222222";
  const delta = (turnId: string, text: string): DomainEvent => ({ type: "agent.text_delta", threadId: T, turnId, text });
  it("is the newest turn's finished plan, whole across its deltas", () => {
    const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const c = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    expect(latestProposedPlan([])).toBeNull();
    const events = [
      delta(a, "<proposed_plan>first</proposed_plan>"),
      delta(b, "<proposed_"), delta(b, "plan>\n1. second\n</proposed"), delta(b, "_plan>"),
      delta(c, "Which database? Postgres or SQLite?"),
    ];
    expect(latestProposedPlan(events)).toBe("1. second");
  });
});

describe("planRoundIn", () => {
  const T = "22222222-2222-4222-8222-222222222222";
  const msg = (extra: Record<string, unknown> = {}) => ({ type: "user.message", threadId: T, text: "x", ...extra }) as DomainEvent;
  it("is a follow-up only after a draft the agent can still see, not a subagent's message", () => {
    expect(planRoundIn([msg({ plan: "draft" })])).toBe("first");
    expect(planRoundIn([msg({ plan: "draft" }), msg({ plan: "draft" })])).toBe("followup");
    expect(planRoundIn([msg({ plan: "draft" }), msg({ subagentId: "s" }), msg({ plan: "draft" })])).toBe("followup");
    expect(planRoundIn([msg({ plan: "draft" }), msg(), msg({ plan: "draft" })])).toBe("first");
    expect(planRoundIn([msg({ plan: "draft" }), { type: "thread.context_cleared", threadId: T } as DomainEvent, msg({ plan: "draft" })])).toBe("first");
  });
});

describe("threadQuota", () => {
  const MAIN = "55555555-5555-4555-8555-555555555555";
  const WORK = "66666666-6666-4666-8666-666666666666";
  const account = (id: string, label: string, dirName: string) => ({ id, label, dirName, provider: "claude", context: "personal", subject: USER });
  const accounts: Record<string, ReturnType<typeof account>> = { [MAIN]: account(MAIN, "Main", "claude"), [WORK]: account(WORK, "Work", "claude-work") };

  /** A session bound to `bound`, and the meter's reading asked of whichever account it resolves to. */
  function withAccounts(bound: string | null) {
    const asked: (string | null)[] = [];
    const profiles = {
      owned: async (id: string, subject: string) => (subject === USER ? (accounts[id] ?? null) : null),
      projectDefault: async () => null,
      defaultFor: async () => accounts[MAIN],
    };
    const quotas = {
      get: async (_subject: string, provider: string, profile?: { id: string } | null) => {
        asked.push(profile?.id ?? null);
        return { provider, status: "ok", windows: [], checkedAt: "" };
      },
    };
    const { agent } = reactorWith(
      { profiles, providers: { quotas } } as unknown as Partial<AgentOptions>,
      [{ projectId: PROJECT, profileId: bound }],
      [{ creator: USER }],
      [person],
      [{ requiredContext: null }],
    );
    return { agent, asked };
  }

  it("reads the account the session is switched to, not the Default", async () => {
    const { agent, asked } = withAccounts(WORK);
    const result = await agent.threadQuota({ userId: USER }, THREAD, "claude");
    expect(asked).toEqual([WORK]);
    expect(result?.account).toEqual({ id: WORK, label: "Work", isDefault: false });
  });

  it("follows the account the chat shows picked, before a turn has saved it", async () => {
    const { agent, asked } = withAccounts(null);
    await agent.threadQuota({ userId: USER }, THREAD, "claude", WORK);
    expect(asked).toEqual([WORK]);
  });

  it("reads the Default when the session names no account, or one that is not the person's", async () => {
    const unbound = withAccounts(null);
    expect((await unbound.agent.threadQuota({ userId: USER }, THREAD, "claude"))?.account).toEqual({ id: MAIN, label: "Main", isDefault: true });
    const foreign = withAccounts(null);
    await foreign.agent.threadQuota({ userId: USER }, THREAD, "claude", "77777777-7777-4777-8777-777777777777");
    expect([...unbound.asked, ...foreign.asked]).toEqual([MAIN, MAIN]);
  });
});

describe("credentialRefusal", () => {
  const card = (id: string, authenticated: boolean) => ({ id, label: id, installed: true, authenticated, authMode: authenticated ? "oauth" : "none", enabled: true, models: [] });
  const cards = (signedIn: { claude?: boolean; codex?: boolean; native?: boolean }) => ({
    claude: card("claude", signedIn.claude ?? false),
    codex: card("codex", signedIn.codex ?? false),
    native: card("native", signedIn.native ?? false),
    omp: { ...card("omp", false), enabled: false },
  });
  const withCards = (value: ReturnType<typeof cards>, policy: string, credentialSource: string | null = null) =>
    reactorWith(
      { cliEnabled: true, providers: { health: async () => value, cards: async () => value } } as unknown as Partial<AgentOptions>,
      [{ ...thread, credentialSource }],
      [{ ...owner, policy }],
      [person],
    ).agent;

  it("refuses a session on the sender's own subscription when they have none set up", async () => {
    expect(await withCards(cards({}), "member").credentialRefusal({ userId: USER }, THREAD)).toMatch(/your own AI subscription/);
  });

  it("requires the sender’s own credentials in another member’s session", async () => {
    expect(await withCards(cards({}), "member").credentialRefusal({ userId: "someone-else" }, THREAD)).toMatch(/your own AI subscription/);
  });

  it("lets it run with any one of a Claude Code or Codex login, or an OpenRouter key", async () => {
    for (const signedIn of [{ claude: true }, { codex: true }, { native: true }]) {
      expect(await withCards(cards(signedIn), "member").credentialRefusal({ userId: USER }, THREAD)).toBeNull();
    }
  });

  it("requires the sender’s own credentials even for a session formerly billed to the workspace", async () => {
    expect(await withCards(cards({}), "workspace").credentialRefusal({ userId: USER }, THREAD)).not.toBeNull();
    expect(await withCards(cards({}), "either", "workspace").credentialRefusal({ userId: USER }, THREAD)).not.toBeNull();
    expect(await withCards(cards({}), "either").credentialRefusal({ userId: USER }, THREAD)).not.not.toBeNull();
  });
});

describe("the Terminal agent's ssh tools on the bridge", () => {
  const CHAT = "33333333-3333-4333-8333-333333333333";

  function reactor(remoteTools?: AgentOptions["remoteTools"]) {
    const options = { workspaceRoot: tmpdir(), supervisor: false, ...(remoteTools ? { remoteTools } : {}) } as unknown as AgentOptions;
    return new AgentTurnReactor({} as Database, {} as never, options, () => {});
  }

  it("hands a remote turn's ssh call to the hook, with its conversation, turn and signal", async () => {
    const calls: unknown[] = [];
    const agent = reactor({
      call: async (turn, name, args, signal) => {
        calls.push({ turn, name, args, aborted: signal.aborted });
        return name === "ssh_delete_file" ? { error: "the person refused" } : { text: "ran" };
      },
    });
    const holder = { ownerId: USER, threadId: CHAT, turnId: "t-1", remote: true };
    expect(await agent.collaboration(holder, "ssh_bash", { command: "uptime" })).toEqual({ text: "ran" });
    expect(await agent.collaboration(holder, "ssh_delete_file", { path: "/tmp/x" })).toEqual({ error: "the person refused" });
    expect(calls).toEqual([
      { turn: { chatId: CHAT, turnId: "t-1" }, name: "ssh_bash", args: { command: "uptime" }, aborted: false },
      { turn: { chatId: CHAT, turnId: "t-1" }, name: "ssh_delete_file", args: { path: "/tmp/x" }, aborted: false },
    ]);
  });

  it("refuses the ssh tools to a project turn's token, and says when the server has no hook", async () => {
    const calls: unknown[] = [];
    const agent = reactor({ call: async (...args) => (calls.push(args), { text: "ran" }) });
    expect(await agent.collaboration({ ownerId: USER, threadId: THREAD, turnId: "t-1" }, "ssh_bash", { command: "id" })).toEqual({
      error: "ssh_bash is only for the Terminal section's agent",
    });
    expect(calls).toEqual([]);
    expect(await reactor().collaboration({ threadId: CHAT, remote: true }, "ssh_read_file", { path: "a" })).toEqual({
      error: "the ssh tools are unavailable on this server",
    });
  });
});
