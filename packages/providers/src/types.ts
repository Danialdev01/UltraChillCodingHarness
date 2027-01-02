import type {
  AgentPermissionMode,
  CliProviderId,
  DomainEvent,
  ReasoningEffort,
} from "@ucch/protocol";
import { isOmpCredentialEnv } from "./omp-credentials.js";
import type { OmpHostToolSpec } from "./omp-rpc-types.js";
import type { ProcessHost } from "./process.js";

/**
 * The provider boundary.
 *
 * One interface, two CLI implementations, and the server orchestrator only
 * ever sees the interface. The native loop is not behind it: it is a
 * function call in-process (`@ucch/agent`), not a process to supervise, and
 * forcing it through a process-shaped seam would be pretence.
 *
 * Every provider normalises into the harness's existing event vocabulary.
 * That is the load-bearing decision in the whole feature: if the browser
 * had to know which provider produced an event the UI would fork, the
 * revert logic would fork, and there would be three harnesses to maintain.
 */

export interface ProviderHealth {
  installed: boolean;
  authenticated: boolean;
  /**
   * `subscription` is the vendor's own login; `token` is a pasted
   * `setup-token`. What `api-key` means is the provider's: for Claude Code
   * and Codex it means the CLI would bill an API key it found, which is the
   * state this feature exists to avoid and is reported so the settings page
   * can say so; for OMP it is the workspace's OpenRouter key, the intended
   * route.
   */
  authMode: "subscription" | "token" | "api-key" | "none";
  /** Display only -- a masked email, never a token. */
  account?: string;
  version?: string;
  expiresAt?: string;
  error?: string;
  /** Things the person should read before enabling this provider. */
  warnings?: string[];
}

/**
 * Where and how a process runs. Composed by the server -- the working
 * directory, the credential directory variables, the scrubbed environment --
 * and handed in whole. The package adds nothing to `env` and reads nothing
 * from the real one.
 */
export interface RunContext {
  cwd: string;
  env: Record<string, string>;
  host: ProcessHost;
}

/**
 * A picture the person attached, for a CLI that can be shown one. Both forms,
 * because the CLIs take them differently: Claude Code as base64 in its
 * stream-json message, Codex as a file path (`-i`). The path is the
 * workspace copy under `.attachments/`.
 */
export interface ProviderImage {
  /** Absolute path of the copy in the workspace. */
  path: string;
  mediaType: string;
  /** Base64 bytes. */
  data: string;
}

export interface ProviderRunInput {
  /** Server-supplied Stop and PostToolUse bridge command. */
  doneHook?: { command: string };
  captureHook?: { command: string };
  /** Continue this native worker through its owning harness session. */
  subagentId?: string;
  /** Claude Code: the agentId that worker is continued by (`SendMessage`). */
  subagentHandle?: string;
  ctx: RunContext;
  prompt: string;
  /** Pictures attached to this message, shown to a CLI that can see them. */
  images?: readonly ProviderImage[];
  projectId: string;
  threadId: string;
  turnId: string;
  /** The provider's own session id from a previous turn, to resume. */
  resumeToken?: string;
  /**
   * The lifetime of the prompt cache the session's last turn wrote, ms
   * (`ContextReading.cacheTtlMs`): a first call that only reads from the
   * cache refreshes it for that long.
   */
  cacheTtlMs?: number;
  model?: string;
  /**
   * How hard the model thinks. `off` and absent both mean the CLI's own
   * default. A provider that has no such setting ignores it.
   */
  effort?: ReasoningEffort;
  /** How much the CLI may do unasked. A provider that cannot ask ignores it. */
  permissionMode?: AgentPermissionMode;
  /**
   * A plan-mode draft (`/plan`): the turn reads and plans, and changes
   * nothing. Claude Code runs in its `plan` permission mode, Codex in a
   * read-only sandbox; OMP is held to it by the server's strict mode.
   */
  readOnly?: boolean;
  /**
   * With `readOnly`: no shell and no built-in subagents either (an
   * Orchestrator, plan20). Claude Code runs without those tools; Codex's
   * read-only sandbox already keeps its commands from writing.
   */
  noShell?: boolean;
  /**
   * A knowledge-only turn: the chat chose to answer from its knowledge bases
   * alone. Each CLI's own web tools are switched off where it allows.
   */
  noWeb?: boolean;
  /**
   * Folders outside the working tree the turn reads: its knowledge bases,
   * kept once by the server. Claude Code is given each with `--add-dir`;
   * Codex and OMP read outside their tree already.
   */
  readDirs?: string[];
  /**
   * The project's `.agent/` knowledge, as the native loop is given it. Each
   * provider hands it to its model the way its CLI allows: Claude Code as an
   * appended system prompt, Codex ahead of a new session's first message.
   */
  instructions?: string;
  /**
   * Claude Code: the turn's MCP config, which offers the OMP bridge
   * (solution §10.3). Written 0600 by the server and deleted after the
   * turn; the bridge's environment, the OpenRouter key with it, is in the
   * file and never in the CLI's own.
   */
  mcpConfigPath?: string;
  /**
   * Codex: the OMP bridge as an MCP server, passed as
   * `-c mcp_servers.omp.*` (solution §10.3). Its `env` is argv, so it holds
   * nothing secret: the key is in the file `UCCH_BRIDGE_ENV_FILE` names.
   */
  codexMcp?: CodexMcpServer;
  /**
   * Antigravity: MCP servers handed to ACP `session/new` (and its resume),
   * stdio ones as ACP describes them. Absent or empty: none.
   */
  acpMcpServers?: readonly AcpMcpServer[];
  /**
   * Claude Code: none of its built-in tools (`--tools ""`), only MCP ones.
   * For a turn whose tools act somewhere else (the Terminal section's
   * agent, on an SSH host), so nothing runs on UCCH's machine.
   */
  noBuiltinTools?: boolean;
  /**
   * Claude Code: tools that run without a prompt (`--allowedTools`), on top
   * of the bridge's read tools. For tools the server asks the person about
   * itself.
   */
  allowedTools?: readonly string[];
  /** What only an OMP run takes; the server writes and owns all of it. */
  omp?: OmpRunFiles;
  /**
   * The harness's own tools, offered to an OMP run as host tools
   * (solution §3.7). Absent or empty, none are offered.
   */
  hostTools?: readonly HostToolSpec[];
  /**
   * Runs one call to a host tool and resolves with its result; never
   * rejects for a tool's own failure. `signal` aborts when the provider
   * cancels the call. Required whenever `hostTools` is not empty.
   */
  onHostToolCall?(call: HostToolCall, signal: AbortSignal): Promise<HostToolResult>;
}

/** A stdio MCP server as ACP's `session/new` takes it. */
export interface AcpMcpServer {
  name: string;
  command: string;
  args: readonly string[];
  env: readonly { name: string; value: string }[];
}

/** One MCP server for Codex's `-c mcp_servers.<name>.*` (OM0 confirmed the syntax). */
export interface CodexMcpServer {
  command: string;
  args: readonly string[];
  /** Visible in `ps`: paths and switches only, never a key. */
  env: Readonly<Record<string, string>>;
  /** How long Codex waits for one call before it gives up on it. */
  toolTimeoutSec: number;
  /**
   * `default_tools_approval_mode` (0.166.0: `auto`, `prompt`, `writes`,
   * `approve`). `codex exec` cannot ask, and refuses a tool not marked
   * read-only unless it is pre-approved ("MCP tool call requires approval,
   * but approval policy is never").
   */
  toolsApproval?: "auto" | "prompt" | "writes" | "approve";
}

/** A host tool as the model is offered it: JSON Schema parameters. */
export type HostToolSpec = OmpHostToolSpec;

/** One call the model made to a host tool. */
export interface HostToolCall {
  /** The provider's id for the call, to answer it by. */
  id: string;
  /** The model's tool call id: what the call's `agent.tool_use` carries. */
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface HostToolResult {
  content: string;
  isError: boolean;
  /** Pictures for OMP's model (a browser screenshot), beside the text. */
  images?: { mediaType: "image/png" | "image/jpeg"; data: string; path: string }[];
}

/** The files an OMP turn runs with (solution §3.1). Absolute paths. */
export interface OmpRunFiles {
  /** This turn's overlay (§4), passed with `--config`. */
  overlayPath: string;
  /** The project's session directory, `<creds>/omp/sessions/<projectId>`. */
  sessionDir: string;
  /** The UCCH guard hook (§3.9), passed with `--hook`. */
  guardHookPath: string;
  /** Whether the workspace is trusted (§0.3); an untrusted one runs with `--no-lsp`. */
  trusted: boolean;
  /** OMP's own limit on the session, e.g. "45m". */
  maxTime?: string;
  /**
   * Where the overlay starts compaction, for `context.usage`: OMP's stats
   * do not say (solution §5.2). Absent or empty, the threshold is unknown.
   */
  contextThreshold?: { tokens?: number; percent?: number };
}

/** What a person said to a CLI's permission prompt. */
export interface PermissionReply {
  behavior: "allow" | "deny";
  /** Handed to the model as the tool's error on a deny. */
  message?: string;
}

export interface AgentRun {
  /** Normalised events, in order. Ends when the process has exited. */
  events: AsyncIterable<DomainEvent>;
  /**
   * Answers an `agent.permission_requested` this run emitted. False when the
   * request is unknown or already answered -- a stale click, not an error.
   * Absent on a provider that never asks.
   */
  answerPermission?(requestId: string, reply: PermissionReply): boolean;
  /**
   * Hands the running agent a message mid-turn: a person steering it. True
   * when the harness took it, and will read it at its next step. False when
   * it cannot take input now (the turn is over, or being stopped): the
   * caller sends it as the next message instead. Absent on a harness that
   * never takes input mid-turn.
   */
  steer?(text: string): boolean;
  /** End the turn cleanly: SIGINT, and the CLI records what it managed. */
  interrupt(): Promise<void>;
  /** Hard stop: SIGTERM, then SIGKILL. For teardown, not for a stop button. */
  kill(): Promise<void>;
  /**
   * Freeze the run's whole process group (SIGSTOP) while the server is at
   * its CPU limit (plan6 §3); `resume` (SIGCONT) lets it carry on where it
   * was. Absent on a run that cannot be frozen.
   */
  suspend?(): void;
  resume?(): void;
  /** The process at the root of the run's tree, while it runs in one of its own. */
  readonly pid?: number | null;
}

export interface ProviderModel {
  id: string;
  name: string;
  /**
   * The effort levels this model takes, lowest first. Absent when the
   * provider passes none on, and the composer then offers no effort control.
   */
  efforts?: readonly ReasoningEffort[];
}

/**
 * The CLI refused to read its usage because it has no login (Codex's
 * "codex account authentication required to read rate limits", Claude
 * Code's expired or missing OAuth session). The meter says "not signed in"
 * rather than "could not ask", and drops any reading kept from before.
 */
export class RateLimitsAuthError extends Error {
  override readonly name = "RateLimitsAuthError";
}

/** A plan's usage windows, 0-100, as the CLI reported them. */
export interface ProviderRateLimits {
  windows: { id: "session" | "weekly"; usedPercent: number; resetsAt: string | null; minutes?: number; /** The limit is on this model's use alone. */ model?: "opus" | "sonnet" }[];
  /** The CLI says the plan's limit is reached; null when it does not say either way. */
  limited: boolean | null;
}

/** A CLI started ahead of its prompt (`AgentProvider.warm`). */
export interface WarmRun {
  /** Settles when it can no longer be used: it exited, or began to work unasked (`active`). */
  readonly lost: Promise<"exited" | "active" | "disposed">;
  /** Hands it the turn's prompt. Once; null when it was lost first. */
  start(input: ProviderRunInput): AgentRun | null;
  /** Ends one that was never started; resolves when its process is gone. */
  dispose(): Promise<void>;
}

export interface AgentProvider {
  capturesOutput?(ctx: RunContext): Promise<boolean>;
  readonly id: CliProviderId;
  readonly label: string;
  /** Default choices when the provider does not expose a live catalogue. */
  readonly models: readonly ProviderModel[];
  /** Discover the catalogue using this account's CLI environment. */
  listModels?(ctx: RunContext): Promise<readonly ProviderModel[]>;
  /** Is this provider usable in this context for this user right now? */
  probe(ctx: RunContext): Promise<ProviderHealth>;
  /**
   * The account's plan usage, asked of the CLI itself (never of the vendor
   * with the login's token): Codex's `account/rateLimits/read`, Claude
   * Code's `get_usage` control request. Absent: the CLI has no way to say
   * outside a turn, and the reading comes from the turn's own stream.
   */
  rateLimits?(ctx: RunContext): Promise<ProviderRateLimits>;
  /** Before a turn: learns what the CLI can do, when no probe has yet. */
  prepare?(ctx: RunContext): Promise<void>;
  /** Start or resume a turn. */
  run(input: ProviderRunInput): AgentRun;
  /**
   * Starts the CLI for a turn whose prompt is still being written, so its
   * start-up is over when the prompt comes. Everything but the prompt and its
   * pictures is fixed here. Absent: starting early saves this CLI nothing
   * worth a process.
   */
  warm?(input: ProviderRunInput): WarmRun;
  /**
   * What a run is launched with, the prompt aside and its own turn id left
   * out: a warm run stands in for a turn only when the two are the same text.
   */
  launchKey?(input: ProviderRunInput): string;
  /**
   * Compacts an existing session in place, between turns (plan2 §3.2), when
   * the CLI cannot be asked to by a turn's message: Codex, through its app
   * server's `thread/compact/start`. Resolves with the compaction's divider
   * and the reading after it; rejects with why it could not.
   */
  compact?(input: ProviderCompactInput): Promise<DomainEvent[]>;
  /**
   * One question, answered once, with no tools and no session left behind:
   * the handover brief's fallback when OMP cannot write it (plan2 §3.5).
   */
  ask?(input: ProviderAskInput): Promise<string>;
}

export interface ProviderCompactInput {
  ctx: RunContext;
  threadId: string;
  resumeToken: string;
  /** The model the session runs, for its window until the CLI reports one. */
  model?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ProviderAskInput {
  ctx: RunContext;
  /** Everything the model is given, on stdin: the material, then the instruction. */
  prompt: string;
  /** A cheap model for the job; the CLI's default when absent. */
  model?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Let the CLI search and read the web (its own tools, nothing else): for
   * a research question rather than a summary of given material. Off by
   * default.
   */
  web?: boolean;
}

/**
 * Variables that would silently move a run onto API billing.
 *
 * Auth precedence in both CLIs puts an API key above a subscription login,
 * and in non-interactive mode the key is used without a prompt. A stray key
 * in the environment is therefore not a configuration detail but the exact
 * failure this feature exists to prevent, so a run refuses to start with one
 * present rather than quietly charging someone's card.
 */
export const FORBIDDEN_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"] as const;

export function forbiddenEnvPresent(env: Record<string, string>): string | null {
  for (const name of FORBIDDEN_ENV) if (name in env) return name;
  return null;
}

/**
 * The credential variables each provider's process may hold.
 *
 * The CLIs hold none: they bill a subscription login, and a key would
 * outrank it. OMP is the opposite case -- it bills the workspace's
 * OpenRouter key, handed over in `OPENROUTER_API_KEY` -- so for it the rule
 * is not "these three are forbidden" but "this one is allowed": every other
 * variable OMP would read as a credential refuses the run (`omp-credentials.ts`).
 */
export const ALLOWED_CREDENTIAL_ENV: Record<CliProviderId, readonly string[]> = {
  claude: [],
  codex: [],
  omp: ["OPENROUTER_API_KEY"],
  antigravity: [],
};

/**
 * What would move an Antigravity run off the profile's personal Google
 * login: an API key, or Google Cloud's own credentials (plan11). The server
 * drops them all (`antigravityEnv`); one still present refuses the run.
 */
export const ANTIGRAVITY_FORBIDDEN_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AGY_ADC_AUTH",
] as const;

/** The first variable in `env` that `id`'s process must not have, or null. */
export function forbiddenEnvFor(id: CliProviderId, env: Record<string, string>): string | null {
  if (id === "antigravity") {
    const upper = new Set(Object.keys(env).map((name) => name.toUpperCase()));
    for (const name of ANTIGRAVITY_FORBIDDEN_ENV) if (upper.has(name)) return name;
    return forbiddenEnvPresent(env);
  }
  if (id !== "omp") return forbiddenEnvPresent(env);
  const allowed = ALLOWED_CREDENTIAL_ENV.omp;
  for (const name of Object.keys(env)) {
    if (isOmpCredentialEnv(name) && !allowed.includes(name)) return name;
  }
  return null;
}
