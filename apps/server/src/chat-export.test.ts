import { describe, expect, it } from "vitest";
import type { DomainEvent, StoredEvent } from "@ucch/protocol";
import { exportFileName, fence, renderSessionExport, type ExportSession, type ExportThread } from "./chat-export.js";

const ROOT = "11111111-1111-4111-8111-111111111111";
const CHILD = "22222222-2222-4222-8222-222222222222";
const TURN = "33333333-3333-4333-8333-333333333333";
const PROJECT = "44444444-4444-4444-8444-444444444444";

function thread(over: Partial<ExportThread> = {}): ExportThread {
  return {
    id: ROOT,
    hash: "abc123",
    title: "Fix the login page!",
    status: "idle",
    provider: "claude",
    providerSessionId: "cli-session-1",
    branch: null,
    baseBranch: null,
    parentThreadId: null,
    readOnly: false,
    createdAt: new Date("2026-11-29T10:00:00Z"),
    contextReading: null,
    sessionPrefix: null,
    ...over,
  };
}

function log(threadId: string, events: DomainEvent[]): StoredEvent[] {
  return events.map((event, seq) => ({
    id: String(seq),
    threadId,
    projectId: PROJECT,
    seq,
    createdAt: new Date(Date.UTC(2026, 10, 29, 10, 0, seq)).toISOString(),
    event,
  }));
}

const reading = {
  usedTokens: 50_000,
  windowTokens: 200_000,
  compactThreshold: 160_000,
  status: "complete" as const,
  harness: "claude" as const,
  model: "claude-opus-5-5",
  at: "2026-11-29T10:00:09.000Z",
  turnId: TURN,
};

describe("exportFileName", () => {
  it("is the session name, its id and the date", () => {
    expect(exportFileName(thread(), new Date("2026-11-29T23:00:00Z"))).toBe("fix-the-login-page-abc123-2026-11-29.md");
    expect(exportFileName(thread({ title: "???", hash: null }), new Date("2026-01-02T00:00:00Z"))).toBe(`session-${ROOT}-2026-01-02.md`);
  });
});

describe("fence", () => {
  it("is longer than any backtick run inside", () => {
    expect(fence("a ```js\nb\n```")).toBe("````\na ```js\nb\n```\n````");
  });
});

describe("renderSessionExport", () => {
  const root: ExportSession = {
    thread: thread({ contextReading: reading }),
    turns: [
      {
        id: TURN,
        seq: 1,
        model: "claude-opus-5-5",
        usage: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40 },
        costUsd: 0.5,
        stopReason: "end_turn",
        error: null,
        toolCalls: 1,
        toolErrors: 1,
        toolResultBytes: 12,
        toolRawBytes: 9_000,
        capturedOutputs: 1,
        capturedBytes: 8_988,
        contextReading: reading,
        createdAt: new Date("2026-11-29T10:00:01Z"),
        endedAt: new Date("2026-11-29T10:00:09Z"),
      },
    ],
    events: log(ROOT, [
      { type: "user.message", threadId: ROOT, text: "Why does login fail?" },
      { type: "turn.started", threadId: ROOT, turnId: TURN, model: "claude-opus-5-5", provider: "claude" },
      { type: "context.injected", threadId: ROOT, turnId: TURN, source: "system_prompt", content: "You are UCCH.", tokens: 4 },
      {
        type: "agent.message",
        threadId: ROOT,
        turnId: TURN,
        content: [
          { type: "thinking", thinking: "Check the logs." },
          { type: "text", text: "Looking." },
          { type: "tool_use", id: "tu1", name: "Bash", input: {} },
        ],
      },
      { type: "agent.tool_use", threadId: ROOT, turnId: TURN, toolUseId: "tu1", name: "Bash", input: { command: "cat log" } },
      { type: "agent.tool_result", threadId: ROOT, turnId: TURN, toolUseId: "tu1", content: "no such file", isError: true, durationMs: 12 },
      {
        type: "agent.subagent_started",
        threadId: ROOT,
        turnId: TURN,
        subagentId: "sa1",
        parentToolUseId: "tu2",
        agent: "scout",
        description: "Find the auth code",
        model: "m",
        provider: "omp",
        childThreadId: CHILD,
      },
      { type: "thread.cancel_requested", threadId: ROOT, turnId: TURN } as DomainEvent,
      {
        type: "agent.turn_completed",
        threadId: ROOT,
        turnId: TURN,
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40 },
        costUsd: 0.5,
      },
    ]),
  };
  const child: ExportSession = {
    thread: thread({ id: CHILD, hash: "kid1", title: "Scout", parentThreadId: ROOT, provider: "omp" }),
    turns: [],
    events: log(CHILD, [{ type: "user.message", threadId: CHILD, text: "Find the auth code" }]),
  };
  const markdown = renderSessionExport({
    project: { name: "Demo", hash: "proj1" },
    sessions: [root, child],
    exportedAt: new Date("2026-11-29T11:00:00Z"),
  });

  it("has the conversation, thinking, tool calls with their results, and injected context", () => {
    expect(markdown).toContain("Why does login fail?");
    expect(markdown).toContain("#### Thinking");
    expect(markdown).toContain("Check the logs.");
    expect(markdown).toContain("#### Tool call: `Bash`");
    expect(markdown).toContain('"command": "cat log"');
    expect(markdown).toContain("#### Tool result: `Bash` **error** in 12 ms");
    expect(markdown).toContain("no such file");
    expect(markdown).toContain("#### Context injected: `system_prompt` (4 tokens)");
    // The call is drawn once, from `agent.tool_use`, not again from the message.
    expect(markdown.match(/#### Tool call/g)).toHaveLength(1);
  });

  it("has each turn's usage and context reading", () => {
    expect(markdown).toContain("| 1 | 2026-11-29T10:00:01.000Z | claude-opus-5-5 | 10 | 20 | 30 | 40 | $0.5000 | 50,000 / 200,000 (25%) | 1 (1) | 12 of 9,000 |");
    expect(markdown).toContain("- Tool output: 12 bytes given to the model · 9,000 produced · 8,988 kept out · 1 stored (8,988 bytes)");
    expect(markdown).toContain("- Context after the turn:");
    expect(markdown).toContain("cli-session-1");
  });

  it("keeps events it has no rendering for, as JSON", () => {
    expect(markdown).toContain("- `thread.cancel_requested`");
  });

  it("follows with the subagent's own session, labelled by what started it", () => {
    expect(markdown).toContain("1. Subagent `sa1` (scout) — Find the auth code — Scout (`kid1`)");
    expect(markdown).toContain("# Subagent `sa1` (scout) — Find the auth code: Scout");
    expect(markdown).toContain(`- Parent session: \`${ROOT}\` (Fix the login page!)`);
    expect(markdown.indexOf("# Main session")).toBeLessThan(markdown.indexOf("# Subagent `sa1`"));
  });
});
