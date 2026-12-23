import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Executor } from "@ucch/agent";
import type { DomainEvent } from "@ucch/protocol";
import { MemoryRemoteChatStore } from "./remote-chat-store.js";
import { RemoteChatUploads } from "./remote-chat-uploads.js";
import { MAX_REMOTE_QUEUE, RemoteChatBusy, RemoteChatNotFound, RemoteChatReactor, type RemoteCliTurnRunner, type RemoteTurnRunner } from "./remote-chat.js";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "33333333-3333-4333-8333-333333333333";
const HOST = "22222222-2222-4222-8222-222222222222";
const WS = "44444444-4444-4444-8444-444444444444";
const usage = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

/** A runner whose turns end when the test says so. */
function gatedRunner() {
  const gates: (() => void)[] = [];
  const calls: Parameters<RemoteTurnRunner>[0][] = [];
  const run: RemoteTurnRunner = async (input) => {
    calls.push(input);
    input.publish({ type: "context.usage", threadId: input.chatId, turnId: input.turnId, usedTokens: 900, windowTokens: 8000, thresholdTokens: null });
    await new Promise<void>((resolve, reject) => {
      gates.push(resolve);
      input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    return { text: "ok", model: "m", usage, costUsd: 0 };
  };
  return { run, gates, calls };
}

/** Waits until `check` stops throwing: turns run on their own schedule, slower under load. */
const until = (check: () => unknown | Promise<unknown>) => vi.waitFor(check, { timeout: 5000, interval: 5 });
const idle = (chats: RemoteChatReactor, chatId: string) =>
  until(async () => expect((await chats.history(chatId, USER))!.running).toBe(false));

let published: { userId: string; event: DomainEvent }[];
let store: MemoryRemoteChatStore;
let dir: string;
let uploads: RemoteChatUploads;

beforeEach(async () => {
  published = [];
  store = new MemoryRemoteChatStore();
  dir = await mkdtemp(join(tmpdir(), "remote-chat-"));
  uploads = new RemoteChatUploads(dir, { maxBytes: 1024, ttlMs: 60_000 });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function reactor(native: RemoteTurnRunner, cli?: RemoteCliTurnRunner) {
  return new RemoteChatReactor(
    { native, cli },
    { store, uploads, publishToUser: (userId, event) => published.push({ userId, event }) },
  );
}

const placed: { path: string; bytes: Buffer }[] = [];
const executor = async () => ({
  executor: {} as Executor,
  systemPrompt: "sys",
  placeFile: async (path: string, bytes: Buffer) => {
    placed.push({ path, bytes });
    return `/home/root/${path}`;
  },
});
const send = (chats: RemoteChatReactor, chatId: string, text: string, extra: Record<string, unknown> = {}) =>
  chats.send({ chatId, userId: USER, hostId: HOST, workspaceId: WS, text, executor, ...extra });

describe("RemoteChatReactor", () => {
  it("persists the conversation, its title and its context reading", async () => {
    const runner = gatedRunner();
    const chats = reactor(runner.run);
    const chatId = randomUUID();
    await send(chats, chatId, "why is\nnginx down?", { effort: "high" });
    await until(() => expect(runner.gates).toHaveLength(1));
    expect(runner.calls[0]).toMatchObject({ effort: "high", systemPrompt: "sys" });
    runner.gates[0]!();
    await idle(chats, chatId);
    const history = await chats.history(chatId, USER);
    expect(history).toMatchObject({ title: "why is nginx down?", provider: "native", effort: "high", running: false, contextReading: { tokens: 900, limit: 8000 } });
    expect(history!.events.map((e) => e.type)).toEqual(["user.message", "turn.started", "agent.turn_completed"]);
    expect((await chats.list(USER, HOST))[0]).toMatchObject({ id: chatId, running: false });
    // A fresh reactor (a restart) reads it back from the store.
    expect((await reactor(runner.run).history(chatId, USER))!.events).toHaveLength(3);
  });

  it("queues behind a running turn, publishes the queue, and drains it in order", async () => {
    const runner = gatedRunner();
    const chats = reactor(runner.run);
    const chatId = randomUUID();
    await send(chats, chatId, "first");
    const second = await send(chats, chatId, "second");
    expect(second.queued).toMatchObject({ text: "second" });
    const third = await send(chats, chatId, "third");
    expect(chats.dequeue(chatId, third.queued!.id, OTHER)).toBe(false);
    expect(chats.dequeue(chatId, third.queued!.id, USER)).toBe(true);
    const queues = published.filter((p) => p.event.type === "remote_chat.queue").map((p) => (p.event as { queued: unknown[] }).queued.length);
    expect(queues).toEqual([1, 2, 1]);
    expect((await chats.history(chatId, USER))!.queued.map((q) => q.text)).toEqual(["second"]);

    await until(() => expect(runner.gates).toHaveLength(1));
    runner.gates[0]!();
    await until(() => expect(runner.gates).toHaveLength(2));
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]!.history.filter((e) => e.type === "user.message").map((e) => (e as { text: string }).text)).toEqual(["first", "second"]);
    runner.gates[1]!();
    await idle(chats, chatId);
  });

  it("refuses a sixth waiting message", async () => {
    const chats = reactor(gatedRunner().run);
    const chatId = randomUUID();
    await send(chats, chatId, "running");
    for (let i = 0; i < MAX_REMOTE_QUEUE; i++) await send(chats, chatId, `q${i}`);
    await expect(send(chats, chatId, "one too many")).rejects.toThrow(RemoteChatBusy);
    chats.stopAll();
  });

  it("keeps the queue after a stop without starting it", async () => {
    const runner = gatedRunner();
    const chats = reactor(runner.run);
    const chatId = randomUUID();
    await send(chats, chatId, "first");
    await send(chats, chatId, "waiting");
    await until(() => expect(runner.gates).toHaveLength(1));
    expect(chats.stop(chatId, USER)).toBe(true);
    await idle(chats, chatId);
    expect(runner.calls).toHaveLength(1);
    const history = (await chats.history(chatId, USER))!;
    expect(history.running).toBe(false);
    expect(history.queued.map((q) => q.text)).toEqual(["waiting"]);
    expect(history.events.at(-1)).toMatchObject({ type: "agent.turn_failed", error: "Stopped." });
  });

  it("routes a CLI provider to the CLI runner with its session, and fails clearly without one", async () => {
    const native = gatedRunner();
    const cli = vi.fn<RemoteCliTurnRunner>(async (input) => ({
      text: "done",
      model: "sonnet",
      usage,
      costUsd: 0,
      providerSessionId: `s-${input.resumeToken ?? "new"}`,
      contextReading: { tokens: 50, limit: null },
    }));
    const chats = reactor(native.run, cli);
    const chatId = randomUUID();
    await send(chats, chatId, "hello", { provider: "claude", model: "sonnet" });
    await idle(chats, chatId);
    await send(chats, chatId, "again", { provider: "claude", model: "sonnet" });
    await until(() => expect(cli).toHaveBeenCalledTimes(2));
    await idle(chats, chatId);
    expect(native.calls).toHaveLength(0);
    expect(cli.mock.calls.map(([input]) => [input.provider, input.text, input.resumeToken])).toEqual([
      ["claude", "hello", null],
      ["claude", "again", "s-new"],
    ]);
    const history = (await chats.history(chatId, USER))!;
    expect(history).toMatchObject({ provider: "claude", model: "sonnet", contextReading: { tokens: 50, limit: null } });
    expect(history.events.filter((e) => e.type === "turn.started").map((e) => e.provider)).toEqual(["claude", "claude"]);

    const bare = reactor(native.run);
    const other = randomUUID();
    await send(bare, other, "hello", { provider: "codex" });
    await idle(bare, other);
    const failed = (await bare.history(other, USER))!.events.at(-1);
    expect(failed).toMatchObject({ type: "agent.turn_failed" });
    expect(String(failed!.error)).toContain("codex");
  });

  it("keeps each conversation to its author and its host", async () => {
    const runner = gatedRunner();
    const chats = reactor(runner.run);
    const chatId = randomUUID();
    await send(chats, chatId, "mine");
    await expect(chats.send({ chatId, userId: OTHER, hostId: HOST, workspaceId: WS, text: "x", executor })).rejects.toThrow(RemoteChatNotFound);
    await expect(chats.send({ chatId, userId: USER, hostId: randomUUID(), workspaceId: WS, text: "x", executor })).rejects.toThrow(RemoteChatNotFound);
    expect(await chats.history(chatId, OTHER)).toBeNull();
    expect(await chats.list(OTHER, HOST)).toEqual([]);
    expect(chats.stop(chatId, OTHER)).toBe(false);
    expect(await chats.delete(chatId, OTHER)).toBe(false);
    expect(await chats.delete(chatId, USER)).toBe(true);
    expect(await chats.history(chatId, USER)).toBeNull();
  });

  it("shows pictures to the model and copies other files to the host", async () => {
    placed.length = 0;
    const runner = gatedRunner();
    const chats = reactor(runner.run);
    const chatId = randomUUID();
    const png = await uploads.stage(USER, chatId, "shot.png", "image/png", Buffer.from("png"));
    const log = await uploads.stage(USER, chatId, "../app.log", "text/plain", Buffer.from("log"));
    await send(chats, chatId, "look", { attachments: [png, log] });
    await until(() => expect(runner.calls).toHaveLength(1));
    expect(placed).toEqual([{ path: `.ucch/uploads/${chatId}/app.log`, bytes: Buffer.from("log") }]);
    const sent = runner.calls[0]!.history.find((e) => e.type === "user.message") as { text: string; images?: unknown[] };
    expect(sent.text).toContain(`Attached files on the server:\n- /home/root/.ucch/uploads/${chatId}/app.log`);
    expect(sent.text).toContain("<ucch:attachments>");
    expect(sent.images).toEqual([{ uploadId: png.uploadId, name: "shot.png", type: "image/png" }]);
    expect(await runner.calls[0]!.uploads!.readBytes("", png.uploadId)).toMatchObject({ contentType: "image/png" });
    await until(() => expect(runner.gates).toHaveLength(1));
    runner.gates[0]!();
    await idle(chats, chatId);
  });

  it("asks through approveTool while a turn runs, and hands out its executor", async () => {
    const runner = gatedRunner();
    const chats = reactor(runner.run);
    const chatId = randomUUID();
    expect(await chats.approveTool(chatId, { toolUseId: "t", toolName: "ssh_bash", permission: "exec", input: {} })).toMatchObject({ behavior: "deny" });
    await send(chats, chatId, "go");
    await until(() => expect(runner.gates).toHaveLength(1));
    expect(await chats.executorFor(chatId)).not.toBeNull();
    const decision = chats.approveTool(chatId, { toolUseId: "t", toolName: "ssh_bash", permission: "exec", input: { command: "ls" } });
    const asked = published.map((p) => p.event).find((e) => e.type === "remote_chat.event" && e.event.type === "agent.permission_requested");
    const requestId = String(asked?.type === "remote_chat.event" ? asked.event.requestId : "");
    expect(chats.reply(chatId, USER, requestId, "allow", "once")).toBe(true);
    expect(await decision).toEqual({ behavior: "allow" });
    runner.gates[0]!();
    await idle(chats, chatId);
    expect(await chats.executorFor(chatId)).toBeNull();
  });
});

describe("RemoteChatUploads", () => {
  it("refuses empty and oversized files, keeps each to its uploader, and sweeps old ones", async () => {
    await expect(uploads.stage(USER, randomUUID(), "a", "", Buffer.alloc(0))).rejects.toMatchObject({ status: 400 });
    await expect(uploads.stage(USER, randomUUID(), "a", "", Buffer.alloc(2048))).rejects.toMatchObject({ status: 413 });
    const file = await uploads.stage(USER, randomUUID(), "a.txt", "text/plain", Buffer.from("hi"));
    expect(await uploads.get(OTHER, file.uploadId)).toBeNull();
    expect(await uploads.discard(OTHER, file.uploadId)).toBe(false);
    expect((await uploads.get(USER, file.uploadId))!.bytes.toString()).toBe("hi");
    expect(await uploads.sweep(Date.now())).toBe(0);
    expect(await uploads.sweep(Date.now() + 120_000)).toBe(1);
    expect(await uploads.get(USER, file.uploadId)).toBeNull();
  });
});
