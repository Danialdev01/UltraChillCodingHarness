import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { DomainEvent, ReasoningEffort, TokenUsage } from "@ucch/protocol";
import type { ChildHandle, ProcessHost, SpawnSpec } from "./process.js";
import {
  forbiddenEnvFor,
  type AgentProvider,
  type AgentRun,
  type PermissionReply,
  type ProviderHealth,
  type ProviderModel,
  type ProviderRunInput,
  type RunContext,
} from "./types.js";

/**
 * Google Antigravity, through its own Agent Client Protocol server (plan11).
 *
 * UCCH launches the operator-installed, unmodified `agy` binary as
 * `agy acp` and speaks ACP (JSON-RPC 2.0, one message per line) on its
 * stdin and stdout. Nothing here reads, copies or forwards what the CLI's
 * sign-in wrote: the login is `agy acp --login`, the CLI's own remote
 * flow, and the credential stays in the profile's state directory, which
 * only the CLI reads. Usage comes from `agy usage --json`, the documented
 * command, never from Google with the login's token.
 *
 * The launch, environment and usage format follow T3 Code's driver at
 * pingdotgg/t3code@bd04e5f, adapted to UCCH's provider and run contracts.
 */

/** `agy acp` before this only serves allowlisted editors (T3 Code `OPEN_MODEL_ACCESS_RELEASE`). */
export const ANTIGRAVITY_MIN_VERSION = "1.5.1";
/** `agy usage` exists from this release on (Google's usage command docs). */
export const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";
/** The one ACP protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;
/** The personal Google login: the only account mode of the pilot. */
export const ANTIGRAVITY_AUTH_METHOD = "oauth-personal";
/** Where, under the profile's state directory, `agy acp` keeps its own data (`--app-data-dir`). */
export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";
/** What a turn or a probe says when the profile has no login. */
export const ANTIGRAVITY_SIGN_IN_REQUIRED = "Sign in to Antigravity in Settings before you continue.";

/** ACP's "Authentication required". */
const ACP_AUTH_REQUIRED = -32000;
const JSONRPC_METHOD_NOT_FOUND = -32601;

/** initialize: a CLI that has not answered by now is not going to. */
const HANDSHAKE_TIMEOUT_MS = 60_000;
/** session/new, session/load, session/resume, set_* -- anything but the prompt itself. */
const REQUEST_TIMEOUT_MS = 90_000;
/** After session/cancel: how long the prompt gets to settle before the tree is killed. */
const CANCEL_SETTLE_MS = 15_000;
/** After the turn: how long the process gets to exit once its stdin is closed. */
const EXIT_GRACE_MS = 5_000;
/** `--version`. */
const VERSION_TIMEOUT_MS = 15_000;
/** `usage --json`: the whole probe, and what it may print. */
const USAGE_TIMEOUT_MS = 30_000;
const USAGE_STDOUT_MAX = 256 * 1024;
const USAGE_STDERR_MAX = 16 * 1024;
/** A model catalogue is reused this long: discovering one starts an ACP session. */
const MODELS_TTL_MS = 10 * 60_000;
/** Kept of a tool's output for the transcript. */
const TOOL_OUTPUT_MAX = 16_000;
/** Kept of stderr for a failure message. */
const STDERR_TAIL_BYTES = 4 * 1024;
/** A non-JSON stdout line is reported, at most this much of it. */
const MALFORMED_SAMPLE = 200;

/**
 * Variables the Antigravity process must never be handed: each would move
 * it off the profile's personal login (an API key, a Cloud project, ADC) or
 * point it at another profile. Matched case-insensitively.
 */
export const ANTIGRAVITY_REMOVED_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_GEMINI_BASE_URL",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ADC_AUTH",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
] as const;

/**
 * The environment an `agy` process runs under, from the server's scrubbed
 * one: every variable in `ANTIGRAVITY_REMOVED_ENV` dropped, then the
 * profile's state directory and the switches that keep the login in it.
 *
 * - `AGY_ACP_FORCE_FILE_STORAGE`: the login is a file in the state
 *   directory rather than the OS keyring, which a server has none of and
 *   which every profile on the host would share.
 * - `SSH_CONNECTION` and no display: the CLI prints its sign-in link rather
 *   than opening a browser on the server.
 * - `AGY_CLI_DISABLE_AUTO_UPDATE`: the binary is the operator's, and stays
 *   the version that was verified.
 */
export function antigravityEnv(base: Record<string, string>, stateDir: string): Record<string, string> {
  const removed = new Set(ANTIGRAVITY_REMOVED_ENV.map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) if (!removed.has(name.toUpperCase())) env[name] = value;
  env.GEMINI_HOME = stateDir;
  env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  env.SSH_CONNECTION = base.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
  env.PYTHONUNBUFFERED = "1";
  return env;
}

/** The profile's state directory, as the server put it in the run's environment. */
export function antigravityStateDir(ctx: Pick<RunContext, "env">): string {
  const dir = ctx.env.GEMINI_HOME;
  if (!dir || !dir.startsWith("/")) throw new Error("The Antigravity profile has no state directory.");
  return dir;
}

/** Where `agy acp` keeps its login under a state directory (file storage). */
export function antigravityTokenPaths(stateDir: string): string[] {
  const data = join(stateDir, ANTIGRAVITY_APP_DATA_DIR);
  return [join(data, "antigravity-oauth-token"), join(data, "acp_token.json")];
}

/** Whether the profile holds a login, by the files the CLI writes -- never their contents. */
export function antigravitySignedIn(stateDir: string): boolean {
  return antigravityTokenPaths(stateDir).some((path) => existsSync(path));
}

/** `agy acp` with the profile's state directory. */
export function antigravityAcpArgv(bin: string, stateDir: string, options: { sandbox?: boolean; login?: boolean } = {}): string[] {
  return [
    bin,
    "acp",
    "--gemini-dir",
    stateDir,
    // The CLI joins this beneath --gemini-dir.
    "--app-data-dir",
    ANTIGRAVITY_APP_DATA_DIR,
    ...(options.sandbox ? ["--sandbox"] : []),
    ...(options.login ? ["--login"] : []),
  ];
}

// -- Versions ----------------------------------------------------------------

/** `[major, minor, patch]` from the first version-looking run of text, or null. */
export function parseVersion(text: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function versionAtLeast(version: string, minimum: string): boolean {
  const have = parseVersion(version);
  const want = parseVersion(minimum)!;
  if (!have) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i]! !== want[i]!) return have[i]! > want[i]!;
  }
  return true;
}

// -- Health ------------------------------------------------------------------

/**
 * The executable's state on this node, in the words the settings page
 * tells apart. `missing` and `incompatible` are the operator's to fix; a
 * signed-out profile is the person's.
 */
export type AntigravityInstall =
  | { state: "ready"; version: string }
  | { state: "missing"; error: string }
  | { state: "incompatible"; version: string | null; error: string };

export async function probeAntigravityInstall(bin: string, ctx: RunContext): Promise<AntigravityInstall> {
  let result;
  try {
    result = await ctx.host.run({ argv: [bin, "--version"], cwd: ctx.cwd, env: ctx.env }, { timeoutMs: VERSION_TIMEOUT_MS });
  } catch (error) {
    return { state: "missing", error: `The Antigravity executable could not be run: ${error instanceof Error ? error.message : String(error)}` };
  }
  const text = `${result.stdout}\n${result.stderr}`;
  const parsed = parseVersion(text);
  if (result.code !== 0 || !parsed) {
    return {
      state: "incompatible",
      version: parsed ? parsed.join(".") : null,
      error: `\`${bin} --version\` did not report a version (exit ${result.code ?? result.signal}).`,
    };
  }
  const version = parsed.join(".");
  if (!versionAtLeast(version, ANTIGRAVITY_MIN_VERSION)) {
    return {
      state: "incompatible",
      version,
      error: `Antigravity ${version} is older than ${ANTIGRAVITY_MIN_VERSION}, the first release that serves ACP clients like UCCH.`,
    };
  }
  return { state: "ready", version };
}

// -- JSON-RPC over the child's stdio ------------------------------------------

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpError";
  }
}

type RpcId = number | string;
interface RpcMessage {
  jsonrpc?: string;
  id?: RpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

/**
 * One JSON-RPC connection on a child's stdin and stdout.
 *
 * Requests are bounded; every one still pending when the stream ends is
 * rejected, so nothing awaits a process that has gone. A stdout line that
 * is not a JSON-RPC message is counted and reported, never fatal.
 */
export class AcpConnection {
  #next = 1;
  readonly #pending = new Map<RpcId, { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout }>();
  #closed: Error | null = null;
  stderrTail = "";
  malformed = 0;
  lastMalformed = "";

  constructor(
    private readonly child: Pick<ChildHandle, "write" | "lines">,
    private readonly handlers: {
      onNotification(method: string, params: unknown): void;
      /** Answers an agent-to-client request; a thrown `AcpError` is sent as its error. */
      onRequest(id: RpcId, method: string, params: unknown): Promise<unknown> | "deferred";
    },
  ) {}

  /** Reads until the child's output ends, then rejects whatever is pending. */
  async pump(): Promise<void> {
    try {
      for await (const { stream, line } of this.child.lines) {
        if (stream === "stderr") {
          this.stderrTail = (this.stderrTail + line + "\n").slice(-STDERR_TAIL_BYTES);
          continue;
        }
        this.#receive(line);
      }
      this.close(new Error("Antigravity exited"));
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  close(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(id);
    }
  }

  get closed(): boolean {
    return this.#closed !== null;
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs: number | null = REQUEST_TIMEOUT_MS): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      const entry: { resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout } = {
        resolve: (value) => resolve(value as T),
        reject,
      };
      if (timeoutMs !== null) {
        entry.timer = setTimeout(() => {
          if (this.#pending.delete(id)) reject(new Error(`Antigravity did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.#pending.set(id, entry);
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.#closed) this.#send({ jsonrpc: "2.0", method, params });
  }

  respond(id: RpcId, result: unknown): void {
    if (!this.#closed) this.#send({ jsonrpc: "2.0", id, result });
  }

  respondError(id: RpcId, code: number, message: string): void {
    if (!this.#closed) this.#send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  #send(message: RpcMessage): void {
    this.child.write(JSON.stringify(message));
  }

  #receive(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: RpcMessage;
    try {
      message = JSON.parse(trimmed) as RpcMessage;
    } catch {
      this.#malformed(trimmed);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.#malformed(trimmed);
      return;
    }
    const hasId = message.id !== undefined && message.id !== null;
    if (typeof message.method === "string") {
      if (!hasId) {
        this.handlers.onNotification(message.method, message.params);
        return;
      }
      const id = message.id as RpcId;
      let answered: Promise<unknown> | "deferred";
      try {
        answered = this.handlers.onRequest(id, message.method, message.params);
      } catch (error) {
        answered = Promise.reject(error);
      }
      if (answered === "deferred") return;
      answered.then(
        (result) => this.respond(id, result ?? null),
        (error: unknown) =>
          this.respondError(
            id,
            error instanceof AcpError ? error.code : -32603,
            error instanceof Error ? error.message : String(error),
          ),
      );
      return;
    }
    if (!hasId) {
      this.#malformed(trimmed);
      return;
    }
    const pending = this.#pending.get(message.id as RpcId);
    if (!pending) return;
    this.#pending.delete(message.id as RpcId);
    clearTimeout(pending.timer);
    if (message.error) {
      const code = typeof message.error.code === "number" ? message.error.code : -32603;
      const text = typeof message.error.message === "string" ? message.error.message : "Antigravity returned an error";
      pending.reject(new AcpError(code, text, message.error.data));
    } else {
      pending.resolve(message.result);
    }
  }

  #malformed(line: string): void {
    this.malformed++;
    this.lastMalformed = line.slice(0, MALFORMED_SAMPLE);
  }
}

// -- ACP shapes (only what UCCH reads) -----------------------------------------

interface InitializeResult {
  protocolVersion?: number;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean };
    sessionCapabilities?: { resume?: unknown; close?: unknown };
  };
  agentInfo?: { name?: string; version?: string };
  authMethods?: { id?: string }[];
}

interface ConfigOptionValue {
  value?: unknown;
  name?: unknown;
}
interface ConfigOption {
  id?: string;
  category?: string;
  currentValue?: unknown;
  options?: (ConfigOptionValue & { group?: unknown; options?: ConfigOptionValue[] })[];
}
interface SessionSetup {
  sessionId?: string;
  configOptions?: ConfigOption[];
  models?: { currentModelId?: string; availableModels?: { modelId?: string; name?: string }[] };
  modes?: { currentModeId?: string; availableModes?: { id?: string }[] };
}

interface ToolCallFields {
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  content?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: unknown;
}

interface PermissionOption {
  optionId?: string;
  kind?: string;
  name?: string;
}

/** The model picker's entries, from a session's `model` config option or its model list. */
export function acpModels(setup: SessionSetup): ProviderModel[] {
  const option = setup.configOptions?.find((o) => o.id === "model" || o.category === "model");
  const out: ProviderModel[] = [];
  const seen = new Set<string>();
  const add = (id: unknown, name: unknown) => {
    if (typeof id !== "string" || !id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, name: typeof name === "string" && name ? name : id });
  };
  for (const entry of option?.options ?? []) {
    if (Array.isArray(entry.options)) for (const inner of entry.options) add(inner.value, inner.name);
    else add(entry.value, entry.name);
  }
  for (const model of setup.models?.availableModels ?? []) add(model.modelId, model.name);
  return out;
}

/** The value of a session's thought-level option an effort maps to, when it has one. */
function thoughtLevelFor(setup: SessionSetup, effort: ReasoningEffort | undefined): { configId: string; value: string } | null {
  if (!effort || effort === "off") return null;
  const option = setup.configOptions?.find((o) => o.category === "thought_level");
  if (!option?.id) return null;
  const want = effort === "xhigh" ? ["extra", "xhigh", "extra high"] : [effort];
  for (const entry of option.options ?? []) {
    const entries = Array.isArray(entry.options) ? entry.options : [entry];
    for (const candidate of entries) {
      const value = typeof candidate.value === "string" ? candidate.value : null;
      const name = typeof candidate.name === "string" ? candidate.name : "";
      if (value && (want.includes(value.toLowerCase()) || want.includes(name.toLowerCase()))) return { configId: option.id, value };
    }
  }
  return null;
}

function textOf(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).filter(Boolean).join("\n");
  if (typeof content === "object") {
    const block = content as { type?: string; text?: unknown; content?: unknown; path?: unknown; newText?: unknown };
    if (typeof block.text === "string") return block.text;
    if (block.type === "diff" && typeof block.path === "string") return `Edited ${block.path}`;
    if (block.content !== undefined) return textOf(block.content);
  }
  return "";
}

function bounded(text: string, max = TOOL_OUTPUT_MAX): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** A tool call's exit code, when its output carries one (`run_command` reports failures as completed). */
function exitCodeOf(output: unknown): number | null {
  if (!output || typeof output !== "object") return null;
  const value = (output as Record<string, unknown>).exitCode ?? (output as Record<string, unknown>).exit_code;
  return typeof value === "number" ? value : null;
}

/** Whether an error reads as a plan's quota running out. */
export function isAntigravityLimitError(message: string): boolean {
  return /resource[_ ]exhausted|quota (?:exceeded|exhausted|reached)|rate limit|usage limit|exhausted your/i.test(message);
}

const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

function usageOf(result: unknown): TokenUsage {
  const usage = (result as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage || typeof usage !== "object") return ZERO_USAGE;
  const n = (...keys: string[]) => {
    for (const key of keys) {
      const value = usage[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
    }
    return 0;
  };
  return {
    inputTokens: n("inputTokens", "input_tokens"),
    outputTokens: n("outputTokens", "output_tokens"),
    cacheReadInputTokens: n("cachedReadTokens", "cacheReadInputTokens", "cached_read_tokens"),
    cacheCreationInputTokens: n("cachedWriteTokens", "cacheCreationInputTokens", "cached_write_tokens"),
  };
}

/** An async queue of events: the run's `events`. Ends when closed and drained. */
class EventChannel {
  readonly #queue: DomainEvent[] = [];
  #wake: (() => void) | null = null;
  #closed = false;
  push(...events: DomainEvent[]): void {
    if (this.#closed) return;
    this.#queue.push(...events);
    this.#wake?.();
    this.#wake = null;
  }
  close(): void {
    this.#closed = true;
    this.#wake?.();
    this.#wake = null;
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<DomainEvent> {
    for (;;) {
      const next = this.#queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }
}

// -- The provider ----------------------------------------------------------------

export interface AntigravityProviderOptions {
  /** The operator's absolute path to `agy`. */
  bin: string;
  /** Run the agent's terminal commands under `agy acp --sandbox`. */
  sandbox?: boolean;
  /** The wait bounds, ms; tests shorten them. */
  timeouts?: Partial<AntigravityTimeouts>;
}

export interface AntigravityTimeouts {
  handshakeMs: number;
  requestMs: number;
  cancelSettleMs: number;
  exitGraceMs: number;
}

function timeoutsOf(options: AntigravityProviderOptions): AntigravityTimeouts {
  return {
    handshakeMs: HANDSHAKE_TIMEOUT_MS,
    requestMs: REQUEST_TIMEOUT_MS,
    cancelSettleMs: CANCEL_SETTLE_MS,
    exitGraceMs: EXIT_GRACE_MS,
    ...options.timeouts,
  };
}

/** A failed `agy usage --json`, by what the quota service does about it. */
export class AntigravityUsageError extends Error {
  constructor(
    readonly kind: "auth" | "capability" | "transient",
    message: string,
    /** How long the CLI asked to be left alone, ms, when it said. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AntigravityUsageError";
  }
}

/** One quota bucket, as `agy usage --json` reported it. */
export interface AntigravityQuotaBucket {
  id: string;
  /** The group's name ("Gemini models"), as the CLI said it. */
  group: string;
  /** `5h` and `weekly` are kept apart; anything else is `other`. */
  window: "session" | "weekly" | "other";
  label: string;
  /** 0-1, as the CLI reported it. */
  remainingFraction: number;
  /** ISO, or null when the window has not started (epoch 0) or the CLI did not say. */
  resetsAt: string | null;
}

export interface AntigravityUsage {
  buckets: AntigravityQuotaBucket[];
}

/** Parses `agy usage --json`; throws `AntigravityUsageError` when it is not a usable answer. */
export function parseAntigravityUsage(stdout: string): AntigravityUsage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new AntigravityUsageError("transient", "Antigravity's usage output was not JSON.");
  }
  const root = parsed as { status?: unknown; command?: { name?: unknown; data?: { groups?: unknown } } };
  if (typeof root?.status === "string" && root.status.toUpperCase() !== "SUCCESS") {
    throw new AntigravityUsageError("transient", `Antigravity reported usage status ${root.status.slice(0, 80)}.`);
  }
  const groups = root?.command?.data?.groups;
  if (!Array.isArray(groups)) throw new AntigravityUsageError("transient", "Antigravity did not return usable quota information.");
  const buckets: AntigravityQuotaBucket[] = [];
  for (const group of groups as { name?: unknown; buckets?: unknown }[]) {
    const groupName = typeof group?.name === "string" && group.name.trim() ? group.name.trim().slice(0, 80) : "Antigravity";
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets as Record<string, unknown>[]) {
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
      const window = bucket.window === "5h" ? "session" : bucket.window === "weekly" ? "weekly" : "other";
      const name = typeof bucket.name === "string" && bucket.name.trim() ? bucket.name.trim().slice(0, 80) : "Quota";
      const label = window === "session" ? "5-hour" : window === "weekly" ? "Weekly" : name;
      let resetsAt: string | null = null;
      if (typeof bucket.reset_time === "string") {
        const at = Date.parse(bucket.reset_time);
        if (!Number.isNaN(at) && at > 0) resetsAt = new Date(at).toISOString();
      }
      buckets.push({
        id: typeof bucket.id === "string" && bucket.id ? bucket.id.slice(0, 120) : `${groupName}:${label}`,
        group: groupName,
        window,
        label,
        remainingFraction: Math.min(1, Math.max(0, fraction)),
        resetsAt,
      });
    }
  }
  if (buckets.length === 0) throw new AntigravityUsageError("transient", "Antigravity did not return usable quota information.");
  return { buckets };
}

/** A retry delay the CLI's message names ("retry after 120s", "retryDelay: 90s"), ms. */
export function retryAfterMsOf(text: string): number | undefined {
  const match = /retry(?:[ _-]?after|[ _-]?delay|[ _-]in)?["':= ]{0,4}(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)\b/i.exec(text);
  if (!match) return undefined;
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const ms = unit.startsWith("ms") || unit.startsWith("milli") ? value : unit.startsWith("m") ? value * 60_000 : value * 1000;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : undefined;
}

/**
 * A one-shot child with its runtime and output bounded: past `maxStdout` or
 * `maxStderr` bytes, or `timeoutMs`, it is stopped and the call fails.
 */
export async function runBounded(
  host: ProcessHost,
  spec: SpawnSpec,
  limits: { timeoutMs: number; maxStdout: number; maxStderr: number; signal?: AbortSignal },
): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }> {
  const child = host.spawn(spec);
  let stdout = "";
  let stderr = "";
  let failure: string | null = null;
  const stop = (why: string) => {
    if (!failure) failure = why;
    child.signal("SIGTERM");
  };
  const timer = setTimeout(() => stop(`timed out after ${Math.round(limits.timeoutMs / 1000)}s`), limits.timeoutMs);
  timer.unref?.();
  const onAbort = () => stop("cancelled");
  if (limits.signal?.aborted) onAbort();
  else limits.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const { stream, line } of child.lines) {
      if (stream === "stdout") {
        stdout += `${line}\n`;
        if (stdout.length > limits.maxStdout) stop("printed more than allowed");
      } else {
        stderr += `${line}\n`;
        if (stderr.length > limits.maxStderr) stderr = stderr.slice(-limits.maxStderr);
      }
    }
  } finally {
    clearTimeout(timer);
    limits.signal?.removeEventListener("abort", onAbort);
  }
  const status = await child.exited;
  if (failure) throw new AntigravityUsageError("transient", `\`agy usage\` ${failure}.`);
  return { ...status, stdout, stderr };
}

/**
 * The home `agy usage` runs with. The usage command reads its login from
 * `~/.gemini/antigravity-cli/`, where `agy acp` does not keep one; a
 * symlink to the profile's own login file lets the CLI read the same login
 * without UCCH reading, copying or moving it.
 */
export function prepareUsageHome(stateDir: string): string | null {
  const token = antigravityTokenPaths(stateDir).find((path) => existsSync(path));
  const home = join(stateDir, "usage-home");
  const cliDir = join(home, ".gemini", "antigravity-cli");
  const link = join(cliDir, "antigravity-oauth-token");
  if (!token) {
    rmSync(link, { force: true });
    return null;
  }
  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  let current: string | null = null;
  try {
    current = lstatSync(link).isSymbolicLink() ? readlinkSync(link) : "";
  } catch {
    current = null;
  }
  if (current !== token) {
    rmSync(link, { force: true });
    symlinkSync(token, link);
  }
  return home;
}

export class AntigravityProvider implements AgentProvider {
  readonly id = "antigravity" as const;
  readonly label = "Antigravity";
  /** No fallback list: the catalogue is the account's own, read from a session. */
  readonly models: readonly ProviderModel[] = [];
  readonly #models = new Map<string, { at: number; models: readonly ProviderModel[] }>();
  readonly #install = new Map<string, { at: number; value: AntigravityInstall }>();

  constructor(private readonly options: AntigravityProviderOptions) {}

  get bin(): string {
    return this.options.bin;
  }

  /** `--version`, cached briefly: the settings page, a send and the meter all ask. */
  async install(ctx: RunContext, fresh = false): Promise<AntigravityInstall> {
    const hit = this.#install.get(this.options.bin);
    if (hit && !fresh && Date.now() - hit.at < 60_000) return hit.value;
    const value = await probeAntigravityInstall(this.options.bin, ctx);
    this.#install.set(this.options.bin, { at: Date.now(), value });
    return value;
  }

  async probe(ctx: RunContext): Promise<ProviderHealth> {
    const install = await this.install(ctx, true);
    if (install.state === "missing") return { installed: false, authenticated: false, authMode: "none", error: install.error };
    if (install.state === "incompatible") {
      return { installed: false, authenticated: false, authMode: "none", error: install.error, ...(install.version ? { version: install.version } : {}) };
    }
    const signedIn = antigravitySignedIn(antigravityStateDir(ctx));
    return {
      installed: true,
      authenticated: signedIn,
      authMode: signedIn ? "subscription" : "none",
      version: install.version,
      ...(versionAtLeast(install.version, ANTIGRAVITY_USAGE_MIN_VERSION)
        ? {}
        : { warnings: [`Antigravity ${install.version} cannot report quota; ${ANTIGRAVITY_USAGE_MIN_VERSION} or later can.`] }),
    };
  }

  /**
   * The account's models, from a session's own config: there is no other
   * way to ask. Cached per profile, so a settings refresh does not start
   * an ACP session each time.
   */
  async listModels(ctx: RunContext): Promise<readonly ProviderModel[]> {
    const stateDir = antigravityStateDir(ctx);
    const hit = this.#models.get(stateDir);
    if (hit && Date.now() - hit.at < MODELS_TTL_MS) return hit.models;
    const models = await this.#discover(ctx);
    this.#models.set(stateDir, { at: Date.now(), models });
    return models;
  }

  /** Forgets a profile's catalogue: after a sign-in or sign-out. */
  forget(stateDir: string): void {
    this.#models.delete(stateDir);
  }

  async #discover(ctx: RunContext): Promise<ProviderModel[]> {
    const stateDir = antigravityStateDir(ctx);
    const child = ctx.host.spawn({ argv: antigravityAcpArgv(this.options.bin, stateDir), cwd: ctx.cwd, env: ctx.env, holdStdin: true });
    const connection = new AcpConnection(child, {
      onNotification: () => {},
      onRequest: () => Promise.reject(new AcpError(JSONRPC_METHOD_NOT_FOUND, "not supported by UCCH")),
    });
    const pumped = connection.pump();
    const timeouts = timeoutsOf(this.options);
    try {
      const init = await connection.request<InitializeResult>("initialize", initializeParams(), timeouts.handshakeMs);
      assertCompatible(init);
      const setup = await connection.request<SessionSetup>("session/new", { cwd: ctx.cwd, mcpServers: [] }, timeouts.requestMs);
      if (setup?.sessionId && init.agentCapabilities?.sessionCapabilities?.close) {
        await connection.request("session/close", { sessionId: setup.sessionId }, 10_000).catch(() => {});
      }
      return acpModels(setup ?? {});
    } catch (error) {
      throw new Error(friendlyAcpError(error, connection));
    } finally {
      child.endStdin();
      const exited = await Promise.race([child.exited.then(() => true), delay(timeouts.exitGraceMs).then(() => false)]);
      if (!exited) child.signal("SIGTERM");
      await pumped;
    }
  }

  /** `agy usage --json` for the profile, bounded; throws `AntigravityUsageError`. */
  async usage(ctx: RunContext, signal?: AbortSignal): Promise<AntigravityUsage> {
    const install = await this.install(ctx);
    if (install.state !== "ready") throw new AntigravityUsageError("capability", install.error);
    if (!versionAtLeast(install.version, ANTIGRAVITY_USAGE_MIN_VERSION)) {
      throw new AntigravityUsageError("capability", `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or later to see its quota.`);
    }
    const stateDir = antigravityStateDir(ctx);
    const home = prepareUsageHome(stateDir);
    if (!home) throw new AntigravityUsageError("auth", "Sign in with Google to see Antigravity limits.");
    const result = await runBounded(
      ctx.host,
      { argv: [this.options.bin, "usage", "--json"], cwd: home, env: { ...ctx.env, HOME: home, USERPROFILE: home } },
      { timeoutMs: USAGE_TIMEOUT_MS, maxStdout: USAGE_STDOUT_MAX, maxStderr: USAGE_STDERR_MAX, ...(signal ? { signal } : {}) },
    );
    const said = `${result.stderr}\n${result.code === 0 ? "" : result.stdout}`;
    if (/please sign in|not signed in|authentication required|sign in with google/i.test(said)) {
      throw new AntigravityUsageError("auth", "Sign in with Google to see Antigravity limits.");
    }
    if (/unexpected argument "?usage"?|unknown command "?usage"?/i.test(said)) {
      throw new AntigravityUsageError("capability", `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or later to see its quota.`);
    }
    if (/api key/i.test(said) && /not available|unsupported/i.test(said)) {
      throw new AntigravityUsageError("capability", "Antigravity cannot report quota for this sign-in method.");
    }
    if (result.code !== 0) {
      const retry = retryAfterMsOf(said);
      throw new AntigravityUsageError("transient", "Could not read Antigravity limits.", retry);
    }
    return parseAntigravityUsage(result.stdout);
  }

  run(input: ProviderRunInput): AgentRun {
    const forbidden = forbiddenEnvFor("antigravity", input.ctx.env);
    if (forbidden) throw new Error(`${forbidden} is set in the provider environment; refusing to run Antigravity off the personal login`);
    return new AntigravityTurn(this.options, input).start();
  }
}

function initializeParams() {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    // UCCH serves no files and no terminals: the agent uses its own tools,
    // inside its own sandbox, in the turn's working directory.
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "ucch", title: "UltraChillCodingHarness", version: "1" },
  };
}

function assertCompatible(init: InitializeResult | undefined): void {
  if (!init || typeof init !== "object") throw new Error("Antigravity did not answer the ACP handshake.");
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new Error(`Antigravity speaks ACP protocol ${String(init.protocolVersion)}; UCCH speaks ${ACP_PROTOCOL_VERSION}.`);
  }
  const version = init.agentInfo?.version;
  if (version && parseVersion(version) && !versionAtLeast(version, ANTIGRAVITY_MIN_VERSION)) {
    throw new Error(`Antigravity ${version} is older than ${ANTIGRAVITY_MIN_VERSION}.`);
  }
}

function friendlyAcpError(error: unknown, connection: AcpConnection): string {
  if (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED) return ANTIGRAVITY_SIGN_IN_REQUIRED;
  if (error instanceof AcpError && /no browser is available/i.test(error.message)) return ANTIGRAVITY_SIGN_IN_REQUIRED;
  const message = error instanceof Error ? error.message : String(error);
  const tail = connection.stderrTail.trim().split("\n").slice(-3).join(" ").slice(0, 400);
  return tail && message === "Antigravity exited" ? `Antigravity exited: ${tail}` : message;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * One turn: a fresh `agy acp` process, a new or resumed session, one
 * prompt. Exactly one terminal event, whatever the process does.
 */
class AntigravityTurn {
  readonly #channel = new EventChannel();
  readonly #ids: { threadId: string; turnId: string };
  readonly #timeouts: AntigravityTimeouts;
  #child: ChildHandle | null = null;
  #connection: AcpConnection | null = null;
  #sessionId: string | null = null;
  #ended = false;
  #interrupted = false;
  #promptInFlight = false;
  #killTimer: NodeJS.Timeout | undefined;
  /** Text and thinking since the last tool call, kept as the turn's messages. */
  #text = "";
  #thinking = "";
  readonly #tools = new Map<string, { started: number; name: string; done: boolean }>();
  readonly #permissions = new Map<string, { rpcId: RpcId; options: PermissionOption[] }>();
  /** session/load replays the history as updates; those are not this turn's. */
  #replaying = false;

  constructor(
    private readonly options: AntigravityProviderOptions,
    private readonly input: ProviderRunInput,
  ) {
    this.#ids = { threadId: input.threadId, turnId: input.turnId };
    this.#timeouts = timeoutsOf(options);
  }

  start(): AgentRun {
    const input = this.input;
    if (input.readOnly) {
      // UCCH cannot hold `agy` to read-only: a draft or a review is refused
      // rather than run with write access.
      this.#fail("Antigravity cannot run read-only turns (plan drafts and reviews) in UCCH: it has no mode UCCH can hold to read-only.");
      this.#channel.close();
      return this.#handle();
    }
    const stateDir = antigravityStateDir(input.ctx);
    this.#child = input.ctx.host.spawn({
      argv: antigravityAcpArgv(this.options.bin, stateDir, { sandbox: this.options.sandbox === true }),
      cwd: input.ctx.cwd,
      env: input.ctx.env,
      holdStdin: true,
    });
    this.#connection = new AcpConnection(this.#child, {
      onNotification: (method, params) => this.#notification(method, params),
      onRequest: (id, method, params) => this.#request(id, method, params),
    });
    const pumped = this.#connection.pump();
    void this.#lifecycle(pumped);
    return this.#handle();
  }

  /** The turn, then the process's end; whatever happens, one terminal event and a closed channel. */
  async #lifecycle(pumped: Promise<void>): Promise<void> {
    const child = this.#child!;
    try {
      await this.#drive().catch((error: unknown) => this.#fail(friendlyAcpError(error, this.#connection!)));
      await this.#shutdown();
      await pumped;
      const exit = await child.exited;
      if (!this.#ended) {
        if (this.#interrupted) this.#complete("cancelled", ZERO_USAGE);
        else this.#fail(`Antigravity exited before the turn finished (exit ${exit.code ?? exit.signal}).`);
      }
    } catch (error) {
      this.#fail(error instanceof Error ? error.message : String(error));
      child.signal("SIGTERM");
    } finally {
      clearTimeout(this.#killTimer);
      this.#channel.close();
    }
  }

  #handle(): AgentRun {
    return {
      events: this.#channel,
      answerPermission: (requestId, reply) => this.#answer(requestId, reply),
      interrupt: () => this.#interrupt(),
      kill: async () => {
        this.#interrupted = true;
        this.#child?.signal("SIGTERM");
      },
      pid: this.#child?.pid ?? null,
      suspend: () => {
        if (!this.#interrupted) this.#child?.signal("SIGSTOP");
      },
      resume: () => this.#child?.signal("SIGCONT"),
    };
  }

  async #drive(): Promise<void> {
    const connection = this.#connection!;
    const input = this.input;
    const ms = this.#timeouts.requestMs;
    const init = await connection.request<InitializeResult>("initialize", initializeParams(), this.#timeouts.handshakeMs);
    assertCompatible(init);
    if (this.#interrupted) return;

    const caps = init.agentCapabilities ?? {};
    const base = { cwd: input.ctx.cwd, mcpServers: acpMcpServers(input) };
    let setup: SessionSetup;
    let fresh = true;
    if (input.resumeToken) {
      fresh = false;
      const sessionId = input.resumeToken;
      try {
        if (caps.sessionCapabilities?.resume) {
          // Reopens the conversation without replaying it.
          setup = (await connection.request<SessionSetup>("session/resume", { ...base, sessionId }, ms)) ?? {};
        } else if (caps.loadSession) {
          this.#replaying = true;
          try {
            setup = (await connection.request<SessionSetup>("session/load", { ...base, sessionId }, ms)) ?? {};
          } finally {
            this.#replaying = false;
          }
        } else {
          throw new ResumeError("this Antigravity version cannot resume a session");
        }
      } catch (error) {
        if (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED) throw error;
        const why = error instanceof Error ? error.message : String(error);
        throw new ResumeError(why);
      }
      this.#sessionId = sessionId;
    } else {
      setup = (await connection.request<SessionSetup>("session/new", base, ms)) ?? {};
      if (typeof setup.sessionId !== "string" || !setup.sessionId) throw new Error("Antigravity did not name its new session.");
      this.#sessionId = setup.sessionId;
    }
    this.#channel.push({ type: "agent.session_started", ...this.#ids, provider: "antigravity", sessionId: this.#sessionId });
    if (this.#interrupted) return;

    // UCCH answers every prompt itself: the session runs in the mode that asks.
    const modes = setup.modes?.availableModes?.map((mode) => mode.id) ?? [];
    if (setup.modes?.currentModeId && setup.modes.currentModeId !== "default" && modes.includes("default")) {
      await connection.request("session/set_mode", { sessionId: this.#sessionId, modeId: "default" }, ms);
    }

    // The person's model, or the runtime's own default when none was picked.
    if (input.model) {
      const listed = acpModels(setup);
      const option = setup.configOptions?.find((o) => o.id === "model" || o.category === "model");
      if (listed.length > 0 && !listed.some((model) => model.id === input.model)) {
        throw new Error(`Antigravity model '${input.model}' is unavailable for this Google account. Select an available model.`);
      }
      if (option?.id) {
        if (option.currentValue !== input.model) {
          await connection.request("session/set_config_option", { sessionId: this.#sessionId, configId: option.id, value: input.model }, ms);
        }
      } else if (setup.models) {
        if (setup.models.currentModelId !== input.model) {
          await connection.request("session/set_model", { sessionId: this.#sessionId, modelId: input.model }, ms);
        }
      }
    }
    const level = thoughtLevelFor(setup, input.effort);
    if (level) await connection.request("session/set_config_option", { sessionId: this.#sessionId, ...level }, ms).catch(() => {});
    if (this.#interrupted) return;

    const text = fresh && input.instructions?.trim()
      ? `<ucch_instructions>\n${input.instructions.trim()}\n</ucch_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`
      : input.prompt;
    const prompt: unknown[] = [{ type: "text", text }];
    if (caps.promptCapabilities?.image) {
      for (const image of input.images ?? []) prompt.push({ type: "image", mimeType: image.mediaType, data: image.data });
    }
    this.#promptInFlight = true;
    let result: unknown;
    try {
      // No bound of its own: a turn runs as long as it runs, and Stop ends it.
      result = await connection.request("session/prompt", { sessionId: this.#sessionId, prompt }, null);
    } finally {
      this.#promptInFlight = false;
    }
    this.#flush();
    const stopReason = (result as { stopReason?: unknown } | null)?.stopReason;
    this.#complete(typeof stopReason === "string" ? stopReason : this.#interrupted ? "cancelled" : "end_turn", usageOf(result));
  }

  #notification(method: string, params: unknown): void {
    if (method !== "session/update" || this.#replaying || this.#ended) return;
    const body = params as { sessionId?: string; update?: Record<string, unknown> } | null;
    if (!body?.update || (this.#sessionId && body.sessionId && body.sessionId !== this.#sessionId)) return;
    const update = body.update;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = textOf(update.content);
        if (!text) return;
        if (this.#thinking) this.#flushThinking();
        this.#text += text;
        this.#channel.push({ type: "agent.text_delta", ...this.#ids, text });
        return;
      }
      case "agent_thought_chunk": {
        const text = textOf(update.content);
        if (!text) return;
        this.#thinking += text;
        this.#channel.push({ type: "agent.thinking_delta", ...this.#ids, text });
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.#toolCall(update as ToolCallFields, update.sessionUpdate === "tool_call");
        return;
      default:
        // plan, mode, command and config updates: nothing UCCH shows yet.
        return;
    }
  }

  #toolCall(call: ToolCallFields, opened: boolean): void {
    const id = call.toolCallId;
    if (typeof id !== "string" || !id) return;
    let tool = this.#tools.get(id);
    if (!tool) {
      if (!opened && !call.title && !call.kind && !call.status) return;
      this.#flush();
      tool = { started: Date.now(), name: toolName(call), done: false };
      this.#tools.set(id, tool);
      this.#channel.push({
        type: "agent.tool_use",
        ...this.#ids,
        toolUseId: id,
        name: tool.name,
        input: toolInput(call),
      });
    }
    if (tool.done || (call.status !== "completed" && call.status !== "failed")) return;
    tool.done = true;
    const exitCode = exitCodeOf(call.rawOutput);
    const failed = call.status === "failed" || (exitCode !== null && exitCode !== 0);
    const output = textOf(call.content) || stringify(call.rawOutput);
    this.#channel.push({
      type: "agent.tool_result",
      ...this.#ids,
      toolUseId: id,
      content: bounded(output),
      isError: failed,
      durationMs: Math.max(0, Date.now() - tool.started),
    });
  }

  #request(id: RpcId, method: string, params: unknown): Promise<unknown> | "deferred" {
    if (method !== "session/request_permission") {
      // UCCH advertises no file system and no terminal: anything else is unknown.
      return Promise.reject(new AcpError(JSONRPC_METHOD_NOT_FOUND, `${method} is not supported by UCCH`));
    }
    const body = params as { sessionId?: string; toolCall?: ToolCallFields; options?: PermissionOption[] } | null;
    const options = Array.isArray(body?.options) ? body.options.filter((o) => typeof o?.optionId === "string" && o.optionId) : [];
    const call = body?.toolCall ?? {};
    const allowOnce = options.some((o) => o.kind === "allow_once");
    // A question form, or a prompt with no one-time allow: there is no
    // approval UCCH can give for it, so it is declined.
    if (this.#ended || this.#interrupted || !allowOnce || (typeof call.toolCallId === "string" && call.toolCallId.startsWith("interaction_"))) {
      return Promise.resolve(declineOutcome(options));
    }
    const requestId = `acp-${String(id)}`;
    this.#permissions.set(requestId, { rpcId: id, options });
    this.#flush();
    this.#channel.push({
      type: "agent.permission_requested",
      ...this.#ids,
      requestId,
      toolUseId: typeof call.toolCallId === "string" ? call.toolCallId : null,
      toolName: toolName(call),
      input: { kind: call.kind ?? "other", title: call.title ?? null, input: call.rawInput ?? null, locations: call.locations ?? null },
      description: typeof call.title === "string" ? call.title.slice(0, 500) : null,
    });
    return "deferred";
  }

  #answer(requestId: string, reply: PermissionReply): boolean {
    const pending = this.#permissions.get(requestId);
    if (!pending || !this.#connection) return false;
    this.#permissions.delete(requestId);
    const allow = reply.behavior === "allow" ? pending.options.find((o) => o.kind === "allow_once") : undefined;
    this.#connection.respond(pending.rpcId, allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : declineOutcome(pending.options));
    this.#channel.push({ type: "agent.permission_resolved", ...this.#ids, requestId, behavior: allow ? "allow" : "deny" });
    return true;
  }

  /** Every open prompt answered "cancelled", as ACP asks of a client that cancels. */
  #abandonPermissions(): void {
    for (const [requestId, pending] of this.#permissions) {
      this.#connection?.respond(pending.rpcId, { outcome: { outcome: "cancelled" } });
      this.#channel.push({ type: "agent.permission_resolved", ...this.#ids, requestId, behavior: "deny" });
    }
    this.#permissions.clear();
  }

  async #interrupt(): Promise<void> {
    if (this.#interrupted) return;
    this.#interrupted = true;
    this.#abandonPermissions();
    if (this.#sessionId && this.#promptInFlight && this.#connection && !this.#connection.closed) {
      this.#connection.notify("session/cancel", { sessionId: this.#sessionId });
      // The prompt answers `cancelled`; one that does not within the bound
      // has its whole process tree stopped.
      this.#killTimer = setTimeout(() => this.#child?.signal("SIGTERM"), this.#timeouts.cancelSettleMs);
      this.#killTimer.unref?.();
      return;
    }
    // Not prompting yet (or no longer): nothing to cancel but the process.
    this.#child?.signal("SIGTERM");
  }

  /** After the turn: stdin closed, and a process that does not exit is stopped. */
  async #shutdown(): Promise<void> {
    this.#abandonPermissions();
    const child = this.#child!;
    child.endStdin();
    const exited = await Promise.race([child.exited.then(() => true), delay(this.#timeouts.exitGraceMs).then(() => false)]);
    if (!exited) child.signal("SIGTERM");
  }

  #flushThinking(): void {
    if (!this.#thinking) return;
    this.#channel.push({ type: "agent.message", ...this.#ids, content: [{ type: "thinking", thinking: this.#thinking }] });
    this.#thinking = "";
  }

  #flush(): void {
    this.#flushThinking();
    if (!this.#text) return;
    this.#channel.push({ type: "agent.message", ...this.#ids, content: [{ type: "text", text: this.#text }] });
    this.#text = "";
  }

  #complete(stopReason: string, usage: TokenUsage): void {
    if (this.#ended) return;
    this.#flush();
    this.#ended = true;
    this.#channel.push({ type: "agent.turn_completed", ...this.#ids, stopReason, usage, costUsd: 0 });
  }

  #fail(error: string): void {
    if (this.#ended) return;
    this.#flush();
    if (this.#interrupted) {
      // Stopped by a person: whatever broke on the way down is the stop.
      this.#ended = true;
      this.#channel.push({ type: "agent.turn_completed", ...this.#ids, stopReason: "cancelled", usage: ZERO_USAGE, costUsd: 0 });
      return;
    }
    this.#ended = true;
    const malformed = this.#connection?.malformed
      ? ` (${this.#connection.malformed} unreadable line${this.#connection.malformed === 1 ? "" : "s"} on its output, last: ${this.#connection.lastMalformed})`
      : "";
    this.#channel.push({
      type: "agent.turn_failed",
      ...this.#ids,
      error: `${error}${malformed}`.slice(0, 2_000),
      ...(isAntigravityLimitError(error) ? { limit: true as const } : {}),
    });
  }
}

/** A resume that could not happen: said so, never silently a new session. */
export class ResumeError extends Error {
  constructor(why: string) {
    super(
      `Antigravity could not resume this conversation (${why}). Nothing was sent. ` +
        "Send /fresh to start a new Antigravity session (it will not see the chat above), or switch harness to carry a brief of it over.",
    );
    this.name = "ResumeError";
  }
}

/** The text a failed resume's turn starts with, for the server to recognise. */
export const ANTIGRAVITY_RESUME_FAILED_PREFIX = "Antigravity could not resume this conversation";

/**
 * The MCP servers a turn hands ACP: the caller's (the Terminal section's
 * bridge), copied so ACP's JSON gets plain arrays. None otherwise: a project
 * turn's Antigravity has no UCCH callback in its process tree (plan11).
 */
export function acpMcpServers(input: Pick<ProviderRunInput, "acpMcpServers">): unknown[] {
  return (input.acpMcpServers ?? []).map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: server.env.map(({ name, value }) => ({ name, value })),
  }));
}

function declineOutcome(options: PermissionOption[]): unknown {
  const reject = options.find((o) => o.kind === "reject_once");
  return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
}

function toolName(call: ToolCallFields): string {
  const title = typeof call.title === "string" && call.title.trim() ? call.title.trim().slice(0, 120) : null;
  return title ?? (typeof call.kind === "string" && call.kind ? call.kind : "tool");
}

function toolInput(call: ToolCallFields): unknown {
  return { kind: call.kind ?? "other", ...(call.rawInput !== undefined ? { input: call.rawInput } : {}), ...(call.locations ? { locations: call.locations } : {}) };
}

// -- Sign-in -------------------------------------------------------------------

/** Where Google's sign-in page sends the code the person pastes back. */
const ANTIGRAVITY_CODE_REDIRECT = "https://antigravity.google/oauth-callback";

/**
 * The sign-in link `agy acp --login` printed, when it is one: Google's
 * accounts origin, an authorization-code request with a state.
 */
export function parseAntigravityLoginUrl(line: string): string | null {
  const match = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/.exec(line);
  if (!match) return null;
  let url: URL;
  try {
    url = new URL(match[0]);
  } catch {
    return null;
  }
  if (url.origin !== "https://accounts.google.com") return null;
  if (url.searchParams.get("response_type") !== "code" || !url.searchParams.get("state")) return null;
  return url.toString();
}

/**
 * What is written to the login process for the person's answer: a bare code,
 * or the code out of the callback URL Google showed, when its state matches
 * the link's. Null when it is neither.
 */
export function antigravityLoginCode(answer: string, loginUrl: string): string | null {
  const trimmed = answer.trim();
  if (/^[\w./~-]{1,2048}$/.test(trimmed)) return trimmed;
  let callback: URL;
  try {
    callback = new URL(trimmed);
  } catch {
    return null;
  }
  if (`${callback.origin}${callback.pathname}` !== ANTIGRAVITY_CODE_REDIRECT) return null;
  const state = new URL(loginUrl).searchParams.get("state");
  const code = callback.searchParams.get("code");
  if (!state || callback.searchParams.get("state") !== state || !code || !/^[\w./~-]{1,2048}$/.test(code)) return null;
  return code;
}

export interface AntigravityLogin {
  /** Resolves with Google's sign-in link once the CLI prints it; rejects if it exits first. */
  readonly url: Promise<string>;
  /** Hands the person's code to the login process. False when it is not a code or the process is gone. */
  submit(answer: string): boolean;
  /** Ends the login process. */
  cancel(): void;
  /** Settles when the process exits: signed in, or why not. Never rejects. */
  readonly done: Promise<{ ok: true } | { ok: false; error: string }>;
}

/**
 * `agy acp --login`: the CLI's own remote sign-in, which prints a Google
 * link and waits for the code on stdin, then stores the login in the
 * profile's state directory and exits. Its output is never kept beyond the
 * link: the code goes to stdin and nowhere else.
 */
export function startAntigravityLogin(bin: string, ctx: RunContext, options: { timeoutMs: number }): AntigravityLogin {
  const stateDir = antigravityStateDir(ctx);
  const child = ctx.host.spawn({ argv: antigravityAcpArgv(bin, stateDir, { login: true }), cwd: ctx.cwd, env: ctx.env, holdStdin: true });
  let foundUrl: string | null = null;
  let submitted = false;
  let exited = false;
  let resolveUrl!: (url: string) => void;
  let rejectUrl!: (error: Error) => void;
  const url = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve;
    rejectUrl = reject;
  });
  // Nobody may be waiting on it when the process fails first.
  url.catch(() => {});
  const timer = setTimeout(() => child.signal("SIGTERM"), options.timeoutMs);
  timer.unref?.();
  const done = (async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      for await (const { line } of child.lines) {
        if (foundUrl) continue;
        const parsed = parseAntigravityLoginUrl(line);
        if (parsed) {
          foundUrl = parsed;
          resolveUrl(parsed);
        }
      }
    } catch {
      /* the exit status below says what happened */
    }
    const status = await child.exited;
    exited = true;
    clearTimeout(timer);
    if (!foundUrl) rejectUrl(new Error("Antigravity did not print a Google sign-in link."));
    if (status.code === 0 && submitted && antigravitySignedIn(stateDir)) return { ok: true };
    return { ok: false, error: submitted ? "Antigravity could not finish Google sign-in. Start sign-in again." : "The sign-in ended before a code was entered." };
  })();
  return {
    url,
    done,
    submit(answer) {
      if (exited || submitted || !foundUrl) return false;
      const code = antigravityLoginCode(answer, foundUrl);
      if (!code) return false;
      submitted = true;
      child.write(code);
      return true;
    },
    cancel() {
      if (!exited) child.signal("SIGTERM");
    },
  };
}
