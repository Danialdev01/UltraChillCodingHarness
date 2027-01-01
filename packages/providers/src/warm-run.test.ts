import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { ClaudeProvider } from "./claude.js";
import { ManualProcessHost, type ManualChild } from "./testing.js";
import type { AgentRun, ProviderRunInput } from "./types.js";

const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s-1", model: "claude-opus-5-6" });
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function setup() {
  const host = new ManualProcessHost((child) => {
    child.onSignal = () => child.exit({ code: null, signal: "SIGKILL" });
  });
  const input = (over: Partial<ProviderRunInput> = {}): ProviderRunInput => ({
    ctx: { cwd: "/w", env: { HOME: "/h" }, host },
    prompt: "",
    projectId: "p",
    threadId: "t",
    turnId: "warm-id",
    resumeToken: "s-1",
    mcpConfigPath: "/run/warm-id.mcp.json",
    ...over,
  });
  const provider = new ClaudeProvider("claude");
  return { host, input, provider };
}

async function read(run: AgentRun): Promise<DomainEvent[]> {
  const events: DomainEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
}

const answer = (child: ManualChild) => {
  child.emit(init);
  child.emit(JSON.stringify({ type: "user", isReplay: true, message: { role: "user", content: "hello" } }));
  child.emit(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "hi", session_id: "s-1", usage: {} }));
  child.exit();
};

describe("a Claude Code started ahead of its prompt", () => {
  it("is told nothing until the turn starts, then answers under the turn's own id", async () => {
    const { host, input, provider } = setup();
    const warm = provider.warm(input());
    await settle();
    const [child] = host.children;
    expect(child!.spec.stdin).toBeUndefined();
    expect(child!.written).toEqual([]);

    child!.emit("a warning", "stderr");
    await settle();
    const run = warm.start(input({ turnId: "turn-id", prompt: "hello" }))!;
    expect(host.children).toHaveLength(1);
    expect(child!.frames).toMatchObject([{ type: "user" }]);
    expect(child!.written[0]).toContain("hello");
    answer(child!);
    const events = await read(run);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(["agent.session_started", "agent.turn_completed"]));
    expect(events.every((event) => !("turnId" in event) || event.turnId === "turn-id")).toBe(true);
  });

  it("is ended at the first sign of work nobody asked for, and cannot be started after", async () => {
    const { host, input, provider } = setup();
    const warm = provider.warm(input());
    host.children[0]!.emit(init);
    expect(await warm.lost).toBe("active");
    expect(host.children[0]!.signals).toEqual(["SIGKILL"]);
    expect(warm.start(input({ prompt: "hello" }))).toBeNull();
    expect(host.children[0]!.written).toEqual([]);
  });

  it("says when it exited by itself", async () => {
    const { host, input, provider } = setup();
    const warm = provider.warm(input());
    host.children[0]!.exit({ code: 1, signal: null });
    expect(await warm.lost).toBe("exited");
    expect(warm.start(input({ prompt: "hello" }))).toBeNull();
  });

  it("stops like any other run once it has started", async () => {
    const { host, input, provider } = setup();
    const warm = provider.warm(input());
    const run = warm.start(input({ turnId: "turn-id", prompt: "hello" }))!;
    await warm.dispose();
    expect(host.children[0]!.signals).toEqual([]);
    await run.interrupt();
    expect(host.children[0]!.signals).toEqual(["SIGINT"]);
    expect((await read(run)).at(-1)).toMatchObject({ type: "agent.turn_completed", stopReason: "cancelled" });
  });

  it("is matched on everything but the prompt and the run's own id", () => {
    const { input, provider } = setup();
    const key = provider.launchKey(input());
    expect(provider.launchKey(input({ turnId: "turn-id", mcpConfigPath: "/run/turn-id.mcp.json", prompt: "hello" }))).toBe(key);
    const others: Partial<ProviderRunInput>[] = [
      { model: "claude-haiku-5-5" },
      { effort: "high" },
      { permissionMode: "strict" },
      { resumeToken: "s-2" },
      { instructions: "other rules" },
      { readOnly: true },
      { noWeb: true },
      { readDirs: ["/kb"] },
      { ctx: { ...input().ctx, env: { HOME: "/another-account" } } },
      { ctx: { ...input().ctx, cwd: "/elsewhere" } },
    ];
    for (const other of others) expect(provider.launchKey(input(other)), JSON.stringify(Object.keys(other))).not.toBe(key);
  });
});
