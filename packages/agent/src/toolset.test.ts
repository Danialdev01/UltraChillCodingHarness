import type { DomainEvent } from "@ucch/protocol";
import { describe, expect, it } from "vitest";
import type { CompletionRequest, CompletionResult } from "./completion.js";
import { HostExecutor } from "./executors/host.js";
import { runTurn, type TurnInput } from "./loop.js";
import { hostToolsFor, namedToolset, schemasFor, toolsFor, unusedGroups, type RegistryOptions } from "./registry.js";
import { turnTool } from "./run-tool.js";

describe("named toolsets", () => {
  it("offers exactly the named tools, in the registry's order, and caches the arrays", () => {
    const set = namedToolset(["read_file", "bash", "not_a_tool"]);
    expect(set.tools.map((t) => t.name).sort()).toEqual(["bash", "read_file"]);
    expect(set.schemas).toHaveLength(2);
    expect(namedToolset(["read_file", "bash", "not_a_tool"]).schemas).toBe(set.schemas);
  });

  it("looks tools up in the toolset instead of the preset", () => {
    const input = { preset: "standard" as const, registry: {}, toolset: ["bash"] };
    expect(turnTool(input, "bash")?.name).toBe("bash");
    expect(turnTool(input, "write_file")).toBeUndefined();
    expect(turnTool({ preset: "standard", registry: {} }, "write_file")?.name).toBe("write_file");
  });
});

const THREAD = "44444444-4444-4444-4444-444444444444";
const TURN = "55555555-5555-5555-5555-555555555555";

const used = (name: string): DomainEvent => ({ type: "agent.tool_use", threadId: THREAD, turnId: TURN, toolUseId: "old", name, input: {} });

const bound: RegistryOptions = {
  coordination: async (name) => ({ content: `${name} ran` }),
  subagents: true,
  database: async (name) => (name === "db_schema" ? { content: "users" } : { content: `${name} ran` }),
};

const SCHEMA_CALL = ["db_schema", '{"connection":"db:1","database":null,"table":null}'] as const;
const QUERY_CALL = ["db_query", '{"response_format":null,"connection":"db:1","database":null,"limit":null,"sql":"SELECT 1"}'] as const;

/** Runs a turn making one batch of calls per step, then answering. Returns the tools offered on each request. */
async function turn(steps: (readonly [name: string, args: string])[][], over: Partial<TurnInput> = {}) {
  const requests: CompletionRequest[] = [];
  const appended: DomainEvent[] = [];
  await runTurn({
    projectId: "33333333-3333-3333-3333-333333333333",
    threadId: THREAD,
    turnId: TURN,
    apiKey: "key",
    model: "test/model",
    history: [],
    stack: "node",
    preset: "standard",
    registry: bound,
    maxIterations: 10,
    executor: new HostExecutor(process.cwd()),
    signal: new AbortController().signal,
    append: async (events) => void appended.push(...events),
    publish: () => {},
    complete: async (request): Promise<CompletionResult> => {
      const calls = steps[requests.length] ?? [];
      requests.push(request);
      return {
        text: calls.length ? "" : "done",
        reasoning: "",
        toolCalls: calls.map(([name, args], i) => ({ id: `c${requests.length}_${i}`, type: "function", function: { name, arguments: args } })),
        annotations: [],
        finishReason: calls.length ? "tool_calls" : "stop",
        usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        costUsd: 0,
      };
    },
    ...over,
  });
  return {
    offered: (request: number, prefix: string) =>
      requests[request]!.tools!.map((tool) => tool.function.name).filter((name) => name.startsWith(prefix)),
    tools: requests.map((request) => request.tools),
    results: appended.filter((event) => event.type === "agent.tool_result"),
  };
}

describe("deferred tool groups", () => {
  it("offers each group's entry tools alone, and everything when nothing is deferred", () => {
    const deferred = unusedGroups([]);
    const names = (preset: Parameters<typeof toolsFor>[0], options: RegistryOptions) =>
      toolsFor(preset, options).map((tool) => tool.name).filter((name) => /^(db|doc|ucch)_|^show_widget$/.test(name));
    expect(names("documentation", { ...bound, deferred })).toEqual([
      "doc_skill",
      "doc_read",
      // A group of one is its own entry.
      "show_widget",
      "ucch_agent",
      "ucch_sessions",
      "db_schema",
    ]);
    expect(names("readonly", { ...bound, deferred })).toEqual(["show_widget", "ucch_sessions", "db_schema"]);
    expect(names("documentation", bound)).toHaveLength(19);
    // OMP has no loop of ours to open a group.
    expect(hostToolsFor("standard", bound).map((tool) => tool.name)).toContain("db_query");
  });

  it("names in an entry tool what it unlocks in that preset, in a cached block", () => {
    const options = { ...bound, deferred: unusedGroups([]) };
    const description = (preset: "standard" | "readonly", name: string, from: RegistryOptions = options) =>
      schemasFor(preset, from).find((schema) => schema.function.name === name)!.function.description;
    expect(description("standard", "db_schema")).toContain("you also get: db_connections, db_query.");
    expect(description("standard", "ucch_sessions")).toContain("ucch_message");
    expect(description("readonly", "ucch_sessions")).not.toContain("ucch_message");
    expect(description("standard", "db_schema", bound)).not.toContain("you also get");
    expect(schemasFor("standard", options)).toBe(schemasFor("standard", { ...options }));
  });

  it("opens a group once its entry succeeds, and only that group", async () => {
    const run = await turn([[SCHEMA_CALL], [QUERY_CALL]]);
    expect(run.offered(0, "db_")).toEqual(["db_schema"]);
    expect(run.offered(1, "db_")).toEqual(["db_connections", "db_schema", "db_query"]);
    expect(run.offered(1, "ucch_")).toEqual(["ucch_agent", "ucch_sessions"]);
    // The same array once open: the cached prefix holds.
    expect(run.tools[2]).toBe(run.tools[1]);
    expect(run.results.map((result) => result.content)).toEqual([
      "users\n\nThe other database tools are now available.",
      "db_query ran",
    ]);
  });

  it("stays at the entry when it fails", async () => {
    const run = await turn([[SCHEMA_CALL]], {
      registry: { ...bound, database: async () => ({ content: "no such connection", isError: true }) },
    });
    expect(run.offered(1, "db_")).toEqual(["db_schema"]);
    expect(run.tools[1]).toBe(run.tools[0]);
  });

  it("runs a held-back tool the model calls by name, and opens its group", async () => {
    const run = await turn([[QUERY_CALL]]);
    expect(run.results[0]).toMatchObject({ content: "db_query ran", isError: false });
    expect(run.offered(1, "db_")).toHaveLength(3);
  });

  it("never opens past the preset", async () => {
    const message = ["ucch_message", `{"sessionId":"${THREAD}","text":"hi","replyTo":null}`] as const;
    const run = await turn([[message]], { preset: "readonly" });
    expect(run.results[0]).toMatchObject({ isError: true });
    expect(run.offered(1, "ucch_")).toEqual(["ucch_sessions", "ucch_session_read", "ucch_inbox", "ucch_agent_status"]);
  });

  it("starts open where the thread has used the group, on any harness", async () => {
    expect(unusedGroups([used("mcp__omp__db_query")])).toEqual(["documents", "coordination", "runs"]);
    const run = await turn([], { history: [used("db_schema")] });
    expect(run.offered(0, "db_")).toHaveLength(3);
    expect(run.offered(0, "ucch_")).toEqual(["ucch_agent", "ucch_sessions"]);
  });

  it("starts coordination open for a message from another session", async () => {
    const message: DomainEvent = { type: "user.message", threadId: THREAD, text: "Reply please", agentMessageIds: [TURN] };
    const run = await turn([], { history: [message] });
    expect(run.offered(0, "ucch_")).toContain("ucch_message");
  });

  it("leaves a named toolset alone", async () => {
    const run = await turn([[SCHEMA_CALL]], { toolset: ["db_schema", "bash"] });
    expect(run.tools[1]).toBe(run.tools[0]);
    expect(run.results[0]!.content).toBe("users");
  });
});
