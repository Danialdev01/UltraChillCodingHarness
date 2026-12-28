import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { outputExcerpt, ProviderRequestError, WIDGET_TURN_NUDGE, type DomainEvent } from "@ucch/protocol";
import type { Complete, CompletionRequest, CompletionResult, ToolCall } from "./completion.js";
import { HostExecutor } from "./executors/host.js";
import { runTool, runTurn, type TurnInput } from "./loop.js";
import type { OutputStore } from "./tool.js";
import { clamp } from "./tools/format.js";

const PROJECT = "33333333-3333-3333-3333-333333333333";
const THREAD = "44444444-4444-4444-4444-444444444444";
const TURN = "55555555-5555-5555-5555-555555555555";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-loop-"));
  await writeFile(join(root, "index.ts"), "export const port = 3000;\n", "utf8");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const reply = (over: Partial<CompletionResult> = {}): CompletionResult => ({
  text: "",
  reasoning: "",
  toolCalls: [],
  annotations: [],
  finishReason: "stop",
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadInputTokens: 2,
    cacheCreationInputTokens: 1,
  },
  costUsd: 0.001,
  ...over,
});

const call = (id: string, name: string, args: string): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: args },
});

/** A `Complete` that plays a fixed script and records what it was asked. */
function scripted(...replies: CompletionResult[]) {
  const requests: CompletionRequest[] = [];
  let turn = 0;

  const complete: Complete = async (request) => {
    requests.push(structuredClone({ ...request, signal: undefined }) as CompletionRequest);
    const next = replies[turn++];
    if (!next) throw new Error(`the script ran out after ${turn - 1} calls`);
    return next;
  };

  return { complete, requests };
}

function harness(over: Partial<TurnInput> = {}) {
  const appended: DomainEvent[] = [];
  const published: DomainEvent[] = [];
  const batches: DomainEvent[][] = [];

  const input: TurnInput = {
    projectId: PROJECT,
    threadId: THREAD,
    turnId: TURN,
    apiKey: "key",
    model: "test/model",
    history: [],
    stack: "nextjs",
    preset: "standard",
    registry: {},
    maxIterations: 25,
    executor: new HostExecutor(root),
    complete: async () => reply(),
    signal: new AbortController().signal,
    append: async (events) => {
      batches.push([...events]);
      appended.push(...events);
    },
    publish: (event) => {
      published.push(event);
    },
    ...over,
  };

  return { input, appended, published, batches };
}

const types = (events: readonly DomainEvent[]) => events.map((event) => event.type);

describe("a two-iteration tool conversation", () => {
  it("drives through to turn_completed, with the whole sequence recorded", async () => {
    const script = scripted(
      reply({
        text: "Let me look at the file.",
        toolCalls: [call("call_0", "read_file", '{"path":"index.ts","offset":null,"limit":null}')],
        finishReason: "tool_calls",
      }),
      reply({ text: "The port is 3000.", finishReason: "stop" }),
    );
    const { input, appended } = harness({ complete: script.complete });

    const outcome = await runTurn(input);

    expect(types(appended)).toEqual([
      // Recorded before it is used, so the log says what the model was shown.
      "context.injected",
      "context.injected",
      "context.injected",
      "context.injected",
      "context.injected",
      "context.injected",
      // Durable before any tool runs: any prefix of this log rebuilds.
      "agent.message",
      "agent.tool_use",
      "agent.tool_result",
      "agent.message",
      "agent.turn_completed",
    ]);

    const toolResult = appended.find((e) => e.type === "agent.tool_result");
    expect(toolResult).toMatchObject({ toolUseId: "call_0", isError: false });
    expect(toolResult).toHaveProperty("content", expect.stringContaining("export const port"));

    // The second call carries the whole conversation so far, in order.
    expect(script.requests[1]!.messages.map((m) => m.role)).toEqual([
      "system",
      "assistant",
      "tool",
    ]);
    expect(script.requests[1]!.messages[1]).toMatchObject({
      role: "assistant",
      content: "Let me look at the file.",
      tool_calls: [{ id: "call_0", function: { name: "read_file" } }],
    });

    expect(outcome).toMatchObject({ stopReason: "stop", iterations: 2 });
    // Usage accumulates across both calls rather than reporting the last.
    expect(outcome.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      cacheReadInputTokens: 4,
      cacheCreationInputTokens: 2,
    });
    expect(outcome.costUsd).toBeCloseTo(0.002);
  });

  it("stores the raw arguments alongside the parsed input", async () => {
    const raw = '{ "path": "index.ts",  "offset": null, "limit": null }';
    const script = scripted(
      reply({ toolCalls: [call("call_0", "read_file", raw)] }),
      reply({ text: "done" }),
    );
    const { input, appended } = harness({ complete: script.complete });
    await runTurn(input);

    const message = appended.find((e) => e.type === "agent.message");
    expect(message).toMatchObject({
      content: [
        {
          type: "tool_use",
          id: "call_0",
          name: "read_file",
          input: { path: "index.ts", offset: null, limit: null },
          arguments: raw,
        },
      ],
    });
  });

  it("publishes deltas without storing them", async () => {
    const complete: Complete = async (_request, onDelta) => {
      onDelta({ text: "hel" });
      onDelta({ text: "lo" });
      onDelta({ reasoning: "thinking" });
      return reply({ text: "hello" });
    };
    const { input, appended, published } = harness({ complete });
    await runTurn(input);

    expect(types(published)).toEqual([
      "agent.text_delta",
      "agent.text_delta",
      "agent.thinking_delta",
      // The call's context reading (plan2 §1.2), published, never stored.
      "context.usage",
    ]);
    expect(types(appended)).not.toContain("agent.text_delta");
  });
});

describe("parallel calls", () => {
  it("appends every tool_use in one batch, and results in call order", async () => {
    // The slow one is asked for first. current_time will finish long before
    // it, and the conversation must still show them the other way round.
    const script = scripted(
      reply({
        toolCalls: [
          call("call_0", "bash", '{"command":"sleep 0.4; echo slow","timeout_ms":null}'),
          call("call_1", "current_time", '{"timezone":"UTC"}'),
        ],
      }),
      reply({ text: "both done" }),
    );
    const { input, batches, appended } = harness({ complete: script.complete });

    await runTurn(input);

    // One append, so their order in the log is the model's order rather than
    // a race between writers.
    const useBatch = batches.find((batch) => batch[0]?.type === "agent.tool_use");
    expect(useBatch).toHaveLength(2);
    expect(useBatch!.map((e) => (e.type === "agent.tool_use" ? e.toolUseId : ""))).toEqual([
      "call_0",
      "call_1",
    ]);

    const results = appended.filter((e) => e.type === "agent.tool_result");
    expect(results.map((e) => (e.type === "agent.tool_result" ? e.toolUseId : ""))).toEqual([
      "call_0",
      "call_1",
    ]);

    // And the messages the next model call sees, which is what actually
    // matters: splitting or reordering these trains the model out of
    // calling tools in parallel at all.
    const replies = script.requests[1]!.messages.filter((m) => m.role === "tool");
    expect(replies.map((m) => ("tool_call_id" in m ? m.tool_call_id : ""))).toEqual([
      "call_0",
      "call_1",
    ]);
    expect(replies[0]).toHaveProperty("content", expect.stringContaining("slow"));
  });
});

describe("a model request that fails for a moment", () => {
  const down = () => new ProviderRequestError("openrouter: 503 upstream", { status: 503 });

  it("is sent again, and says so", async () => {
    let calls = 0;
    const complete: Complete = async () => {
      if (++calls < 3) throw down();
      return reply({ text: "Back.", finishReason: "stop" });
    };
    const published: DomainEvent[] = [];
    const { input } = harness({ complete, requestRetryMs: [1, 1, 1], publish: (event) => void published.push(event) });
    expect((await runTurn(input)).text).toBe("Back.");
    expect(calls).toBe(3);
    expect(published.filter((event) => event.type === "agent.retry")).toMatchObject([{ attempt: 1, maxRetries: 3 }, { attempt: 2 }]);
  });

  it("is not sent again once the reply has begun, when refused for good, or when the provider asks for longer", async () => {
    for (const [error, streamed] of [
      [down(), true],
      [new ProviderRequestError("openrouter: 401 no", { status: 401 }), false],
      [new ProviderRequestError("openrouter: 429 slow down", { status: 429, retryAfterMs: 120_000 }), false],
    ] as const) {
      let calls = 0;
      const complete: Complete = async (_request, onDelta) => {
        calls++;
        if (streamed) onDelta({ text: "Half" });
        throw error;
      };
      await expect(runTurn(harness({ complete, requestRetryMs: [1, 1, 1] }).input)).rejects.toBe(error);
      expect(calls).toBe(1);
    }
  });

  it("gives up after its tries, and at once on a stop", async () => {
    let calls = 0;
    const failing: Complete = async () => {
      calls++;
      throw down();
    };
    await expect(runTurn(harness({ complete: failing, requestRetryMs: [1, 1] }).input)).rejects.toThrow("503");
    expect(calls).toBe(3);
    const controller = new AbortController();
    calls = 0;
    const run = runTurn(harness({ complete: failing, requestRetryMs: [20_000], signal: controller.signal }).input);
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    expect((await run).stopReason).toBe("cancelled");
    expect(calls).toBe(1);
  });
});

describe("stopping", () => {
  it("reports max_iterations rather than looping for ever", async () => {
    const forever: Complete = async () =>
      reply({ toolCalls: [call("call_0", "current_time", '{"timezone":null}')] });

    const { input, appended } = harness({ complete: forever, maxIterations: 3 });
    const outcome = await runTurn(input);

    expect(outcome).toMatchObject({ stopReason: "max_iterations", iterations: 3 });
    expect(appended.filter((e) => e.type === "agent.message")).toHaveLength(3);
    // A cap is not a failure: the thread projects back to idle.
    expect(types(appended).at(-1)).toBe("agent.turn_completed");
  });

  it("stops between tool calls when the turn is cancelled, and still records every result", async () => {
    const controller = new AbortController();
    const script = scripted(
      reply({
        toolCalls: [
          call("call_0", "current_time", '{"timezone":null}'),
          call("call_1", "current_time", '{"timezone":"UTC"}'),
        ],
      }),
      reply({ text: "never reached" }),
    );

    const { input, appended } = harness({
      complete: async (request, onDelta) => {
        const result = await script.complete(request, onDelta);
        // Cancelled while the model was answering, which is the realistic
        // moment: the user pressed stop mid-stream.
        controller.abort();
        return result;
      },
      signal: controller.signal,
    });

    const outcome = await runTurn(input);

    expect(outcome.stopReason).toBe("cancelled");
    // Both calls were dispatched, so both have a result -- an assistant
    // message with an unanswered tool_call cannot be replayed.
    const results = appended.filter((e) => e.type === "agent.tool_result");
    expect(results).toHaveLength(2);
    expect(types(appended).at(-1)).toBe("agent.turn_completed");
    // The second model call never happened.
    expect(script.requests).toHaveLength(1);
  });

  it("does not start at all when the signal is already aborted", async () => {
    const { input, appended } = harness({ signal: AbortSignal.abort() });
    const outcome = await runTurn(input);

    expect(outcome).toMatchObject({ stopReason: "cancelled", iterations: 0 });
    expect(types(appended).filter((t) => t.startsWith("agent."))).toEqual(["agent.turn_completed"]);
  });

  it("lets an unexpected failure out, for the reactor to record", async () => {
    const { input } = harness({
      complete: async () => {
        throw new Error("no credit remaining");
      },
    });
    await expect(runTurn(input)).rejects.toThrow(/no credit remaining/);
  });
});

describe("the prompt", () => {
  it("is assembled stable first, and carries no timestamp", async () => {
    const script = scripted(reply({ text: "hi" }));
    const { input, appended } = harness({ complete: script.complete });
    await runTurn(input);

    const injected = appended.filter((e) => e.type === "context.injected");
    expect(injected.map((e) => (e.type === "context.injected" ? e.source : ""))).toEqual([
      "system_prompt",
      "system_prompt",
      "system_prompt",
      "project_context",
      "file_tree",
      "system_prompt",
    ]);

    const system = script.requests[0]!.messages[0]!;
    expect(system.role).toBe("system");
    // The system prompt is spans now, not one string: the file tree moves on
    // its own and must not drag the rules and `AGENTS.md` with it.
    const text =
      system.role === "system" && Array.isArray(system.content)
        ? system.content.map((part) => part.text).join("\n\n")
        : String(system.content);
    expect(text).toContain("nextjs");
    expect(text).toContain("index.ts");
    // A timestamp here would cost the whole prefix on every single turn,
    // and nothing about the reply would look wrong.
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    // The old prompt told the model it could not run commands or edit files.
    expect(text).not.toMatch(/cannot run commands/i);
  });

  it("offers the frozen schema array, byte for byte, on every call", async () => {
    const script = scripted(
      reply({ toolCalls: [call("call_0", "current_time", "{}")] }),
      reply({ text: "done" }),
    );
    const { input } = harness({ complete: script.complete });
    await runTurn(input);

    expect(JSON.stringify(script.requests[0]!.tools)).toBe(
      JSON.stringify(script.requests[1]!.tools),
    );
    expect(script.requests[0]!.tools).toHaveLength(14);
  });

  it("withholds the shell when the deployment has not allowed it", async () => {
    const script = scripted(reply({ text: "hi" }));
    const { input } = harness({
      complete: script.complete,
      registry: { allowHostShell: false },
    });
    await runTurn(input);

    const names = script.requests[0]!.tools!.map((t) => t.function.name);
    expect(names).not.toContain("bash");
    expect(names).toHaveLength(13);
  });

  it("withholds widgets, the prompt section and show_widget together, when the workspace turned them off", async () => {
    const on = scripted(reply({ text: "hi" }));
    await runTurn(harness({ complete: on.complete }).input);
    expect(on.requests[0]!.tools!.map((t) => t.function.name)).toContain("show_widget");
    expect(JSON.stringify(on.requests[0]!.messages[0])).toContain("show_widget");

    const off = scripted(reply({ text: "hi" }));
    const { input, appended } = harness({ complete: off.complete, registry: { widgets: false } });
    await runTurn(input);
    expect(off.requests[0]!.tools!.map((t) => t.function.name)).not.toContain("show_widget");
    expect(JSON.stringify(off.requests[0]!.messages[0])).not.toContain("show_widget");
    expect(appended.filter((e) => e.type === "context.injected")).toHaveLength(5);
  });

  it("tells a message asking for a visual, on that message, to answer with a widget", async () => {
    const ask = (text: string): DomainEvent[] => [{ type: "user.message", threadId: THREAD, text }];
    const lastText = (s: ReturnType<typeof scripted>) => JSON.stringify(s.requests[0]!.messages.at(-1));

    const asked = scripted(reply({ text: "here" }));
    const run = harness({ complete: asked.complete, history: ask("create a visualizer of my hosting costs") });
    await runTurn(run.input);
    expect(lastText(asked)).toContain("create a visualizer of my hosting costs");
    expect(lastText(asked)).toContain("This message asks for a visual");
    expect(run.appended).toContainEqual(expect.objectContaining({ type: "context.injected", content: WIDGET_TURN_NUDGE }));
    // Not in the system prompt, which stays the same for the cache.
    expect(JSON.stringify(asked.requests[0]!.messages[0])).not.toContain("This message asks for a visual");

    const plain = scripted(reply({ text: "done" }));
    await runTurn(harness({ complete: plain.complete, history: ask("fix the failing test") }).input);
    expect(lastText(plain)).not.toContain("This message asks for a visual");

    const off = scripted(reply({ text: "done" }));
    await runTurn(harness({ complete: off.complete, history: ask("create a visualizer"), registry: { widgets: false } }).input);
    expect(lastText(off)).not.toContain("This message asks for a visual");
  });

  it("does not mention research on an ordinary turn", async () => {
    const script = scripted(reply({ text: "hi" }));
    const { input, appended } = harness({ complete: script.complete });
    await runTurn(input);

    const injected = appended.filter((e) => e.type === "context.injected");
    expect(injected).toHaveLength(6);
    expect(JSON.stringify(script.requests[0]!.messages[0])).not.toContain("research_search");
  });
});

describe("a research turn", () => {
  it("adds the pipeline's rules after the harness's own, and offers its tools", async () => {
    const script = scripted(reply({ text: "found" }));
    const { input, appended } = harness({
      complete: script.complete,
      preset: "research",
      mode: "research",
      research: { searchModel: "perplexity/sonar" },
    });
    await runTurn(input);

    const injected = appended.filter((e) => e.type === "context.injected");
    expect(injected.map((e) => (e.type === "context.injected" ? e.source : ""))).toEqual([
      "system_prompt",
      "system_prompt",
      "system_prompt",
      "system_prompt",
      "project_context",
      "file_tree",
      "system_prompt",
    ]);
    const rules = injected[1]!;
    expect(rules.type === "context.injected" ? rules.content : "").toMatch(
      /research_search first[\s\S]*research_read next[\s\S]*research_browse only/,
    );

    const names = script.requests[0]!.tools!.map((t) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(["research_search", "research_read", "research_browse"]));
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("bash");
  });

  it("can be left open, returning its final text for the caller to hand on", async () => {
    const script = scripted(
      reply({ toolCalls: [call("call_0", "current_time", "{}")] }),
      reply({ text: "## Brief\n\nNext 15 is out." }),
    );
    const { input, appended } = harness({
      complete: script.complete,
      preset: "research",
      mode: "research",
      research: { searchModel: "perplexity/sonar" },
      conclude: false,
    });
    const outcome = await runTurn(input);

    expect(outcome.text).toBe("## Brief\n\nNext 15 is out.");
    expect(outcome.usage.inputTokens).toBe(20);
    // Everything but the closing event: the caller's turn is still going.
    expect(types(appended)).not.toContain("agent.turn_completed");
    expect(types(appended)).toContain("agent.tool_result");
  });

  it("concludes by default, and reports the final text either way", async () => {
    const script = scripted(reply({ text: "done" }));
    const { input, appended } = harness({ complete: script.complete });
    const outcome = await runTurn(input);
    expect(outcome.text).toBe("done");
    expect(types(appended)).toContain("agent.turn_completed");
  });

  it("runs the search through the configured model on the turn's key", async () => {
    const script = scripted(
      reply({ toolCalls: [call("call_0", "research_search", '{"query":"next 15","max_results":null}')] }),
      reply({ text: "done" }),
    );
    // The search is a sub-call through the same `complete`: the third
    // request in the script is the one the tool makes.
    const searches: CompletionRequest[] = [];
    const complete: Complete = async (request, onDelta) => {
      if (request.model === "perplexity/sonar") {
        searches.push(request);
        return reply({
          text: "Sonar says.",
          annotations: [{ type: "url_citation", url_citation: { url: "https://nextjs.org/blog" } }],
        });
      }
      return script.complete(request, onDelta);
    };
    const { input, appended } = harness({
      complete,
      preset: "research",
      mode: "research",
      research: { searchModel: "perplexity/sonar" },
      apiKey: "the-turn-key",
    });
    await runTurn(input);

    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ apiKey: "the-turn-key", model: "perplexity/sonar" });
    const result = appended.find((e) => e.type === "agent.tool_result");
    expect(result?.type === "agent.tool_result" ? result.content : "").toContain("Sonar says.");
    expect(result?.type === "agent.tool_result" ? result.content : "").toContain("https://nextjs.org/blog");
  });
});

describe("repairing a model's arguments", () => {
  // The failure this exists for: a cheaper model quotes its numbers, omits
  // the nullable property it has no use for, and then repeats the identical
  // call until the iteration cap ends the turn with nothing done.
  it("accepts a number sent as a string", async () => {
    const { input } = harness();
    const result = await runTool(
      call("c", "read_file", '{"path":"index.ts","offset":"1","limit":"1"}'),
      input,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/port = 3000/);
  });

  it("treats an omitted nullable property as null", async () => {
    const { input } = harness();
    const result = await runTool(call("c", "read_file", '{"path":"index.ts"}'), input);

    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/port = 3000/);
  });

  it("accepts a boolean sent as a string", async () => {
    const { input } = harness();
    await runTool(call("w", "write_file", '{"path":"dup.txt","content":"x x"}'), input);

    // Two occurrences, so this only succeeds if "true" became true: the
    // edit is refused as ambiguous otherwise.
    const result = await runTool(
      call(
        "c",
        "edit_file",
        '{"path":"dup.txt","old_string":"x","new_string":"y","replace_all":"true"}',
      ),
      input,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/2/);
  });

  it("accepts the whole argument object sent as a JSON string", async () => {
    const { input } = harness();
    const result = await runTool(
      call("c", "read_file", JSON.stringify('{"path":"index.ts","offset":null,"limit":null}')),
      input,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/port = 3000/);
  });

  it("runs the shell call that used to be refused outright", async () => {
    // Verbatim the shape a smaller model sends: the timeout quoted. It is
    // the call that stalled a real turn, so it is the call that is tested.
    const { input } = harness();
    await runTool(call("w", "write_file", '{"path":"index.html","content":"<h1>x</h1>"}'), input);

    const result = await runTool(
      call("c", "bash", '{"command":"rm index.html && echo gone","timeout_ms":"5000"}'),
      input,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/gone/);
  });

  it("does not invent an argument that was never sent", async () => {
    const { input } = harness();
    // `path` has no default and is not nullable, so there is nothing to
    // repair it to -- this must stay an error rather than become read("").
    const result = await runTool(call("c", "read_file", "{}"), input);

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/do not match its schema/);
  });

  it("tells a model that keeps sending the same broken call", async () => {
    const broken = '{"path":{"file":"a.ts"},"offset":null,"limit":null}';
    const script = scripted(
      reply({ toolCalls: [call("c0", "read_file", broken)], finishReason: "tool_calls" }),
      reply({ toolCalls: [call("c1", "read_file", broken)], finishReason: "tool_calls" }),
      reply({ text: "I will try something else.", finishReason: "stop" }),
    );
    const { input, appended } = harness({ complete: script.complete });
    await runTurn(input);

    const results = appended.filter((event) => event.type === "agent.tool_result");
    expect(results[0]).toMatchObject({ isError: true });
    expect((results[0] as { content: string }).content).not.toMatch(/attempt 2/);
    expect((results[1] as { content: string }).content).toMatch(/attempt 2 at read_file/);
  });
});

describe("runTool", () => {
  // Total by construction: every one of these is a result the model can act
  // on, and none of them is a dropped reply.
  const cases: [string, ToolCall, RegExp][] = [
    ["an unknown tool", call("c", "no_such_tool", "{}"), /no tool called/],
    ["malformed JSON arguments", call("c", "read_file", "{not json"), /not valid JSON/],
    [
      // A slip no coercion can undo: an object is not a path. The quoted
      // number and the omitted nullable that used to sit here are repaired
      // now rather than refused -- see "repairing a model's arguments".
      "a schema violation",
      call("c", "read_file", '{"path":{"file":"a.ts"},"offset":null,"limit":null}'),
      /do not match its schema/,
    ],
    [
      "a tool that throws",
      call("c", "read_file", '{"path":"nope.ts","offset":null,"limit":null}'),
      /failed/,
    ],
    [
      "a path outside the workspace",
      call("c", "read_file", '{"path":"../../etc/passwd","offset":null,"limit":null}'),
      /escapes the workspace/,
    ],
  ];

  it.each(cases)("turns %s into an error result", async (_label, toolCall, expected) => {
    const { input } = harness();
    const result = await runTool(toolCall, input);

    expect(result).toMatchObject({ toolUseId: "c", isError: true });
    expect(result.content).toMatch(expected);
    expect(result.content.length).toBeGreaterThan(0);
  });

  it("says what the call should have looked like, not just what was wrong", async () => {
    const { input } = harness();
    const result = await runTool(call("c", "read_file", '{"path":[1,2]}'), input);

    // The shape of the call, restated: a model that has just miscalled a
    // tool is the one least likely to re-derive it from the schema.
    expect(result.content).toMatch(/path \(string\)/);
    expect(result.content).toMatch(/offset \(integer or null\)/);
    expect(result.content).toMatch(/unquoted/);
  });

  it("refuses to dispatch once the turn is cancelled", async () => {
    const { input } = harness({ signal: AbortSignal.abort() });
    const result = await runTool(call("c", "current_time", '{"timezone":null}'), input);

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toMatch(/cancelled/);
  });

  it("reports a tool that outruns its own timeout", async () => {
    const { input } = harness();
    const result = await runTool(
      // The tool's cap is respected by bash itself; this checks the loop's
      // backstop by giving it a command that outlives its budget.
      call("c", "bash", '{"command":"sleep 5","timeout_ms":1000}'),
      input,
    );

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toMatch(/timed out/);
  });

  it("succeeds, and times what it did", async () => {
    const { input } = harness();
    const result = await runTool(call("c", "current_time", '{"timezone":"UTC"}'), input);

    expect(result.isError).toBe(false);
    expect(result.content).toContain("ISO 8601");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("never returns an empty result, whatever the tool did", async () => {
    const { input } = harness();
    for (const [, toolCall] of cases) {
      const result = await runTool(toolCall, input);
      expect(result.content.trim()).not.toBe("");
    }
  });
});

describe("safe and exclusive dispatch", () => {
  /**
   * Runs one iteration of tool calls and reports the interleaving.
   *
   * Each tool is timed rather than instrumented, because the property under
   * test is about overlap and the only honest way to see overlap is to watch
   * two things be in flight at once.
   */
  const trace = async (...calls: ToolCall[]) => {
    const order: string[] = [];
    const script = scripted(
      reply({ toolCalls: calls, finishReason: "tool_calls" }),
      reply({ text: "done", finishReason: "stop" }),
    );
    const { input, appended } = harness({ complete: script.complete });

    await runTurn(input);
    for (const event of appended) {
      if (event.type === "agent.tool_result") order.push(event.toolUseId);
    }
    return { order, requests: script.requests };
  };

  it("returns results in the assistant's order, whatever finishes first", async () => {
    // Splitting or reordering tool results trains the model out of asking
    // for parallel calls at all (`documentation/solutions.md` §7), so this is load-bearing.
    const { order } = await trace(
      call("call_0", "read_file", '{"path":"index.ts","offset":null,"limit":null}'),
      call("call_1", "current_time", '{"timezone":null}'),
      call("call_2", "glob", '{"pattern":"*.ts","path":null}'),
    );
    expect(order).toEqual(["call_0", "call_1", "call_2"]);
  });

  it("lands the second of two writes to one path", async () => {
    // Weaker than it looks on its own -- two writes started in order usually
    // finish in order even unscheduled. It is here as a regression guard on
    // the result ordering; the test below is the one that catches the race.
    const { order, requests } = await trace(
      call("call_0", "write_file", '{"path":"race.txt","content":"first"}'),
      call("call_1", "write_file", '{"path":"race.txt","content":"second"}'),
    );
    expect(order).toEqual(["call_0", "call_1"]);

    const results = requests[1]!.messages.filter((message) => message.role === "tool");
    expect(results).toHaveLength(2);
    const written = await readFile(join(root, "race.txt"), "utf8");
    expect(written).toBe("second");
  });

  it("keeps a read behind the write the model asked for first", async () => {
    const { order, requests } = await trace(
      call("call_0", "write_file", '{"path":"ordered.txt","content":"written"}'),
      call("call_1", "read_file", '{"path":"ordered.txt","offset":null,"limit":null}'),
    );
    expect(order).toEqual(["call_0", "call_1"]);
    const results = requests[1]!.messages.filter((message) => message.role === "tool");
    expect(String(results[1]!.content)).toContain("written");
  });

  it("still runs an unknown tool through the same ordering", async () => {
    const { order } = await trace(
      call("call_0", "not_a_tool", "{}"),
      call("call_1", "current_time", '{"timezone":null}'),
    );
    expect(order).toEqual(["call_0", "call_1"]);
  });
});

describe("the segmented system prompt", () => {
  it("carries the volatile file tree in its own unmarked span", async () => {
    const script = scripted(reply({ text: "hi", finishReason: "stop" }));
    const { input } = harness({ complete: script.complete });
    await runTurn(input);

    const system = script.requests[0]!.messages[0]!;
    expect(system.role).toBe("system");
    const spans = system.content as { text: string; cacheable?: boolean }[];
    expect(Array.isArray(spans)).toBe(true);

    // The rules are first and marked; the tree and runtime info follow unmarked.
    expect(spans[0]!.cacheable).toBe(true);
    expect(spans[0]!.text).toContain("coding agent inside UCCH");
    expect(spans.at(-2)!.text).toContain("Files in this project:");
    expect(spans.at(-2)!.cacheable).toBeUndefined();
    expect(spans.at(-1)!.text).toContain("<runtime_info>");
    expect(spans.at(-1)!.cacheable).toBeUndefined();
  });

  it("marks the project context as the second reusable prefix", async () => {
    const script = scripted(reply({ text: "hi", finishReason: "stop" }));
    const { input } = harness({ complete: script.complete, stack: "nextjs" });
    await runTurn(input);

    const spans = script.requests[0]!.messages[0]!.content as {
      text: string;
      cacheable?: boolean;
    }[];
    const marked = spans.filter((span) => span.cacheable);
    expect(marked).toHaveLength(2);
    expect(marked[1]!.text).toContain("nextjs");
  });
});

describe("the cache canary", () => {
  it("says so when a second iteration reads nothing back", async () => {
    // A prompt cache fails silently: every reply still looks right and the
    // turn just costs several times what it should.
    const heavy = { inputTokens: 50_000, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    const script = scripted(
      reply({ toolCalls: [call("call_0", "current_time", '{"timezone":null}')], finishReason: "tool_calls", usage: heavy }),
      reply({ text: "done", finishReason: "stop", usage: heavy }),
    );
    const diagnostics: string[] = [];
    const { input } = harness({
      complete: script.complete,
      onDiagnostic: (message) => diagnostics.push(message),
    });

    await runTurn(input);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("prompt cache missed on iteration 2");
  });

  it("stays quiet on a conversation too short for any provider to cache", async () => {
    const light = { inputTokens: 400, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    const script = scripted(
      reply({ toolCalls: [call("call_0", "current_time", '{"timezone":null}')], finishReason: "tool_calls", usage: light }),
      reply({ text: "done", finishReason: "stop", usage: light }),
    );
    const diagnostics: string[] = [];
    const { input } = harness({
      complete: script.complete,
      onDiagnostic: (message) => diagnostics.push(message),
    });

    await runTurn(input);
    expect(diagnostics).toEqual([]);
  });
});

describe("keeping a turn inside the context window", () => {
  /** A history heavy enough to trip the escalations, as durable events. */
  const heavyHistory = (turns: number, bytes: number): DomainEvent[] =>
    Array.from({ length: turns }, (_, i) => [
      { type: "user.message" as const, threadId: THREAD, text: `ask ${i}` },
      {
        type: "agent.message" as const,
        threadId: THREAD,
        turnId: TURN,
        content: [
          {
            type: "tool_use",
            id: `call_${i}`,
            name: "read_file",
            input: { path: "index.ts", offset: null, limit: null },
            arguments: '{"path":"index.ts","offset":null,"limit":null}',
          },
        ],
      },
      {
        type: "agent.tool_result" as const,
        threadId: THREAD,
        turnId: TURN,
        toolUseId: `call_${i}`,
        content: "x".repeat(bytes),
        isError: false,
        durationMs: 1,
      },
    ]).flat();

  it("does nothing at all when the catalogue publishes no window", async () => {
    // A guessed ceiling either compacts a thread that was fine or fails to
    // compact one that was not, so an unknown window disables the machinery.
    const script = scripted(reply({ text: "done", finishReason: "stop" }));
    const { input } = harness({
      complete: script.complete,
      history: heavyHistory(20, 40_000),
      contextLength: null,
    });

    await runTurn(input);
    expect(script.requests).toHaveLength(1);
    const results = script.requests[0]!.messages.filter((m) => m.role === "tool");
    expect(String(results[0]!.content)).toHaveLength(40_000);
  });

  it("prunes the oldest tool results before it spends a model call", async () => {
    // Room for the six protected results (~60k tokens) under the compaction
    // line once the older fourteen are pruned, but not for all twenty.
    const script = scripted(reply({ text: "done", finishReason: "stop" }));
    const { input, appended } = harness({
      complete: script.complete,
      history: heavyHistory(20, 40_000),
      contextLength: 160_000,
    });

    await runTurn(input);
    // One request: the turn's own. Compaction was not reached.
    expect(script.requests).toHaveLength(1);
    expect(appended.some((event) => event.type === "context.injected" && event.source === "compaction")).toBe(false);

    const results = script.requests[0]!.messages.filter((m) => m.role === "tool");
    expect(String(results[0]!.content)).toContain("call the tool again");
    // And the recent ones are whole.
    expect(String(results.at(-1)!.content)).toHaveLength(40_000);
  });

  it("compacts to a durable checkpoint, and bills what the summary cost", async () => {
    const summariser = reply({
      text: "Read index.ts twenty times; nothing changed.",
      finishReason: "stop",
      usage: { inputTokens: 900, outputTokens: 60, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      costUsd: 0.004,
    });
    const script = scripted(summariser, reply({ text: "done", finishReason: "stop" }));
    const { input, appended } = harness({
      complete: script.complete,
      history: heavyHistory(40, 40_000),
      contextLength: 60_000,
      searchModel: "cheap/model",
    });

    const outcome = await runTurn(input);

    // The summary went to the cheap model; the turn went to the turn's model.
    expect(script.requests[0]!.model).toBe("cheap/model");
    expect(script.requests[1]!.model).toBe("test/model");

    // Durable before it was used, so a restart replays the folded thread.
    const checkpoint = appended.find(
      (event) => event.type === "context.injected" && event.source === "compaction",
    );
    expect(checkpoint).toBeDefined();

    // Billed, not absorbed.
    expect(outcome.costUsd).toBeCloseTo(0.005, 5);
    expect(outcome.usage.outputTokens).toBe(65);

    // And the request that followed carries the summary, not the history.
    const folded = script.requests[1]!.messages;
    expect(String(folded[1]!.content)).toContain("Read index.ts twenty times");
  });

  it("says so plainly when neither escalation can make room", async () => {
    // One tool result larger than the whole window: nothing to fold, and a
    // provider length error nobody can act on if it went out as it is.
    const script = scripted(reply({ text: "done", finishReason: "stop" }));
    const { input } = harness({
      complete: script.complete,
      history: heavyHistory(1, 400_000),
      contextLength: 30_000,
    });

    await expect(runTurn(input)).rejects.toThrow(/no longer fits/);
  });
});

describe("approval", () => {
  it("asks before a write and not before a read", async () => {
    const { input } = harness();
    const asked: string[] = [];
    input.approve = async (request) => {
      asked.push(`${request.toolName}:${request.permission}`);
      return { behavior: "allow" };
    };

    await runTool(call("r", "read_file", '{"path":"index.ts"}'), input);
    const written = await runTool(
      call("w", "write_file", '{"path":"approved.txt","content":"ok"}'),
      input,
    );

    expect(asked).toEqual(["write_file:write"]);
    expect(written.isError).toBe(false);
  });

  it("turns a deny into the tool's error, with the person's reason", async () => {
    const { input } = harness();
    input.approve = async () => ({ behavior: "deny", message: "use a branch instead" });

    const result = await runTool(
      call("w", "write_file", '{"path":"denied.txt","content":"no"}'),
      input,
    );

    expect(result).toMatchObject({ isError: true, content: "use a branch instead" });
    await expect(readFile(join(root, "denied.txt"), "utf8")).rejects.toThrow();
  });
});

describe("pictures for a model that cannot see", () => {
  const UPLOAD = "0b7c2f7e-1d1a-4c55-9a43-6a2b1f0e9c11";
  const withScreenshot: DomainEvent[] = [
    { type: "user.message", threadId: THREAD, text: "why is this failing?", images: [{ uploadId: UPLOAD, name: "error.png", type: "image/png" }] },
  ];

  it("gives the model a vision model's description of the picture instead", async () => {
    const script = scripted(reply({ text: "done", finishReason: "stop" }));
    const asked: string[] = [];
    const { input } = harness({
      complete: script.complete,
      history: withScreenshot,
      supportsImages: false,
      describeImage: async (uploadId) => {
        asked.push(uploadId);
        return "A terminal showing: TypeError: cannot read properties of undefined (reading 'id')";
      },
    });
    await runTurn(input);
    expect(asked).toEqual([UPLOAD]);
    const user = String(script.requests[0]!.messages.find((m) => m.role === "user")!.content);
    expect(user).toContain("error.png (described by a vision model");
    expect(user).toContain("TypeError: cannot read properties of undefined");
  });

  it("says the model cannot see it, rather than that it is gone, when there is no description", async () => {
    const script = scripted(reply({ text: "done", finishReason: "stop" }));
    const { input } = harness({ complete: script.complete, history: withScreenshot, supportsImages: false, describeImage: async () => null });
    await runTurn(input);
    const user = String(script.requests[0]!.messages.find((m) => m.role === "user")!.content);
    expect(user).toContain("this model cannot see images");
    expect(user).not.toContain("no longer available");
  });
});

describe("the context reading (plan2 §1.2)", () => {
  it("publishes each call's own occupancy, never the turn's sum, with the first call's hit ratio", async () => {
    const first = reply({
      text: "",
      toolCalls: [call("c1", "current_time", "{}")],
      finishReason: "tool_calls",
      usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 900, cacheCreationInputTokens: 0 },
    });
    const second = reply({ usage: { inputTokens: 50, outputTokens: 20, cacheReadInputTokens: 1_000, cacheCreationInputTokens: 10 } });
    const { complete } = scripted(first, second);
    const { input, published, appended } = harness({ complete, contextLength: 200_000 });
    await runTurn(input);
    const readings = published.filter((event): event is Extract<DomainEvent, { type: "context.usage" }> => event.type === "context.usage");
    expect(readings.map((event) => event.usedTokens)).toEqual([1_010, 1_080]);
    expect(readings[0]).toMatchObject({ windowTokens: 200_000, status: "complete", harness: "native", model: "test/model", cachedTokens: 900, cacheHitRatio: 0.9 });
    expect(readings[1]!.cacheHitRatio).toBeUndefined();
    // Never stored: the server keeps the last one with the thread.
    expect(appended.some((event) => event.type === "context.usage")).toBe(false);
  });
});

describe("tool images", () => {
  const shot = (id: string) =>
    call(id, "browser_screenshot", '{"session":null,"tab":null,"full_page":null,"ref":null,"selector":null,"viewport":null,"name":null}');
  const browser = {
    calls: 0,
    async call() {
      this.calls++;
      return { text: `Saved .agent/browser/shots/${this.calls}.png.`, images: [{ mediaType: "image/png" as const, data: "AAAA", path: `.agent/browser/shots/${this.calls}.png` }] };
    },
  };

  it("shows a screenshot to a model that can see, and only the latest two at full size", async () => {
    browser.calls = 0;
    const script = scripted(
      reply({ toolCalls: [shot("c1")] }),
      reply({ toolCalls: [shot("c2")] }),
      reply({ toolCalls: [shot("c3")] }),
      reply({ text: "done" }),
    );
    const { input } = harness({ complete: script.complete, registry: { browser: true }, browser, supportsImages: true });
    await runTurn(input);

    const second = script.requests[1]!.messages;
    expect(second.map((m) => m.role)).toEqual(["system", "assistant", "tool", "user"]);
    expect(second[3]).toMatchObject({ content: expect.arrayContaining([{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]) });

    // After the third screenshot, the first is a caption and the newer two are pictures.
    const last = script.requests[3]!.messages.filter((m) => m.role === "user");
    expect(last).toHaveLength(3);
    expect(last[0]!.content).toBe("Images from the tool results above (no longer shown): .agent/browser/shots/1.png (from tool call c1)");
    expect(Array.isArray(last[1]!.content) && Array.isArray(last[2]!.content)).toBe(true);
  });

  it("tells a model that cannot see that the image was saved, and sends no picture", async () => {
    browser.calls = 0;
    const script = scripted(reply({ toolCalls: [shot("c1")] }), reply({ text: "done" }));
    const { input } = harness({ complete: script.complete, registry: { browser: true }, browser, supportsImages: false });
    await runTurn(input);
    const messages = script.requests[1]!.messages;
    expect(messages.map((m) => m.role)).toEqual(["system", "assistant", "tool"]);
    expect(messages[2]!.content).toContain("this model does not accept images");
  });

  it("offers browser_open alone on entry and every browser tool once it has opened", async () => {
    const opener = {
      async call() {
        return { text: "Opened tab t1." };
      },
    };
    const script = scripted(
      reply({ toolCalls: [call("c1", "browser_open", '{"session":null,"url":"https://example.com","new_tab":null,"viewport":null}')] }),
      reply({ text: "done" }),
    );
    const { input, appended } = harness({ complete: script.complete, registry: { browser: "entry" }, browser: opener });
    await runTurn(input);
    const offered = (i: number) => script.requests[i]!.tools!.map((t) => t.function.name).filter((n) => n.startsWith("browser_"));
    expect(offered(0)).toEqual(["browser_open"]);
    expect(offered(1)).toHaveLength(14);
    expect(offered(1)).toContain("browser_motion");
    expect(appended.find((e) => e.type === "agent.tool_result")).toMatchObject({ content: expect.stringContaining("The other browser tools are now available.") });
  });

  it("offers no browser tool without the registry option, even with a browser bound", async () => {
    const script = scripted(reply({ toolCalls: [shot("c1")] }), reply({ text: "done" }));
    const { input, appended } = harness({ complete: script.complete, browser });
    await runTurn(input);
    expect(script.requests[0]!.tools?.some((t) => t.function.name.startsWith("browser_"))).toBeFalsy();
    expect(appended.find((e) => e.type === "agent.tool_result")).toMatchObject({ isError: true });
  });
});

describe("steering a turn mid-flight", () => {
  it("reads a steer before the next model call, after the tool results", async () => {
    const script = scripted(
      reply({ toolCalls: [call("call_0", "read_file", '{"path":"index.ts","offset":null,"limit":null}')], finishReason: "tool_calls" }),
      reply({ text: "Using port 4000 then.", finishReason: "stop" }),
    );
    const steers = [[], ["use port 4000 instead"]];
    let drained = 0;
    const { input } = harness({ complete: script.complete, drainSteers: () => steers[drained++] ?? [] });

    await runTurn(input);

    expect(script.requests[0]!.messages.some((m) => m.role === "user" && m.content === "use port 4000 instead")).toBe(false);
    expect(script.requests[1]!.messages.map((m) => m.role)).toEqual(["system", "assistant", "tool", "user"]);
    expect(script.requests[1]!.messages.at(-1)).toMatchObject({ role: "user", content: "use port 4000 instead" });
  });

  it("goes on when a steer came while the model wrote its last answer", async () => {
    const script = scripted(reply({ text: "Done.", finishReason: "stop" }), reply({ text: "And PINEAPPLE.", finishReason: "stop" }));
    // Nothing at the first step; the steer is there when the model would end.
    const steers = [[], ["also say PINEAPPLE"]];
    let drained = 0;
    const { input, appended } = harness({ complete: script.complete, drainSteers: () => steers[drained++] ?? [] });

    const outcome = await runTurn(input);

    expect(script.requests).toHaveLength(2);
    expect(script.requests[1]!.messages.at(-1)).toMatchObject({ role: "user", content: "also say PINEAPPLE" });
    expect(outcome.text).toBe("And PINEAPPLE.");
    expect(appended.filter((e) => e.type === "agent.turn_completed")).toHaveLength(1);
  });
});

describe("large tool output (plan12)", () => {
  /** A store that records what it kept, or fails every time. */
  function outputStore(fail = false) {
    const stored: { tool: string; title: string; text: string }[] = [];
    const outputs: OutputStore = {
      store: async (input) => {
        if (fail) throw new Error("database is down");
        stored.push({ tool: input.tool, title: input.title, text: input.text });
        // out_aaaaaaaaaa, out_bbbbbbbbbb, ...: the real format, one per output.
        return { id: `out_${String.fromCharCode(96 + stored.length).repeat(10)}`, bytes: input.text.length, lines: 0 };
      },
      call: async () => ({ content: "" }),
    };
    return { outputs, stored };
  }

  /** ~108 KB on stdout: far over both the capture threshold and the clamp. */
  const LONG = '{"command":"seq 1 20000","timeout_ms":null}';

  const turnWith = (registry: TurnInput["registry"], over: Partial<TurnInput> = {}) => {
    const script = scripted(
      reply({ toolCalls: [call("call_0", "bash", LONG)], finishReason: "tool_calls" }),
      reply({ text: "done", finishReason: "stop" }),
    );
    return { script, ...harness({ complete: script.complete, registry, ...over }) };
  };

  const resultOf = (events: readonly DomainEvent[]) =>
    events.find((event) => event.type === "agent.tool_result") as Extract<DomainEvent, { type: "agent.tool_result" }>;

  it("without a store, clamps exactly as before and still counts the raw bytes", async () => {
    const { input, appended, script } = turnWith({});
    await runTurn(input);
    const result = resultOf(appended);
    // The tool's clamp and then runTool's, exactly as before capture existed.
    expect(result.content).toBe(clamp(clamp(fullSeq())));
    expect(result.rawBytes).toBe(Buffer.byteLength(fullSeq()));
    expect(result.outputId).toBeUndefined();
    expect("raw" in result).toBe(false);
    expect(script.requests[0]!.tools!.map((tool) => tool.function.name)).not.toContain("output_search");
  });

  it("stores a large result and shows head, marker and tail; the event holds what the model saw", async () => {
    const { outputs, stored } = outputStore();
    const { input, appended, script } = turnWith({ outputs });
    await runTurn(input);

    const result = resultOf(appended);
    expect(stored).toEqual([{ tool: "bash", title: "seq 1 20000", text: fullSeq() }]);
    expect(result.outputId).toMatch(/^out_[a-z]{10}$/);
    expect(result.rawBytes).toBe(Buffer.byteLength(fullSeq()));
    expect(result.content).toBe(outputExcerpt(fullSeq(), result.outputId!).content);
    expect("raw" in result).toBe(false);
    // What the model was sent next is byte for byte what the log recorded.
    const sent = script.requests[1]!.messages.find((m) => m.role === "tool")!;
    expect(sent.content).toBe(result.content);
    expect(script.requests[0]!.tools!.map((tool) => tool.function.name)).toContain("output_search");
  });

  it("replays the captured bytes, so the cache holds across turns", async () => {
    const { outputs } = outputStore();
    const first = turnWith({ outputs });
    await runTurn(first.input);
    const result = resultOf(first.appended);

    const script = scripted(reply({ text: "again", finishReason: "stop" }));
    const { input } = harness({
      complete: script.complete,
      registry: { outputs },
      history: [{ type: "user.message", threadId: THREAD, text: "run it" }, ...first.appended],
    });
    await runTurn(input);
    const replayed = script.requests[0]!.messages.find((m) => m.role === "tool")!;
    expect(replayed.content).toBe(result.content);
    expect(String(replayed.content)).toContain(`hidden: output ${result.outputId}`);
  });

  it("falls back to the clamp when the store fails, and says so to the operator", async () => {
    const { outputs } = outputStore(true);
    const diagnostics: string[] = [];
    const { input, appended } = turnWith({ outputs }, { onDiagnostic: (message) => diagnostics.push(message) });
    await runTurn(input);
    const result = resultOf(appended);
    // The tool's clamp and then runTool's, exactly as before capture existed.
    expect(result.content).toBe(clamp(clamp(fullSeq())));
    expect(result.outputId).toBeUndefined();
    expect(result.rawBytes).toBe(Buffer.byteLength(fullSeq()));
    expect(diagnostics.some((line) => line.includes("database is down"))).toBe(true);
  });

  it("leaves a small result alone, with its size", async () => {
    const { outputs, stored } = outputStore();
    const script = scripted(
      reply({ toolCalls: [call("call_0", "bash", '{"command":"echo hi","timeout_ms":null}')], finishReason: "tool_calls" }),
      reply({ text: "done", finishReason: "stop" }),
    );
    const { input, appended } = harness({ complete: script.complete, registry: { outputs } });
    await runTurn(input);
    const result = resultOf(appended);
    expect(stored).toHaveLength(0);
    expect(result.content).toBe("hi\n\nexit code: 0");
    expect(result.rawBytes).toBe(Buffer.byteLength("hi\n\nexit code: 0"));
    expect(result.outputId).toBeUndefined();
  });

  it("stores what pruning cuts, and the stub names the handle", async () => {
    const { outputs, stored } = outputStore();
    const script = scripted(reply({ text: "done", finishReason: "stop" }));
    const history = Array.from({ length: 20 }, (_, i) => [
      { type: "user.message" as const, threadId: THREAD, text: `ask ${i}` },
      {
        type: "agent.message" as const,
        threadId: THREAD,
        turnId: TURN,
        content: [{ type: "tool_use", id: `call_${i}`, name: "grep", input: {}, arguments: `{"pattern":"p${i}"}` }],
      },
      { type: "agent.tool_result" as const, threadId: THREAD, turnId: TURN, toolUseId: `call_${i}`, content: "x".repeat(40_000), isError: false, durationMs: 1 },
    ]).flat();
    const { input } = harness({ complete: script.complete, history, contextLength: 160_000, registry: { outputs } });
    await runTurn(input);

    const results = script.requests[0]!.messages.filter((m) => m.role === "tool");
    expect(String(results[0]!.content)).toMatch(/output out_[a-z]{10}: search it with output_search/);
    expect(stored[0]).toEqual({ tool: "grep", title: "p0", text: "x".repeat(40_000) });
  });

  it("follows a compaction summary with where the older output went", async () => {
    const { outputs } = outputStore();
    const history = Array.from({ length: 40 }, (_, i) => [
      { type: "user.message" as const, threadId: THREAD, text: `ask ${i}` },
      {
        type: "agent.message" as const,
        threadId: THREAD,
        turnId: TURN,
        content: [{ type: "tool_use", id: `call_${i}`, name: "grep", input: {}, arguments: `{"pattern":"p${i}"}` }],
      },
      { type: "agent.tool_result" as const, threadId: THREAD, turnId: TURN, toolUseId: `call_${i}`, content: "x".repeat(40_000), isError: false, durationMs: 1 },
    ]).flat();
    for (const registry of [{ outputs }, {}]) {
      const script = scripted(reply({ text: "Summary.", finishReason: "stop" }), reply({ text: "done", finishReason: "stop" }));
      const { input, appended } = harness({ complete: script.complete, history, contextLength: 60_000, registry });
      await runTurn(input);
      const checkpoint = appended.find((event) => event.type === "context.injected" && event.source === "compaction");
      const note = "Tool output from before this point is searchable with output_search.";
      if ("outputs" in registry) expect(checkpoint).toHaveProperty("content", `Summary.\n\n${note}`);
      else expect(checkpoint).toHaveProperty("content", "Summary.");
    }
  });
});

/** What `seq 1 20000` reports through `bash`. */
function fullSeq(): string {
  return `${Array.from({ length: 20_000 }, (_, i) => i + 1).join("\n")}\n\nexit code: 0`;
}

describe("native repeated reads", () => {
  it.each(["repeat", "prune", "bash", "write_file", "range", "image", "missing"])("%s", async scenario => {
    const path = scenario === "missing" ? "missing.ts" : scenario === "image" ? "sample.png" : "index.ts";
    if (scenario === "image") await writeFile(join(root, path), "image");
    const read = (id: string, limit: number | null = null) =>
      call(id, "read_file", JSON.stringify({ path, offset: null, limit }));
    const calls = [read("first")];
    if (scenario === "bash") calls.push(call("shell", "bash", '{"command":"true","timeout_ms":null}'));
    if (scenario === "write_file") calls.push(call("write", "write_file", '{"path":"other.txt","content":"x"}'));
    calls.push(read("second", scenario === "range" ? 1 : null), read("third"));
    const script = scripted(...calls.map(c => reply({ toolCalls: [c], finishReason: "tool_calls" })), reply({}));
    const { input, appended } = harness({ complete: async (req, delta) => {
      const first = req.messages.find(m => m.role === "tool");
      if (scenario === "prune" && first?.role === "tool") first.content = "[pruned]";
      return script.complete(req, delta);
    } });
    await runTurn(input);
    const results = appended.filter(e => e.type === "agent.tool_result");
    if (scenario === "repeat") {
      expect(results[1]?.content).toBe("unchanged since your read at step 1");
      expect(results[2]?.content).toBe(results[0]?.content);
    } else {
      expect(results.at(-2)?.content).not.toContain("unchanged since");
    }
  });
});

it("checks the whole file even when the requested lines, timestamp and size match", async () => {
  const path = join(root, "stamp.txt");
  const time = new Date(1700000000000);
  await writeFile(path, "first\nsecond");
  await utimes(path, time, time);
  const read = (id: string) => reply({ toolCalls: [call(id, "read_file", '{"path":"stamp.txt","offset":1,"limit":1}')] });
  const script = scripted(read("1"), read("2"), reply({}));
  const { input, appended } = harness({ complete: async (request, delta) => {
    if (script.requests.length === 1) {
      await writeFile(path, "first\nSECOND");
      await utimes(path, time, time);
    }
    return script.complete(request, delta);
  } });
  await runTurn(input);
  const results = appended.filter(e => e.type === "agent.tool_result");
  expect(results[1]?.content).toContain("first");
});

describe("turn verification", () => {
  it("feeds back at most two failed checks", async () => {
    const script = scripted(...["first", "second", "last"].map(text => reply({ text, finishReason: "stop" })));
    let rounds = 0;
    const { input } = harness({ complete: script.complete, beforeDone: async () => "repair " + ++rounds });
    expect((await runTurn(input)).text).toBe("last");
    expect(rounds).toBe(2);
    expect(script.requests[2]!.messages.at(-1)).toMatchObject({ role: "user", content: "repair 2" });
  });

  it("keeps a stop during checks cancelled", async () => {
    const controller = new AbortController();
    const { input } = harness({ signal: controller.signal, beforeDone: async () => {
      controller.abort();
      return "repair";
    }, complete: scripted(reply({ text: "done", finishReason: "stop" })).complete });
    expect((await runTurn(input)).stopReason).toBe("cancelled");
  });

  it("reads a user steer arriving during a check before requesting any repair", async () => {
    const script = scripted(reply({ text: "done", finishReason: "stop" }), reply({ text: "updated", finishReason: "stop" }));
    const pending: string[] = [];
    let first = true;
    const { input } = harness({ complete: script.complete, drainSteers: () => pending.splice(0), beforeDone: async () => {
      if (!first) return null;
      first = false;
      pending.push("change the title");
      return "old failure";
    } });
    await runTurn(input);
    expect(script.requests[1]!.messages.at(-1)).toMatchObject({ role: "user", content: "change the title" });
  });

  it("shares diagnostics across successful edits and appends them once", async () => {
    const script = scripted(
      reply({ toolCalls: ["one.ts", "two.ts"].map(path => call(path, "write_file", JSON.stringify({ path, content: "x" }))), finishReason: "tool_calls" }),
      reply({ text: "Done", finishReason: "stop" }),
    );
    const batches: string[][] = [];
    const { input } = harness({ complete: script.complete, diagnose: async paths => {
      batches.push(paths);
      return "TS2304 unknown x";
    } });
    await runTurn(input);
    expect(batches).toEqual([["one.ts", "two.ts"]]);
    expect(script.requests[1]!.messages.filter(m => String(m.content).includes("TS2304"))).toHaveLength(1);
  });
});
