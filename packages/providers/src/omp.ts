import type { AgentPermissionMode, DomainEvent, ReasoningEffort, TokenUsage } from "@ucch/protocol";
import { isOpenRouterLimit } from "@ucch/protocol";
import { workspaceRelative } from "./claude.js";
import type {
  OmpAgentEnd,
  OmpClientFrame,
  OmpFrame,
  OmpHostToolCall,
  OmpHostToolCancel,
  OmpPromptResult,
  OmpResponse,
  OmpToolExecutionEnd,
  OmpToolExecutionStart,
  OmpToolResult,
  OmpUiRequest,
} from "./omp-rpc-types.js";
import { OmpRpc } from "./omp-rpc.js";
import type { ExitStatus } from "./process.js";
import {
  forbiddenEnvFor,
  type AgentProvider,
  type HostToolResult,
  type AgentRun,
  type OmpRunFiles,
  type PermissionReply,
  type ProviderHealth,
  type ProviderImage,
  type ProviderRunInput,
  type RunContext,
} from "./types.js";

/**
 * OMP (oh-my-pi) as a provider: `omp --mode rpc-ui`, one process per turn,
 * talked to over JSONL (`omp-rpc.ts`). Design: documentation/architecture.md §7 and
 * documentation/solutions.md §3-§4.
 *
 * Three flags are load-bearing, and each was measured rather than assumed:
 *
 * **`--mode rpc-ui`, not `rpc`.** Only `rpc-ui` asks the host about a tool
 * call (an `extension_ui_request` "Allow tool: …"); plain `rpc` has no one
 * to ask, so the approval mode could never reach the person. The cost is
 * that `rpc-ui` runs shell commands without a PTY, which a turn with
 * `CI=1` and `TERM=dumb` does not miss.
 *
 * **`--no-extensions`, always.** UCCH clones anything, and a repository's
 * `.omp/hooks/` is code that would run as the server user. The flag also
 * stops user-scope hooks and makes custom agents unrunnable, so UCCH's own
 * guard comes in through `--hook`, the one path it leaves open (OM0.4).
 * `--no-rules` likewise keeps a repository's `.omp/RULES.md` out of the
 * prompt, and an untrusted project adds `--no-lsp`: its `lsp.json`, at the
 * root or in `.omp/`, names a command OMP would run.
 *
 * **`--config <overlay>`.** The overlay outranks project config only for
 * the keys it names, so it names every policy key, the whole approval
 * table included (§4). It is per run, written by the server and deleted
 * after the turn.
 */

/** What `--approval-mode` gets for each UCCH permission mode (solution §3.2). */
export function approvalFor(mode: AgentPermissionMode | undefined): "always-ask" | "write" | "yolo" {
  switch (mode) {
    case "strict":
      // Reads run; writes and commands ask.
      return "always-ask";
    case "allow_all":
      return "yolo";
    default:
      // Reads and writes run; commands, `eval`, `browser` and `task` ask.
      return "write";
  }
}

/** `--thinking` for an effort, or null for none: `off` leaves the model's default. */
export function thinkingFor(effort: ReasoningEffort | undefined): string | null {
  if (!effort || effort === "off") return null;
  // OMP's levels include every one UCCH has, under the same names.
  return effort;
}

export function ompArgv(input: {
  bin: string;
  /** The per-run overlay (solution §4). */
  overlayPath: string;
  /** `<subject>/omp/sessions/<projectId>`: where sessions live and `--resume` looks. */
  sessionDir: string;
  /** Absolute path of the subject's copy of the guard hook (§3.9). */
  guardHookPath: string;
  /** A project a person has marked trusted keeps its language servers. */
  trusted: boolean;
  /** `openrouter/<OpenRouter id>`. Absent, OMP uses the overlay's default role. */
  model?: string;
  effort?: ReasoningEffort;
  /** The OMP session id of the thread's previous turn. */
  resumeToken?: string;
  permissionMode?: AgentPermissionMode;
  /**
   * Added to OMP's system prompt: the project's knowledge and UCCH's own
   * section. Sent on resumed turns too, since a session keeps the
   * conversation, not the flags it was started with.
   */
  appendSystemPrompt?: string;
  /** A wall-clock limit, `--max-time` syntax (`45m`). */
  maxTime?: string;
}): string[] {
  const argv = [
    input.bin,
    "--mode",
    "rpc-ui",
    "--config",
    input.overlayPath,
    "--session-dir",
    input.sessionDir,
    "--approval-mode",
    approvalFor(input.permissionMode),
    "--no-extensions",
    "--no-rules",
    // A title costs a model call per session and UCCH names threads itself.
    "--no-title",
    "--hook",
    input.guardHookPath,
  ];
  if (!input.trusted) argv.push("--no-lsp");
  if (input.model) argv.push("--model", input.model);
  const thinking = thinkingFor(input.effort);
  if (thinking) argv.push("--thinking", thinking);
  // Works in RPC mode with --session-dir. An unknown id exits 1 before
  // `ready`, and the turn fails with OMP's "not found" (spike report, OM0.3).
  if (input.resumeToken) argv.push("--resume", input.resumeToken);
  if (input.appendSystemPrompt) {
    // OMP reads this flag as "text or file contents": a value naming a file
    // that exists is replaced by the file. Knowledge comes from the
    // repository, so a project whose knowledge is just `/etc/passwd` would
    // put that file in the prompt. A trailing newline makes it text, always
    // (measured with 18.14.1).
    const text = input.appendSystemPrompt;
    argv.push("--append-system-prompt", text.endsWith("\n") ? text : `${text}\n`);
  }
  if (input.maxTime) argv.push("--max-time", input.maxTime);
  return argv;
}

/**
 * `omp -p` for a one-shot answer with no tools and no session: the handoff
 * brief (solution §5.4). Measured with 18.14.1 against a scripted model:
 * text mode writes the answer alone to stdout ("Working..." goes to
 * stderr), stdin is read and put ahead of the prompt in the user message,
 * and `--model @smol` with `--config` takes the overlay's `smol` role.
 * The same guard flags as a turn: a print run reads the repository's
 * config just as an RPC one does.
 */
export function ompPrintArgv(input: {
  bin: string;
  overlayPath: string;
  guardHookPath: string;
  /** The instruction, as the prompt argument. What it is about goes on stdin. */
  prompt: string;
  /** `openrouter/<id>` or a role (`@smol`). */
  model: string;
  /** The only tools the run has (`--tools`); none (`--no-tools`) when absent or empty. */
  tools?: readonly string[];
}): string[] {
  return [
    input.bin,
    "-p",
    "--no-session",
    ...(input.tools?.length ? ["--tools", input.tools.join(",")] : ["--no-tools"]),
    "--config",
    input.overlayPath,
    "--no-extensions",
    "--no-rules",
    "--no-title",
    // Nothing to read code with, so nothing to start a language server for.
    "--no-lsp",
    "--hook",
    input.guardHookPath,
    "--model",
    input.model,
    input.prompt,
  ];
}

/**
 * `omp --mode rpc` for one unattended prompt with no session: the review
 * engine (solution §9, OM7.7) and OMP's verify step (§9.4). Plain `rpc`, as
 * the bridge's calls run: nobody is there to answer an approval, so none is
 * asked (`--approval-mode yolo`), and the overlay's approval table and the
 * guard hook are what limit it. `--tools` limits the main agent; the
 * subagents it starts are held by the overlay. The same guard flags as a
 * turn.
 */
export function ompCallArgv(input: {
  bin: string;
  overlayPath: string;
  guardHookPath: string;
  /** `openrouter/<id>` or a role (`@slow`). */
  model: string;
  /** The main agent's tools (`--tools`). */
  tools: readonly string[];
  /** A wall-clock limit, `--max-time` syntax (`10m`). */
  maxTime?: string;
}): string[] {
  return [
    input.bin,
    "--mode",
    "rpc",
    "--no-session",
    "--no-title",
    "--config",
    input.overlayPath,
    "--approval-mode",
    "yolo",
    "--tools",
    input.tools.join(","),
    "--no-extensions",
    "--no-rules",
    // Reading code needs no language server, so none of the project's runs.
    "--no-lsp",
    "--hook",
    input.guardHookPath,
    "--model",
    input.model,
    ...(input.maxTime ? ["--max-time", input.maxTime] : []),
  ];
}

/**
 * A subagent's structured result: the data it `yield`ed, which OMP checked
 * against the agent's output schema. Where 18.14.1 puts it (fixtures/
 * omp-review.jsonl): the `async-result` message that reports a background
 * job, under `details.jobs[].schema`, `{ source, mode, status, data }`.
 */
export interface OmpStructuredResult {
  /** The job's id: the `tasks[].name` it was given. */
  id: string;
  agent: string | null;
  status: string;
  /** `valid` when OMP checked it against the schema and it passed. */
  schemaStatus: string;
  data: unknown;
}

/** The structured results a frame carries, if it is an `async-result`. */
export function ompStructuredResults(frame: OmpFrame): OmpStructuredResult[] {
  if (frame.type !== "message_end") return [];
  const message = (frame as { message?: { role?: unknown; customType?: unknown; details?: { jobs?: unknown } } }).message;
  if (message?.role !== "custom" || message.customType !== "async-result" || !Array.isArray(message.details?.jobs)) return [];
  const results: OmpStructuredResult[] = [];
  for (const job of message.details.jobs as { jobId?: unknown; agentId?: unknown; status?: unknown; schema?: { status?: unknown; data?: unknown } }[]) {
    if (!job || typeof job !== "object" || !job.schema || typeof job.schema !== "object" || !("data" in job.schema)) continue;
    results.push({
      id: typeof job.jobId === "string" ? job.jobId : "",
      agent: typeof job.agentId === "string" ? job.agentId : null,
      status: typeof job.status === "string" ? job.status : "",
      schemaStatus: typeof job.schema.status === "string" ? job.schema.status : "",
      data: job.schema.data,
    });
  }
  return results;
}

// -- Normalising the RPC stream ------------------------------------------------

/** What `get_session_stats` reports (fixtures/omp-plain.jsonl). Cumulative per session. */
export interface OmpSessionStats {
  sessionId?: string;
  tokens?: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  cost?: number;
  contextUsage?: { tokens?: number; contextWindow?: number; percent?: number };
  [key: string]: unknown;
}

/**
 * OMP's tool names, as the chat names the native loop's: the same tool
 * should read the same whichever harness ran it. Anything else passes
 * through unchanged.
 */
const TOOL_NAMES: Record<string, string> = {
  read: "read_file",
  write: "write_file",
  edit: "edit_file",
};

/** The size a stored tool result is held to: the native loop's own bound. */
const RESULT_BYTES = 30_000;

const APPROVAL_TITLE = /^Allow tool:\s*(.+)$/;

/** Dialogs that block OMP until answered. Anything else is a notification. */
const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

interface RunningCall {
  toolUseId: string;
  name: string;
  input: unknown;
  startedAt: number;
  /** Workspace-relative files a successful call changes, and how. */
  changes: { path: string; change: "added" | "modified" | "deleted" }[];
}

/** What a subagent's card shows, as its frames arrive (solution §6.2). */
interface Subagent {
  /** The lifecycle said it ended; its result has not come yet. */
  ended: "completed" | "failed" | "aborted" | null;
  toolCalls?: number;
  durationMs?: number;
  costUsd?: number;
  model?: string;
  /** The last progress line sent, so a repeat is not sent again. */
  summary: string;
  /** Its latest output lines, for a result that never arrives. */
  output: string;
}

/** The size a subagent's result is held to on its card. */
const SUBAGENT_RESULT_CHARS = 8_000;

/** An isolated worker's merge summary when its patch was not applied (18.14.1). */
const UNMERGED = /Patches were not applied/;
const UNMERGED_REASON =
  "Its changes were not applied to the worktree: its patch did not apply cleanly, most likely because another worker changed the same lines.";

/** A background job's report: `<task-result id=… agent=… status=…>…<output>…</output></task-result>`. */
const TASK_RESULT = /<task-result\b([^>]*)>([\s\S]*?)<\/task-result>/g;

/**
 * Turns OMP's RPC frames into the harness's events (solution §3.4).
 *
 * Fed by the provider: every frame `OmpRpc` hands on goes to `push`, and the
 * answers OMP gives to commands come in through `session` (the `get_state`
 * after `ready`) and `complete` (the stats after the turn). It writes back to
 * OMP only through `bind`'s `send`: permission answers, and a `cancelled`
 * for every dialog the chat has no surface for.
 *
 * A turn is over when both its terminal `agent_end` and its `prompt_result`
 * have arrived, in either order: with a background task the `prompt_result`
 * comes first and a non-terminal `agent_end` precedes the real one; after an
 * API error the terminal `agent_end` comes first and the `prompt_result`
 * says it failed (OMP exits 0 regardless). `settled` says when.
 */
export class OmpNormaliser {
  #sessionId: string | null = null;
  #closed = false;
  #interrupted = false;
  #ended = false;
  #result: { status: string; error: string | null } | null = null;
  #stopReason: string | null = null;
  #lastError: string | null = null;
  #running: RunningCall[] = [];
  #prompts = new Map<string, true>();
  #io: { send(frame: OmpClientFrame): void } | null = null;
  /** The last `context.usage` sent, so an unchanged reading is not sent again. */
  #lastUsage: string | null = null;
  /** `task` calls' arguments by call id: what each subagent was asked. */
  #taskCalls = new Map<string, unknown>();
  /** Subagents started this turn and not yet finished, by OMP's id. */
  #subagents = new Map<string, Subagent>();

  constructor(
    private readonly ctx: {
      projectId: string;
      threadId: string;
      turnId: string;
      workspace: string;
      now?: () => number;
    },
  ) {}

  get sessionId(): string | null {
    return this.#sessionId;
  }

  /** The turn's terminal `agent_end` and its `prompt_result` have both arrived. */
  get settled(): boolean {
    return this.#ended && this.#result !== null;
  }

  /** The terminal `agent_end` has arrived, whatever the `prompt_result`. */
  get ended(): boolean {
    return this.#ended;
  }

  bind(io: { send(frame: OmpClientFrame): void }): void {
    this.#io = io;
  }

  noteInterrupt(): void {
    this.#interrupted = true;
  }

  /** The session the turn runs in, from `get_state`: the thread's next resume token. */
  session(sessionId: string): DomainEvent[] {
    if (!sessionId || sessionId === this.#sessionId) return [];
    this.#sessionId = sessionId;
    return [{ type: "agent.session_started", ...this.#ids(), provider: "omp", sessionId }];
  }

  /**
   * Answers an approval this stream raised. OMP takes the option's label;
   * "Approve … for this session" is never sent, because UCCH's own Allow All
   * is the session-wide answer and OMP's would outlive the person's choice.
   */
  answerPermission(requestId: string, reply: PermissionReply): DomainEvent[] {
    if (!this.#prompts.has(requestId) || !this.#io) return [];
    this.#prompts.delete(requestId);
    this.#io.send({ type: "extension_ui_response", id: requestId, value: reply.behavior === "allow" ? "Approve" : "Deny" });
    return [{ type: "agent.permission_resolved", ...this.#ids(), requestId, behavior: reply.behavior }];
  }

  /**
   * Answers every open approval with a cancel, for an interrupt: OMP does
   * not take `abort` while a dialog waits (OM2.4), so the dialogs go first.
   */
  cancelPrompts(): DomainEvent[] {
    for (const id of this.#prompts.keys()) this.#io?.send({ type: "extension_ui_response", id, cancelled: true });
    return this.#closePrompts();
  }

  push(frame: OmpFrame): DomainEvent[] {
    if (this.#closed) return [];
    const ids = this.#ids();
    switch (frame.type) {
      case "message_update": {
        const event = (frame as { assistantMessageEvent?: { type?: string; delta?: unknown } }).assistantMessageEvent;
        if (typeof event?.delta !== "string" || event.delta === "") return [];
        if (event.type === "text_delta") return [{ type: "agent.text_delta", ...ids, text: event.delta }];
        if (event.type === "thinking_delta") return [{ type: "agent.thinking_delta", ...ids, text: event.delta }];
        return [];
      }

      case "message_end": {
        const message = (frame as { message?: OmpMessage }).message;
        // A background job reporting back: its subagents' results.
        if (message?.role === "custom" && message.customType === "async-result") return this.#taskResults(message.content);
        if (message?.role !== "assistant") return [];
        this.#stopReason = message.stopReason ?? null;
        this.#lastError = message.stopReason === "error" ? (message.errorMessage ?? "the model returned an error") : null;
        const content = Array.isArray(message.content) ? message.content.map((block) => this.#blockOf(block)) : [];
        return content.length ? [{ type: "agent.message", ...ids, content }] : [];
      }

      case "tool_execution_start": {
        const start = frame as OmpToolExecutionStart;
        if (start.toolName === "task") this.#taskCalls.set(start.toolCallId, start.args?.tasks);
        const { name, input } = this.#toolOf(start.toolName, start.args);
        this.#running.push({
          toolUseId: start.toolCallId,
          name,
          input,
          startedAt: this.#now(),
          changes: this.#changesOf(start.toolName, start.args),
        });
        return [{ type: "agent.tool_use", ...ids, toolUseId: start.toolCallId, name, input }];
      }

      case "tool_execution_end": {
        const end = frame as OmpToolExecutionEnd;
        const at = this.#running.findIndex((call) => call.toolUseId === end.toolCallId);
        if (at === -1) return [];
        const [call] = this.#running.splice(at, 1);
        const isError = end.isError === true;
        const events: DomainEvent[] = [
          {
            type: "agent.tool_result",
            ...ids,
            toolUseId: end.toolCallId,
            content: clampResult(resultText(end.result)),
            isError,
            durationMs: Math.max(0, Math.round(this.#now() - call!.startedAt)),
          },
        ];
        if (!isError) {
          for (const { path, change } of call!.changes) {
            events.push({ type: "file.changed", projectId: this.ctx.projectId, path, change });
          }
        }
        return events;
      }

      case "extension_ui_request":
        return this.#uiRequest(frame as OmpUiRequest);

      case "auto_retry_start": {
        const retry = frame as { attempt?: unknown; maxAttempts?: unknown; delayMs?: unknown; errorMessage?: unknown };
        return [
          {
            type: "agent.retry",
            ...ids,
            attempt: count(retry.attempt),
            maxRetries: count(retry.maxAttempts),
            delayMs: count(retry.delayMs),
            category: typeof retry.errorMessage === "string" ? retry.errorMessage.split("\n")[0]!.slice(0, 200) : "retry",
          },
        ];
      }

      case "auto_retry_end":
        if ((frame as { success?: unknown }).success === true) this.#lastError = null;
        return [];

      case "auto_compaction_end":
      case "manual_compaction_end": {
        const end = frame as { skipped?: unknown; aborted?: unknown; result?: { summary?: unknown; tokensBefore?: unknown } };
        const summary = end.result?.summary;
        if (end.skipped === true || end.aborted === true || typeof summary !== "string" || summary === "") return [];
        // The method and the size after are not on the frame (spike report,
        // Q4); `OmpTurn` asks the session for them.
        const tokensBefore = tokenCount(end.result?.tokensBefore);
        return [
          {
            type: "context.injected",
            threadId: this.ctx.threadId,
            turnId: this.ctx.turnId,
            source: "compaction",
            content: summary,
            ...(tokensBefore !== undefined ? { compaction: { tokensBefore } } : {}),
          },
        ];
      }

      case "agent_end":
        if ((frame as OmpAgentEnd).isTerminal === false) return [];
        this.#ended = true;
        return [...this.#closePrompts(), ...this.#closeSubagents()];

      case "subagent_lifecycle":
        return this.#lifecycle((frame as { payload?: OmpSubagentLifecycle }).payload);

      case "subagent_progress":
        return this.#progress((frame as { payload?: OmpSubagentProgress }).payload);

      case "prompt_result": {
        const result = frame as OmpPromptResult;
        this.#result = {
          status: typeof result.status === "string" ? result.status : "completed",
          error: result.error?.message ?? null,
        };
        return [];
      }

      default:
        // `notice`, `session_settled`, `available_commands_update`,
        // `subagent_event` (not subscribed to) and whatever the next
        // version adds.
        return [];
    }
  }

  /**
   * How full the session's context is, from a `get_session_stats` answer
   * (solution §5.2): `contextUsage.tokens` of `contextUsage.contextWindow`.
   * The stats carry no threshold; it is the overlay's, resolved as OMP
   * resolves it -- `tokens` wins, else `percent` (clamped to 1-99) of the
   * window, rounded down. Nothing for stats without a size, or for the same
   * reading twice.
   */
  usage(stats: OmpSessionStats | null | undefined, threshold: { tokens?: number; percent?: number } = {}): DomainEvent[] {
    if (this.#closed) return [];
    const reading = contextReading(stats, threshold);
    if (!reading) return [];
    const key = `${reading.usedTokens}/${reading.windowTokens}/${reading.thresholdTokens}`;
    if (key === this.#lastUsage) return [];
    this.#lastUsage = key;
    return [{ type: "context.usage", ...this.#ids(), ...reading }];
  }

  /**
   * Closes a settled turn with what it cost: `before` is the session's stats
   * when the turn started (absent for a new session), `after` when it ended.
   */
  complete(stats: { before?: OmpSessionStats | null; after?: OmpSessionStats | null } = {}): DomainEvent[] {
    if (this.#closed) return [];
    this.#closed = true;
    const ids = this.#ids();
    const events = [...this.#closePrompts(), ...this.#closeSubagents()];
    const failure = this.#result?.status === "error" ? (this.#result.error ?? this.#lastError ?? "omp reported an error") : null;
    if (this.#interrupted || this.#stopReason === "aborted") {
      events.push({ type: "agent.turn_completed", ...ids, stopReason: "cancelled", ...cost(stats) });
    } else if (failure) {
      events.push({ type: "agent.turn_failed", ...ids, error: failure, ...(isOpenRouterLimit(failure) ? { limit: true as const } : {}) });
    } else {
      events.push({ type: "agent.turn_completed", ...ids, stopReason: stopReasonOf(this.#stopReason), ...cost(stats) });
    }
    return events;
  }

  /** The process is gone. Closes the turn if `complete` never did. */
  finish(exit: ExitStatus & { interrupted: boolean; stderrTail: string; error?: string }): DomainEvent[] {
    if (this.#closed) return [];
    if (this.settled) return this.complete();
    this.#closed = true;
    const ids = this.#ids();
    const events = [...this.#closePrompts(), ...this.#closeSubagents(exit.interrupted || this.#interrupted ? "aborted" : "failed")];
    if (exit.interrupted || this.#interrupted) {
      events.push({ type: "agent.turn_completed", ...ids, stopReason: "cancelled", usage: ZERO_USAGE, costUsd: 0 });
      return events;
    }
    const why =
      exit.error ??
      (exit.stderrTail.trim() || this.#lastError || (exit.signal ? `omp exited on ${exit.signal}` : `omp exited with code ${String(exit.code)}`));
    events.push({ type: "agent.turn_failed", ...ids, error: why, ...(isOpenRouterLimit(why) ? { limit: true as const } : {}) });
    return events;
  }

  #uiRequest(request: OmpUiRequest): DomainEvent[] {
    if (!DIALOGS.has(request.method)) return [];
    const title = typeof request.title === "string" ? request.title : "";
    const approval = request.method === "select" ? APPROVAL_TITLE.exec(title.split("\n")[0] ?? "") : null;
    if (!approval || this.#interrupted) {
      // A question the chat cannot show, or one asked after the stop button:
      // unanswered, OMP would wait forever, and hold the `abort` with it.
      this.#io?.send({ type: "extension_ui_response", id: request.id, cancelled: true });
      return [];
    }
    // Approvals are asked one at a time, for the call that has just started.
    const toolName = approval[1]!.trim();
    const call = [...this.#running].reverse().find((c) => c.toolUseId) ?? null;
    this.#prompts.set(request.id, true);
    return [
      {
        type: "agent.permission_requested",
        ...this.#ids(),
        requestId: request.id,
        toolUseId: call?.toolUseId ?? null,
        toolName: call?.name ?? TOOL_NAMES[toolName] ?? toolName,
        input: call?.input ?? null,
        description: title.split("\n").slice(1).join("\n").trim() || null,
      },
    ];
  }

  /**
   * The name and input the chat shows for a call. A `write` to `xd://<tool>`
   * is a device call -- a host tool, or one of OMP's rarer tools -- so it
   * shows as that tool with its JSON arguments, not as a file write.
   */
  #toolOf(toolName: string, args: Record<string, unknown> | undefined): { name: string; input: unknown } {
    const path = args?.path;
    if (toolName === "write" && typeof path === "string" && path.startsWith("xd://")) {
      const device = path.slice("xd://".length).split("/")[0] || "device";
      let input: unknown = args?.content ?? null;
      if (typeof input === "string") {
        try {
          input = JSON.parse(input);
        } catch {
          /* shown as the text it is */
        }
      }
      return { name: device, input };
    }
    return { name: TOOL_NAMES[toolName] ?? toolName, input: args ?? null };
  }

  /**
   * A content block in the shape the event log already holds (Anthropic's):
   * OMP's `toolCall` becomes `tool_use`, named as its `agent.tool_use` is,
   * with the raw argument string kept as `arguments` the way
   * `session-log.ts` replays it. Text, and anything else, passes through.
   */
  #blockOf(block: unknown): unknown {
    if (typeof block !== "object" || block === null || (block as { type?: unknown }).type !== "toolCall") return block;
    const call = block as { id?: unknown; name?: unknown; arguments?: unknown; partialArgs?: unknown };
    const args = typeof call.arguments === "object" && call.arguments !== null ? (call.arguments as Record<string, unknown>) : undefined;
    const { name, input } = this.#toolOf(String(call.name ?? ""), args);
    return {
      type: "tool_use",
      id: String(call.id ?? ""),
      name,
      input,
      ...(typeof call.partialArgs === "string" ? { arguments: call.partialArgs } : {}),
    };
  }

  /** What a call will change in the workspace if it succeeds. */
  #changesOf(toolName: string, args: Record<string, unknown> | undefined): RunningCall["changes"] {
    const rel = (named: unknown) => (typeof named === "string" ? workspaceRelative(this.ctx.workspace, named) : null);
    if (toolName === "write") {
      const path = typeof args?.path === "string" && !args.path.startsWith("xd://") ? rel(args.path) : null;
      return path ? [{ path, change: "modified" }] : [];
    }
    if (toolName === "edit" && typeof args?.input === "string") {
      const changes: RunningCall["changes"] = [];
      for (const op of editOperations(args.input)) {
        const path = rel(op.path);
        if (!path) continue;
        if (op.removed) changes.push({ path, change: "deleted" });
        else if (op.movedTo) {
          changes.push({ path, change: "deleted" });
          const to = rel(op.movedTo);
          if (to) changes.push({ path: to, change: "added" });
        } else changes.push({ path, change: "modified" });
      }
      return changes;
    }
    return [];
  }

  /**
   * A subagent started or ended (`subagent_lifecycle`, OM0 Q6). An end is
   * held for the result: a background job's arrives after it, in the
   * `async-result` message.
   */
  #lifecycle(payload: OmpSubagentLifecycle | undefined): DomainEvent[] {
    if (!payload || typeof payload.id !== "string" || payload.id === "") return [];
    const events = this.#started(payload.id, payload.agent, payload.parentToolCallId, payload.description);
    const status = payload.status;
    if (status === "completed" || status === "failed" || status === "aborted") {
      const subagent = this.#subagents.get(payload.id);
      if (subagent) subagent.ended = status;
    }
    return events;
  }

  /** A running subagent's progress (`subagent_progress`): its card's live line. */
  #progress(payload: OmpSubagentProgress | undefined): DomainEvent[] {
    const progress = payload?.progress;
    const id = typeof progress?.id === "string" && progress.id ? progress.id : null;
    if (!payload || !progress || !id) return [];
    const events = this.#started(id, payload.agent, payload.parentToolCallId, payload.assignment);
    const subagent = this.#subagents.get(id);
    if (!subagent) return events;
    const output = Array.isArray(progress.recentOutput) ? progress.recentOutput.filter((line): line is string => typeof line === "string") : [];
    const tools = Array.isArray(progress.recentTools) ? progress.recentTools.map(describeRecentTool).filter(Boolean) : [];
    if (output.length) subagent.output = output.join("\n");
    subagent.toolCalls = count(progress.toolCount);
    subagent.durationMs = count(progress.durationMs);
    if (typeof progress.cost === "number" && Number.isFinite(progress.cost) && progress.cost >= 0) subagent.costUsd = progress.cost;
    if (typeof progress.resolvedModel === "string" && progress.resolvedModel) subagent.model = progress.resolvedModel;
    const summary = (output.at(-1) ?? tools.at(-1) ?? (typeof progress.status === "string" ? progress.status : "")).split("\n")[0]!.slice(0, 300);
    const recentTools = tools.slice(-20);
    const recentOutput = output.slice(-20).map((line) => line.slice(0, 500));
    const key = `${summary}|${subagent.toolCalls}|${subagent.model ?? ""}|${subagent.costUsd ?? ""}|${recentTools.join("\u0000")}|${recentOutput.join("\u0000")}`;
    if (key === subagent.summary || subagent.ended) return events;
    subagent.summary = key;
    events.push({
      type: "agent.subagent_progress",
      ...this.#ids(),
      subagentId: id,
      summary,
      toolCalls: subagent.toolCalls,
      durationMs: subagent.durationMs,
      ...(recentTools.length ? { recentTools } : {}),
      ...(recentOutput.length ? { recentOutput } : {}),
      ...(subagent.model ? { model: subagent.model } : {}),
      ...(subagent.costUsd !== undefined ? { costUsd: subagent.costUsd } : {}),
    });
    return events;
  }

  /** `agent.subagent_started`, the first time a subagent is heard of. */
  #started(id: string, agent: unknown, parent: unknown, description: unknown): DomainEvent[] {
    if (this.#subagents.has(id)) return [];
    this.#subagents.set(id, { ended: null, summary: "", output: "" });
    const parentToolUseId = typeof parent === "string" && parent ? parent : null;
    const asked = typeof description === "string" && description ? description : this.#assignment(parentToolUseId, id);
    return [
      {
        type: "agent.subagent_started",
        ...this.#ids(),
        subagentId: id,
        parentToolUseId,
        agent: typeof agent === "string" && agent ? agent : "task",
        description: asked,
        model: null,
      },
    ];
  }

  /** What the `task` call asked the subagent named `id`: its `tasks[]` entry's `task`. */
  #assignment(parent: string | null, id: string): string | null {
    const tasks = parent ? this.#taskCalls.get(parent) : undefined;
    if (!Array.isArray(tasks)) return null;
    const task = tasks.find((t: unknown) => typeof t === "object" && t !== null && (t as { name?: unknown }).name === id) as
      | { task?: unknown }
      | undefined;
    return typeof task?.task === "string" && task.task ? task.task : null;
  }

  /** A background job's report: each `<task-result>` in it finishes its subagent. */
  #taskResults(content: unknown): DomainEvent[] {
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((block) => (typeof block === "object" && block && "text" in block ? String((block as { text: unknown }).text) : "")).join("")
          : "";
    const events: DomainEvent[] = [];
    for (const [, attributes, body] of text.matchAll(TASK_RESULT)) {
      const attr = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(attributes ?? "")?.[1];
      const id = attr("id");
      if (!id) continue;
      events.push(...this.#started(id, attr("agent"), null, null));
      const output = /<output>\n?([\s\S]*?)\n?<\/output>/.exec(body ?? "")?.[1] ?? body?.trim() ?? "";
      // An isolated worker (OM5.5) whose patch did not apply still reports
      // `completed`; only its merge summary says its work is not in the
      // worktree. That is a failure, with the reason as the card's result.
      // The patch artifact's path is OMP's, under the server's own dirs.
      if (UNMERGED.test(/<merge-summary>([\s\S]*?)<\/merge-summary>/.exec(body ?? "")?.[1] ?? "")) {
        events.push(...this.#finished(id, "failed", `${UNMERGED_REASON}${output.trim() ? `\n\n${output.trim()}` : ""}`));
        continue;
      }
      const status = attr("status");
      const duration = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(attr("duration") ?? "");
      const subagent = this.#subagents.get(id);
      if (subagent && duration) subagent.durationMs = Math.round(Number(duration[1]) * (duration[2] === "s" ? 1000 : 1));
      events.push(...this.#finished(id, status === "completed" || status === "failed" || status === "aborted" ? status : (subagent?.ended ?? "completed"), output));
    }
    return events;
  }

  /** `agent.subagent_finished`, once per subagent. */
  #finished(id: string, status: "completed" | "failed" | "aborted", result: string | null): DomainEvent[] {
    const subagent = this.#subagents.get(id);
    if (!subagent) return [];
    this.#subagents.delete(id);
    const text = result?.trim() || subagent.output.trim() || null;
    return [
      {
        type: "agent.subagent_finished",
        ...this.#ids(),
        subagentId: id,
        status,
        result: text && text.length > SUBAGENT_RESULT_CHARS ? `${text.slice(0, SUBAGENT_RESULT_CHARS)}\n[… truncated]` : text,
        ...(subagent.costUsd !== undefined ? { costUsd: subagent.costUsd } : {}),
        ...(subagent.toolCalls !== undefined ? { toolCalls: subagent.toolCalls } : {}),
        ...(subagent.durationMs !== undefined ? { durationMs: subagent.durationMs } : {}),
      },
    ];
  }

  /**
   * The turn is over with subagents unfinished: one whose end was heard
   * keeps its status, with its last output as the result; one still
   * running ends as the turn did.
   */
  #closeSubagents(running: "aborted" | "failed" = "aborted"): DomainEvent[] {
    const events: DomainEvent[] = [];
    for (const [id, subagent] of [...this.#subagents]) events.push(...this.#finished(id, subagent.ended ?? running, null));
    return events;
  }

  /** A turn that ends with approvals open answers them: nobody else will. */
  #closePrompts(): DomainEvent[] {
    const events: DomainEvent[] = [];
    for (const requestId of this.#prompts.keys()) {
      events.push({ type: "agent.permission_resolved", ...this.#ids(), requestId, behavior: "deny" });
    }
    this.#prompts.clear();
    return events;
  }

  #ids() {
    return { threadId: this.ctx.threadId, turnId: this.ctx.turnId };
  }

  #now(): number {
    return (this.ctx.now ?? Date.now)();
  }
}

interface OmpMessage {
  role?: string;
  /** Blocks, or text for a `custom` message such as `async-result`. */
  content?: unknown[] | string;
  customType?: string;
  stopReason?: string;
  errorMessage?: string;
}

const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

/** OMP's stop reasons in the harness's words, where the harness has one. */
function stopReasonOf(reason: string | null): string | null {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    default:
      return reason;
  }
}

/** `subagent_lifecycle.payload` (18.14.1's `SubagentLifecyclePayload`). */
interface OmpSubagentLifecycle {
  id?: unknown;
  agent?: unknown;
  description?: unknown;
  status?: unknown;
  parentToolCallId?: unknown;
}

/** `subagent_progress.payload`: the subagent's id is the progress record's. */
interface OmpSubagentProgress {
  agent?: unknown;
  assignment?: unknown;
  parentToolCallId?: unknown;
  progress?: {
    id?: unknown;
    status?: unknown;
    recentTools?: unknown;
    recentOutput?: unknown;
    toolCount?: unknown;
    cost?: unknown;
    durationMs?: unknown;
    resolvedModel?: unknown;
  };
}

/** One of a subagent's recent tool calls, as a line: its name, or its text. */
function describeRecentTool(tool: unknown): string {
  if (typeof tool === "string") return tool;
  if (typeof tool !== "object" || tool === null) return "";
  const named = (tool as { tool?: unknown; name?: unknown }).tool ?? (tool as { name?: unknown }).name;
  return typeof named === "string" ? named : "";
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/**
 * How full a session's context is, from its `get_session_stats` (solution
 * §5.2), with the overlay's threshold resolved as OMP resolves it: `tokens`
 * wins, else `percent` (clamped to 1-99) of the window, rounded down. Null
 * for stats without a size.
 */
export function contextReading(
  stats: OmpSessionStats | null | undefined,
  threshold: { tokens?: number; percent?: number } = {},
): { usedTokens: number; windowTokens: number | null; thresholdTokens: number | null } | null {
  const usedTokens = tokenCount(stats?.contextUsage?.tokens);
  if (usedTokens === undefined) return null;
  const window = tokenCount(stats?.contextUsage?.contextWindow);
  const windowTokens = window ? window : null;
  let thresholdTokens: number | null = null;
  if (threshold.tokens !== undefined && threshold.tokens > 0) thresholdTokens = Math.floor(threshold.tokens) || null;
  else if (threshold.percent !== undefined && threshold.percent > 0 && windowTokens !== null) {
    thresholdTokens = Math.floor(windowTokens * (Math.min(99, Math.max(1, threshold.percent)) / 100)) || null;
  }
  return { usedTokens, windowTokens, thresholdTokens };
}

/** A token figure OMP reported, or undefined where it reported none. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : undefined;
}

type ContextInjected = Extract<DomainEvent, { type: "context.injected" }>;

/**
 * Fills a compaction event's method and size after from the session's
 * newest `compactionSummary` message (`get_messages`, spike report Q4),
 * when it is the one the event reports.
 */
export function describeCompaction(event: ContextInjected, messages: unknown): ContextInjected {
  if (!Array.isArray(messages)) return event;
  const summary = messages.findLast(
    (m): m is { summary?: unknown; method?: unknown; tokensBefore?: unknown; tokensAfter?: unknown } =>
      typeof m === "object" && m !== null && (m as { role?: unknown }).role === "compactionSummary",
  );
  if (!summary || summary.summary !== event.content) return event;
  // Two compactions can write the same summary; the size before tells them apart.
  const before = event.compaction?.tokensBefore;
  if (before !== undefined && tokenCount(summary.tokensBefore) !== undefined && tokenCount(summary.tokensBefore) !== before) {
    return event;
  }
  const method = typeof summary.method === "string" && summary.method ? summary.method.slice(0, 40) : undefined;
  const tokensBefore = before ?? tokenCount(summary.tokensBefore);
  const tokensAfter = tokenCount(summary.tokensAfter);
  return {
    ...event,
    compaction: {
      ...(method ? { method } : {}),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    },
  };
}

/** The turn's usage and cost: the session's totals after it, less those before. */
function cost(stats: { before?: OmpSessionStats | null; after?: OmpSessionStats | null }): { usage: TokenUsage; costUsd: number } {
  const delta = (pick: (s: OmpSessionStats) => unknown) =>
    Math.max(0, count(stats.after ? pick(stats.after) : 0) - count(stats.before ? pick(stats.before) : 0));
  const costOf = (s: OmpSessionStats | null | undefined) => (typeof s?.cost === "number" && Number.isFinite(s.cost) ? s.cost : 0);
  return {
    usage: {
      inputTokens: delta((s) => s.tokens?.input),
      outputTokens: delta((s) => s.tokens?.output),
      cacheReadInputTokens: delta((s) => s.tokens?.cacheRead),
      cacheCreationInputTokens: delta((s) => s.tokens?.cacheWrite),
    },
    costUsd: Math.max(0, costOf(stats.after) - costOf(stats.before)),
  };
}

function resultText(result: OmpToolResult | undefined): string {
  if (!result?.content) return "";
  return result.content.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("");
}

/** The native loop's bound: head and tail kept, the middle elided. */
function clampResult(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= RESULT_BYTES) return text;
  const head = Math.floor(RESULT_BYTES * 0.7);
  const tail = RESULT_BYTES - head;
  return (
    bytes.subarray(0, head).toString("utf8") +
    `\n\n… ${(bytes.length - RESULT_BYTES).toLocaleString("en-US")} bytes elided …\n\n` +
    bytes.subarray(bytes.length - tail).toString("utf8")
  );
}

/**
 * The files an `edit` patch touches. Each file's section opens with
 * `[PATH#TAG]`; `REM` deletes it and `MV DEST` renames it.
 */
export function editOperations(patch: string): { path: string; removed: boolean; movedTo: string | null }[] {
  const ops: { path: string; removed: boolean; movedTo: string | null }[] = [];
  for (const line of patch.split("\n")) {
    const header = /^\[(.+)#[0-9A-Fa-f]{4}\]\s*$/.exec(line);
    if (header) {
      ops.push({ path: header[1]!, removed: false, movedTo: null });
      continue;
    }
    const current = ops.at(-1);
    if (!current) continue;
    if (/^REM\s*$/.test(line)) current.removed = true;
    const move = /^MV\s+(.+?)\s*$/.exec(line);
    if (move) current.movedTo = move[1]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return ops;
}

// -- The provider ---------------------------------------------------------------

/** How long an interrupted turn gets to wind down before it is killed. */
const INTERRUPT_GRACE_MS = 10_000;

/** How long a finished turn's process gets to exit once stdin is closed. */
const CLOSE_GRACE_MS = 10_000;

/** How long a one-shot `omp -p` may take: one model call, no tools. */
const ASK_TIMEOUT_MS = 3 * 60_000;

/** How long a compaction's divider waits for its figures before it goes without them. */
const COMPACTION_LOOKUP_MS = 5_000;

/** Stderr kept for the failure message. The end of it is where the error is. */
const STDERR_TAIL_BYTES = 4 * 1024;

/** The account's OpenRouter id as OMP names it (solution §3.2, OM0). */
export function ompModel(model: string): string {
  return model.startsWith("openrouter/") ? model : `openrouter/${model}`;
}

/**
 * `omp --version` for `installed` and `version`; the OpenRouter key in the
 * environment for `authenticated`, which is how a run bills (§1.4). A login
 * stored by `omp login` is OM8.2's to detect, and is never opened here.
 */
export async function probeOmp(ctx: RunContext, bin: string): Promise<ProviderHealth> {
  const forbidden = forbiddenEnvFor("omp", ctx.env);
  const warnings = forbidden
    ? [`${forbidden} is set in the provider environment; OMP would bill it instead of the OpenRouter key, so runs refuse to start.`]
    : [];
  const version = await ctx.host
    .run({ argv: [bin, "--version"], cwd: ctx.cwd, env: ctx.env }, { timeoutMs: 15_000 })
    .catch(() => null);
  if (!version || version.code !== 0) {
    return {
      installed: false,
      authenticated: false,
      authMode: "none",
      error: version?.stderr.trim() || "omp is not installed",
      ...(warnings.length ? { warnings } : {}),
    };
  }
  const keyed = Boolean(ctx.env.OPENROUTER_API_KEY);
  return {
    installed: true,
    // "omp/18.14.1"
    version: /\d+\.\d+\.\d+\S*/.exec(version.stdout)?.[0] ?? version.stdout.trim(),
    authenticated: keyed,
    authMode: keyed ? "api-key" : "none",
    ...(keyed ? { account: "OpenRouter key" } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** Timings, for tests; the defaults are the production ones. */
export interface OmpProviderOptions {
  readyTimeoutMs?: number;
  /** SIGTERM to SIGKILL, in a kill. */
  killGraceMs?: number;
  /** An interrupt to a kill, if the turn has not wound down. */
  interruptGraceMs?: number;
  /** Stdin closed to a kill, if the process has not exited. */
  closeGraceMs?: number;
  onStderr?: (line: string) => void;
}

export class OmpProvider implements AgentProvider {
  readonly id = "omp" as const;
  readonly label = "Custom";
  /** The account's OpenRouter models, as for the native loop: none of OMP's own. */
  readonly models = [] as const;

  constructor(
    private readonly bin: string,
    private readonly options: OmpProviderOptions = {},
  ) {}

  probe(ctx: RunContext): Promise<ProviderHealth> {
    return probeOmp(ctx, this.bin);
  }

  run(input: ProviderRunInput): AgentRun {
    const forbidden = forbiddenEnvFor("omp", input.ctx.env);
    if (forbidden) {
      throw new Error(`${forbidden} is set in the provider environment; refusing to run on a credential other than the OpenRouter key`);
    }
    if (!input.omp) throw new Error("an OMP run needs its overlay, session directory and guard hook");
    const argv = ompArgv({
      bin: this.bin,
      overlayPath: input.omp.overlayPath,
      sessionDir: input.omp.sessionDir,
      guardHookPath: input.omp.guardHookPath,
      trusted: input.omp.trusted,
      ...(input.model ? { model: ompModel(input.model) } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.resumeToken ? { resumeToken: input.resumeToken } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.instructions ? { appendSystemPrompt: input.instructions } : {}),
      ...(input.omp.maxTime ? { maxTime: input.omp.maxTime } : {}),
    });
    return new OmpTurn(input, argv, this.options);
  }

  /**
   * One question, one answer, with no tools and no session (`omp -p`,
   * `ompPrintArgv`). Rejects with OMP's own error when it exits non-zero or
   * says nothing.
   */
  async ask(input: OmpAskInput): Promise<string> {
    const forbidden = forbiddenEnvFor("omp", input.ctx.env);
    if (forbidden) {
      throw new Error(`${forbidden} is set in the provider environment; refusing to run on a credential other than the OpenRouter key`);
    }
    const argv = ompPrintArgv({
      bin: this.bin,
      overlayPath: input.omp.overlayPath,
      guardHookPath: input.omp.guardHookPath,
      prompt: input.prompt,
      model: input.model ? (input.model.startsWith("@") ? input.model : ompModel(input.model)) : "@smol",
      ...(input.tools ? { tools: input.tools } : {}),
    });
    const result = await input.ctx.host.run(
      { argv, cwd: input.ctx.cwd, env: input.ctx.env, stdin: input.stdin },
      { timeoutMs: input.timeoutMs ?? ASK_TIMEOUT_MS, ...(input.signal ? { signal: input.signal } : {}) },
    );
    if (input.signal?.aborted) throw new Error("Stopped.");
    // "Working..." is print mode's own line on stderr, not the error.
    const stderr = result.stderr
      .split("\n")
      .filter((line) => line.trim() !== "" && line.trim() !== "Working...")
      .join("\n")
      .slice(-STDERR_TAIL_BYTES)
      .trim();
    if (result.signal) throw new Error(`omp was stopped (${result.signal}) before it answered`);
    if (result.code !== 0) throw new Error(stderr || `omp exited ${result.code}`);
    const answer = result.stdout.trim();
    if (!answer) throw new Error(stderr || "omp answered with nothing");
    return answer;
  }

  /**
   * `compact` or `handoff` on a thread's session between turns (solution
   * §5.3): a short process on the session, one command, then the divider it
   * made and the context it left. OMP answers `compact` with the result and
   * `handoff` with nothing (spike report, Q4), so both read the new summary
   * back from `get_messages`, as a divider mid-turn does.
   *
   * Rejects, with what to tell the person, when OMP made no summary: it
   * refused, it skipped ("Already compacted"), or it was stopped.
   */
  async maintain(input: OmpMaintenanceInput): Promise<DomainEvent[]> {
    const forbidden = forbiddenEnvFor("omp", input.ctx.env);
    if (forbidden) {
      throw new Error(`${forbidden} is set in the provider environment; refusing to run on a credential other than the OpenRouter key`);
    }
    const argv = ompArgv({
      bin: this.bin,
      overlayPath: input.omp.overlayPath,
      sessionDir: input.omp.sessionDir,
      guardHookPath: input.omp.guardHookPath,
      trusted: input.omp.trusted,
      resumeToken: input.resumeToken,
      ...(input.model ? { model: ompModel(input.model) } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    });
    let rpc: OmpRpc | null = null;
    const rpcOf = () => rpc;
    rpc = await OmpRpc.start({
      host: input.ctx.host,
      argv,
      cwd: input.ctx.cwd,
      env: input.ctx.env,
      // Nobody is there to answer a dialog: each is cancelled, so none holds
      // the command up.
      onFrame: (frame) => {
        const request = frame as OmpUiRequest;
        if (frame.type === "extension_ui_request" && DIALOGS.has(request.method)) {
          try {
            rpcOf()?.send({ type: "extension_ui_response", id: request.id, cancelled: true });
          } catch {
            // Gone; the command's rejection says so.
          }
        }
      },
      ...(this.options.onStderr ? { onStderr: this.options.onStderr } : {}),
      ...(this.options.readyTimeoutMs !== undefined ? { readyTimeoutMs: this.options.readyTimeoutMs } : {}),
      ...(this.options.killGraceMs !== undefined ? { killGraceMs: this.options.killGraceMs } : {}),
    });
    const client = rpc;
    let stopped = false;
    const onAbort = () => {
      stopped = true;
      client.request({ type: "abort" }).catch(() => {});
      // OMP may finish the summary it is writing; it gets as long as a turn's interrupt.
      setTimeout(() => void client.kill(), this.options.interruptGraceMs ?? INTERRUPT_GRACE_MS).unref();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    try {
      const summaries = (answer: OmpResponse<{ messages?: unknown }>) =>
        answer.success && Array.isArray(answer.data?.messages)
          ? answer.data.messages.filter((m) => (m as { role?: unknown } | null)?.role === "compactionSummary")
          : null;
      const before = summaries(await client.request<{ messages?: unknown }>({ type: "get_messages" }))?.length ?? 0;
      const answer = await client.request<{ skipped?: unknown; errorMessage?: unknown }>({
        type: input.method,
        ...(input.focus ? { customInstructions: input.focus } : {}),
      });
      if (stopped) throw new Error("Stopped.");
      if (!answer.success) throw new Error(answer.error || `omp refused to ${input.method} the session`);
      if (answer.data?.skipped === true) {
        throw new Error(typeof answer.data.errorMessage === "string" && answer.data.errorMessage ? answer.data.errorMessage : "There was nothing to compact.");
      }
      const listed = await client.request<{ messages?: unknown }>({ type: "get_messages" });
      const after = summaries(listed);
      const newest = after && after.length > before ? (after.at(-1) as { summary?: unknown }) : null;
      if (!newest || typeof newest.summary !== "string" || newest.summary === "") {
        throw new Error(`omp reported a ${input.method} but wrote no summary`);
      }
      const divider = describeCompaction(
        { type: "context.injected", threadId: input.threadId, source: "compaction", content: newest.summary },
        listed.data?.messages,
      );
      const stats = await client.request<OmpSessionStats>({ type: "get_session_stats" });
      const reading = stats.success ? contextReading(stats.data, input.omp.contextThreshold) : null;
      return [divider, ...(reading ? [{ type: "context.usage" as const, threadId: input.threadId, ...reading }] : [])];
    } catch (error) {
      if (stopped) throw new Error("Stopped.");
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), this.options.closeGraceMs ?? CLOSE_GRACE_MS)));
      const outcome = await Promise.race([client.close(), late]);
      clearTimeout(timer);
      if (outcome === "late") await client.kill();
    }
  }

  /**
   * One unattended prompt, run until OMP settles, its background subagents
   * included (`ompCallArgv`): the review engine's and the verify step's
   * runs. Resolves with the run's events, the subagents' structured
   * results, and what it cost; rejects when OMP does not start, refuses the
   * prompt, fails, or is stopped.
   */
  async call(input: OmpCallInput): Promise<OmpCallResult> {
    const forbidden = forbiddenEnvFor("omp", input.ctx.env);
    if (forbidden) {
      throw new Error(`${forbidden} is set in the provider environment; refusing to run on a credential other than the OpenRouter key`);
    }
    const argv = ompCallArgv({
      bin: this.bin,
      overlayPath: input.omp.overlayPath,
      guardHookPath: input.omp.guardHookPath,
      model: input.model.startsWith("@") ? input.model : ompModel(input.model),
      tools: input.tools,
      ...(input.maxTime ? { maxTime: input.maxTime } : {}),
    });
    const normaliser = new OmpNormaliser({ projectId: input.projectId, threadId: input.threadId ?? input.projectId, turnId: input.callId, workspace: input.ctx.cwd });
    const events: DomainEvent[] = [];
    const structured: OmpStructuredResult[] = [];
    let settle: () => void = () => {};
    const settled = new Promise<void>((resolve) => (settle = resolve));
    let stopped = false;
    const rpc = await OmpRpc.start({
      host: input.ctx.host,
      argv,
      cwd: input.ctx.cwd,
      env: input.ctx.env,
      onFrame: (frame) => {
        structured.push(...ompStructuredResults(frame));
        for (const event of normaliser.push(frame)) {
          events.push(event);
          // `yolo` asks nothing; one that comes anyway is refused, not waited on.
          if (event.type === "agent.permission_requested") {
            events.push(...normaliser.answerPermission(event.requestId, { behavior: "deny", message: "Nobody can approve this: the run is unattended." }));
          }
        }
        if (normaliser.settled) settle();
      },
      ...(this.options.onStderr ? { onStderr: this.options.onStderr } : {}),
      ...(this.options.readyTimeoutMs !== undefined ? { readyTimeoutMs: this.options.readyTimeoutMs } : {}),
      ...(this.options.killGraceMs !== undefined ? { killGraceMs: this.options.killGraceMs } : {}),
    });
    normaliser.bind({ send: (frame) => rpc.send(frame) });
    const onAbort = () => {
      stopped = true;
      normaliser.noteInterrupt();
      rpc.request({ type: "abort" }).catch(() => {});
      setTimeout(() => void rpc.kill(), this.options.interruptGraceMs ?? INTERRUPT_GRACE_MS).unref();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    try {
      const stats = async () => {
        const answer = await rpc.request<OmpSessionStats>({ type: "get_session_stats" });
        return answer.success ? (answer.data ?? null) : null;
      };
      const before = await stats();
      const prompt = await rpc.request({ type: "prompt", message: input.prompt });
      if (!prompt.success) throw new Error(`omp refused the prompt: ${prompt.error ?? "no reason given"}`);
      const outcome = await Promise.race([settled.then(() => "settled" as const), rpc.exited.then(() => "exited" as const)]);
      if (outcome === "settled") {
        events.push(...normaliser.complete({ before, after: await stats() }));
      } else {
        const exit = await rpc.exited;
        events.push(...normaliser.finish({ ...exit, interrupted: stopped, stderrTail: rpc.stderrTail }));
      }
      if (stopped) throw new Error("Stopped.");
      const end = events.find((event) => event.type === "agent.turn_completed" || event.type === "agent.turn_failed");
      if (!end) throw new Error("omp ended without finishing the run");
      if (end.type === "agent.turn_failed") throw new Error(end.error);
      return { events, structured, usage: end.usage, costUsd: end.costUsd };
    } catch (error) {
      if (stopped) throw new Error("Stopped.");
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), this.options.closeGraceMs ?? CLOSE_GRACE_MS)));
      const outcome = await Promise.race([rpc.close(), late]);
      clearTimeout(timer);
      if (outcome === "late") await rpc.kill();
    }
  }
}

/** What `OmpProvider.call` runs (solution §9). */
export interface OmpCallInput {
  ctx: RunContext;
  omp: Pick<OmpRunFiles, "overlayPath" | "guardHookPath">;
  /** For the events' ids: the project, and the thread if there is one. */
  projectId: string;
  threadId?: string;
  /** The events' turn id. */
  callId: string;
  prompt: string;
  /** `openrouter/<id>` or a role (`@slow`). */
  model: string;
  /** The main agent's tools. */
  tools: readonly string[];
  maxTime?: string;
  /** Stops it: OMP is asked to abort, then killed. */
  signal?: AbortSignal;
}

export interface OmpCallResult {
  /** Normalised, as a turn's would be, closed by `agent.turn_completed`. */
  events: DomainEvent[];
  structured: OmpStructuredResult[];
  usage: TokenUsage;
  costUsd: number;
}

/** What `OmpProvider.ask` runs (solution §5.4). */
export interface OmpAskInput {
  ctx: RunContext;
  /** The overlay and the guard hook; a print run has no session. */
  omp: Pick<OmpRunFiles, "overlayPath" | "guardHookPath">;
  prompt: string;
  /** What the prompt is about: on stdin, which has no length limit. */
  stdin: string;
  /** `openrouter/<id>` or a role; `@smol` when absent. */
  model?: string;
  /** The tools it may use (end-of-turn `retain`, OM7.2); none when absent. */
  tools?: readonly string[];
  timeoutMs?: number;
  /** Stops it: the process is sent SIGTERM, and the ask rejects. */
  signal?: AbortSignal;
}

/** What `OmpProvider.maintain` runs on (solution §5.3). */
export interface OmpMaintenanceInput {
  ctx: RunContext;
  threadId: string;
  /** The thread's session: what is folded. */
  resumeToken: string;
  model?: string;
  permissionMode?: AgentPermissionMode;
  omp: OmpRunFiles;
  method: "compact" | "handoff";
  /** What the summary should keep: OMP's `customInstructions`. */
  focus?: string;
  /** Stops it: OMP is asked to abort, then killed. */
  signal?: AbortSignal;
}

/**
 * One turn, one process (solution §3.6): `ready`, the session, the stats
 * before, the prompt, the stream until the turn settles, the stats after,
 * then stdin closed. Every path out -- done, failed, stopped, killed, the
 * process dying -- ends the event stream with exactly one closing event.
 */
class OmpTurn implements AgentRun {
  readonly events: AsyncIterable<DomainEvent>;
  readonly #queue = new EventQueue();
  readonly #normaliser: OmpNormaliser;
  readonly #settled: Promise<void>;
  #settle: () => void = () => {};
  #rpc: OmpRpc | null = null;
  /** Answers sent before the client was ready. */
  #early: OmpClientFrame[] = [];
  #interrupted = false;
  /** Steering messages that came before the prompt went out; null once it has. */
  #earlySteers: string[] | null = [];
  /** Frozen by the resource governor (plan6 §3), and not thawed since. */
  #suspended = false;
  #killed = false;
  #failure: string | null = null;
  #timer: NodeJS.Timeout | undefined;
  /** Host calls running, by OMP's call id, to abort on `host_tool_cancel`. */
  readonly #hostCalls = new Map<string, AbortController>();
  /**
   * Events held while a compaction's figures are asked for, so that what
   * follows the divider still lands after it. Null when nothing is held.
   */
  #held: DomainEvent[] | null = null;
  #described: Promise<void> = Promise.resolve();
  /** The context readings asked for after each model call, sent in the order asked. */
  #measured: Promise<void> = Promise.resolve();

  constructor(
    private readonly input: ProviderRunInput,
    argv: string[],
    private readonly options: OmpProviderOptions,
  ) {
    this.events = this.#queue;
    this.#settled = new Promise((resolve) => (this.#settle = resolve));
    this.#normaliser = new OmpNormaliser({
      projectId: input.projectId,
      threadId: input.threadId,
      turnId: input.turnId,
      workspace: input.ctx.cwd,
    });
    this.#normaliser.bind({ send: (frame) => this.#send(frame) });
    void this.#drive(argv).catch((error: unknown) => this.#end({ code: null, signal: null }, describeError(error)));
  }

  answerPermission(requestId: string, reply: PermissionReply): boolean {
    const events = this.#normaliser.answerPermission(requestId, reply);
    this.#emit(events);
    return events.length > 0;
  }

  /**
   * OMP's own steering (`steer`): it reads the message after the tool call
   * in flight, as Claude Code does. One sent before the prompt waits for it.
   */
  steer(text: string): boolean {
    if (this.#interrupted || this.#normaliser.ended || this.#failure !== null) return false;
    if (this.#earlySteers) {
      this.#earlySteers.push(text);
      return true;
    }
    this.#rpc?.request({ type: "steer", message: text }).catch(() => {});
    return this.#rpc !== null;
  }

  suspend(): void {
    if (this.#interrupted || !this.#rpc) return;
    this.#rpc.pause(true);
    this.#suspended = true;
  }

  resume(): void {
    if (!this.#suspended) return;
    this.#suspended = false;
    this.#rpc?.pause(false);
  }

  async interrupt(): Promise<void> {
    if (this.#interrupted) return;
    // A frozen process cannot read the abort.
    this.resume();
    this.#interrupted = true;
    this.#normaliser.noteInterrupt();
    this.#emit(this.#normaliser.cancelPrompts());
    // Before the prompt, `#drive` sees the flag and closes instead.
    this.#rpc?.request({ type: "abort" }).catch(() => {});
    this.#timer = setTimeout(() => void this.kill(), this.options.interruptGraceMs ?? INTERRUPT_GRACE_MS);
    this.#timer.unref();
  }

  async kill(): Promise<void> {
    this.#interrupted = true;
    this.#killed = true;
    this.#normaliser.noteInterrupt();
    await this.#rpc?.kill();
  }

  async #drive(argv: string[]): Promise<void> {
    const { ctx } = this.input;
    let rpc: OmpRpc;
    try {
      rpc = await OmpRpc.start({
        host: ctx.host,
        argv,
        cwd: ctx.cwd,
        env: ctx.env,
        onFrame: (frame) => this.#onFrame(frame),
        ...(this.options.onStderr ? { onStderr: this.options.onStderr } : {}),
        ...(this.options.readyTimeoutMs !== undefined ? { readyTimeoutMs: this.options.readyTimeoutMs } : {}),
        ...(this.options.killGraceMs !== undefined ? { killGraceMs: this.options.killGraceMs } : {}),
      });
    } catch (error) {
      // `start` has already killed what it spawned; its message carries the stderr.
      this.#end({ code: null, signal: null }, describeError(error));
      return;
    }
    this.#rpc = rpc;
    for (const frame of this.#early.splice(0)) this.#send(frame);
    try {
      if (this.#killed) await rpc.kill();
      else await this.#turn(rpc);
    } catch (error) {
      // The process went away under a command, or a write failed.
      this.#failure ??= describeError(error);
      await rpc.kill();
    }
    this.#end(await rpc.exited, this.#failure);
  }

  async #turn(rpc: OmpRpc): Promise<void> {
    // Subagent frames are read from OM5; asking now costs nothing.
    await rpc.request({ type: "set_subagent_subscription", level: "progress" });
    const hostTools = this.input.hostTools ?? [];
    if (hostTools.length > 0) {
      // A turn whose tools did not register would tell the model about
      // tools it cannot call; better to fail it than to let it try.
      const registered = await rpc.request({ type: "set_host_tools", tools: [...hostTools] });
      if (!registered.success) {
        this.#failure = `omp refused the host tools: ${registered.error ?? "no reason given"}`;
        return this.#close(rpc);
      }
    }
    const state = await rpc.request<{ sessionId?: unknown }>({ type: "get_state" });
    if (typeof state.data?.sessionId === "string") this.#queue.push(...this.#normaliser.session(state.data.sessionId));
    const before = await this.#stats(rpc);
    if (this.#interrupted) return this.#close(rpc);

    const prompt = await rpc.request({ type: "prompt", message: this.input.prompt, ...ompImages(this.input.images) });
    if (!prompt.success) {
      this.#failure = prompt.error || "omp refused the prompt";
      return this.#close(rpc);
    }
    const early = this.#earlySteers ?? [];
    this.#earlySteers = null;
    for (const text of early) rpc.request({ type: "steer", message: text }).catch(() => {});
    const outcome = await Promise.race([this.#settled.then(() => "settled" as const), rpc.exited.then(() => "exited" as const)]);
    // Gone before the turn settled: `#end` reports how.
    if (outcome === "exited") return;
    await this.#described;
    await this.#measured;
    const after = await this.#stats(rpc);
    // The reading the turn ends on, so the meter holds what is in the
    // session now, not as of its last model call.
    this.#emit(this.#normaliser.usage(after, this.input.omp?.contextThreshold));
    this.#emit(this.#normaliser.complete({ before, after }));
    await this.#close(rpc);
  }

  #onFrame(frame: OmpFrame): void {
    if (frame.type === "host_tool_call") return this.#hostCall(frame as OmpHostToolCall);
    if (frame.type === "host_tool_cancel") {
      this.#hostCalls.get((frame as OmpHostToolCancel).targetId)?.abort();
      return;
    }
    if (frame.type === "rpc_frame_error") {
      // Part of the turn is lost, so none of it can be trusted.
      this.#failure ??= `omp sent a frame that could not be read: ${String(frame.error)}`;
      void this.#rpc?.kill();
      return;
    }
    const events = this.#normaliser.push(frame);
    const at = events.findIndex((e) => e.type === "context.injected" && e.source === "compaction");
    if (at >= 0 && this.#held === null && this.#rpc) {
      this.#emit(events.slice(0, at));
      this.#held = events.slice(at);
      this.#described = this.#describe(this.#rpc);
    } else this.#emit(events);
    if (frame.type === "turn_end" && this.#rpc) this.#measure(this.#rpc);
    if (this.#normaliser.settled) this.#settle();
  }

  /**
   * Asks how full the context is after a model call (solution §5.2), off
   * the read loop. A reading that cannot be had is skipped: the next one,
   * or the one the turn ends on, takes its place.
   */
  #measure(rpc: OmpRpc): void {
    const stats = this.#stats(rpc).catch(() => null);
    this.#measured = this.#measured
      .then(() => stats)
      .then((answer) => this.#emit(this.#normaliser.usage(answer, this.input.omp?.contextThreshold)));
  }

  /** Events out, behind any held for a compaction. */
  #emit(events: DomainEvent[]): void {
    if (this.#held) this.#held.push(...events);
    else this.#queue.push(...events);
  }

  /**
   * Asks the session for the compaction just held, fills in its figures,
   * and lets the held events go. A divider without figures is still a
   * divider: no answer in time, or a failed one, sends it as it was.
   */
  async #describe(rpc: OmpRpc): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), COMPACTION_LOOKUP_MS)));
    const response = await Promise.race([
      rpc.request<{ messages?: unknown }>({ type: "get_messages" }).catch(() => null),
      late,
    ]);
    clearTimeout(timer);
    this.#release(response?.success ? response.data?.messages : undefined);
  }

  #release(messages: unknown): void {
    const held = this.#held;
    if (!held) return;
    this.#held = null;
    const [first, ...rest] = held;
    if (first?.type === "context.injected") this.#queue.push(describeCompaction(first, messages));
    this.#queue.push(...rest);
  }

  /**
   * Runs a host call off the read loop, so a slow tool never holds the
   * stream, and answers it. OMP sends the call's own `tool_execution_*`
   * frames, so nothing here becomes an event (spike report, OM0.3).
   *
   * Answered even after a cancel: OMP has ended the call by then and drops
   * the late result (OM3.2), and answering always keeps one path for both.
   */
  #hostCall(call: OmpHostToolCall): void {
    const controller = new AbortController();
    this.#hostCalls.set(call.id, controller);
    const run = this.input.onHostToolCall;
    const pending: Promise<HostToolResult> = run
      ? Promise.resolve().then(() =>
          run(
            {
              id: call.id,
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              arguments: call.arguments && typeof call.arguments === "object" ? call.arguments : {},
            },
            controller.signal,
          ),
        )
      : Promise.resolve({ content: `There is no host tool called ${JSON.stringify(call.toolName)}.`, isError: true });
    void pending
      .catch((error: unknown): HostToolResult => ({ content: `${call.toolName} failed: ${describeError(error)}`, isError: true }))
      .then((result) => {
        this.#hostCalls.delete(call.id);
        this.#send({
          type: "host_tool_result",
          id: call.id,
          result: {
            content: [
              { type: "text", text: result.content },
              ...(result.images ?? []).map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType })),
            ],
          },
          ...(result.isError ? { isError: true } : {}),
        });
      });
  }

  async #stats(rpc: OmpRpc): Promise<OmpSessionStats | null> {
    const response = await rpc.request<OmpSessionStats>({ type: "get_session_stats" });
    return response.success ? (response.data ?? null) : null;
  }

  async #close(rpc: OmpRpc): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), this.options.closeGraceMs ?? CLOSE_GRACE_MS)));
    const outcome = await Promise.race([rpc.close(), late]);
    clearTimeout(timer);
    if (outcome === "late") await rpc.kill();
  }

  #send(frame: OmpClientFrame): void {
    if (!this.#rpc) {
      this.#early.push(frame);
      return;
    }
    try {
      this.#rpc.send(frame);
    } catch {
      // The process is gone; `#drive` reports that.
    }
  }

  #end(exit: ExitStatus, error: string | null): void {
    clearTimeout(this.#timer);
    // Nobody is left to answer: a tool still running stops.
    for (const controller of this.#hostCalls.values()) controller.abort();
    this.#release(undefined);
    const stderrTail = (this.#rpc?.stderrTail ?? "").slice(-STDERR_TAIL_BYTES).trim();
    this.#queue.push(
      ...this.#normaliser.finish({ ...exit, interrupted: this.#interrupted, stderrTail, ...(error ? { error } : {}) }),
    );
    this.#queue.end();
  }
}

/** Events in order, for one reader, until `end`. */
class EventQueue implements AsyncIterable<DomainEvent> {
  #items: DomainEvent[] = [];
  #done = false;
  #wake: (() => void) | null = null;

  push(...events: DomainEvent[]): void {
    if (this.#done || events.length === 0) return;
    this.#items.push(...events);
    this.#wake?.();
  }

  end(): void {
    this.#done = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<DomainEvent> {
    for (;;) {
      while (this.#items.length) yield this.#items.shift()!;
      if (this.#done) return;
      await new Promise<void>((resolve) => (this.#wake = resolve));
      this.#wake = null;
    }
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The pictures attached to a message, as OMP's RPC `prompt` takes them:
 * base64 content blocks, which it hands its model the way the model's API
 * wants them (and leaves out for one that cannot see). Nothing when there
 * are none, so an ordinary prompt is sent exactly as before.
 */
export function ompImages(
  images: readonly ProviderImage[] | undefined,
): { images?: { type: "image"; data: string; mimeType: string }[] } {
  if (!images?.length) return {};
  return { images: images.map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType })) };
}
