import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@ucch/db";
import type { Command, DomainEvent } from "@ucch/protocol";
import { AgentTurnReactor, type AgentOptions, type SyncTurnGate } from "./agent.js";
import type { EventStore } from "./eventstore.js";

/** Sync mode's gate on main's turns (plan14 §3): where a Sync session's turn runs, and its lease boundary. */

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
const noUpdate = () => ({ set: () => ({ where: () => Promise.resolve([]) }) });

function reactorWith(extra: Partial<AgentOptions>, ...rows: unknown[][]) {
  const appended: DomainEvent[][] = [];
  const next = () => Promise.resolve(rows.shift() ?? []);
  const chain: Record<string, unknown> = {};
  for (const step of ["from", "innerJoin", "where", "orderBy"]) chain[step] = () => chain;
  chain.limit = next;
  chain.then = (resolve: (value: unknown) => void, reject: (error: unknown) => void) => next().then(resolve, reject);
  const db = { select: () => chain, update: noUpdate } as unknown as Database;
  const history: DomainEvent[] = [];
  const store = {
    append: async (_target: unknown, batch: DomainEvent[]) => {
      appended.push(batch);
      return [];
    },
    threadHistory: async () => history.map((event, i) => ({ id: String(i), threadId: THREAD, projectId: PROJECT, seq: i, createdAt: "", event })),
  } as unknown as EventStore;
  const errors: unknown[] = [];
  const options = { workspaceRoot: "/nonexistent-ucch-test-root", ...extra } as unknown as AgentOptions;
  return { agent: new AgentTurnReactor(db, store, options, (error) => errors.push(error)), appended, errors, history };
}

function gate(started: Awaited<ReturnType<SyncTurnGate["mainTurnStarted"]>>) {
  return {
    mainTurnStarted: vi.fn(async (_threadId: string, _turnId: string, _alive?: (turnId: string) => boolean) => started),
    mainTurnEnded: vi.fn(async () => ({})),
    deviceName: vi.fn(async (nodeId: string) => (nodeId === "pc" ? "Work laptop" : null)),
  };
}

const claude: Command = { type: "thread.send", threadId: THREAD, text: "hi", provider: "claude" };
const message: DomainEvent = { type: "user.message", threadId: THREAD, text: "hi" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const completed = (turnId: string, stopReason = "end_turn"): DomainEvent => ({
  type: "agent.turn_completed",
  threadId: THREAD,
  turnId,
  stopReason,
  usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  costUsd: 0,
});

async function until(check: () => boolean, ms = 2_000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("a Sync session's turn", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ucch-agent-sync-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A Claude provider whose turn ends when `finish` is called, or at once with `immediate`. */
  function providers(immediate: boolean) {
    let finish: (stopReason: string) => void = () => {};
    const done = new Promise<string>((resolve) => (finish = resolve));
    const interrupt = vi.fn(async () => finish("cancelled"));
    const value = {
      resolve: async () => ({
        ctx: () => ({}),
        provider: {
          run: (input: { turnId: string }) => ({
            events: (async function* () {
              const stop = immediate ? "end_turn" : await done;
              yield completed(input.turnId, stop);
            })(),
            interrupt,
            kill: async () => {},
          }),
        },
      }),
    } as unknown as AgentOptions["providers"];
    return { value, interrupt };
  }

  it("is not run on main while a device holds it: the message is left for that device and the chat says where", async () => {
    const sync = gate({ ok: false, reason: "held", holder: "pc" });
    const { agent, appended, errors } = reactorWith({ sync, cliEnabled: true }, [thread], [{ stack: null, location: "sync" }], [owner], [person]);
    agent.react(claude, [message]);
    await settle();
    expect(errors).toEqual([]);
    expect(appended).toEqual([[{ type: "turn.dequeued", threadId: THREAD, reason: "device", nodeId: "pc", nodeName: "Work laptop" }]]);
    expect(sync.mainTurnStarted).toHaveBeenCalledTimes(1);
    expect(sync.mainTurnEnded).not.toHaveBeenCalled();
    expect(agent.activeTurns).toBe(0);
  });

  it("is released with an error when the lease refuses main for another reason", async () => {
    const sync = gate({ ok: false, reason: "handover-pending", holder: null });
    const { agent, appended, errors } = reactorWith({ sync, cliEnabled: true }, [thread], [{ stack: null, location: "sync" }], [owner], [person]);
    agent.react(claude, [message]);
    await settle();
    expect(appended).toEqual([[{ type: "turn.dequeued", threadId: THREAD, reason: "error" }]]);
    expect(String(errors[0])).toContain("handover-pending");
  });

  it("runs on main when main holds it, recording its start and its end in the lease", async () => {
    const sync = gate({ ok: true, reason: null, holder: null });
    const { value } = providers(true);
    const { agent, appended } = reactorWith({ sync, cliEnabled: true, workspaceRoot: root, providers: value }, [thread], [{ stack: null, location: "sync" }], [owner], [person]);
    agent.react(claude, [message]);
    await until(() => sync.mainTurnEnded.mock.calls.length > 0);
    const started = appended.flat().find((e) => e.type === "turn.started") as { turnId: string } | undefined;
    expect(started).toBeDefined();
    expect(sync.mainTurnStarted.mock.calls[0]?.slice(0, 2)).toEqual([THREAD, started!.turnId]);
    expect(sync.mainTurnEnded).toHaveBeenCalledWith(THREAD, started!.turnId);
    // `alive` knows main runs no older turn of the session.
    expect(sync.mainTurnStarted.mock.calls[0]?.[2]?.("some-old-turn")).toBe(false);
  });

  it("is stopped by a forced Run here (`cancelSyncTurn`) only for the turn main is running, and still ends in the lease", async () => {
    const sync = gate({ ok: true, reason: null, holder: null });
    const { value, interrupt } = providers(false);
    const { agent, appended } = reactorWith({ sync, cliEnabled: true, workspaceRoot: root, providers: value }, [thread], [{ stack: null, location: "sync" }], [owner], [person]);
    agent.react(claude, [message]);
    await until(() => appended.flat().some((e) => e.type === "turn.started"));
    const turnId = (appended.flat().find((e) => e.type === "turn.started") as { turnId: string }).turnId;
    expect(agent.cancelSyncTurn(THREAD, "another-turn")).toBe(false);
    expect(agent.cancelSyncTurn(THREAD, turnId)).toBe(true);
    await until(() => sync.mainTurnEnded.mock.calls.length > 0);
    expect(interrupt).toHaveBeenCalled();
    expect(sync.mainTurnEnded).toHaveBeenCalledWith(THREAD, turnId);
    expect(agent.cancelSyncTurn(THREAD, turnId)).toBe(false);
  });

  it("never asks the lease for a project that is not in sync mode", async () => {
    const sync = gate({ ok: false, reason: "held", holder: "pc" });
    const { value } = providers(true);
    const { agent, appended } = reactorWith({ sync, cliEnabled: true, workspaceRoot: root, providers: value }, [thread], [{ stack: null, location: "cloud" }], [owner], [person]);
    agent.react(claude, [message]);
    await until(() => appended.flat().some((e) => e.type === "agent.turn_completed"));
    expect(appended.flat().some((e) => e.type === "turn.started")).toBe(true);
    expect(sync.mainTurnStarted).not.toHaveBeenCalled();
    expect(sync.mainTurnEnded).not.toHaveBeenCalled();
  });
});

describe("rerunOnServer", () => {
  it("sends the session's last request again on main, as the person who chose the server", async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, events: [] }));
    const { agent, history } = reactorWith({ dispatch: dispatch as unknown as AgentOptions["dispatch"] });
    history.push({ type: "user.message", threadId: THREAD, text: "first" }, { type: "user.message", threadId: THREAD, text: "fix the build" });
    expect(await agent.rerunOnServer(THREAD, "device-turn", USER)).toBe(true);
    const [principal, command] = dispatch.mock.calls[0] as unknown as [{ userId: string }, { type: string; threadId: string; text: string }];
    expect(principal.userId).toBe(USER);
    expect(command.type).toBe("thread.send");
    expect(command.threadId).toBe(THREAD);
    expect(command.text).toContain("fix the build");
    expect(command.text).not.toContain("first");
  });

  it("does nothing on a session with no request", async () => {
    const dispatch = vi.fn();
    const { agent } = reactorWith({ dispatch: dispatch as unknown as AgentOptions["dispatch"] });
    expect(await agent.rerunOnServer(THREAD, "t", USER)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
