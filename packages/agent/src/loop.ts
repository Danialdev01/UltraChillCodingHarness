import { asksForWidget, cacheHitRatio, classifyFailure, isModelImageType, occupancy, ProviderRequestError, WIDGET_TURN_NUDGE, type DomainEvent, type TokenUsage } from "@ucch/protocol";
import type { BrowserProvider } from "@ucch/browser/tools";
import type { ChatMessage, Complete, TextPart, ToolCall, UserContentPart } from "./completion.js";
import type { Executor } from "./executor.js";
import { captureResult, outputTitle } from "./capture.js";
import {
  compact,
  measure,
  pruneToolResults,
  summaryMessage,
  usableTokens,
  COMPACT_RATIO,
  PRUNE_RATIO,
  SEARCHABLE_AFTER_COMPACTION,
  type PruneStore,
} from "./context.js";
import { buildPrompt, segmentsFor } from "./prompt.js";
import { deferredGroups, namedToolset, openGroup, schemasFor, toolsFor, unusedGroups, type RegistryOptions, type ToolPreset } from "./registry.js";
import type { DocumentsBackends } from "./documents.js";
import type { ResearchBackends } from "./research.js";
import { runTool, turnTool, type ToolOutcome } from "./run-tool.js";
import { rebuild } from "./session-log.js";
import { executionModeOf, type AnyTool, type OutputStore } from "./tool.js";
import type { UploadStaging } from "./uploads.js";
import { clamp } from "./tools/format.js";

export { runTool } from "./run-tool.js";

/**
 * The reply's ceiling, and the room held back for it.
 *
 * The reserve is larger than the ceiling on purpose. It covers the reply, and
 * it covers the token count being an estimate at four characters each -- a
 * heuristic that is close on prose and less close on minified JSON, and the
 * direction it is wrong in has to be the survivable one.
 */
const MAX_OUTPUT_TOKENS = 16_000;

/**
 * Below this, a missed cache says nothing.
 *
 * Every provider has a minimum prefix it will cache at all -- around a
 * thousand tokens -- and a short conversation legitimately falls under it.
 * Warning about those would train whoever reads the log to ignore the
 * warning, which is worse than not having one.
 */
const CACHE_CANARY_MIN_TOKENS = 4_096;
const CONTEXT_RESERVE_TOKENS = 24_000;

export interface TurnInput {
  instructions?: string;
  projectId: string;
  threadId: string;
  turnId: string;
  apiKey: string;
  model: string;
  effort?: "off" | "low" | "medium" | "high";
  /** The thread's durable log, oldest first. The only source of history. */
  history: readonly DomainEvent[];
  /** From `projects.stack`; shapes the prompt only. */
  stack: string | null;
  preset: ToolPreset;
  registry: RegistryOptions;
  /** The live preview note (`previewNote`): goes last in the prompt, uncached. */
  preview?: string | null;
  /**
   * The registry's tools by name, in place of `preset`'s (`namedToolset`).
   * For an executor that is not a project's workspace.
   */
  toolset?: readonly string[];
  /**
   * The whole system prompt, in place of the harness rules and the project's
   * context, which `buildPrompt` would read through the executor. For a
   * turn that is not working in a project.
   */
  systemPrompt?: string;
  /**
   * The model's window, from the catalogue. Null or absent means the
   * catalogue does not publish one, and context management then does
   * nothing rather than guessing a ceiling.
   */
  contextLength?: number | null;
  /**
   * Whether this model accepts pictures.
   *
   * False leaves every attached image described in the message text but not
   * shown: the manifest and `attach_upload` still work, so the turn happens
   * rather than being refused by a provider that was sent a part it does not
   * take. Defaults to false, because assuming vision and being wrong costs
   * the whole turn.
   */
  supportsImages?: boolean;
  /**
   * For a model that cannot see: a picture in words, by a model that can
   * (`describe-image.ts`), or null when it could not be described. Each
   * attached image is then given to the model as that text instead.
   */
  describeImage?: (uploadId: string, signal?: AbortSignal) => Promise<string | null>;
  /**
   * The model that summarises -- for compaction, and for `web_search`.
   * Neither is the work, and neither should be billed as if it were.
   * Falls back to the turn's own model when unset.
   */
  searchModel?: string;
  maxIterations: number;
  /** The waits before a model request that failed for a moment is sent again; `REQUEST_RETRY_MS` when absent. */
  requestRetryMs?: readonly number[];
  executor: Executor;
  complete: Complete;
  signal: AbortSignal;
  /** Awaited before each step: resolves at once unless the resource governor froze the turn (plan6 §3). */
  pauseGate?: () => Promise<void>;
  /**
   * Steering messages a person typed while the turn runs, taken (and so
   * delivered) when read: before each model call, and once more when the
   * model would otherwise end the turn, so a late one still gets an answer.
   */
  drainSteers?: () => string[] | Promise<string[]>;
  /** Check the completed work before accepting a final answer. */
  beforeDone?: () => Promise<string | null>;
  /** One diagnostics pass per batch of successful edits. */
  diagnose?: (paths: string[]) => Promise<string>;
  /** Staged attachments, for `attach_upload`. Omitted where there are none. */
  uploads?: UploadStaging;
  /**
   * The shared browser, bound to this agent's session. Offered as tools
   * only when `registry.browser` is also set.
   */
  browser?: BrowserProvider;
  /**
   * `research` runs the research pipeline: its prompt addendum, and the
   * `research` preset's tools with `research` below behind them. The
   * caller sets both, since the preset is a separate field; a research mode
   * with the standard preset would be a prompt describing tools it lacks.
   */
  mode?: "research" | "documentation";
  /** The pipeline's backends. Required for a research turn, unused otherwise. */
  research?: ResearchBackends;
  /**
   * The document toolchain. Required for a documentation turn -- which runs
   * on the `documentation` preset -- and unused otherwise.
   */
  documents?: DocumentsBackends;
  /**
   * False leaves the turn open: no `agent.turn_completed` is appended, and
   * the outcome is returned for the caller to fold into whatever closes the
   * turn. For a phase inside a larger turn -- the research a CLI provider's
   * turn runs first -- where a completion here would move the thread to
   * idle with the real work still to come. Defaults to true.
   */
  conclude?: boolean;
  /**
   * Asked before any tool that is not a read runs; the harness decides
   * whether a person has to answer, and waits for them if so. A deny comes
   * back to the model as the tool's error. Absent means nothing is asked.
   */
  approve?(request: ApprovalRequest): Promise<ApprovalDecision>;
  /** Durable events, appended in one transaction per call. */
  append(events: readonly DomainEvent[]): Promise<void>;
  /** Transient deltas. Not awaited, and never stored. */
  publish(event: DomainEvent): void;
  /**
   * Something the operator should see that is not the person's problem.
   * Optional: a harness with nowhere to log simply does not pass one.
   */
  onDiagnostic?(message: string): void;
}

export interface ApprovalRequest {
  toolUseId: string;
  toolName: string;
  permission: "write" | "exec";
  /** The arguments as the tool will receive them. */
  input: unknown;
}

export interface ApprovalDecision {
  behavior: "allow" | "deny";
  /** Handed to the model on a deny. */
  message?: string;
}

export interface TurnOutcome {
  stopReason: string | null;
  usage: TokenUsage;
  costUsd: number;
  iterations: number;
  /** The model's final prose -- the reply that made no tool calls. Empty if it never got there. */
  text: string;
}

/**
 * One turn: model, tools, model, until it stops asking.
 *
 * Four things inside are easy to get wrong and are load-bearing:
 *
 * `agent.message` is durable **before** any tool runs. A crash between the
 * model call and the tool results would otherwise leave a conversation that
 * cannot be replayed at all; writing it first means any prefix of the log
 * rebuilds. N iterations produce N `agent.message` events sharing one turn.
 *
 * Every `agent.tool_use` for one iteration goes in a single append, so their
 * order in the log is the order the model asked for and not a race between
 * writers.
 *
 * All results come back before the next model call, in one batch.
 * `documentation/solutions.md` §7: splitting tool results across messages trains the model out
 * of parallel calls.
 *
 * And results are ordered by the assistant's `tool_calls` array, never by
 * which finished first. Parallel tools land nondeterministically; the
 * conversation must not.
 */
export async function runTurn(input: TurnInput): Promise<TurnOutcome> {
  const { threadId, turnId, signal } = input;

  const prompt = input.systemPrompt
    ? (() => {
        const parts = [{ source: "system_prompt" as const, content: input.systemPrompt! }];
        return { parts, segments: segmentsFor(parts) };
      })()
    : await buildPrompt({
        executor: input.executor,
        stack: input.stack,
        ...(input.mode ? { mode: input.mode } : {}),
        // One switch for the prompt and the tool: `show_widget` is in the
        // registry exactly when the rules that teach it are in the prompt.
        widgets: input.registry.widgets ?? true,
        threadId,
        ...(input.preview ? { preview: input.preview } : {}),
        signal,
      });

  // Recorded before it is used, so the log says exactly what the model was
  // shown rather than approximately.
  await input.append(
    prompt.parts.map((part) => ({
      type: "context.injected" as const,
      threadId,
      source: part.source,
      content: part.content,
    })),
  );

  if (input.instructions) {
    prompt.segments.push({ type: "text", text: input.instructions });
    await input.append([{ type: "context.injected", threadId, source: "omp_bridge", content: input.instructions }]);
  }
  const images = await loadImages(input);
  const descriptions = await describeImages(input);

  const messages: ChatMessage[] = [
    // Spans, not one joined string: the file tree moves whenever anybody adds
    // a file, and joined it dragged the harness rules and `AGENTS.md` down
    // with it on every turn that it changed.
    { role: "system", content: prompt.segments },
    ...rebuild(input.history, images, descriptions, input.supportsImages === true),
  ];

  // A message asking for a visual is told, on that message, to answer with a
  // widget. On the message rather than in the system prompt, which stays
  // byte-identical for the cache; and only on this turn's.
  if (!input.toolset && (input.registry.widgets ?? true)) {
    const asked = input.history.findLast((event) => event.type === "user.message");
    const last = messages.at(-1);
    if (asked?.type === "user.message" && asksForWidget(asked.text) && last?.role === "user") {
      last.content =
        typeof last.content === "string"
          ? `${last.content}\n\n${WIDGET_TURN_NUDGE}`
          : [...last.content, { type: "text", text: WIDGET_TURN_NUDGE }];
      await input.append([{ type: "context.injected", threadId, source: "system_prompt", content: WIDGET_TURN_NUDGE }]);
    }
  }

  // The frozen per-preset array, passed straight through: the same object
  // every request is what keeps the cached prefix byte-identical.
  //
  // Replaced only when a deferred group opens (`ToolGroup`): at most once per
  // group in a thread, because a later turn starts with it open.
  let registry: RegistryOptions = input.toolset
    ? input.registry
    : { ...input.registry, deferred: input.registry.deferred ?? unusedGroups(input.history) };
  let tools = input.toolset ? namedToolset(input.toolset).schemas : schemasFor(input.preset, registry);

  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
  let costUsd = 0;
  let stopReason: string | null = "max_iterations";
  const reads = new Map<string, { id: string; step: number; fingerprint: string }>();
  let iterations = 0;
  let gateRounds = 0;
  let text = "";

  /** Failed calls this turn, by tool and verbatim arguments. See below. */
  const repeated = new Map<string, number>();

  // The hidden-output store (plan12), only where the turn also offers the
  // tools that read it back: a handle the model cannot follow is a marker
  // that only says something is missing. A named toolset without them, or
  // no store, leaves every result clamped as it always was.
  const outputs: OutputStore | undefined =
    input.registry.outputs && turnTool(input, "output_search") ? input.registry.outputs : undefined;
  const prune = outputs ? pruneStore(outputs, input) : undefined;

  for (let i = 0; i < input.maxIterations; i++) {
    // Held here while the server is at its CPU limit (plan6 §3): between
    // steps, so no stream or tool is cut off. A cancel lets it go.
    if (input.pauseGate) await input.pauseGate();
    if (signal.aborted) {
      stopReason = "cancelled";
      break;
    }
    for (const steer of (await input.drainSteers?.()) ?? []) messages.push({ role: "user", content: steer });
    iterations++;

    // Before the request, not after it: the tool results from the previous
    // iteration are already in `messages`, and they are what pushes a long
    // turn over the edge.
    const fitted = await fit(messages, input, prune);
    if (fitted.usage) {
      usage.inputTokens += fitted.usage.inputTokens;
      usage.outputTokens += fitted.usage.outputTokens;
      usage.cacheReadInputTokens += fitted.usage.cacheReadInputTokens;
      usage.cacheCreationInputTokens += fitted.usage.cacheCreationInputTokens;
      costUsd += fitted.costUsd;
    }

    // Thrown rather than stopped, and only after the summary it bought has
    // been billed: the reactor turns this into `agent.turn_failed`, which is
    // what it is -- the turn did not happen.
    if (fitted.error) throw new Error(fitted.error);

    let completion;
    try {
      completion = await completeWithRetry(
        input,
        {
          apiKey: input.apiKey,
          model: input.model,
          messages,
          maxTokens: MAX_OUTPUT_TOKENS,
          ...(input.effort ? { effort: input.effort } : {}),
          tools,
          signal,
        },
        (delta) => {
          // Fire and forget: a delta is transient, so it is published to
          // subscribers without a database round trip. Awaiting each one
          // would serialise the stream behind the event loop's I/O.
          if (delta.text) {
            input.publish({ type: "agent.text_delta", threadId, turnId, text: delta.text });
          }
          if (delta.reasoning) {
            input.publish({
              type: "agent.thinking_delta",
              threadId,
              turnId,
              text: delta.reasoning,
            });
          }
        },
      );
    } catch (error) {
      // A cancelled turn aborts the stream, and that is not a failure.
      if (signal.aborted) {
        stopReason = "cancelled";
        break;
      }
      throw error;
    }

    // The cache canary (`documentation/solutions.md` §7), and the reason it is here rather than
    // in a test: a prompt cache fails silently. Every reply still looks
    // right, the turn just costs several times what it should, and the only
    // symptom is a number nobody is reading. From the second iteration on,
    // the whole conversation up to the previous request is a byte-identical
    // prefix -- if none of it came back cached, something in the prefix moved
    // and the layout is not doing what it was built to do.
    // `inputTokens` is the uncached input (`TokenUsage`): what was written to
    // the cache instead of read from it counts as sent too.
    const sent = completion.usage.inputTokens + completion.usage.cacheCreationInputTokens;
    if (iterations > 1 && completion.usage.cacheReadInputTokens === 0) {
      if (sent > CACHE_CANARY_MIN_TOKENS) {
        input.onDiagnostic?.(
          `prompt cache missed on iteration ${iterations} of turn ${turnId} ` +
            `(${sent} input tokens, none cached) -- ` +
            `something in the prefix is changing between requests: check the system ` +
            `prompt for interpolated values, the tool schemas for reordering, and ` +
            `whether the conversation was pruned or compacted this turn`,
        );
      }
    }

    usage.inputTokens += completion.usage.inputTokens;
    usage.outputTokens += completion.usage.outputTokens;
    usage.cacheReadInputTokens += completion.usage.cacheReadInputTokens;
    usage.cacheCreationInputTokens += completion.usage.cacheCreationInputTokens;
    costUsd += completion.costUsd;

    // How full the context is now: this call's own usage, never the turn's
    // sum (plan2 §1.2). A provider that reported nothing measured nothing.
    const used = occupancy(completion.usage);
    const window = input.contextLength && input.contextLength > 0 ? input.contextLength : null;
    const usable = usableTokens({ contextLength: input.contextLength ?? null, reserveTokens: CONTEXT_RESERVE_TOKENS });
    input.publish({
      type: "context.usage",
      threadId,
      turnId,
      usedTokens: used > 0 ? used : null,
      windowTokens: window,
      thresholdTokens: usable ? Math.max(1, Math.floor(usable * COMPACT_RATIO)) : null,
      status: used > 0 ? (window ? "complete" : "partial") : "unavailable",
      cachedTokens: completion.usage.cacheReadInputTokens,
      ...(iterations === 1 ? { cacheHitRatio: cacheHitRatio(completion.usage) } : {}),
      harness: "native",
      model: input.model,
      at: new Date().toISOString(),
    });

    const calls = completion.toolCalls;
    await input.append([
      {
        type: "agent.message",
        threadId,
        turnId,
        content: [
          // For the reader: never replayed to the model (`readBlocks`).
          ...(completion.reasoning?.trim() ? [{ type: "thinking", thinking: completion.reasoning }] : []),
          ...(completion.text ? [{ type: "text", text: completion.text }] : []),
          ...calls.map((call) => ({
            type: "tool_use",
            id: call.id,
            name: call.function.name,
            input: parseInput(call.function.arguments),
            // Stored verbatim alongside the parsed input: `input` is for the
            // event payload and the UI, `arguments` is what goes back on the
            // wire when this turn is replayed.
            arguments: call.function.arguments,
          })),
        ],
      },
    ]);

    messages.push({
      role: "assistant",
      content: completion.text || null,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    });

    // Branching on the calls rather than on `finish_reason`: some providers
    // report "stop" with tool calls present, and believing them ends the
    // turn with the work undone.
    if (calls.length === 0) {
      // Steered while it wrote its answer: the turn goes on to read it.
      const late = i + 1 < input.maxIterations && !signal.aborted ? ((await input.drainSteers?.()) ?? []) : [];
      if (late.length > 0) {
        for (const steer of late) messages.push({ role: "user", content: steer });
        continue;
      }
      if (input.beforeDone && gateRounds < 2 && i + 1 < input.maxIterations && !signal.aborted && completion.finishReason === "stop") {
        const report = await input.beforeDone().catch((error: unknown) => {
          input.onDiagnostic?.(`Completion checks unavailable: ${String(error)}`);
          return null;
        });
        if (signal.aborted) {
          stopReason = "cancelled";
          break;
        }
        const pending = (await input.drainSteers?.()) ?? [];
        if (pending.length || report) {
          if (pending.length) {
            for (const steer of pending) messages.push({ role: "user", content: steer });
          } else if (report) {
            gateRounds++;
            messages.push({ role: "user", content: report });
          }
          continue;
        }
      }
      stopReason = completion.finishReason;
      text = completion.text;
      break;
    }

    await input.append(
      calls.map((call) => ({
        type: "agent.tool_use" as const,
        threadId,
        turnId,
        toolUseId: call.id,
        name: call.function.name,
        input: parseInput(call.function.arguments),
      })),
    );

    // A call to a tool its group still holds back opens the group and runs:
    // the model named it from its instructions, and refusing would only cost
    // a round trip.
    if (!input.toolset) {
      for (const group of deferredGroups(registry)) {
        const held = calls.some(({ function: { name } }) => group.tools.includes(name) && !group.entries.includes(name));
        if (held) registry = openGroup(registry, group.name);
      }
    }

    // `runTool` never rejects, so this cannot reject and no sibling result
    // can be lost to another's failure.
    const results = await dispatch(calls, { ...input, registry });

    for (const [index, result] of results.entries()) {
      const name = calls[index]!.function.name;
      if (name === "bash" || turnTool(input, name)?.permission !== "read") reads.clear();
      if (name !== "read_file" || !result.fileRead || result.isError || result.images?.length) continue;
      const { key, fingerprint } = result.fileRead;
      const prior = reads.get(key);
      if (prior && prior.fingerprint === fingerprint &&
          messages.some(m => m.role === "tool" && m.tool_call_id === prior.id && m.content === result.content)) {
        result.content = `unchanged since your read at step ${prior.step}`;
        reads.delete(key); // An immediate repeat explicitly asks for the text.
      } else {
        reads.set(key, { id: result.toolUseId, step: iterations, fingerprint });
      }
    }

    if (input.diagnose && !signal.aborted) {
      const paths = new Set<string>();
      let last = -1;
      for (const [index, call] of calls.entries()) {
        if (results[index]!.isError || !["write_file", "edit_file"].includes(call.function.name)) continue;
        const args = parseInput(call.function.arguments) as { path?: unknown } | null;
        if (typeof args?.path !== "string") continue;
        paths.add(args.path);
        last = index;
      }
      if (last >= 0) {
        try {
          const note = await input.diagnose([...paths]);
          if (note) results[last]!.content += "\n\n" + note;
        } catch (error) {
          input.onDiagnostic?.(`Edit diagnostics unavailable: ${String(error)}`);
        }
      }
    }

    // Large output stored out of the context, before anything else touches
    // the content: what is appended below is the excerpt, so a replay sends
    // the bytes the model saw and the cache holds. Every result gets
    // `rawBytes` and loses `raw`, store or not.
    await Promise.all(
      results.map((result, index) => {
        const call = calls[index]!;
        return captureResult(result, {
          store: outputs,
          threadId,
          turnId,
          tool: call.function.name,
          title: outputTitle(call.function.name, call.function.arguments),
          onError: (error) =>
            input.onDiagnostic?.(
              `could not store the output of ${call.function.name} in turn ${turnId}, kept it clamped: ${error instanceof Error ? error.message : String(error)}`,
            ),
        });
      }),
    );

    // A model that cannot see why a call failed will often send it again
    // unchanged, and again, until the iteration cap ends the turn with
    // nothing done and the whole thing billed. Saying so plainly is what
    // breaks the cycle -- the failure text on its own evidently does not.
    for (const [index, result] of results.entries()) {
      if (!result.isError) continue;
      const call = calls[index]!;
      const key = `${call.function.name}:${call.function.arguments}`;
      const attempts = (repeated.get(key) ?? 0) + 1;
      repeated.set(key, attempts);
      if (attempts > 1) {
        result.content = clamp(
          `${result.content}\n\nThis is attempt ${attempts} at ${call.function.name} with ` +
            `these exact arguments, and it has failed every time. Repeating it will fail ` +
            `again: change the arguments, or reach the goal another way.`,
        );
      }
    }

    // An entry tool succeeded: the rest of its group from the next request on.
    // Before the results are stored, so a replay sends the same bytes.
    if (!input.toolset) {
      for (const group of deferredGroups(registry)) {
        const opened = results.find((result, index) => !result.isError && group.entries.includes(calls[index]!.function.name));
        if (!opened) continue;
        registry = openGroup(registry, group.name);
        opened.content = `${opened.content}\n\nThe other ${group.label} tools are now available.`;
      }
      tools = schemasFor(input.preset, registry);
    }

    for (const result of results) {
      await input.append([
        {
          type: "agent.tool_result",
          threadId,
          turnId,
          toolUseId: result.toolUseId,
          content: result.content,
          isError: result.isError,
          durationMs: result.durationMs,
          ...(result.rawBytes !== undefined ? { rawBytes: result.rawBytes } : {}),
          ...(result.outputId ? { outputId: result.outputId } : {}),
        },
      ]);
    }

    for (const result of results) {
      const unseen = result.images?.length && !input.supportsImages
        ? "\n\n(The image is saved but not shown: this model does not accept images. Use the text above, browser_snapshot or browser_design.)"
        : "";
      messages.push({ role: "tool", tool_call_id: result.toolUseId, content: result.content + unseen });
    }
    if (input.supportsImages) showToolImages(messages, results);

    if (signal.aborted) {
      stopReason = "cancelled";
      break;
    }
  }

  if (input.conclude ?? true) {
    await input.append([
      {
        type: "agent.turn_completed",
        threadId,
        turnId,
        // "cancelled" and "max_iterations" both come through here rather than
        // through `turn_failed`, so the thread projects back to idle instead
        // of error. Neither is a failure.
        stopReason,
        usage,
        costUsd,
      },
    ]);
  }

  return { stopReason, usage, costUsd, iterations, text };
}

/** The waits before a model request is sent again. A longer outage is the turn's to wait out (`turn-retry.ts`). */
export const REQUEST_RETRY_MS: readonly number[] = [1_000, 4_000, 15_000];
/** A provider asking for longer than this is not waited for here. */
const MAX_REQUEST_WAIT_MS = 30_000;

/**
 * One model request, sent again when it failed for a moment. Only while
 * nothing of the reply has arrived: what was streamed is already on
 * screen, and a second reply would be read as following it.
 */
async function completeWithRetry(
  input: TurnInput,
  request: Parameters<Complete>[0],
  onDelta: Parameters<Complete>[1],
): ReturnType<Complete> {
  const waits = input.requestRetryMs ?? REQUEST_RETRY_MS;
  for (let attempt = 1; ; attempt++) {
    let began = false;
    try {
      return await input.complete(request, (delta) => {
        began = true;
        onDelta(delta);
      });
    } catch (error) {
      const wait = waits[attempt - 1];
      if (began || wait === undefined || input.signal.aborted) throw error;
      const known = error instanceof ProviderRequestError ? error : null;
      if (classifyFailure(error instanceof Error ? error.message : String(error), { status: known?.status }) !== "transient") throw error;
      const delayMs = Math.max(wait, known?.retryAfterMs ?? 0);
      if (delayMs > MAX_REQUEST_WAIT_MS) throw error;
      input.publish({
        type: "agent.retry",
        threadId: input.threadId,
        turnId: input.turnId,
        attempt,
        maxRetries: waits.length,
        delayMs,
        category: "provider",
      });
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          input.signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, delayMs);
        input.signal.addEventListener("abort", done, { once: true });
      });
      if (input.signal.aborted) throw error;
    }
  }
}

/**
 * Brings a conversation back inside the model's window, in place.
 *
 * Two escalations, cheapest first, and each one gated on whether it actually
 * reclaims anything -- both rewrite the middle of the prefix, so both cost
 * the prompt cache from the point they touch, and paying that to save a few
 * hundred tokens would be a straight loss.
 *
 * Mutates `messages` rather than returning a new array because the caller's
 * array *is* the conversation: the loop pushes onto it for the rest of the
 * turn, and handing back a copy would silently fork the two.
 *
 * Returns the compaction's own usage when it ran, so the turn is billed for
 * the summary it bought rather than quietly absorbing it.
 */
async function fit(
  messages: ChatMessage[],
  input: TurnInput,
  prune?: PruneStore,
): Promise<{ usage?: TokenUsage; costUsd: number; error?: string }> {
  const limit = usableTokens({
    contextLength: input.contextLength ?? null,
    reserveTokens: CONTEXT_RESERVE_TOKENS,
  });
  if (limit === null) return { costUsd: 0 };

  let tokens = measure(messages);
  if (tokens <= limit * PRUNE_RATIO) return { costUsd: 0 };

  const pruned = await pruneToolResults(messages, Math.floor(limit * PRUNE_RATIO), undefined, prune);
  if (pruned.reclaimed > 0) {
    messages.splice(0, messages.length, ...pruned.messages);
    tokens -= pruned.reclaimed;
  }

  if (tokens <= limit * COMPACT_RATIO) return { costUsd: 0 };

  const outcome = await compact({
    messages,
    apiKey: input.apiKey,
    model: input.searchModel ?? input.model,
    signal: input.signal,
    complete: input.complete,
  });

  // Nothing to fold: the conversation is one enormous message rather than
  // many, so there is no older half to summarise.
  if (!outcome) return tokens > limit ? { costUsd: 0, error: OVER_BUDGET } : { costUsd: 0 };

  // Part of the checkpoint itself, so a replay rebuilds the same message.
  const summary = prune ? `${outcome.summary}\n\n${SEARCHABLE_AFTER_COMPACTION}` : outcome.summary;

  // The checkpoint is durable before it is used, so a restart replays the
  // same folded conversation rather than the unfolded one.
  await input.append([
    {
      type: "context.injected",
      threadId: input.threadId,
      turnId: input.turnId,
      source: "compaction",
      content: summary,
      tokens: measure([summaryMessage(summary)]),
      compaction: { tokensBefore: tokens },
    },
  ]);

  const head = messages[0]?.role === "system" ? [messages[0]!] : [];
  messages.splice(
    0,
    messages.length,
    ...head,
    summaryMessage(summary),
    ...messages.slice(outcome.replacedThrough),
  );

  // Both escalations have run and it still does not fit, which means the
  // recent tail alone is over the window: a small model and a few large
  // files. The results being protected are a preference, not a floor, so
  // give that up before giving up the turn -- a cut-down file the model can
  // re-read beats an error it cannot do anything with.
  if (measure(messages) > limit) {
    const last = await pruneToolResults(messages, limit, 1, prune);
    if (last.reclaimed > 0) messages.splice(0, messages.length, ...last.messages);
  }

  if (measure(messages) > limit) {
    return { usage: outcome.usage, costUsd: outcome.costUsd, error: OVER_BUDGET };
  }

  return { usage: outcome.usage, costUsd: outcome.costUsd };
}

/**
 * Pruning's store (plan12): a result about to be cut is stored first, so the
 * stub can name a handle. Remembered per tool call for the turn, so every
 * pass that prunes the same message writes the same stub -- one output
 * stored once, and the same bytes in the prefix.
 */
function pruneStore(outputs: OutputStore, input: TurnInput): PruneStore {
  const handles = new Map<string, Promise<string | null>>();
  return ({ toolCallId, name, arguments: args, content }) => {
    let handle = handles.get(toolCallId);
    if (!handle) {
      handle = outputs
        .store({ threadId: input.threadId, turnId: input.turnId, tool: name, title: outputTitle(name, args), text: content })
        .then((stored) => stored.id)
        .catch((error: unknown) => {
          input.onDiagnostic?.(
            `could not store a pruned ${name} result in turn ${input.turnId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        });
      handles.set(toolCallId, handle);
    }
    return handle;
  };
}

/** What a turn says when neither escalation could make room. */
const OVER_BUDGET =
  "This conversation no longer fits in the model's context window, even after summarising it. " +
  "Start a new thread, or switch to a model with a larger window.";

/**
 * The pictures this thread's messages showed, as `data:` URLs.
 *
 * Read from staging on every turn rather than held anywhere: the log records
 * which upload a message referred to, and the bytes are looked up when they
 * are needed. Each one is retained as it is read, which is what stops the
 * staging sweeper from collecting an image the conversation still depends on
 * -- the read and the promise to keep it are the same act.
 *
 * Everything here fails soft. No staging, a model that cannot see, an id
 * that has been swept: each yields a conversation that describes the
 * attachment instead of showing it, which is a worse answer than the picture
 * and a much better one than a failed turn.
 */
async function loadImages(input: TurnInput): Promise<ReadonlyMap<string, string>> {
  const found = new Map<string, string>();
  const staging = input.uploads;
  if (!staging || !input.supportsImages) return found;

  const wanted = new Map<string, string>();
  for (const event of input.history) {
    if (event.type !== "user.message") continue;
    for (const image of event.images ?? []) {
      if (isModelImageType(image.type)) wanted.set(image.uploadId, image.type);
    }
  }
  if (wanted.size === 0) return found;

  await Promise.all(
    [...wanted.keys()].map(async (uploadId) => {
      try {
        await staging.retain(input.projectId, uploadId);
        const file = await staging.readBytes(input.projectId, uploadId);
        if (!file) return;
        // The stored type wins over the one the message recorded: the bytes
        // are what the provider decodes, and the browser's guess is not.
        if (!isModelImageType(file.contentType)) return;
        found.set(
          uploadId,
          `data:${file.contentType};base64,${file.bytes.toString("base64")}`,
        );
      } catch {
        // Unreadable is the same as absent here, and `rebuild` says so in
        // the message rather than pretending the picture was shown.
      }
    }),
  );

  return found;
}

/**
 * The attached pictures as words, for a model that cannot see them
 * (`TurnInput.describeImage`). Every image in the history, so an earlier
 * screenshot is still there to reason about; the describer caches each, so
 * this costs one vision call per picture, ever. Fails soft, like
 * `loadImages`: a picture not described is named as attached and unseen.
 */
async function describeImages(input: TurnInput): Promise<ReadonlyMap<string, string>> {
  const found = new Map<string, string>();
  if (input.supportsImages || !input.describeImage) return found;
  const wanted = new Set<string>();
  for (const event of input.history) {
    if (event.type !== "user.message") continue;
    for (const image of event.images ?? []) if (isModelImageType(image.type)) wanted.add(image.uploadId);
  }
  await Promise.all(
    [...wanted].map(async (uploadId) => {
      const text = await input.describeImage!(uploadId, input.signal).catch(() => null);
      if (text) found.set(uploadId, text);
    }),
  );
  return found;
}

/** At most this many reads in flight at once. */
const MAX_PARALLEL_CALLS = 10;

/**
 * Runs one iteration's tool calls, overlapping only what may overlap.
 *
 * Reads go together; a write or a shell command waits for the pool to drain,
 * runs alone, and finishes before anything after it starts. That is the whole
 * of the ordering guarantee, and it is the one the model's own `tool_calls`
 * array already implied: it asks for a read and an edit in that order because
 * it means them in that order.
 *
 * `results` is filled by index, never by arrival, so the array this returns is
 * in the assistant's order whatever happens underneath. The loop then appends
 * and replays it in that order -- splitting or reordering tool results trains
 * the model out of asking for parallel calls at all (`documentation/solutions.md` §7).
 *
 * The cap drains the whole pool rather than freeing one slot at a time. With
 * a ceiling of ten and a model that asks for a handful, the branch is close to
 * unreachable; a fair queue would be more machinery than the case deserves.
 */
async function dispatch(
  calls: readonly ToolCall[],
  input: TurnInput,
): Promise<ToolOutcome[]> {
  const results: ToolOutcome[] = new Array(calls.length);
  let inFlight: Promise<void>[] = [];

  const drain = async (): Promise<void> => {
    if (inFlight.length === 0) return;
    const pending = inFlight;
    inFlight = [];
    await Promise.all(pending);
  };

  for (const [index, call] of calls.entries()) {
    const tool: AnyTool | undefined = turnTool(input, call.function.name);
    if (executionModeOf(tool) === "exclusive") {
      await drain();
      results[index] = await runTool(call, input);
      continue;
    }

    if (inFlight.length >= MAX_PARALLEL_CALLS) await drain();
    inFlight.push(
      runTool(call, input).then((result) => {
        results[index] = result;
      }),
    );
  }

  await drain();
  return results;
}

/** How many of a turn's tool-image messages stay in the conversation; older ones become their captions. */
const KEPT_IMAGE_MESSAGES = 2;

/** Marks the user messages this loop adds to carry tool images, so they can be found again. */
const TOOL_IMAGES = "Images from the tool results above";

/**
 * A tool message is text only on the wire, so pictures a tool produced
 * follow its results as one user message. Each one is sent once at full
 * size; after the next two such messages it is replaced by its caption, so
 * a long browsing turn does not resend every screenshot it ever took.
 */
export function showToolImages(messages: ChatMessage[], results: readonly ToolOutcome[]): void {
  const parts: UserContentPart[] = [];
  for (const result of results) {
    for (const image of result.images ?? []) {
      parts.push({ type: "text", text: `${image.path} (from tool call ${result.toolUseId}):` });
      parts.push({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } });
    }
  }
  if (parts.length === 0) return;
  messages.push({ role: "user", content: [{ type: "text", text: `${TOOL_IMAGES}:` }, ...parts] });
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user" || typeof message.content === "string") continue;
    const first = message.content[0];
    if (first?.type !== "text" || !first.text.startsWith(TOOL_IMAGES)) continue;
    if (++kept <= KEPT_IMAGE_MESSAGES) continue;
    if (!message.content.some((part) => part.type === "image_url")) break;
    messages[i] = {
      role: "user",
      content: `${TOOL_IMAGES} (no longer shown): ${message.content
        .filter((part): part is TextPart => part.type === "text")
        .slice(1)
        .map((part) => part.text.replace(/:$/, ""))
        .join("; ")}`,
    };
  }
}

/** For the event payload and the UI. The wire always gets the raw string. */
function parseInput(args: string): unknown {
  try {
    return JSON.parse(args);
  } catch {
    return null;
  }
}
