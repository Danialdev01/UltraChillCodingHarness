import { CodexSubagents, withCodexSubagents } from "./codex-subagents.js";
import { statSync } from "node:fs";
import { join } from "node:path";
import { CODEX_APP_SERVER_INITIALIZE, CodexAppServerNormaliser, codexAppServerArgv, codexRulesPresent } from "./codex-app-server.js";
import { openCodexServer, queryCodexServer } from "./codex-server.js";
import { CODEX_HOOK_ENV, codexHookArgs, probeCodexHooks } from "./codex-hooks.js";
import { cacheHitRatio, cliContextWindow, codexCompactThreshold, occupancy, type DomainEvent, type FileDiff, type ReasoningEffort, type TokenUsage } from "@ucch/protocol";
import { CODEX_IMAGE_INSTRUCTIONS, codexRollout, rolloutImagePaths, withCodexImages } from "./codex-images.js";
import { codexFileDiffs, fileDiffEvent } from "./file-diff.js";
import { lastCallUsage, readCodexRollout, RolloutTail, turnUsage } from "./codex-rollout.js";
import { workspaceRelative } from "./claude.js";
import type { ExitStatus } from "./process.js";
import { exitedBySignal, runCli, type Normaliser } from "./run.js";
import type {
  AgentProvider,
  AgentRun,
  ProviderHealth,
  ProviderModel,
  ProviderRateLimits,
  CodexMcpServer,
  ProviderAskInput,
  ProviderCompactInput,
  ProviderRunInput,
  RunContext,
} from "./types.js";
import { forbiddenEnvPresent, RateLimitsAuthError } from "./types.js";

/**
 * Codex as a provider: `codex exec --json`, JSONL on stdout -- or, where it
 * can stand in, `codex app-server`, which streams the same items live
 * (`codex-app-server.ts`, `CodexTransport`).
 *
 * Its items are message-granular, not token-granular: a whole assistant
 * message arrives at once. The chat already tolerates that -- a delta is a
 * delta whatever its size -- and the durable `agent.message` follows each
 * one so a reload rebuilds the same prose.
 *
 * **Never pass `--ephemeral`.** It skips the rollout file that `exec resume`
 * needs, and a thread that cannot resume is a thread that forgets its own
 * work. `codexArgv` has a test for it.
 */

/**
 * Fallback for older CLIs without model discovery. Not a whitelist: `--model`
 * takes any id the account's plan has, and a subagent asked for by name
 * ("gpt6 sol") is passed through as `parseModelRequest` spelled it.
 */
const CODEX_DEFAULT_EFFORTS = ["low", "medium", "high"] as const;
const CODEX_EFFORTS: readonly ReasoningEffort[] = [...CODEX_DEFAULT_EFFORTS, "xhigh", "max"];

export const CODEX_MODELS = [
  { id: "gpt-5-codex", name: "GPT-5 Codex", efforts: CODEX_DEFAULT_EFFORTS },
  { id: "gpt-5", name: "GPT-5", efforts: CODEX_DEFAULT_EFFORTS },
] as const;

/** Read the CLI's catalogue without starting an inference turn or reading credentials. */
export async function listCodexModels(ctx: RunContext, bin: string): Promise<ProviderModel[]> {
  const server = openCodexServer(ctx, bin);
  const models = new Map<string, ProviderModel>();
  const cursors = new Set<string>();
  let requestId = 1;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Codex model discovery timed out")), 15_000);
  });
  try {
    return await Promise.race([timeout, (async () => {
      for await (const message of server.messages()) {
        if (message.id !== requestId) continue;
        if (message.error) throw new Error("Codex model discovery failed");
        if (requestId === 1) {
          server.send({ method: "initialized", params: {} });
          server.send({ id: ++requestId, method: "model/list", params: { limit: 100 } });
          continue;
        }
        if (!Array.isArray(message.result?.data)) throw new Error("Invalid Codex model catalogue");
        for (const entry of message.result.data) {
          if (!entry || entry.hidden === true || typeof entry.model !== "string" || !entry.model.trim()) continue;
          // Older CLIs omit this field; an explicit empty list means no control.
          const efforts = Array.isArray(entry.supportedReasoningEfforts)
            ? CODEX_EFFORTS.filter((effort) => entry.supportedReasoningEfforts.some(
              (option: unknown) => typeof option === "object" && option !== null &&
                "reasoningEffort" in option && option.reasoningEffort === effort,
            ))
            : CODEX_DEFAULT_EFFORTS;
          models.set(entry.model, {
            id: entry.model,
            name: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName : entry.model,
            efforts,
          });
        }
        const cursor = message.result.nextCursor;
        if (typeof cursor === "string" && cursor) {
          if (cursors.has(cursor)) throw new Error("Repeated Codex model cursor");
          cursors.add(cursor);
          server.send({ id: ++requestId, method: "model/list", params: { limit: 100, cursor } });
          continue;
        }
        if (!models.size) throw new Error("Empty Codex model catalogue");
        return [...models.values()];
      }
      throw new Error("Codex exited before returning its model catalogue");
    })()]);
  } finally {
    clearTimeout(timer!);
    await server.close();
  }
}

interface CodexRateWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  /** Epoch seconds. */
  resetsAt?: number;
}

/** `account/rateLimits/read`'s answer as windows: a day or longer is the weekly one. */
export function codexRateLimits(result: unknown): ProviderRateLimits {
  const answer = result as {
    rateLimits?: { primary?: CodexRateWindow | null; secondary?: CodexRateWindow | null; rateLimitReachedType?: unknown };
    /** 0.177: the backend's own word on whether plan usage goes through; percentages do not say it. */
    ordinaryUsageAllowed?: boolean | null;
  } | null;
  const limits = answer?.rateLimits;
  const windows: ProviderRateLimits["windows"] = [];
  for (const window of [limits?.primary, limits?.secondary]) {
    if (typeof window?.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) continue;
    const minutes = typeof window.windowDurationMins === "number" ? window.windowDurationMins : undefined;
    const id = minutes !== undefined && minutes >= 24 * 60 ? "weekly" : "session";
    // Two windows of one length would draw the same bar twice.
    if (windows.some((w) => w.id === id)) continue;
    windows.push({
      id,
      usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
      resetsAt: typeof window.resetsAt === "number" ? new Date(window.resetsAt * 1000).toISOString() : null,
      ...(minutes !== undefined ? { minutes } : {}),
    });
  }
  const allowed = answer?.ordinaryUsageAllowed;
  return { windows, limited: limits?.rateLimitReachedType != null || allowed === false ? true : allowed === true ? false : null };
}

/**
 * The `rate_limits` of a rollout's `token_count` line, which Codex writes
 * after each model call, as `agent.rate_limit` carries it. Null for the
 * separate allowance of one model (`limit_id` other than `codex`), which is
 * not the plan's, and when it names no window.
 */
export function codexRolloutRateLimit(raw: unknown): Pick<Extract<DomainEvent, { type: "agent.rate_limit" }>, "status" | "resetsAt" | "windows"> | null {
  if (!raw || typeof raw !== "object") return null;
  const limits = raw as Record<string, unknown>;
  if (typeof limits.limit_id === "string" && limits.limit_id !== "codex") return null;
  const window = (value: unknown): CodexRateWindow | null => {
    if (!value || typeof value !== "object") return null;
    const w = value as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === "number" ? v : undefined);
    return { usedPercent: n(w.used_percent), windowDurationMins: n(w.window_minutes), resetsAt: n(w.resets_at) };
  };
  const { windows, limited } = codexRateLimits({
    rateLimits: { primary: window(limits.primary), secondary: window(limits.secondary), rateLimitReachedType: limits.rate_limit_reached_type },
  });
  if (windows.length === 0) return null;
  // Every spent window has to have room again, so the last to reset decides.
  const resets = limited ? windows.flatMap((w) => (w.usedPercent >= 100 && w.resetsAt ? [w.resetsAt] : [])) : [];
  return { status: limited ? "rejected" : "allowed", resetsAt: resets.sort().at(-1) ?? null, windows };
}

/**
 * The plan's usage, asked of Codex's own app server (`account/rateLimits/read`):
 * the CLI reads its login and asks OpenAI, the harness never sees the token.
 */
export async function readCodexRateLimits(ctx: RunContext, bin: string): Promise<ProviderRateLimits> {
  const { result, error, refused } = await queryCodexServer(ctx, bin, {
    method: "account/rateLimits/read", params: {}, timeoutMs: 15_000, what: "usage lookup",
  });
  if (refused) throw new Error("Codex app server refused to start");
  if (error) {
    const reason = typeof error.message === "string" ? error.message : "";
    // 0.166 answers a signed-out home with -32600 "codex account authentication required to read rate limits".
    if (/authentication required|not (logged|signed) in|login required/i.test(reason)) throw new RateLimitsAuthError(reason);
    throw new Error(reason ? `Codex could not read its usage: ${reason}` : "Codex could not read its usage");
  }
  return codexRateLimits(result);
}

/**
 * Shown before Codex subscription mode can be enabled. OpenAI's guidance is
 * conservative here, and the honest thing is to repeat it in plain words
 * rather than bury it: the person chose, and the harness said what it knew.
 */
export const CODEX_SUBSCRIPTION_WARNING =
  "Codex subscription auth in automation is an advanced path. OpenAI's guidance is to use an " +
  "API key for programmatic runs, and not to use account auth for public or open-source " +
  "repositories. Your ChatGPT credentials will be stored on this server and used to run agents " +
  "in containers you control. Only enable this on a machine you own and for repositories you trust.";

export interface CodexCapabilities {
  ignoreRules: boolean;
  /**
   * Whether Codex's own Linux sandbox (bubblewrap) can start where turns
   * run. `false` only when the probe failed for the known reason -- no user
   * namespaces, as in a default Docker container; unknown otherwise.
   */
  sandbox?: boolean;
  /** The trust table for UCCH's own hooks (`codex-hooks.ts`). Absent: this CLI is given none. */
  hookTrust?: string;
}

/** `--sandbox` values the harness passes. Read-only is never one (it looks broken). */
export type CodexSandboxMode = "workspace-write" | "danger-full-access" | "read-only";

/**
 * `CODEX_SANDBOX`: a fixed mode, or `auto` -- workspace-write where Codex's
 * sandbox can start, full access where it cannot (inside a container, which
 * is then the isolation). Without this, every shell call a containerised
 * Codex makes fails with "bwrap: No permissions to create a new namespace".
 */
export type CodexSandboxPolicy = "auto" | CodexSandboxMode;

/** How chat turns reach Codex: `app-server` streams them live where it can; `exec` is the old way, always. */
export type CodexTransport = "app-server" | "exec";

export function codexSandboxMode(policy: CodexSandboxPolicy, caps: CodexCapabilities): CodexSandboxMode {
  if (policy !== "auto") return policy;
  return caps.sandbox === false ? "danger-full-access" : "workspace-write";
}

/** bubblewrap's words when it cannot make a namespace (EPERM, or ENOSPC when nested). */
const NO_NAMESPACES = /bwrap:|creating new namespace failed|no permissions to create a new namespace|unprivileged.*namespace|setting up uid map/i;

/**
 * Runs `true` under Codex's sandbox, the way a turn's commands would run.
 * `true`/`false` when that answers it, `undefined` when the result says
 * nothing about namespaces (an old CLI without `codex sandbox`, a timeout).
 */
export async function probeCodexSandbox(ctx: RunContext, bin: string): Promise<boolean | undefined> {
  const result = await ctx.host
    .run({ argv: [bin, "sandbox", "true"], cwd: ctx.cwd, env: ctx.env }, { timeoutMs: 15_000 })
    .catch(() => null);
  if (!result) return undefined;
  if (result.code === 0) return true;
  return NO_NAMESPACES.test(`${result.stderr}\n${result.stdout}`) ? false : undefined;
}

function codexWindowArgs(model?: string | null): string[] {
  if (model !== "gpt-6.3-astra") return [];
  return ["-c", `model_context_window=${cliContextWindow("codex", model)}`];
}

export function codexArgv(input: {
  bin: string;
  model?: string;
  effort?: ReasoningEffort;
  resumeToken?: string;
  /** Whether the workspace is a git repository. Codex refuses one that is not, unless told. */
  isRepo: boolean;
  caps: CodexCapabilities;
  /** Defaults to workspace-write. */
  sandbox?: CodexSandboxMode;
  /** The OMP bridge (solution §10.3). Absent: no MCP server is added. */
  mcp?: CodexMcpServer;
  /** Pictures attached to the message, as files (`-i`). */
  images?: readonly string[];
  /** A knowledge-only turn: Codex's web search is switched off. */
  noWeb?: boolean;
  /** Add UCCH's hooks, where the probe found them supported. */
  hooks?: boolean;
}): string[] {
  const argv = [input.bin, "exec"];
  argv.push("--json", ...codexWindowArgs(input.model));
  // The default sandbox is read-only, which makes the agent look broken.
  // Full access only where Codex's own sandbox cannot start, which is inside
  // a container (codexSandboxMode).
  argv.push("--sandbox", input.sandbox ?? "workspace-write");
  // Subscription image generation must be available in headless chat turns too.
  argv.push("-c", "features.image_generation=true");
  if (!input.isRepo) argv.push("--skip-git-repo-check");
  // A cloned repository's own `.rules` is model-visible instruction from a
  // stranger, so it does not apply.
  if (input.caps.ignoreRules) argv.push("--ignore-rules");
  if (input.model) argv.push("--model", input.model);
  if (input.effort && input.effort !== "off") {
    argv.push("-c", `model_reasoning_effort=${JSON.stringify(input.effort)}`);
  }
  // Every current model's own default is no summary at all, and the chat
  // shows what the model thought.
  argv.push("-c", 'model_reasoning_summary="detailed"');
  // No `model_auto_compact_token_limit`: Codex compacts at its own default
  // (plan2 §3.1). Every compaction leaves the cache cold, so fewer and later
  // is cheaper; the server compacts between turns before the window fills.
  if (input.noWeb) argv.push("-c", 'web_search="disabled"');
  if (input.mcp) argv.push(...codexMcpArgs("omp", input.mcp));
  if (input.hooks && input.caps.hookTrust) argv.push(...codexHookArgs(input.caps.hookTrust));
  // Attached pictures, for the prompt on stdin. `--image` takes several
  // values, so each is its own `--image=` argument: in the spaced form the
  // `resume` subcommand after it would be read as one more image.
  for (const image of input.images ?? []) argv.push(`--image=${image}`);
  // Exec-only options such as --sandbox must precede the resume subcommand.
  if (input.resumeToken) argv.push("resume", input.resumeToken);
  return argv;
}

/**
 * `-c` overrides adding one MCP server. Values are TOML: a JSON string is
 * a TOML basic string (the same escapes), and a JSON array of strings a
 * TOML array, so no path can break out into another key.
 */
export function codexMcpArgs(name: string, server: CodexMcpServer): string[] {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`not an MCP server name: ${name}`);
  const key = `mcp_servers.${name}`;
  const args = [
    "-c",
    `${key}.command=${JSON.stringify(server.command)}`,
    "-c",
    `${key}.args=${JSON.stringify(server.args)}`,
  ];
  for (const [variable, value] of Object.entries(server.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw new Error(`not an environment variable: ${variable}`);
    args.push("-c", `${key}.env.${variable}=${JSON.stringify(value)}`);
  }
  args.push("-c", `${key}.tool_timeout_sec=${Math.ceil(server.toolTimeoutSec)}`);
  if (server.toolsApproval) args.push("-c", `${key}.default_tools_approval_mode=${JSON.stringify(server.toolsApproval)}`);
  return args;
}

/**
 * The message a Codex run is given.
 *
 * `codex exec` has no flag for adding to its instructions that every version
 * has, so UCCH's instructions ride in the message: fenced, with the
 * person's request fenced apart from them (t3code's `t3OrchestrationPrompt`),
 * so neither can be read as part of the other. The server decides what a
 * turn is handed (`apps/server/src/cli-instructions.ts`): everything on a new
 * session, only what changes per turn on a resumed one, whose history holds
 * the rest. The image rules go every turn, as they always have.
 *
 * A slash command is sent exactly as written: text in front of it would
 * turn it into prose.
 */
export function codexPrompt(prompt: string, instructions?: string): string {
  if (prompt.trimStart().startsWith("/")) return prompt;
  const fenced = [CODEX_IMAGE_INSTRUCTIONS, instructions?.trim()].filter(Boolean).join("\n\n");
  return `<ucch_instructions>\n${fenced}\n</ucch_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

export async function probeCodex(
  ctx: RunContext,
  bin: string,
): Promise<ProviderHealth & { caps: CodexCapabilities }> {
  const caps: CodexCapabilities = { ignoreRules: false };
  const forbidden = forbiddenEnvPresent(ctx.env);
  const warnings = [CODEX_SUBSCRIPTION_WARNING];
  if (forbidden) warnings.push(`${forbidden} is set in the provider environment; runs would bill an API key.`);

  const base = (over: Partial<ProviderHealth>): ProviderHealth & { caps: CodexCapabilities } => ({
    installed: false,
    authenticated: false,
    authMode: "none",
    warnings,
    ...over,
    caps,
  });

  const spec = (argv: string[]) => ({ argv: [bin, ...argv], cwd: ctx.cwd, env: ctx.env });
  // The three together: each is a process start, and a send can wait on them.
  // `codex login status` says how, in prose, and exits non-zero when not at
  // all. The credential file itself is never opened: it is a password.
  const [version, help, status] = await Promise.all([
    ctx.host.run(spec(["--version"]), { timeoutMs: 15_000 }).catch(() => null),
    ctx.host.run(spec(["exec", "--help"]), { timeoutMs: 15_000 }).catch(() => null),
    ctx.host.run(spec(["login", "status"]), { timeoutMs: 15_000 }).catch(() => null),
  ]);
  if (!version || version.code !== 0) {
    return base({ error: version?.stderr.trim() || "codex is not installed" });
  }

  caps.ignoreRules = (help?.stdout ?? "").includes("--ignore-rules");

  const text = `${status?.stdout ?? ""}\n${status?.stderr ?? ""}`;
  const loggedIn = status?.code === 0 && /logged in/i.test(text) && !/not logged in/i.test(text);
  const authMode: ProviderHealth["authMode"] = !loggedIn
    ? "none"
    : /api key/i.test(text)
      ? "api-key"
      : "subscription";

  return base({
    installed: true,
    version: version.stdout.trim().split(/\s+/).pop(),
    authenticated: loggedIn,
    authMode,
  });
}

/**
 * Codex's words for a plan's usage limit or quota, as 0.166.0 writes them
 * (read from its binary): "You’ve hit your usage limit. Upgrade to Plus …",
 * "… Visit https://chatgpt.com/settings/usage to purchase more credits",
 * "… for <model>. Switch to another model now", "Quota exceeded. Check your
 * plan and billing details.", "Your workspace is out of credits. …" and "You
 * hit your spend cap set in your workspace. …". The apostrophe is U+2019.
 * "To use Codex with your ChatGPT plan, upgrade to Plus" is not one: no reset
 * brings that plan back.
 */
const CODEX_LIMIT =
  /\bYou['’]ve hit your usage limit\b|\bQuota exceeded\. Check your plan\b|\bworkspace is out of credits\b|\bYou hit your spend cap\b/i;

/** Whether a failure's text says the subscription hit its limit. */
export function isCodexLimit(message: string): boolean {
  return CODEX_LIMIT.test(message);
}

/** An item as `codex exec --json` prints it. Only the fields read here. */
interface Item {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number;
  status?: string;
  changes?: { path?: string; kind?: string }[];
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  query?: string;
  items?: unknown;
  message?: string;
  receiver_thread_ids?: string[];
  sender_thread_id?: string;
  prompt?: string;
  model?: string;
  agents_states?: Record<string, { status?: string; message?: string | null }>;
  /** An image generation item: the prompt as the model rewrote it. */
  revised_prompt?: string;
}

interface Line {
  type?: string;
  thread_id?: string;
  item?: Item;
  usage?: Record<string, unknown>;
  error?: { message?: string } | string;
  message?: string;
}

export class CodexNormaliser implements Normaliser {
  #sessionId: string | null = null;
  #closed = false;
  readonly imagePaths = new Set<string>();
  /**
   * Messages and reasoning whose text already went out as deltas (the app
   * server streams them, `codex-app-server.ts`): their completed item adds
   * only the durable message, not the whole text again.
   */
  readonly streamed = new Set<string>();
  /** Tool items announced by `item.started`, with when. */
  #started = new Map<string, number>();
  #completed = new Set<string>();
  readonly subagents: CodexSubagents;

  constructor(
    private readonly ctx: {
      projectId: string;
      threadId: string;
      turnId: string;
      workspace: string;
      now?: () => number;
    },
  ) {
    this.subagents = new CodexSubagents(ctx);
    this.subagents.fileChanges = this;
  }

  /** Changes stdout told of, whose diffs the rollout has yet to. */
  #undiffed: { id: string; key: string }[] = [];
  /** Changes the rollout told of first, and how many polls ago. */
  #unannounced: { id: string; key: string; files: FileDiff[]; polls: number }[] = [];
  /** Told from the rollout alone: their own stdout item, should it come late, is the same change. */
  #told: string[] = [];

  #name(path: string): string {
    return workspaceRelative(this.ctx.workspace, path) ?? path;
  }

  /**
   * A `FileChange` from this turn's rollout. The rollout and stdout number
   * their items apart, so a change is known by the files it touched, oldest
   * first.
   */
  observeFileChange(item: unknown): DomainEvent[] {
    const { id, changes, status } = (item ?? {}) as { id?: unknown; changes?: unknown; status?: unknown };
    if (typeof id !== "string" || status === "failed" || status === "declined" || typeof changes !== "object" || changes === null) return [];
    const files = codexFileDiffs((path) => this.#name(path), item);
    if (files.length === 0) return [];
    const key = changeKey(Object.keys(changes).map((path) => this.#name(path)));
    const at = this.#undiffed.findIndex((call) => call.key === key);
    if (at >= 0) return fileDiffEvent(this.#ids(), this.#undiffed.splice(at, 1)[0]!.id, files);
    this.#unannounced.push({ id, key, files, polls: 0 });
    return [];
  }

  /** Changes stdout has had its time to announce become calls of their own. */
  settleFileChanges(all: boolean): DomainEvent[] {
    const due = this.#unannounced.filter((change) => all || ++change.polls > 2);
    this.#unannounced = this.#unannounced.filter((change) => !due.includes(change));
    return due.flatMap((change) => {
      this.#told.push(change.key);
      const changes = change.files.map((f) => ({ path: f.path, kind: f.change === "added" ? "add" : f.change === "deleted" ? "delete" : "update" }));
      return [
        ...this.#tool("item.completed", change.id, "file_change", { changes }, () => ({
          content: changes.map((c) => `${c.kind} ${c.path}`).join("\n"),
          isError: false,
        })),
        ...fileDiffEvent(this.#ids(), change.id, change.files),
        ...this.#changed(changes),
      ];
    });
  }

  #ids() {
    return { threadId: this.ctx.threadId, turnId: this.ctx.turnId };
  }

  #changed(changes: readonly { path?: string; kind?: string }[]): DomainEvent[] {
    return changes.flatMap((change): DomainEvent[] => {
      const path = workspaceRelative(this.ctx.workspace, change.path!);
      if (!path) return [];
      return [
        {
          type: "file.changed",
          projectId: this.ctx.projectId,
          path,
          change: change.kind === "add" ? "added" : change.kind === "delete" ? "deleted" : "modified",
        },
      ];
    });
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  push(raw: string): DomainEvent[] {
    if (!raw.trim().startsWith("{")) return [];
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      return [];
    }
    for (const path of rolloutImagePaths(line)) this.imagePaths.add(path);
    for (const path of rolloutImagePaths(line.item)) this.imagePaths.add(path);
    const ids = { threadId: this.ctx.threadId, turnId: this.ctx.turnId };

    switch (line.type) {
      case "thread.started":
        if (!line.thread_id) return [];
        this.#sessionId = line.thread_id;
        return [{ type: "agent.session_started", ...ids, provider: "codex", sessionId: line.thread_id }];

      case "item.started":
      case "item.updated":
      case "item.completed":
        return this.#item(line.type, line.item ?? {});

      case "turn.completed":
        this.#closed = true;
        return [
          {
            type: "agent.turn_completed",
            ...ids,
            stopReason: "end_turn",
            usage: mapCodexUsage(line.usage),
            // Codex reports tokens, not money; the subscription is the bill.
            costUsd: 0,
          },
        ];

      case "turn.failed":
      case "error": {
        // A fatal error is printed twice, `error` and then `turn.failed`
        // with the same message: one failure, so the first one ends it.
        if (this.#closed) return [];
        this.#closed = true;
        const error =
          typeof line.error === "string"
            ? line.error
            : (line.error?.message ?? line.message ?? "codex reported an error");
        return [{ type: "agent.turn_failed", ...ids, error, ...(isCodexLimit(error) ? { limit: true as const } : {}) }];
      }

      default:
        return [];
    }
  }

  finish(exit: ExitStatus & { interrupted: boolean; stderrTail: string }): DomainEvent[] {
    if (this.#closed) return [];
    this.#closed = true;
    const ids = { threadId: this.ctx.threadId, turnId: this.ctx.turnId };
    if (exit.interrupted && (exitedBySignal(exit) || exit.code === 0)) {
      return [
        {
          type: "agent.turn_completed",
          ...ids,
          stopReason: "cancelled",
          usage: mapCodexUsage(undefined),
          costUsd: 0,
        },
      ];
    }
    const why = exit.stderrTail || (exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`);
    return [
      { type: "agent.turn_failed", ...ids, error: `codex exited with ${why}`, ...(isCodexLimit(why) ? { limit: true as const } : {}) },
    ];
  }

  #now(): number {
    return (this.ctx.now ?? Date.now)();
  }

  #item(phase: string, item: Item): DomainEvent[] {
    const ids = { threadId: this.ctx.threadId, turnId: this.ctx.turnId };
    const completed = phase === "item.completed";
    const id = item.id ?? "";

    switch (item.type) {
      case "collab_tool_call": {
        // A replayed completed tool is not a new task on a reusable worker.
        const lifecycle = this.#completed.has(id) ? [] : this.subagents.observe(item);
        return [
          ...this.#tool(phase, id, `codex:${item.tool ?? "collab"}`, { description: item.prompt ?? "Codex subagent", prompt: item.prompt ?? null, model: item.model ?? null }, () => ({ content: describe(item.agents_states), isError: item.status === "failed" })),
          ...lifecycle,
        ];
      }
      case "agent_message":
        if (!completed || !item.text) return [];
        return [
          ...(this.streamed.has(id) ? [] : [{ type: "agent.text_delta" as const, ...ids, text: item.text }]),
          { type: "agent.message", ...ids, content: [{ type: "text", text: item.text }] },
        ];

      case "reasoning":
        if (!completed || !item.text) return [];
        // Durable as well as live: a delta is never stored.
        return [
          ...(this.streamed.has(id) ? [] : [{ type: "agent.thinking_delta" as const, ...ids, text: item.text }]),
          { type: "agent.message", ...ids, content: [{ type: "thinking", thinking: item.text }] },
        ];

      case "command_execution":
        return this.#tool(phase, id, "bash", { command: item.command ?? "" }, () => ({
          content: [item.aggregated_output ?? "", ...(typeof item.exit_code === "number" ? [`exit code: ${item.exit_code}`] : [])]
            .filter(Boolean)
            .join(item.aggregated_output?.endsWith("\n") ? "" : "\n"),
          isError: (item.exit_code ?? 0) !== 0 || item.status === "failed",
        }));

      case "file_change": {
        if (!completed) return [];
        const changes = (item.changes ?? []).filter((c) => typeof c.path === "string");
        const key = changeKey(changes.map((c) => this.#name(c.path!)));
        const told = this.#told.indexOf(key);
        if (told >= 0 && item.status !== "failed" && !this.#completed.has(id)) {
          this.#told.splice(told, 1);
          this.#completed.add(id);
          return [];
        }
        const replayed = this.#completed.has(id);
        const events = this.#tool(
          "item.completed",
          id,
          "file_change",
          { changes },
          () => ({
            content: changes.map((c) => `${c.kind ?? "update"} ${c.path}`).join("\n"),
            isError: item.status === "failed",
          }),
        );
        if (item.status === "failed") return events;
        if (!replayed) {
          const at = this.#unannounced.findIndex((change) => change.key === key);
          if (at >= 0) events.push(...fileDiffEvent(ids, id, this.#unannounced.splice(at, 1)[0]!.files));
          else this.#undiffed.push({ id, key });
        }
        events.push(...this.#changed(changes));
        return events;
      }

      case "mcp_tool_call":
        return this.#tool(
          phase,
          id,
          `mcp:${item.server ?? "server"}.${item.tool ?? "tool"}`,
          item.arguments ?? null,
          () => ({
            content: item.error ? describe(item.error) : describe(item.result),
            isError: Boolean(item.error) || item.status === "failed",
          }),
        );

      // Codex's own image generation, where its stream announces it: the
      // chat draws its loading card while it runs. The picture itself is
      // imported from the rollout and appended to the reply when the turn
      // ends (codex-images.ts), so the result names no file.
      case "image_generation":
      case "imageGeneration":
        return this.#tool(phase, id, "image_generate", { prompt: item.revised_prompt ?? item.prompt ?? "" }, () => ({
          content: item.status === "failed" || item.error ? describe(item.error ?? "image generation failed") : "Image generated. It is shown with the reply.",
          isError: item.status === "failed" || Boolean(item.error),
        }));

      case "web_search":
        return this.#tool(phase, id, "web_search", { query: item.query ?? "" }, () => ({
          content: "",
          isError: false,
        }));

      case "todo_list":
        return this.#tool(phase, id, "plan_update", { items: item.items ?? [] }, () => ({
          content: "",
          isError: false,
        }));

      case "error": {
        const error = item.message ?? "codex reported an error";
        return [{ type: "agent.turn_failed", ...ids, error, ...(isCodexLimit(error) ? { limit: true as const } : {}) }];
      }

      default:
        return [];
    }
  }

  /**
   * A tool's lifecycle as two events. The call is written when the item is
   * first seen -- on `started` normally, but lazily on `completed` for an
   * item that arrived whole -- and the result when it completes.
   */
  #tool(
    phase: string,
    id: string,
    name: string,
    input: unknown,
    result: () => { content: string; isError: boolean },
  ): DomainEvent[] {
    const ids = { threadId: this.ctx.threadId, turnId: this.ctx.turnId };
    const events: DomainEvent[] = [];
    if (this.#completed.has(id)) return events;
    if (!this.#started.has(id)) {
      this.#started.set(id, this.#now());
      events.push({ type: "agent.tool_use", ...ids, toolUseId: id, name, input });
    }
    if (phase !== "item.completed") return events;
    const startedAt = this.#started.get(id) ?? this.#now();
    this.#started.delete(id);
    this.#completed.add(id);
    const { content, isError } = result();
    events.push({
      type: "agent.tool_result",
      ...ids,
      toolUseId: id,
      content,
      isError,
      durationMs: Math.max(0, this.#now() - startedAt),
    });
    return events;
  }
}

function changeKey(paths: readonly string[]): string {
  return [...new Set(paths)].sort().join("\0");
}

function describe(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/**
 * Codex's usage as `TokenUsage`. Codex counts the cached prefix inside
 * `input_tokens`; UCCH's contract is uncached input apart from the cache
 * (`TokenUsage`), so the cached part is taken out here.
 *
 * `turn.completed.usage` is the thread's running total on 0.170.0, not the
 * turn's (`codex-rollout.ts`): `withCodexContext` replaces it with the
 * turn's own share from the rollout whenever there is one.
 */
export function mapCodexUsage(usage: Record<string, unknown> | undefined): TokenUsage {
  const n = (key: string) => {
    const value = usage?.[key];
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  };
  const input = n("input_tokens");
  const cached = Math.min(input, n("cached_input_tokens"));
  return {
    inputTokens: input - cached,
    outputTokens: n("output_tokens"),
    cacheReadInputTokens: cached,
    cacheCreationInputTokens: n("cache_write_input_tokens"),
  };
}

/** How often the meter reads a running Codex turn's rollout. */
export const CODEX_LIVE_POLL_MS = 3_000;

/**
 * A Codex turn's context reading and usage, from its rollout (plan2 §1.3):
 * after the run's events end -- the terminal one held back -- the rollout
 * written since the turn began is read for the last call's
 * `last_token_usage` and the model's `model_context_window`, and a
 * `context.usage` goes out ahead of the turn's end. The turn's usage is its
 * own share of the running total. A compaction Codex made mid-turn becomes
 * the chat's divider.
 *
 * No rollout, or no reading in it: the reading is `unavailable`, which shows
 * as unknown and triggers nothing.
 *
 * While the turn runs, the rollout is also read as it grows (`RolloutTail`,
 * every `livePollMs`), and each new call's size goes out as a
 * `context.usage` of its own, so the meter moves with the turn as it does
 * for Claude Code rather than only at its end.
 */
export function withCodexContext(
  input: ProviderRunInput,
  start: () => AgentRun,
  sessionId: () => string | null,
  now: () => number = Date.now,
  livePollMs: number = CODEX_LIVE_POLL_MS,
): AgentRun {
  const previous = codexRollout(input.ctx.env.CODEX_HOME, input.resumeToken);
  let offset = 0;
  try {
    if (previous) offset = statSync(previous).size;
  } catch {}
  const run = start();
  const ids = { threadId: input.threadId, turnId: input.turnId };
  // The meter during the turn: Codex writes each call's `token_count` to
  // its rollout as it goes, and `exec --json` prints none of them.
  const tail = new RolloutTail(() => codexRollout(input.ctx.env.CODEX_HOME, sessionId() ?? input.resumeToken), { path: previous, offset });
  // The plan's usage, sent on when it moved.
  let limitsSent = "";
  const limitsOf = (raw: unknown): DomainEvent[] => {
    const limits = codexRolloutRateLimit(raw);
    const key = limits ? JSON.stringify(limits) : limitsSent;
    if (!limits || key === limitsSent) return [];
    limitsSent = key;
    return [{ type: "agent.rate_limit", ...ids, provider: "codex", ...limits }];
  };
  const live = async (): Promise<DomainEvent | null> => {
    if (!(await tail.poll())) return null;
    const last = tail.reading.last;
    if (!last) return null;
    const call = lastCallUsage(last);
    const usedTokens = last.total || occupancy(call);
    if (usedTokens <= 0) return null;
    const windowTokens = tail.reading.windowTokens ?? cliContextWindow("codex", input.model ?? null);
    return {
      type: "context.usage",
      ...ids,
      usedTokens,
      windowTokens,
      thresholdTokens: windowTokens ? codexCompactThreshold(windowTokens) : null,
      status: tail.reading.windowTokens ? "complete" : "partial",
      cachedTokens: call.cacheReadInputTokens,
      harness: "codex",
      model: input.model ?? null,
      at: new Date(now()).toISOString(),
    };
  };
  return {
    ...run,
    events: {
      async *[Symbol.asyncIterator]() {
        const terminal: DomainEvent[] = [];
        const iterator = run.events[Symbol.asyncIterator]();
        let pending = iterator.next();
        let lastPoll = now();
        let finished = false;
        try {
          for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const tick = new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), Math.max(0, livePollMs - (now() - lastPoll)));
            });
            const next = await Promise.race([pending, tick]);
            clearTimeout(timer);
            if (next === null || now() - lastPoll >= livePollMs) {
              // Quiet (a long call, a subagent at work) or busy: either way
              // the meter is brought up to date every `livePollMs`.
              lastPoll = now();
              const reading = await live().catch(() => null);
              if (reading) yield reading;
              yield* limitsOf(tail.reading.rateLimits);
              if (next === null) continue;
            }
            if (next.done) {
              finished = true;
              break;
            }
            pending = iterator.next();
            const event = next.value;
            if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") terminal.push(event);
            else yield event;
          }
        } finally {
          if (!finished) await iterator.return?.().catch(() => {});
        }
        const rollout = codexRollout(input.ctx.env.CODEX_HOME, sessionId() ?? input.resumeToken);
        const read = rollout ? await readCodexRollout(rollout, rollout === previous ? offset : 0) : null;
        const reading = read?.reading;
        const windowTokens = reading?.windowTokens ?? cliContextWindow("codex", input.model ?? null);
        yield* limitsOf(reading?.rateLimits);
        for (const compaction of reading?.compactions ?? []) {
          yield {
            type: "context.injected",
            ...ids,
            source: "compaction",
            content: "",
            compaction: { method: "auto", ...(compaction.tokensAfter !== null ? { tokensAfter: compaction.tokensAfter } : {}) },
          };
        }
        const last = reading?.last ?? null;
        const call = last ? lastCallUsage(last) : null;
        const usedTokens = last ? last.total || occupancy(call!) : null;
        const first = reading?.first ?? null;
        yield {
          type: "context.usage",
          ...ids,
          usedTokens: usedTokens && usedTokens > 0 ? usedTokens : null,
          windowTokens,
          thresholdTokens: windowTokens ? codexCompactThreshold(windowTokens) : null,
          status: usedTokens && usedTokens > 0 ? (reading?.windowTokens ? "complete" : "partial") : "unavailable",
          cachedTokens: call ? call.cacheReadInputTokens : null,
          ...(first ? { cacheHitRatio: cacheHitRatio(lastCallUsage(first)) } : {}),
          harness: "codex",
          model: input.model ?? null,
          at: new Date(now()).toISOString(),
        };
        for (const event of terminal) {
          if (event.type === "agent.turn_completed" && reading?.total && event.stopReason !== "cancelled") {
            yield { ...event, usage: turnUsage(reading.total, read!.before) };
          } else {
            yield event;
          }
        }
      },
    },
  };
}

/** v2 workers must be addressed through the resumed parent, not exec resume on the child. */
export function codexSubagentPrompt(text: string, subagentId: string, parentSession: string | undefined): string {
  const prefix = `${parentSession}:`;
  const target = subagentId.startsWith(prefix) ? subagentId.slice(prefix.length) : "";
  if (!parentSession || !/^\/root(?:\/[a-zA-Z0-9_-]+)+$/.test(target)) throw new Error("This Codex subagent cannot be resumed from this parent session.");
  return [
    `The user is chatting directly with your existing native subagent ${JSON.stringify(target)} about its current task.`,
    "Use collaboration.followup_task to pass the user message below verbatim to that exact existing agent, then wait for its final response.",
    "The selected agent may answer questions or edit its current task in the existing workspace. Do not spawn a replacement, ask a sibling, answer for it, or do its edits yourself.",
    "If the selected agent is unavailable, report the delivery failure clearly. Do not silently substitute another agent.",
    "<subagent-user-message>", text, "</subagent-user-message>",
  ].join("\n\n");
}

export class CodexProvider implements AgentProvider {
  // codex-cli 0.177.3 has no Bash updatedToolOutput field and reports
  // "PostToolUse hook returned unsupported updatedMCPToolOutput". The
  // app-server uses the same engine without a result replacement API.
  capturesOutput(_ctx: RunContext): Promise<boolean> {
    return Promise.resolve(false);
  }

  readonly id = "codex" as const;
  readonly label = "Codex";
  readonly models = CODEX_MODELS;
  listModels(ctx: RunContext): Promise<ProviderModel[]> {
    return listCodexModels(ctx, this.bin);
  }
  rateLimits(ctx: RunContext): Promise<ProviderRateLimits> {
    return readCodexRateLimits(ctx, this.bin);
  }
  #caps: CodexCapabilities | null = null;
  /** Whether the sandbox can start here: a property of the host, probed once. */
  #sandbox: Promise<boolean | undefined> | null = null;
  /** The hooks' trust table by CLI version: null where that version has no such hooks. */
  #hookTrust = new Map<string, string | null>();

  constructor(
    private readonly bin: string,
    /** Whether `cwd` is a git repository; the server knows, the package does not look. */
    private readonly isRepo: (cwd: string) => boolean = () => true,
    private readonly sandboxPolicy: CodexSandboxPolicy = "auto",
    /** `CODEX_TRANSPORT`: the app server where it can stand in for exec (`codex-app-server.ts`), or exec always. */
    private readonly transport: CodexTransport = "app-server",
  ) {}

  async probe(ctx: RunContext): Promise<ProviderHealth> {
    const { caps, ...health } = await probeCodex(ctx, this.bin);
    if (!health.installed) return health;
    if (this.sandboxPolicy === "auto") {
      this.#sandbox ??= probeCodexSandbox(ctx, this.bin);
      const sandbox = await this.#sandbox;
      if (sandbox === undefined) this.#sandbox = null; // ask again next probe
      else caps.sandbox = sandbox;
    }
    const version = health.version ?? "";
    if (!this.#hookTrust.has(version)) {
      // No answer is not "no": the next probe asks again.
      const trust = await probeCodexHooks(ctx, this.bin).catch(() => undefined);
      if (trust !== undefined) this.#hookTrust.set(version, trust);
    }
    const trust = this.#hookTrust.get(version);
    if (trust) caps.hookTrust = trust;
    this.#caps = caps;
    if (codexSandboxMode(this.sandboxPolicy, caps) === "danger-full-access") {
      health.warnings = [
        ...(health.warnings ?? []),
        this.sandboxPolicy === "auto"
          ? "Codex's own sandbox cannot start on this server (no user namespaces, as in a container), so Codex runs with full access inside it."
          : "CODEX_SANDBOX=danger-full-access: Codex runs without its own sandbox.",
      ];
    }
    return health;
  }

  async prepare(ctx: RunContext): Promise<void> {
    if (!this.#caps) await this.probe(ctx);
  }

  run(input: ProviderRunInput): AgentRun {
    const caps: CodexCapabilities = this.#caps ?? { ignoreRules: false };
    const hook = caps.hookTrust ? input.doneHook?.command : undefined;
    // A plan-mode draft changes nothing, whatever the sandbox would allow.
    const sandbox = input.readOnly ? "read-only" : codexSandboxMode(this.sandboxPolicy, caps);
    const normaliser = new CodexNormaliser({
      projectId: input.projectId,
      threadId: input.threadId,
      turnId: input.turnId,
      workspace: input.ctx.cwd,
    });
    const prompt = codexPrompt(input.subagentId ? codexSubagentPrompt(input.prompt, input.subagentId, input.resumeToken) : input.prompt, input.instructions);
    const home = input.ctx.env.CODEX_HOME ?? (input.ctx.env.HOME ? join(input.ctx.env.HOME, ".codex") : undefined);
    const appServer = this.transport === "app-server" && !codexRulesPresent(input.ctx.cwd, home);
    const spec = appServer
      ? {
          argv: [...codexAppServerArgv({
            bin: this.bin,
            ...(input.noWeb ? { noWeb: true } : {}),
            ...(input.codexMcp ? { mcp: input.codexMcp } : {}),
            ...(hook && caps.hookTrust ? { hookTrust: caps.hookTrust } : {}),
          }), ...codexWindowArgs(input.model)],
          stdin: CODEX_APP_SERVER_INITIALIZE,
          holdStdin: true,
        }
      : null;
    const reader: Normaliser = appServer
      ? new CodexAppServerNormaliser(normaliser, {
          cwd: input.ctx.cwd,
          sandbox,
          prompt,
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.resumeToken ? { resumeToken: input.resumeToken } : {}),
          ...(input.images?.length ? { images: input.images.map((image) => image.path) } : {}),
        }, { threadId: input.threadId, turnId: input.turnId })
      : normaliser;
    return withCodexImages(input, () => withCodexContext(input, () => withCodexSubagents(input, runCli({
      provider: "codex",
      ctx: hook ? { ...input.ctx, env: { ...input.ctx.env, [CODEX_HOOK_ENV]: hook } } : input.ctx,
      spec: spec ?? {
        argv: codexArgv({
          bin: this.bin,
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.resumeToken ? { resumeToken: input.resumeToken } : {}),
          isRepo: this.isRepo(input.ctx.cwd),
          ...(input.noWeb ? { noWeb: true } : {}),
          caps,
          hooks: hook !== undefined,
          sandbox,
          ...(input.codexMcp ? { mcp: input.codexMcp } : {}),
          ...(input.images?.length ? { images: input.images.map((image) => image.path) } : {}),
        }),
        stdin: prompt,
      },
      normaliser: reader,
    }), normaliser.subagents, () => normaliser.sessionId), () => normaliser.sessionId), () => normaliser.sessionId, () => [...normaliser.imagePaths]);
  }

  compact(input: ProviderCompactInput): Promise<DomainEvent[]> {
    return compactCodexThread(input, this.bin);
  }

  ask(input: ProviderAskInput): Promise<string> {
    return askCodex(input, this.bin);
  }
}

/** How long a compaction may take before it is given up on. */
const CODEX_COMPACT_TIMEOUT_MS = 10 * 60_000;

/**
 * Compacts a Codex session in place (plan2 §3.2) through its app server:
 * `thread/resume`, then `thread/compact/start`, until the compaction's turn
 * completes. `codex exec resume <id> "/compact"` cannot do it: exec sends
 * the text to the model as a message (`codex-rollout.ts`). The reading
 * before is the resume's `thread/tokenUsage/updated`, the one after the
 * compaction's.
 */
export async function compactCodexThread(input: ProviderCompactInput, bin: string): Promise<DomainEvent[]> {
  if (!/^[a-zA-Z0-9-]+$/.test(input.resumeToken)) throw new Error("not a Codex session id");
  const ctx = input.ctx;
  const server = openCodexServer(ctx, bin, codexWindowArgs(input.model));
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Codex took too long to compact the session")), input.timeoutMs ?? CODEX_COMPACT_TIMEOUT_MS);
  });
  const stopped = new Promise<never>((_, reject) => {
    if (input.signal?.aborted) reject(new Error("Stopped."));
    input.signal?.addEventListener("abort", () => reject(new Error("Stopped.")), { once: true });
  });
  type Usage = { totalTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number };
  let before: number | null = null;
  let after: number | null = null;
  let windowTokens: number | null = null;
  let compacting = false;
  let compacted = false;
  try {
    await Promise.race([timeout, stopped, (async () => {
      for await (const message of server.messages()) {
        if (message.id === 1) {
          if (message.error) throw new Error("Codex's app server refused to start");
          server.send({ method: "initialized", params: {} });
          server.send({ id: 2, method: "thread/resume", params: { threadId: input.resumeToken, excludeTurns: true } });
          continue;
        }
        if (message.id === 2) {
          if (message.error) throw new Error(`Codex could not open the session: ${message.error.message ?? "unknown error"}`);
          compacting = true;
          server.send({ id: 3, method: "thread/compact/start", params: { threadId: input.resumeToken } });
          continue;
        }
        if (message.id === 3 && message.error) throw new Error(`Codex refused to compact: ${message.error.message ?? "unknown error"}`);
        const params = message.params ?? {};
        if (params.threadId !== undefined && params.threadId !== input.resumeToken) continue;
        if (message.method === "thread/tokenUsage/updated") {
          const usage = params.tokenUsage as { last?: Usage; total?: Usage; modelContextWindow?: number | null } | undefined;
          const size = usage?.last?.totalTokens;
          if (typeof usage?.modelContextWindow === "number" && usage.modelContextWindow > 0) windowTokens = usage.modelContextWindow;
          if (typeof size === "number" && size >= 0) {
            if (compacted) after = size;
            else if (!compacting || before === null) before = size;
            else after = size;
          }
          continue;
        }
        if (message.method === "item/completed" && (params.item as { type?: unknown } | undefined)?.type === "contextCompaction") {
          compacted = true;
          continue;
        }
        if (message.method === "thread/compacted") {
          compacted = true;
          continue;
        }
        if (message.method === "turn/completed" && compacting) {
          const turn = params.turn as { status?: string; error?: { message?: string } | null } | undefined;
          if (turn?.status && turn.status !== "completed") throw new Error(turn.error?.message || `Codex's compaction ${turn.status}`);
          return;
        }
      }
      throw new Error("Codex exited before the compaction finished");
    })()]);
  } finally {
    clearTimeout(timer!);
    await server.close();
  }
  const window = windowTokens ?? cliContextWindow("codex", input.model ?? null);
  return [
    {
      type: "context.injected",
      threadId: input.threadId,
      source: "compaction",
      content: "",
      compaction: {
        method: "compact",
        ...(before !== null ? { tokensBefore: before } : {}),
        ...(after !== null ? { tokensAfter: after } : {}),
      },
    },
    {
      type: "context.usage",
      threadId: input.threadId,
      usedTokens: after,
      windowTokens: window,
      thresholdTokens: window ? codexCompactThreshold(window) : null,
      status: after === null ? "unavailable" : windowTokens ? "complete" : "partial",
      harness: "codex",
      model: input.model ?? null,
      at: new Date().toISOString(),
    },
  ];
}

/** The most a one-shot Codex answer may take. */
const CODEX_ASK_TIMEOUT_MS = 5 * 60_000;

/**
 * One answer from Codex, with nothing left behind: `exec --ephemeral` in a
 * read-only sandbox with web search off (unless `web` asks for it), the prompt on stdin, the last
 * message of the JSONL the answer (plan2 §3.5).
 */
export async function askCodex(input: ProviderAskInput, bin: string): Promise<string> {
  const forbidden = forbiddenEnvPresent(input.ctx.env);
  if (forbidden) throw new Error(`${forbidden} is set in the provider environment; refusing to bill an API key`);
  const argv = [bin, "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "-c", input.web ? 'web_search="live"' : 'web_search="disabled"'];
  if (input.model) argv.push("--model", input.model);
  const result = await input.ctx.host.run(
    { argv, cwd: input.ctx.cwd, env: input.ctx.env, stdin: input.prompt },
    { timeoutMs: input.timeoutMs ?? CODEX_ASK_TIMEOUT_MS, ...(input.signal ? { signal: input.signal } : {}) },
  );
  if (input.signal?.aborted) throw new Error("Stopped.");
  let answer = "";
  let failure = "";
  for (const raw of result.stdout.split("\n")) {
    let line: Line;
    try { line = JSON.parse(raw) as Line; } catch { continue; }
    if (line.type === "item.completed" && line.item?.type === "agent_message" && line.item.text) answer = line.item.text;
    if (line.type === "turn.failed" || line.type === "error") {
      failure = typeof line.error === "string" ? line.error : (line.error?.message ?? line.message ?? failure);
    }
  }
  if (answer.trim()) return answer.trim();
  throw new Error(failure || result.stderr.trim().split("\n").at(-1) || `codex exited ${result.code ?? result.signal}`);
}
