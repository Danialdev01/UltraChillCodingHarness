import { describe, expect, it } from "vitest";

import type { ChatMessage, ToolPart } from "./chat-messages.js";
import { describeOutstanding, outstandingWork, sessionStatus, type ChildSession } from "./session-activity.js";
import type { LineageEntry } from "./subagent-lineage.js";

const PARENT = "11111111-1111-4111-8111-111111111111";

function turn(parts: Partial<ToolPart>[] = [], extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    role: "assistant",
    text: "",
    turnId: "t1",
    streaming: false,
    startedAt: null,
    completedAt: 1,
    parts: parts.map((p, i) => ({ kind: "tool", id: `c${i}`, name: "Bash", input: {}, result: "ok", isError: false, durationMs: 1, ...p })),
    ...extra,
  } as ChatMessage;
}

function run(status: LineageEntry["run"]["status"], childHash?: string): LineageEntry {
  return {
    callId: "call",
    run: {
      id: "r1",
      agent: "general",
      description: "Wire sync leases",
      model: null,
      status,
      summary: null,
      toolCalls: null,
      durationMs: null,
      costUsd: null,
      result: null,
      steps: [],
      prompt: null,
      ...(childHash ? { childHash } : {}),
    },
  };
}

const child = (status: string, over: Partial<ChildSession> = {}): ChildSession => ({
  id: "c1",
  hash: "c67388bc",
  title: "Sync agent",
  status,
  parentThreadId: PARENT,
  ...over,
});

const idle = { running: false, awaitingInput: false, paused: false };

describe("outstandingWork", () => {
  it("counts a child session sent on again although its run says it failed", () => {
    const work = outstandingWork({ threadId: PARENT, messages: [turn()], lineage: [run("failed", "c67388bc")], sessions: [child("running")] });
    expect(work.agents).toEqual([{ key: "c67388bc", label: "Wire sync leases", hash: "c67388bc" }]);
    expect(sessionStatus({ ...idle, messages: [turn()], work })).toMatchObject({ label: "Waiting on 1 subagent", live: true });
  });

  it("counts a background run once, even when the session list has it too", () => {
    const work = outstandingWork({ threadId: PARENT, messages: [], lineage: [run("running", "c67388bc")], sessions: [child("running")] });
    expect(work.agents).toHaveLength(1);
  });

  it("ignores idle children and other sessions' children", () => {
    const work = outstandingWork({
      threadId: PARENT,
      messages: [],
      lineage: [],
      sessions: [child("idle"), child("running", { id: "c2", hash: "x", parentThreadId: "other" })],
    });
    expect(work.agents).toEqual([]);
  });

  it("counts messages to other sessions not yet delivered, but not ones past the depth limit", () => {
    const sent = (delivered: boolean, depth = 1) =>
      ({ role: "user", text: "", parts: [], streaming: false, agentMessage: { id: "m", sessionId: "s", direction: "to", delivered, depth } }) as unknown as ChatMessage;
    const work = outstandingWork({ threadId: PARENT, messages: [sent(false), sent(true), sent(false, 8)], lineage: [], sessions: [] });
    expect(work.undelivered).toBe(1);
    expect(sessionStatus({ ...idle, messages: [], work }).label).toBe("Message pending");
  });

  it("reports the newest turn's calls that ended without a result", () => {
    const messages = [turn([{ result: null, unfinished: true }, { name: "read_file", result: null, unfinished: true }, {}])];
    const work = outstandingWork({ threadId: PARENT, messages, lineage: [], sessions: [] });
    expect(work.unfinished).toEqual({ commands: 1, calls: 1 });
    expect(describeOutstanding(work)).toBe("1 command ended without a result · 1 tool call ended without a result");
    expect(sessionStatus({ ...idle, messages, work })).toMatchObject({ label: "Ended with problems", tone: "warning", live: false });
  });
});

describe("sessionStatus", () => {
  const none = outstandingWork({ threadId: PARENT, messages: [], lineage: [], sessions: [] });

  it("says done only when nothing is left", () => {
    expect(sessionStatus({ ...idle, messages: [turn()], work: none })).toMatchObject({ label: "Done", tone: "success" });
    expect(describeOutstanding(none)).toBeNull();
  });

  it("puts a question for the person first, then work under way", () => {
    expect(sessionStatus({ ...idle, awaitingInput: true, running: true, messages: [], work: none }).label).toBe("Needs your answer");
    expect(sessionStatus({ ...idle, running: true, messages: [], work: none }).label).toBe("Working");
    expect(sessionStatus({ ...idle, running: true, queued: true, messages: [], work: none })).toMatchObject({ label: "Queued", tone: "waiting", live: false });
  });

  it("tells failed, stopped and cut-off turns apart", () => {
    expect(sessionStatus({ ...idle, messages: [turn([], { error: "boom" })], work: none })).toMatchObject({ label: "Failed", tone: "danger" });
    expect(sessionStatus({ ...idle, messages: [turn([], { stopReason: "cancelled" })], work: none }).label).toBe("Stopped");
    expect(sessionStatus({ ...idle, messages: [turn([], { stopReason: "interrupted" })], work: none }).label).toBe("Cut off");
    expect(sessionStatus({ ...idle, messages: [], work: none }).label).toBe("Idle");
  });
});
