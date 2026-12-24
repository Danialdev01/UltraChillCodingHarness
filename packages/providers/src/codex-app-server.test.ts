import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainEvent } from "@ucch/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexRulesPresent, execItem } from "./codex-app-server.js";
import { CodexProvider } from "./codex.js";
import { ManualProcessHost, type ManualChild } from "./testing.js";

const ids = {
  projectId: "11111111-1111-4111-8111-111111111111",
  threadId: "22222222-2222-4222-8222-222222222222",
  turnId: "33333333-3333-4333-8333-333333333333",
};

const THREAD = "01a26961-5d21-7310-bebd-ce86dd4a77ad";
const TURN = "01a26961-5d72-7c10-81fd-45e3fe9e7a88";

let root: string;
let workspace: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ucch-codex-app-server-"));
  workspace = join(root, "workspace");
  home = join(root, "codex-home");
  mkdirSync(workspace);
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const note = (method: string, params: Record<string, unknown>) => JSON.stringify({ method, params: { threadId: THREAD, ...params } });

/**
 * A scripted app server: answers the handshake, then plays `turn` once the
 * turn has started. Records every frame the provider wrote.
 */
function appServer(turn: (child: ManualChild) => void, options: { threadError?: string } = {}) {
  return new ManualProcessHost((child) => {
    child.onWrite = (line) => {
      const frame = JSON.parse(line) as { id?: number; method?: string };
      if (frame.method === "thread/start" || frame.method === "thread/resume") {
        if (options.threadError) child.emit(JSON.stringify({ id: frame.id, error: { message: options.threadError } }));
        else child.emit(JSON.stringify({ id: frame.id, result: { thread: { id: THREAD } } }));
      }
      if (frame.method === "turn/start") {
        child.emit(JSON.stringify({ id: frame.id, result: { turn: { id: TURN, status: "inProgress" } } }));
        turn(child);
      }
    };
    child.onSignal = () => child.exit({ code: null, signal: "SIGINT" });
    // The handshake's answer, as soon as the server is up.
    queueMicrotask(() => child.emit(JSON.stringify({ id: 1, result: { userAgent: "codex" } })));
  });
}

/** Closes the child once the provider ends its stdin, as the real server does. */
function exitOnEof(child: ManualChild) {
  const timer = setInterval(() => {
    if (!child.stdinOpen) {
      clearInterval(timer);
      child.exit();
    }
  }, 1);
}

async function drain(run: { events: AsyncIterable<DomainEvent> }): Promise<DomainEvent[]> {
  const events: DomainEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
}

function run(host: ManualProcessHost, extra: Record<string, unknown> = {}) {
  return new CodexProvider("codex", () => true, "workspace-write").run({
    ctx: { cwd: workspace, env: { PATH: "/usr/bin", CODEX_HOME: home }, host },
    prompt: "explain it",
    model: "gpt-6.3-astra",
    effort: "high",
    ...ids,
    ...extra,
  });
}

describe("a Codex turn through the app server", () => {
  it("streams the reply and the token count as they come", async () => {
    const host = appServer((child) => {
      // The resume's reading belongs to earlier turns and is not counted.
      child.emit(note("thread/tokenUsage/updated", { turnId: "earlier", tokenUsage: { total: { outputTokens: 900 }, last: { outputTokens: 900 } } }));
      child.emit(note("turn/started", { turn: { id: TURN } }));
      child.emit(note("item/started", { turnId: TURN, item: { type: "commandExecution", id: "cmd1", command: "ls", status: "inProgress", aggregatedOutput: null, exitCode: null } }));
      child.emit(note("item/completed", { turnId: TURN, item: { type: "commandExecution", id: "cmd1", command: "ls", status: "completed", aggregatedOutput: "a\n", exitCode: 0 } }));
      child.emit(note("thread/tokenUsage/updated", { turnId: TURN, tokenUsage: { total: { outputTokens: 940 }, last: { outputTokens: 40 } } }));
      child.emit(note("item/started", { turnId: TURN, item: { type: "agentMessage", id: "msg1", text: "" } }));
      child.emit(note("item/agentMessage/delta", { turnId: TURN, itemId: "msg1", delta: "Hel" }));
      child.emit(note("item/agentMessage/delta", { turnId: TURN, itemId: "msg1", delta: "lo" }));
      child.emit(note("item/completed", { turnId: TURN, item: { type: "agentMessage", id: "msg1", text: "Hello" } }));
      child.emit(note("thread/tokenUsage/updated", { turnId: TURN, tokenUsage: { total: { inputTokens: 500, cachedInputTokens: 400, outputTokens: 1000 }, last: { outputTokens: 60 } } }));
      child.emit(note("turn/completed", { turn: { id: TURN, status: "completed", error: null } }));
      exitOnEof(child);
    });
    const events = await drain(run(host));
    const child = host.children[0]!;

    expect(child.spec.argv.slice(0, 2)).toEqual(["codex", "app-server"]);
    // Written as it is: without the newline the server waits for the rest of the line.
    expect(child.spec.stdin).toMatch(/"method":"initialize".*\n$/);
    expect(child.spec.holdStdin).toBe(true);
    expect(child.spec.argv).not.toContain("exec");
    expect(child.spec.argv).toContain("model_context_window=922000");
    const frames = child.frames as { method?: string; params?: Record<string, unknown> }[];
    expect(frames.find((f) => f.method === "thread/start")?.params).toMatchObject({ cwd: workspace, sandbox: "workspace-write", approvalPolicy: "never", model: "gpt-6.3-astra" });
    const start = frames.find((f) => f.method === "turn/start")?.params as { threadId: string; effort: string; input: { type: string; text: string }[] };
    expect(start.threadId).toBe(THREAD);
    expect(start.effort).toBe("high");
    expect(start.input[0]?.text).toMatch(/<user_request>\nexplain it\n<\/user_request>$/);
    expect(child.stdinOpen).toBe(false);

    expect(events).toContainEqual(expect.objectContaining({ type: "agent.session_started", sessionId: THREAD }));
    expect(events.filter((e) => e.type === "agent.text_delta").map((e) => (e as { text: string }).text)).toEqual(["Hel", "lo"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.message", content: [{ type: "text", text: "Hello" }] }));
    expect(events.filter((e) => e.type === "agent.output_progress").map((e) => (e as { outputTokens: number }).outputTokens)).toEqual([40, 100]);
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.tool_use", toolUseId: "cmd1", name: "bash", input: { command: "ls" } }));
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.tool_result", toolUseId: "cmd1", isError: false }));
    expect(events.at(-1)?.type).toBe("agent.turn_completed");
  });

  it("resumes the session it is given", async () => {
    const host = appServer((child) => {
      child.emit(note("turn/completed", { turn: { id: TURN, status: "completed", error: null } }));
      exitOnEof(child);
    });
    await drain(run(host, { resumeToken: THREAD }));
    const resume = host.children[0]!.frames.find((f) => f.method === "thread/resume") as { params: Record<string, unknown> } | undefined;
    expect(resume?.params).toMatchObject({ threadId: THREAD, sandbox: "workspace-write", approvalPolicy: "never" });
    expect(host.children[0]!.frames.some((f) => f.method === "thread/start")).toBe(false);
  });

  it("answers the server's own requests rather than leaving the turn hanging", async () => {
    const host = appServer((child) => {
      child.emit(JSON.stringify({ id: 90, method: "item/commandExecution/requestApproval", params: { threadId: THREAD } }));
      child.emit(JSON.stringify({ id: 91, method: "item/tool/call", params: { threadId: THREAD } }));
      child.emit(note("turn/completed", { turn: { id: TURN, status: "completed", error: null } }));
      exitOnEof(child);
    });
    await drain(run(host));
    const frames = host.children[0]!.frames;
    expect(frames).toContainEqual({ id: 90, result: { decision: "decline" } });
    expect(frames).toContainEqual(expect.objectContaining({ id: 91, error: expect.objectContaining({ code: -32601 }) }));
  });

  it("reports a retry, and a failed turn with Codex's words", async () => {
    const host = appServer((child) => {
      child.emit(note("error", { turnId: TURN, willRetry: true, error: { message: "Reconnecting... 2/5" } }));
      child.emit(note("turn/completed", { turn: { id: TURN, status: "failed", error: { message: "You've hit your usage limit." } } }));
      exitOnEof(child);
    });
    const events = await drain(run(host));
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.retry", attempt: 2, maxRetries: 5 }));
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_failed", error: "You've hit your usage limit.", limit: true });
  });

  it("fails the turn when the session cannot start", async () => {
    const host = appServer(() => {}, { threadError: "not logged in" });
    const finished = drain(run(host));
    await new Promise((resolve) => setTimeout(resolve, 5));
    exitOnEof(host.children[0]!);
    const events = await finished;
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_failed", error: "Codex could not start a session: not logged in" });
  });

  it("interrupts the turn through the protocol", async () => {
    let child!: ManualChild;
    const host = appServer((c) => {
      child = c;
    });
    const r = run(host);
    const done = drain(r);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await r.interrupt();
    expect(child.frames).toContainEqual(expect.objectContaining({ method: "turn/interrupt", params: { threadId: THREAD, turnId: TURN } }));
    const events = await done;
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed", stopReason: "cancelled" });
  });

  it("stays on exec where a rules file applies", async () => {
    mkdirSync(join(workspace, ".codex", "rules"), { recursive: true });
    writeFileSync(join(workspace, ".codex", "rules", "repo.rules"), 'prefix_rule(pattern=["rm"], decision="allow")\n');
    const host = new ManualProcessHost((child) => queueMicrotask(() => child.exit()));
    await drain(run(host));
    expect(host.children[0]!.spec.argv[1]).toBe("exec");
  });

  it("stays on exec when CODEX_TRANSPORT says so", async () => {
    const host = new ManualProcessHost((child) => queueMicrotask(() => child.exit()));
    await drain(new CodexProvider("codex", () => true, "workspace-write", "exec").run({ ctx: { cwd: workspace, env: { CODEX_HOME: home }, host }, prompt: "x", ...ids }));
    expect(host.children[0]!.spec.argv[1]).toBe("exec");
  });
});

describe("codexRulesPresent", () => {
  it("finds project and home rules, and assumes them where it cannot look", () => {
    expect(codexRulesPresent(workspace, home)).toBe(false);
    mkdirSync(join(home, "rules"));
    expect(codexRulesPresent(workspace, home)).toBe(false);
    writeFileSync(join(home, "rules", "default.rules"), "");
    expect(codexRulesPresent(workspace, home)).toBe(true);
    rmSync(join(home, "rules"), { recursive: true });
    mkdirSync(join(root, ".codex", "rules"), { recursive: true });
    writeFileSync(join(root, ".codex", "rules", "parent.rules"), "");
    expect(codexRulesPresent(workspace, home)).toBe(true);
    expect(codexRulesPresent(join(root, "missing"), home)).toBe(true);
  });
});

describe("execItem", () => {
  it("spells app-server items the way exec prints them", () => {
    expect(execItem({ type: "collabAgentToolCall", id: "c", tool: "spawnAgent", status: "inProgress", senderThreadId: "p", receiverThreadIds: ["k"], prompt: "go", model: null, agentsStates: { k: { status: "pendingInit", message: null } } })).toEqual({
      id: "c", type: "collab_tool_call", tool: "spawn_agent", status: "in_progress", sender_thread_id: "p", receiver_thread_ids: ["k"], prompt: "go", model: null, agents_states: { k: { status: "pending_init", message: null } },
    });
    expect(execItem({ type: "fileChange", id: "f", status: "completed", changes: [{ path: "/w/a.ts", kind: { type: "add" }, diff: "" }] })).toEqual({ id: "f", type: "file_change", status: "completed", changes: [{ path: "/w/a.ts", kind: "add" }] });
    expect(execItem({ type: "imageGeneration", id: "i", status: "completed", revisedPrompt: "a cat", savedPath: "/h/img.png", result: "BASE64" })).toEqual({ id: "i", type: "image_generation", status: "completed", revised_prompt: "a cat", saved_path: "/h/img.png" });
    expect(execItem({ type: "userMessage", id: "u", content: [] })).toBeNull();
  });
});
