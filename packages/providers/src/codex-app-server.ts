import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DomainEvent, ReasoningEffort } from "@ucch/protocol";
import type { CodexMcpServer } from "./types.js";
import type { ExitStatus } from "./process.js";
import type { Normaliser } from "./run.js";
import { codexMcpArgs, type CodexNormaliser, type CodexSandboxMode } from "./codex.js";
import { codexHookArgs } from "./codex-hooks.js";

/**
 * A Codex chat turn through `codex app-server` (JSON-RPC on stdio) rather
 * than `codex exec --json`.
 *
 * `exec --json` prints an assistant message only once it is whole, and the
 * token count only after each model call, so a long single call -- a
 * detailed plan, a long answer -- shows nothing for minutes. The app server
 * streams the message as it is written (`item/agentMessage/delta`), reasoning
 * summaries, and a token reading per call (`thread/tokenUsage/updated`).
 *
 * The app server's items are translated into the shapes `exec --json`
 * prints, and handed to the same `CodexNormaliser`: one mapping from Codex
 * items to the chat, whichever way they arrived. Only the deltas and the
 * token readings are new events.
 *
 * The app server has no `--ignore-rules` (`-c ignore_rules=true` and an
 * untrusted project both still load a repository's `.codex/rules`, tested on
 * 0.177.3), so it is used only where there are no rules to ignore
 * (`codexRulesPresent`); anywhere else the turn stays on `exec`.
 */

/** The app server's argv: the same `-c` overrides `codexArgv` gives `exec`. */
export function codexAppServerArgv(input: { bin: string; mcp?: CodexMcpServer; noWeb?: boolean; hookTrust?: string }): string[] {
  const argv = [input.bin, "app-server"];
  argv.push("-c", "features.image_generation=true");
  argv.push("-c", 'model_reasoning_summary="detailed"');
  if (input.noWeb) argv.push("-c", 'web_search="disabled"');
  if (input.mcp) argv.push(...codexMcpArgs("omp", input.mcp));
  if (input.hookTrust) argv.push(...codexHookArgs(input.hookTrust));
  return argv;
}

/**
 * Whether any execpolicy `.rules` file could apply to a turn in `cwd`: the
 * project's `.codex/rules` in `cwd` or any directory above it, or the Codex
 * home's `rules`. A workspace this process cannot see (a remote node) counts
 * as having them: unknown is not none.
 */
export function codexRulesPresent(cwd: string, codexHome: string | undefined): boolean {
  if (!existsSync(cwd)) return true;
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(join(dir, ".codex", "rules"));
    if (dirname(dir) === dir) break;
  }
  if (codexHome) dirs.push(join(codexHome, "rules"));
  return dirs.some((dir) => {
    try {
      return readdirSync(dir).some((name) => name.endsWith(".rules"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });
}

export interface CodexAppServerTurn {
  cwd: string;
  sandbox: CodexSandboxMode;
  /** The message, as `codexPrompt` built it. */
  prompt: string;
  model?: string;
  effort?: ReasoningEffort;
  resumeToken?: string;
  images?: readonly string[];
}

/**
 * The first line on stdin: the handshake every app-server session opens
 * with. The newline is part of it: `SpawnSpec.stdin` is written as it is,
 * and the server reads nothing until the line ends.
 */
export const CODEX_APP_SERVER_INITIALIZE =
  JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "ucch", version: "1.0.0" } } }) + "\n";

const THREAD_REQUEST = 2;
const TURN_REQUEST = 3;
const INTERRUPT_REQUEST = 4;

type Json = Record<string, unknown>;

interface Message {
  id?: number | string;
  method?: string;
  params?: Json;
  result?: Json;
  error?: { message?: string };
}

interface TokenBreakdown {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
}

export class CodexAppServerNormaliser implements Normaliser {
  #io: { write(line: string): void; endStdin(): void } | null = null;
  /** Codex's thread, once `thread/start` or `thread/resume` answers. */
  #thread: string | null = null;
  /** Codex's id for this turn, from `turn/start` or `turn/started`. */
  #turn: string | null = null;
  #done = false;
  #interrupting = false;
  /** The turn's output tokens so far: every finished call's `last`, summed. */
  #outputTokens = 0;
  /** The thread's running total at the last reading, for `turn.completed`. */
  #total: TokenBreakdown | null = null;
  /** The last error Codex said it would not retry. */
  #error: string | null = null;
  #plan: { id: string; items: { text: string; completed: boolean }[] } | null = null;
  /** The summary part each streamed reasoning item is on, to break between parts. */
  #summaryPart = new Map<string, number>();

  constructor(
    private readonly inner: CodexNormaliser,
    private readonly turn: CodexAppServerTurn,
    private readonly ids: { threadId: string; turnId: string },
  ) {}

  get sessionId(): string | null {
    return this.inner.sessionId;
  }

  bind(io: { write(line: string): void; endStdin(): void }): void {
    this.#io = io;
  }

  #send(message: object): void {
    this.#io?.write(JSON.stringify(message));
  }

  noteInterrupt(): void {
    this.#interrupting = true;
    if (this.#thread && this.#turn && !this.#done) {
      this.#send({ id: INTERRUPT_REQUEST, method: "turn/interrupt", params: { threadId: this.#thread, turnId: this.#turn } });
    }
  }

  push(raw: string): DomainEvent[] {
    if (!raw.trim().startsWith("{")) return [];
    let message: Message;
    try {
      message = JSON.parse(raw) as Message;
    } catch {
      return [];
    }
    if (message.id !== undefined && message.method) {
      this.#answer(message.id, message.method);
      return [];
    }
    if (message.id !== undefined) return this.#response(message);
    if (message.method) return this.#notification(message.method, message.params ?? {});
    return [];
  }

  finish(exit: ExitStatus & { interrupted: boolean; stderrTail: string }): DomainEvent[] {
    return this.inner.finish(exit);
  }

  /** Answers to the server's own requests. With approvals off none should come; a request left unanswered would hang the turn. */
  #answer(id: number | string, method: string): void {
    const result: Json | null =
      method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" ? { decision: "decline" }
        : method === "execCommandApproval" || method === "applyPatchApproval" ? { decision: { denied: { rejection: "UCCH runs Codex without approvals." } } }
          : method === "mcpServer/elicitation/request" ? { action: "decline", content: null, _meta: null }
            : method === "item/tool/requestUserInput" ? { answers: {} }
              : null;
    if (result) this.#send({ id, result });
    else this.#send({ id, error: { code: -32601, message: `UCCH does not handle ${method}` } });
  }

  #response(message: Message): DomainEvent[] {
    const failed = (what: string) => this.#fail(message.error?.message ? `${what}: ${message.error.message}` : what);
    if (message.id === 1) {
      if (message.error) return failed("Codex's app server refused to start");
      this.#send({ method: "initialized", params: {} });
      const common = {
        cwd: this.turn.cwd,
        sandbox: this.turn.sandbox,
        approvalPolicy: "never",
        ...(this.turn.model ? { model: this.turn.model } : {}),
      };
      this.#send(this.turn.resumeToken
        ? { id: THREAD_REQUEST, method: "thread/resume", params: { threadId: this.turn.resumeToken, excludeTurns: true, ...common } }
        : { id: THREAD_REQUEST, method: "thread/start", params: common });
      return [];
    }
    if (message.id === THREAD_REQUEST) {
      if (message.error) return failed(this.turn.resumeToken ? "Codex could not resume the session" : "Codex could not start a session");
      const thread = (message.result?.thread as { id?: unknown } | undefined)?.id;
      if (typeof thread !== "string" || !thread) return failed("Codex did not name its session");
      this.#thread = thread;
      const input: Json[] = [{ type: "text", text: this.turn.prompt, text_elements: [] }];
      for (const path of this.turn.images ?? []) input.push({ type: "localImage", path });
      this.#send({
        id: TURN_REQUEST,
        method: "turn/start",
        params: {
          threadId: thread,
          input,
          ...(this.turn.effort && this.turn.effort !== "off" ? { effort: this.turn.effort } : {}),
        },
      });
      return this.inner.push(JSON.stringify({ type: "thread.started", thread_id: thread }));
    }
    if (message.id === TURN_REQUEST) {
      if (message.error) return failed("Codex could not start the turn");
      const turn = (message.result?.turn as { id?: unknown } | undefined)?.id;
      if (typeof turn === "string") this.#turn ??= turn;
      if (this.#interrupting) this.noteInterrupt();
      return [];
    }
    return [];
  }

  #ours(params: Json): boolean {
    return params.threadId === this.#thread && (this.#turn === null || params.turnId === undefined || params.turnId === this.#turn);
  }

  #notification(method: string, params: Json): DomainEvent[] {
    if (!this.#thread || params.threadId !== this.#thread) return [];
    switch (method) {
      case "turn/started": {
        const turn = (params.turn as { id?: unknown } | undefined)?.id;
        if (typeof turn === "string") this.#turn ??= turn;
        return [];
      }

      case "item/started":
      case "item/completed": {
        if (!this.#ours(params)) return [];
        const item = execItem(params.item);
        if (!item) return [];
        return this.inner.push(JSON.stringify({ type: method === "item/started" ? "item.started" : "item.completed", item }));
      }

      case "item/agentMessage/delta": {
        if (!this.#ours(params) || typeof params.delta !== "string" || !params.delta) return [];
        if (typeof params.itemId === "string") this.inner.streamed.add(params.itemId);
        return [{ type: "agent.text_delta", ...this.ids, text: params.delta }];
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (!this.#ours(params) || typeof params.delta !== "string" || !params.delta) return [];
        const item = typeof params.itemId === "string" ? params.itemId : "";
        const part = typeof params.summaryIndex === "number" ? params.summaryIndex : typeof params.contentIndex === "number" ? params.contentIndex : 0;
        const previous = this.#summaryPart.get(item);
        this.#summaryPart.set(item, part);
        if (item) this.inner.streamed.add(item);
        const text = previous !== undefined && previous !== part ? `\n\n${params.delta}` : params.delta;
        return [{ type: "agent.thinking_delta", ...this.ids, text }];
      }

      case "turn/plan/updated": {
        if (!this.#ours(params) || !Array.isArray(params.plan)) return [];
        const items = (params.plan as { step?: unknown; status?: unknown }[]).map((step) => ({
          text: typeof step.step === "string" ? step.step : "",
          completed: step.status === "completed",
        }));
        const first = !this.#plan;
        this.#plan = { id: this.#plan?.id ?? `plan-${this.#turn ?? this.ids.turnId}`, items };
        return this.inner.push(JSON.stringify({ type: first ? "item.started" : "item.updated", item: { id: this.#plan.id, type: "todo_list", items } }));
      }

      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage as { total?: TokenBreakdown; last?: TokenBreakdown } | undefined;
        if (usage?.total) this.#total = usage.total;
        // The reading a resume gives belongs to the turns before this one.
        if (!this.#turn || params.turnId !== this.#turn) return [];
        const output = usage?.last?.outputTokens;
        if (typeof output !== "number" || !Number.isFinite(output) || output <= 0) return [];
        this.#outputTokens += Math.floor(output);
        return [{ type: "agent.output_progress", ...this.ids, outputTokens: this.#outputTokens }];
      }

      case "error": {
        if (!this.#ours(params)) return [];
        const error = params.error as { message?: unknown } | undefined;
        const text = typeof error?.message === "string" ? error.message : "";
        if (params.willRetry !== true) {
          if (text) this.#error = text;
          return [];
        }
        // "Reconnecting... 2/5": the CLI's own count, when it gives one.
        const count = /(\d+)\s*\/\s*(\d+)/.exec(text);
        if (!count) return [];
        return [{ type: "agent.retry", ...this.ids, attempt: Number(count[1]), maxRetries: Number(count[2]), delayMs: 0, category: "codex" }];
      }

      case "turn/completed": {
        const turn = params.turn as { id?: unknown; status?: unknown; error?: { message?: unknown } | null } | undefined;
        if (this.#turn && turn?.id !== this.#turn) return [];
        return this.#complete(turn?.status, typeof turn?.error?.message === "string" ? turn.error.message : null);
      }

      default:
        return [];
    }
  }

  #complete(status: unknown, error: string | null): DomainEvent[] {
    if (this.#done) return [];
    this.#done = true;
    const events: DomainEvent[] = [];
    if (this.#plan) {
      events.push(...this.inner.push(JSON.stringify({ type: "item.completed", item: { id: this.#plan.id, type: "todo_list", items: this.#plan.items } })));
    }
    if (status === "completed") {
      const total = this.#total;
      events.push(...this.inner.push(JSON.stringify({
        type: "turn.completed",
        usage: total ? {
          input_tokens: total.inputTokens ?? 0,
          cached_input_tokens: total.cachedInputTokens ?? 0,
          cache_write_input_tokens: total.cacheWriteInputTokens ?? 0,
          output_tokens: total.outputTokens ?? 0,
        } : {},
      })));
    } else if (status === "interrupted" && this.#interrupting) {
      // The process exits next; `finish` closes the turn as cancelled.
    } else {
      const why = error ?? this.#error ?? (status === "interrupted" ? "Codex interrupted the turn" : "Codex reported an error");
      events.push(...this.inner.push(JSON.stringify({ type: "turn.failed", error: { message: why } })));
    }
    this.#io?.endStdin();
    return events;
  }

  #fail(message: string): DomainEvent[] {
    if (this.#done) return [];
    this.#done = true;
    this.#io?.endStdin();
    return this.inner.push(JSON.stringify({ type: "turn.failed", error: { message } }));
  }
}

/** `inProgress` → `in_progress`: the app server's camelCase as `exec --json` spells it. */
function snake(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) : undefined;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * An app-server `ThreadItem` as `exec --json` prints the same item, or
 * null for one the chat does not show (the user's own message, a
 * compaction, which the rollout reports).
 */
export function execItem(value: unknown): Json | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Json;
  const id = str(item.id);
  switch (item.type) {
    case "agentMessage":
      return { id, type: "agent_message", text: str(item.text) ?? "" };
    case "reasoning": {
      const parts = (Array.isArray(item.summary) && item.summary.length ? item.summary : Array.isArray(item.content) ? item.content : [])
        .filter((part): part is string => typeof part === "string" && part.length > 0);
      return { id, type: "reasoning", text: parts.join("\n\n") };
    }
    case "commandExecution":
      return {
        id,
        type: "command_execution",
        command: str(item.command) ?? "",
        aggregated_output: str(item.aggregatedOutput) ?? "",
        ...(typeof item.exitCode === "number" ? { exit_code: item.exitCode } : {}),
        status: snake(item.status),
      };
    case "fileChange":
      return {
        id,
        type: "file_change",
        changes: (Array.isArray(item.changes) ? item.changes : []).map((change) => {
          const c = (change ?? {}) as { path?: unknown; kind?: { type?: unknown } };
          return { path: str(c.path), kind: str(c.kind?.type) ?? "update" };
        }),
        status: snake(item.status),
      };
    case "mcpToolCall":
      return {
        id,
        type: "mcp_tool_call",
        server: str(item.server),
        tool: str(item.tool),
        arguments: item.arguments ?? null,
        result: item.result ?? null,
        error: item.error ?? null,
        status: snake(item.status),
      };
    case "collabAgentToolCall": {
      const states: Record<string, { status?: string; message: string | null }> = {};
      for (const [thread, state] of Object.entries((item.agentsStates ?? {}) as Record<string, { status?: unknown; message?: unknown } | undefined>)) {
        if (!state) continue;
        states[thread] = { status: snake(state.status), message: str(state.message) ?? null };
      }
      return {
        id,
        type: "collab_tool_call",
        tool: snake(item.tool),
        status: snake(item.status),
        sender_thread_id: str(item.senderThreadId),
        receiver_thread_ids: Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter((t) => typeof t === "string") : [],
        prompt: str(item.prompt) ?? null,
        model: str(item.model) ?? null,
        agents_states: states,
      };
    }
    case "webSearch":
      return { id, type: "web_search", query: str(item.query) ?? "" };
    case "imageGeneration":
      // Not `result`: the picture itself, base64, which nothing here reads.
      return {
        id,
        type: "image_generation",
        status: str(item.status),
        revised_prompt: str(item.revisedPrompt),
        ...(str(item.savedPath) ? { saved_path: str(item.savedPath) } : {}),
        ...(item.failure ? { error: item.failure } : {}),
      };
    default:
      return null;
  }
}
