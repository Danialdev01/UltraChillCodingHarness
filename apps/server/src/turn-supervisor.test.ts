import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { TurnSupervisor, type Finding } from "./turn-supervisor.js";

const THREAD = "11111111-1111-4111-8111-111111111111";
const TURN = "22222222-2222-4222-8222-222222222222";
const MIN = 60_000;

function setup() {
  let now = 0;
  const said: { action: "nudge" | "stop"; finding: Finding }[] = [];
  const supervisor = new TurnSupervisor(
    {
      nudge: (_t, _turn, finding) => said.push({ action: "nudge", finding }),
      stop: (_t, _turn, finding) => said.push({ action: "stop", finding }),
    },
    { now: () => now },
  );
  supervisor.watch(THREAD, TURN);
  let n = 0;
  const call = (name: string, input: unknown, content = "same", subagentId?: string) => {
    const toolUseId = `call-${++n}`;
    supervisor.observe({ type: "agent.tool_use", threadId: THREAD, turnId: TURN, toolUseId, name, input, ...(subagentId ? { subagentId } : {}) } as DomainEvent);
    supervisor.observe({ type: "agent.tool_result", threadId: THREAD, turnId: TURN, toolUseId, content, isError: false, durationMs: 1 } as DomainEvent);
  };
  const later = (ms: number) => {
    now += ms;
    supervisor.tick();
  };
  return { supervisor, said, call, later, at: () => now };
}

describe("TurnSupervisor", () => {
  it("nudges an agent that repeats the same call with the same result, and stops it if it carries on", () => {
    const { said, call } = setup();
    for (let i = 0; i < 3; i++) call("Read", { file_path: "a.ts" });
    expect(said).toEqual([]);
    call("Read", { file_path: "a.ts" });
    expect(said).toEqual([{ action: "nudge", finding: expect.objectContaining({ problem: "loop" }) }]);
    // The count starts again after the nudge.
    for (let i = 0; i < 3; i++) call("Read", { file_path: "a.ts" });
    expect(said).toHaveLength(1);
    call("Read", { file_path: "a.ts" });
    expect(said.at(-1)).toMatchObject({ action: "stop", finding: { problem: "loop" } });
  });

  it("leaves alone the same call when its result changes, and key order in the input", () => {
    const { said, call } = setup();
    for (let i = 0; i < 6; i++) call("Bash", { command: "pnpm test", timeout: 5 }, `run ${i}`);
    expect(said).toEqual([]);
    call("Grep", { a: 1, b: 2 });
    call("Grep", { b: 2, a: 1 });
    call("Grep", { a: 1, b: 2 });
    call("Grep", { b: 2, a: 1 });
    expect(said).toMatchObject([{ action: "nudge", finding: { problem: "loop" } }]);
  });

  it("leaves an agent alone while its checks are queued or running, and does not count their time", () => {
    const { supervisor, said, later } = setup();
    const checks = (stage: "queued" | "running" | "done") =>
      supervisor.observe({ type: "agent.checks_progress", threadId: THREAD, turnId: TURN, stage } as DomainEvent);
    checks("queued");
    later(20 * MIN);
    checks("running");
    later(40 * MIN);
    checks("done");
    later(5 * MIN);
    expect(said).toEqual([]);
    later(6 * MIN);
    expect(said).toMatchObject([{ action: "nudge", finding: { problem: "quiet" } }]);
  });

  it("catches a short cycle of different calls", () => {
    const { said, call } = setup();
    for (let i = 0; i < 3; i++) {
      call("Edit", { file: "a.ts", old: "x", new: "y" });
      call("Edit", { file: "a.ts", old: "y", new: "x" });
    }
    expect(said).toMatchObject([{ action: "nudge", finding: { problem: "loop", detail: expect.stringContaining("same 2 calls") } }]);
  });

  it("does not count polling tools, nor mix a subagent's calls with the turn's", () => {
    const { said, call } = setup();
    for (let i = 0; i < 8; i++) call("BashOutput", { id: "1" });
    for (let i = 0; i < 3; i++) {
      call("Read", { file_path: "a.ts" }, "same", "sub-1");
      call("Read", { file_path: "b.ts" });
    }
    expect(said).toEqual([]);
  });

  it("nudges a quiet turn, stops it if it stays quiet, and waits longer while a tool runs", () => {
    const { supervisor, said, later } = setup();
    later(9 * MIN);
    expect(said).toEqual([]);
    later(2 * MIN);
    expect(said).toMatchObject([{ action: "nudge", finding: { problem: "quiet" } }]);
    later(6 * MIN);
    expect(said.at(-1)).toMatchObject({ action: "stop", finding: { problem: "quiet" } });

    const other = setup();
    other.supervisor.observe({ type: "agent.tool_use", threadId: THREAD, turnId: TURN, toolUseId: "x", name: "Bash", input: { command: "pnpm build" } } as DomainEvent);
    other.later(20 * MIN);
    expect(other.said).toEqual([]);
    other.later(11 * MIN);
    expect(other.said).toMatchObject([{ action: "nudge", finding: { problem: "quiet", detail: expect.stringContaining("pnpm build") } }]);
    void supervisor;
  });

  it("does not take its own notice for the agent's answer", () => {
    const { supervisor, said, later } = setup();
    later(11 * MIN);
    supervisor.observe({ type: "agent.supervised", threadId: THREAD, turnId: TURN, problem: "quiet", action: "nudged", detail: "Nothing from the agent for 11 minutes." });
    later(6 * MIN);
    expect(said.map((s) => s.action)).toEqual(["nudge", "stop"]);
  });

  it("lets a quiet turn off once it answers the nudge", () => {
    const { said, later, call } = setup();
    later(11 * MIN);
    call("Read", { file_path: "a.ts" });
    later(6 * MIN);
    expect(said.map((s) => s.action)).toEqual(["nudge"]);
  });

  it("does not count a turn frozen for the server's limits as quiet", () => {
    const { supervisor, said, later } = setup();
    supervisor.observe({ type: "turn.paused", threadId: THREAD, turnId: TURN, reason: "cpu" });
    later(20 * MIN);
    expect(said).toEqual([]);
  });

  it("checks in on a long turn, and never stops it for that", () => {
    const { said, later, call } = setup();
    for (let i = 0; i < 10; i++) {
      later(9 * MIN);
      call("Read", { file_path: `f${i}.ts` });
    }
    expect(said).toMatchObject([
      { action: "nudge", finding: { problem: "long" } },
      { action: "nudge", finding: { problem: "long" } },
    ]);
  });

  it("forgets a turn once it ends", () => {
    const { supervisor } = setup();
    const end = supervisor.watch(THREAD, "33333333-3333-4333-8333-333333333333");
    expect(supervisor.watching).toBe(1);
    end();
    expect(supervisor.watching).toBe(0);
  });
});
