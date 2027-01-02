import { isAbsolute, join, relative } from "node:path";
import {
  cacheExpiry,
  cacheHitRatio,
  CLAUDE_AUTO_COMPACT_WINDOW,
  claudeCompactThreshold,
  cliContextWindow,
  occupancy,
  normalizeWorkspacePath,
  type AgentPermissionMode,
  type DomainEvent,
  type ReasoningEffort,
  type TokenUsage,
} from "@ucch/protocol";
import { ORCHESTRATOR_TOOLS, STAFF_REPORT_TOOL } from "@ucch/protocol/plain";
import { isDevServerCommand } from "./dev-server.js";
import { claudeFileDiff, fileDiffEvent } from "./file-diff.js";
import type { ChildHandle, ExitStatus } from "./process.js";
import { exitedBySignal, runCli, type CliIo, type Normaliser } from "./run.js";
import type {
  AgentProvider,
  AgentRun,
  PermissionReply,
  ProviderAskInput,
  ProviderHealth,
  ProviderImage,
  ProviderModel,
  ProviderRateLimits,
  ProviderRunInput,
  RunContext,
  WarmRun,
} from "./types.js";
import { holdChild } from "./warm-run.js";
import { forbiddenEnvPresent, RateLimitsAuthError } from "./types.js";

/**
 * Claude Code as a provider: `claude -p` with the JSONL stream on stdout.
 *
 * Two flags are load-bearing and easy to get wrong later, so they are
 * spelled out here rather than left to the argv builder to explain:
 *
 * **Never pass `--bare`.** It is the documented recommendation for scripted
 * calls, and it explicitly does not read OAuth credentials, the keychain or
 * `CLAUDE_CODE_OAUTH_TOKEN`. It is exactly wrong for subscription auth: add
 * it for startup speed and every run fails with an authentication error.
 * `claudeArgv` has a test that fails if it ever appears.
 *
 * **`ANTHROPIC_API_KEY` must be absent.** Auth precedence puts it above the
 * subscription login, and in `-p` mode a key is used without a prompt. The
 * server builds the environment and `runCli` refuses one that carries it.
 */

/** What `--effort` accepts. Every model on the list takes every level. */
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * Fallback for when the account's own list cannot be read (signed out, an
 * older CLI, a timeout): the composer otherwise offers what Claude Code
 * reports (`listClaudeModels`). Versioned ids rather than the CLI's aliases
 * (`opus`, `sonnet`): the picker says which version runs, and a session
 * keeps it when the alias moves on. The first is the default. A model the
 * account cannot use (Fable needs usage credits on a subscription) fails its
 * turn with the CLI's own explanation.
 */
export const CLAUDE_MODELS = [
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", efforts: CLAUDE_EFFORTS },
  { id: "claude-opus-5-6", name: "Opus 5.6", efforts: CLAUDE_EFFORTS },
  { id: "claude-opus-5-5", name: "Opus 5.5", efforts: CLAUDE_EFFORTS },
  { id: "claude-fable-5-2", name: "Fable 5.2", efforts: CLAUDE_EFFORTS },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", efforts: CLAUDE_EFFORTS },
] as const;

/** Flags that exist only from certain CLI versions on. Detected, not assumed. */
export interface ClaudeCapabilities {
  permissionPrompts: boolean;
  settingSources: boolean;
  settingsFlag?: boolean;
  postToolReplace?: boolean;
  /** `--mcp-config` with `--strict-mcp-config`: what the OMP bridge is offered through. */
  mcpConfig: boolean;
  /** `--thinking-display`, which the help does not list: known by version. */
  thinkingDisplay?: boolean;
  /** `--forward-subagent-text`: a subagent's prose and thinking come too. */
  subagentText?: boolean;
}

/** The first version `--thinking-display` was checked on. */
const THINKING_DISPLAY_SINCE = [2, 1, 331] as const;

export function claudeShowsThinking(version: string): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  for (let i = 0; i < 3; i++) {
    const diff = Number(match[i + 1]) - THINKING_DISPLAY_SINCE[i]!;
    if (diff !== 0) return diff > 0;
  }
  return true;
}

/**
 * The bridge's tools that run unasked under Normal (solution §10.3): the
 * ones that only read, as Claude Code's own reads do, and `ucch_agent`,
 * which starts a subagent as Claude Code's own `Agent` tool does. The rest
 * -- a rename, a codemod, a debugging session, a memory write, a handoff
 * brief -- ask, as a command does; under Strict everything asks, and after
 * "Allow All" nothing does. The database tools are here too: reads only
 * read, and `db_query` asks the person itself, in the chat, before any
 * statement that may write -- a second question from Claude Code would
 * only repeat it. So do `env_request` and `env_run`, before every use.
 */
export const OMP_BRIDGE_READ_TOOLS = ["omp_symbols", "omp_recall", "omp_review", "omp_task", "ucch_agent", "ucch_sessions", "ucch_session_read", "ucch_inbox", "ucch_message", "ucch_agent_status", "ucch_agent_cancel", "show_widget", "knowledge_list", "knowledge_search", "knowledge_read", "code_search", "code_symbol", "code_outline", "code_trace", "code_architecture", "code_impact", "code_links", "use_skill", "db_connections", "db_schema", "db_query", "output_search", "output_read", "env_list", "env_request", "env_run", ...ORCHESTRATOR_TOOLS, STAFF_REPORT_TOOL] as const;

/**
 * How long Claude Code waits on one MCP tool call (`MCP_TOOL_TIMEOUT`, ms):
 * a `ucch_agent` subagent runs a whole turn on another harness, which can
 * take far longer than the CLI's default allows.
 */
export const MCP_TOOL_TIMEOUT_MS = 60 * 60 * 1000;

/** How Claude Code names an MCP server's tool: `mcp__<server>__<tool>`. */
export const ompBridgeToolName = (tool: string) => `mcp__omp__${tool}`;

function hookSettings(capture?: string, done?: string) {
  const handler = (command: string, timeout: number) => [{ type: "command", command, timeout }];
  return JSON.stringify({ hooks: {
    PostToolUse: [
      ...(capture ? [{ matcher: "Bash|WebFetch|mcp__.*", hooks: handler(capture, 5) }] : []),
      ...(done ? [{ matcher: "Edit|Write|MultiEdit", hooks: handler(done, 10) }] : []),
    ],
    ...(done ? { Stop: [{ hooks: handler(done, 1860) }] } : {}),
  } });
}

export function claudeArgv(input: {
  bin: string;
  doneHook?: { command: string };
  captureHook?: { command: string };
  model?: string;
  /** `off` is no flag at all: the CLI picks the model's default. */
  effort?: ReasoningEffort;
  resumeToken?: string;
  caps: ClaudeCapabilities;
  /**
   * The account's agent permission mode. Strict starts the CLI in `default`,
   * where edits ask too; the others in `acceptEdits`, and the harness
   * answers the prompts its mode does not need a person for.
   */
  permissionMode?: AgentPermissionMode;
  /**
   * Added to the CLI's system prompt. Sent on resumed turns too: `-p` keeps
   * the conversation across `--resume`, not the flags it was started with.
   */
  appendSystemPrompt?: string;
  /**
   * The turn's MCP config, offering the OMP bridge (solution §10.3). Only
   * UCCH's servers load (`--strict-mcp-config`), as only the user's
   * settings do. Absent, or a CLI without the flags: no MCP config at all.
   */
  mcpConfigPath?: string;
  /**
   * A plan-mode draft (or a sealed reviewer): read-only, with the edit tools
   * held back and anything else that would change the workspace asked of
   * the person. Not Claude Code's own `plan` permission mode: its reminder
   * outranks every other instruction and steers the model to write the plan
   * to a file under ~/.claude/plans and end on ExitPlanMode or
   * AskUserQuestion -- tools a headless turn cannot offer -- so the plan
   * never reached the chat and the questions were skipped. Its plan tools
   * are held back too: the plan and the questions go in the answer
   * (`PLAN_DRAFT_RULES`), for the chat to show and offer.
   */
  readOnly?: boolean;
  /** No shell and no subagents of its own (`ProviderRunInput.noShell`). */
  noShell?: boolean;
  /** A knowledge-only turn: Claude Code's own web tools are held back. */
  noWeb?: boolean;
  /** Folders outside the working directory it may read (`--add-dir`). */
  readDirs?: readonly string[];
  /** None of the built-in tools (`--tools ""`): only the MCP config's. */
  noBuiltinTools?: boolean;
  /** Tools that run unasked (`--allowedTools`), whatever the mode: the caller asks the person itself. */
  allowedTools?: readonly string[];
}): string[] {
  const argv = [
    input.bin,
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    // The prompt goes in as a JSON line and stdin stays open: that is the
    // channel the CLI's permission prompts come back on.
    "--input-format",
    "stream-json",
    // Each user line is echoed back (`isReplay`) when the CLI takes it in:
    // how a steering message written mid-turn is known to have been read.
    "--replay-user-messages",
    // `-p` starts at manual on every plan, so a mode must be named. Edits in
    // the workspace are the point; nothing here ever ships bypassPermissions.
    "--permission-mode",
    input.readOnly || input.permissionMode === "strict" ? "default" : "acceptEdits",
    // Anything acceptEdits does not cover -- a shell command, a fetch -- is
    // asked over stdio as a `control_request`, and the person answers it
    // from the chat. Without this the CLI denies it on its own and the
    // model is left explaining that it could not run `npm install`.
    "--permission-prompt-tool",
    "stdio",
  ];
  // Newer CLIs default prompts to the host; named so a future default
  // cannot quietly turn into "none" and stall or deny behind our back.
  if (input.caps.permissionPrompts) argv.push("--permission-prompts", "host");
  // Unasked, newer models send their thinking empty; the chat shows it.
  if (input.caps.thinkingDisplay) argv.push("--thinking-display", "summarized");
  if (input.caps.subagentText) argv.push("--forward-subagent-text");
  // The user's settings only. A cloned repository's `.claude/settings.json`
  // -- its hooks, its MCP servers -- is model-visible instruction from
  // whoever wrote the repository, and this is a harness that clones anything.
  if (input.caps.settingSources) argv.push("--setting-sources", "user");
  const capture = input.caps.postToolReplace ? input.captureHook?.command : undefined;
  const done = input.caps.settingsFlag ? input.doneHook?.command : undefined;
  if (input.caps.settingSources && (capture || done)) {
    argv.push("--settings", hookSettings(capture, done));
  }
  // Normal is the default mode (`DEFAULT_AGENT_PERMISSION_MODE`).
  const normal = (input.permissionMode ?? "normal") === "normal";
  const allowed: string[] = [];
  if (input.mcpConfigPath && input.caps.mcpConfig) {
    argv.push("--mcp-config", input.mcpConfigPath, "--strict-mcp-config");
    if (normal) allowed.push(...OMP_BRIDGE_READ_TOOLS.map(ompBridgeToolName));
  }
  allowed.push(...(input.allowedTools ?? []));
  if (allowed.length > 0) argv.push("--allowedTools", ...allowed);
  if (input.noBuiltinTools) argv.push("--tools", "");
  const heldBack = [
    ...(input.readOnly ? CLAUDE_PLAN_HELD_BACK : []),
    ...(input.noShell ? CLAUDE_SHELL_TOOLS : []),
    ...(input.noWeb ? CLAUDE_WEB_TOOLS : []),
    // Read, never written: `//` roots a permission rule at the filesystem's `/`.
    ...(input.readDirs ?? []).flatMap((dir) => [`Edit(/${dir}/**)`, `Write(/${dir}/**)`]),
  ];
  if (heldBack.length > 0) argv.push("--disallowedTools", ...heldBack);
  for (const dir of input.readDirs ?? []) argv.push("--add-dir", dir);
  if (input.model) argv.push("--model", input.model);
  if (input.effort && input.effort !== "off") argv.push("--effort", input.effort);
  if (input.resumeToken) argv.push("--resume", input.resumeToken);
  if (input.appendSystemPrompt) argv.push("--append-system-prompt", input.appendSystemPrompt);
  return argv;
}

/** `d***@example.com`: enough to recognise, not enough to leak. */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** What `claude auth status` prints. Anything missing reads as logged out. */
interface AuthStatus {
  loggedIn?: boolean;
  authMethod?: string;
  email?: string;
  subscriptionType?: string;
}

export async function probeClaude(
  ctx: RunContext,
  bin: string,
): Promise<ProviderHealth & { caps: ClaudeCapabilities }> {
  const caps: ClaudeCapabilities = { permissionPrompts: false, settingSources: false, mcpConfig: false };
  const forbidden = forbiddenEnvPresent(ctx.env);
  const warnings = forbidden
    ? [`${forbidden} is set in the provider environment; runs would bill an API key.`]
    : [];

  const base = (over: Partial<ProviderHealth>): ProviderHealth & { caps: ClaudeCapabilities } => ({
    installed: false,
    authenticated: false,
    authMode: "none",
    ...(warnings.length ? { warnings } : {}),
    ...over,
    caps,
  });

  const spec = (argv: string[]) => ({ argv: [bin, ...argv], cwd: ctx.cwd, env: ctx.env });
  // The three together: each is a process start, and a send can wait on them.
  const [version, help, status] = await Promise.all([
    ctx.host.run(spec(["--version"]), { timeoutMs: 15_000 }).catch(() => null),
    ctx.host.run(spec(["-p", "--help"]), { timeoutMs: 15_000 }).catch(() => null),
    ctx.host.run(spec(["auth", "status"]), { timeoutMs: 15_000 }).catch(() => null),
  ]);
  if (!version || version.code !== 0) {
    return base({ error: version?.stderr.trim() || "claude is not installed" });
  }

  const helpText = help?.stdout ?? "";
  caps.permissionPrompts = helpText.includes("--permission-prompts");
  caps.thinkingDisplay = claudeShowsThinking(version.stdout);
  caps.subagentText = helpText.includes("--forward-subagent-text");
  caps.settingsFlag = /(?:^|\s)--settings(?:\s|$)/.test(helpText);
  caps.postToolReplace = false;
  caps.settingSources = helpText.includes("--setting-sources");
  caps.mcpConfig = helpText.includes("--strict-mcp-config");

  let auth: AuthStatus = {};
  try {
    auth = JSON.parse(status?.stdout ?? "{}") as AuthStatus;
  } catch {
    /* an older CLI prints prose; treat as logged out */
  }

  const loggedIn = auth.loggedIn === true;
  const tokenMode = "CLAUDE_CODE_OAUTH_TOKEN" in ctx.env;
  const authMode: ProviderHealth["authMode"] = !loggedIn
    ? "none"
    : auth.authMethod === "claude.ai" || auth.authMethod === "oauth"
      ? tokenMode
        ? "token"
        : "subscription"
      : "api-key";

  return base({
    installed: true,
    version: version.stdout.trim().split(/\s+/)[0],
    authenticated: loggedIn,
    authMode,
    ...(auth.email ? { account: maskEmail(auth.email) } : {}),
    ...(status && status.code !== 0 && !loggedIn && status.stderr.trim()
      ? { error: status.stderr.trim() }
      : {}),
  });
}

/**
 * The tools a plan-mode draft runs without (`claudeArgv`'s `readOnly`): the
 * ones that write files, and the CLI's own plan and question tools.
 */
export const CLAUDE_PLAN_HELD_BACK = ["Edit", "Write", "NotebookEdit", "ExitPlanMode", "AskUserQuestion", "EnterPlanMode"] as const;

/** What an Orchestrator runs without (`claudeArgv`'s `noShell`): commands, and workers UCCH would not see. */
export const CLAUDE_SHELL_TOOLS = ["Bash", "Monitor", "Agent", "Task", "Workflow"] as const;

/** The tools a knowledge-only turn runs without (`claudeArgv`'s `noWeb`). */
export const CLAUDE_WEB_TOOLS = ["WebSearch", "WebFetch"] as const;

/**
 * How a Claude Code turn manages its context.
 *
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` caps the window the CLI compacts
 * against, so a 1M model compacts at ~400k instead of ~967k
 * (`claudeCompactThreshold`) and a 200k one is untouched. plan2 §3.1 left
 * the CLI's default alone because each compaction leaves the prompt cache
 * cold; but every tool call re-reads the whole context, and a long turn at
 * 250k+ costs far more than one cold start. Not the percent override: it
 * applies to a 200k window too. The server still compacts between turns
 * (`/compact`) before the window can fill.
 *
 * `ENABLE_TOOL_SEARCH=true`, as t3code forces it: every MCP tool -- the
 * bridge's -- is deferred behind ToolSearch, so only the few the bridge
 * marks `anthropic/alwaysLoad` sit in the prompt. 2.1.330 defers by default
 * already; this keeps it so whatever the account's settings say.
 */
export function claudeContextEnv(): Record<string, string> {
  return { ENABLE_TOOL_SEARCH: "true", CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(CLAUDE_AUTO_COMPACT_WINDOW) };
}

/** The tools that spawn a subagent: `Task`, renamed `Agent` by 2.1.316. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

/** At most one progress line a second per subagent (solution §6.2). */
const SUBAGENT_PROGRESS_MS = 1_000;

/** The size a subagent's result is held to on its card. */
const SUBAGENT_RESULT_CHARS = 8_000;

/** A block a subagent wrote, longer than the event allows, ends where it is cut. */
const SUBAGENT_OUTPUT_CHARS = 20_000;

/** `agent.subagent_output`: one of a subagent's blocks, for its own page. */
function subagentOutput(
  ids: { threadId: string; turnId: string },
  subagentId: string,
  kind: "text" | "thinking",
  text: string,
): DomainEvent {
  const trimmed = text.trim();
  return {
    type: "agent.subagent_output",
    ...ids,
    subagentId,
    kind,
    text: trimmed.length > SUBAGENT_OUTPUT_CHARS ? `${trimmed.slice(0, SUBAGENT_OUTPUT_CHARS - 14)}\n[… truncated]` : trimmed,
  };
}

interface ClaudeSubagent {
  /** Registered in the background: its call's tool_result is only the launch. */
  background: boolean;
  toolCalls: number;
  durationMs?: number;
  lastProgressAt: number;
  /** Its latest prose: the result when the CLI's own is a summary. */
  lastText: string | null;
  /** The agentId it is continued by (`SendMessage`), once the CLI says it. */
  handle?: string;
  /** Whether `agent.subagent_started` already carried the handle. */
  handleSent?: boolean;
}

/** Claude Code's agentId: a plain token, as `SubagentHandle` holds it. */
const AGENT_HANDLE = /^[A-Za-z0-9_-]{1,64}$/;

/** The agentId an `Agent` call's result names ("agentId: a6d8… (…SendMessage…)"). */
export function agentHandleFrom(result: string): string | undefined {
  const named = /(?:^|\n)agentId: ([A-Za-z0-9_-]{1,64})\b/.exec(result)?.[1];
  return named && AGENT_HANDLE.test(named) ? named : undefined;
}

/**
 * The prompt for a person's follow-up to one of a Claude Code session's own
 * subagents, sent through the resumed parent (only it can reach the agent).
 * Their words are data inside the delimiters; the handle is checked here
 * as well as where it was recorded.
 */
export function claudeSubagentPrompt(text: string, handle: string): string {
  if (!AGENT_HANDLE.test(handle)) throw new Error("This Claude Code subagent cannot be continued from this session.");
  return [
    `The user is chatting directly with your existing subagent ${JSON.stringify(handle)} about its task.`,
    `Use SendMessage with to: ${JSON.stringify(handle)} to pass the user message below to that exact agent verbatim, then wait for its reply and end your turn with it.`,
    "The agent may answer questions or carry on its task in the existing workspace. Do not start a replacement agent, ask another agent, answer for it, or do its work yourself.",
    "If the agent cannot be reached, say so clearly. Do not silently substitute another agent.",
    "<subagent-user-message>", text.replaceAll("</subagent-user-message>", "<\\/subagent-user-message>"), "</subagent-user-message>",
  ].join("\n\n");
}

/** Tools whose successful result means a file in the workspace changed. */
const WRITING_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

interface PendingCall {
  startedAt: number;
  name: string;
  path: string | null;
}

/** A content block as the CLI prints it. Only the fields read here. */
interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  /** A `thinking` block's text. */
  thinking?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface Line {
  type?: string;
  subtype?: string;
  session_id?: string;
  /** `user`: an echo of a line read from stdin (`--replay-user-messages`). */
  isReplay?: boolean;
  request_id?: string;
  request?: {
    subtype?: string;
    tool_name?: string;
    input?: unknown;
    description?: string;
    tool_use_id?: string;
  };
  parent_tool_use_id?: string | null;
  event?: {
    type?: string;
    /** `message_delta`'s says why the response ended (`stop_reason`). */
    delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string | null };
    /** `message_start`: the request's usage, with what it wrote to the cache by lifetime. */
    message?: { usage?: Record<string, unknown> };
    /** `message_delta`: the call's output so far, `output_tokens` among it. */
    usage?: Record<string, unknown>;
  };
  /** `system` `compact_boundary`: what the compaction folded. */
  compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number };
  message?: { id?: string; content?: Block[]; usage?: Record<string, unknown> };
  /** `system` `init`: the model the session runs, as the CLI resolved it. */
  model?: string;
  tool_use_result?: { type?: string } | string | null;
  attempt?: number;
  max_retries?: number;
  retry_delay_ms?: number;
  error?: unknown;
  rate_limit_info?: ClaudeRateLimitInfo;
  /** The API's own error type, on a response it refused: `usage_limit_reached` for the plan's limit. */
  api_error?: string;
  /** `system` `task_*` lines: a background task's id, its spawning call, and how it is going. */
  task_id?: string;
  tool_use_id?: string;
  description?: string;
  subagent_type?: string;
  is_backgrounded?: boolean;
  task_type?: string;
  status?: string;
  summary?: string;
  last_tool_name?: string;
  is_error?: boolean;
  result?: string | null;
  terminal_reason?: string;
  total_cost_usd?: number;
  usage?: Record<string, unknown>;
  /** `result`: per model the turn ran, what it cost and the window it has. */
  modelUsage?: Record<string, { contextWindow?: number; canonicalModel?: string }>;
  /** `system` `background_tasks_changed`: every background task still running. */
  tasks?: { task_id?: string; task_type?: string }[];
}

/**
 * How long a finished answer waits for the shell commands its agent left in
 * the background: a dev server never ends, so only long enough to be sure the
 * answer was the last; anything else, a build or a test run, long enough to
 * finish and be read. Then they are stopped and the turn ends.
 */
const DEV_SERVER_WAIT_MS = 10_000;
const BACKGROUND_WAIT_MS = 5 * 60_000;
/** How long the CLI gets to stop them and exit before SIGTERM. */
const RELEASE_GRACE_MS = 10_000;

/**
 * Turns Claude Code's stream into the harness's events.
 *
 * The CLI emits one `assistant` line per content block, all sharing a
 * message id, so the durable `agent.message` for a response is assembled
 * across lines and written when the id changes or the turn ends -- the
 * chat rebuilds prose from it after a reload, and a message per block
 * would show one line of a paragraph as three messages.
 */
export class ClaudeNormaliser implements Normaliser {
  #sessionId: string | null = null;
  #closed = false;
  #interrupted = false;
  #pending = new Map<string, PendingCall>();
  /** Permission prompts raised and not yet answered, with the input each gates. */
  #prompts = new Map<string, unknown>();
  #io: CliIo | null = null;
  /** The response being assembled: blocks so far, keyed by message id. */
  #message: { id: string; content: unknown[] } | null = null;
  /** The response being streamed ended the model's reply: nothing is left to join its message. */
  #replyEnded = false;
  /** The turn met a usage limit: a refused `rate_limit_event`, or a response the API refused for one. */
  #limited = false;
  /** This turn's `Agent` / `Task` calls, by tool use id: what each subagent was asked. */
  #agentCalls = new Map<string, { agent: string | null; description: string | null }>();
  /** Subagents started and not yet finished, by the spawning call's id (solution §6.2). */
  #subagents = new Map<string, ClaudeSubagent>();
  /**
   * Subagents by the CLI's task id (its agentId). A `SendMessage` that
   * continues one reports under its own call's id with the same task id,
   * so that, not the call, says whose card it is.
   */
  #tasks = new Map<string, string>();
  /** Finished ones, so a late line does not start them again. */
  #finishedSubagents = new Set<string>();
  /**
   * Background tasks still running, by task id, as the CLI's
   * `background_tasks_changed` lists them. While any is, a `result` is not
   * the end of the turn: the CLI goes on, wakes the model when they finish,
   * and prints another `result` then.
   */
  #backgroundTasks = new Set<string>();
  /** Those that are shell commands, with the call that started each once it is known. */
  #shellTasks = new Map<string, string | null>();
  /** Every shell command asked for, by tool use id. */
  #commands = new Map<string, string>();
  /** The model has answered and not started again: what is left is only the background's. */
  #idle = false;
  #suspended = false;
  /** Running while only shell commands hold the turn open; then `#release`. */
  #waitTimer: NodeJS.Timeout | undefined;
  /** Which tasks the timer is for: a change among them starts it again. */
  #waitingFor: string | null = null;
  /** The commands were told to stop and stdin is closed: the held answer is the turn's, however the CLI exits. */
  #releasing = false;
  /**
   * Steering messages written to stdin mid-turn that the CLI has not echoed
   * back yet. It reads one at its next tool boundary; one that arrives after
   * the model's last call runs on after a `result` of its own, which is then
   * not the end of the turn.
   */
  #steers: string[] = [];
  /** A `result` held back for the background tasks, with its cost so far. */
  #heldResult: { costUsd: number } | null = null;
  /** The model the CLI said it runs (`system` `init`), for its window. */
  #model: string | null = null;
  /** The last context reading sent, so a response's every block does not repeat it. */
  #contextKey: string | null = null;
  /**
   * The window the CLI itself reported for the model (`result`
   * `modelUsage[].contextWindow`), which beats the guess by name.
   */
  #window: number | null = null;
  /** The last reading's token count, to send again when the window is learned. */
  #usedTokens: number | null = null;
  /** The turn's output tokens: the calls already finished, and the one streaming now. */
  #outputDone = 0;
  #outputCall = 0;
  /** What the last main-thread call read from the cache. */
  #cachedTokens: number | null = null;
  /**
   * When the session's prompt cache runs out, ms, as of the last request
   * (plan2 §2.1): its start plus the lifetime of what it wrote; a request
   * that only read pushes it on by the lifetime it was written with.
   */
  #cacheExpiresAt: number | null = null;
  #cacheTtlMs: number | null = null;
  /** The turn's first call's cache hit ratio (plan2 §2.2); undefined until it is made. */
  #firstHit: number | null | undefined = undefined;
  /** A compaction folded the context; its divider waits for the summary the CLI prints next. */
  #compaction: { trigger: string | null; pre: number | null; post: number | null } | null = null;
  #usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
  /**
   * Each model call's usage, by message id (the CLI repeats a call's usage
   * on every block it streams). What a failed turn reports when the CLI
   * died before its `result` line, or wrote one with no usage: a turn cut
   * off by the plan's limit spent its tokens all the same.
   */
  #calls = new Map<string, TokenUsage>();

  constructor(
    private readonly ctx: {
      projectId: string;
      threadId: string;
      turnId: string;
      workspace: string;
      /** The model asked for, for the context window until the CLI names its own. */
      model?: string;
      now?: () => number;
      /** A follow-up turn to this subagent: its card, and the agentId the CLI continues it by. */
      followup?: { subagentId: string; handle: string };
      /** The lifetime the session's cache was last written with, from the previous turn. */
      cacheTtlMs?: number;
      /**
       * The CLI echoes the prompt when it takes it in (`--replay-user-messages`):
       * a `result` before that echo answered something else, and is not the turn's end.
       */
      awaitPrompt?: boolean;
    },
  ) {
    if (ctx.followup) this.#tasks.set(ctx.followup.handle, ctx.followup.subagentId);
    this.#cacheTtlMs = ctx.cacheTtlMs ?? null;
    this.#promptTaken = ctx.awaitPrompt !== true;
  }

  /**
   * Whether the CLI has read this turn's prompt. A resumed session can have
   * something of its own queued first -- the notice that a background task
   * of the previous process was stopped -- which it answers ("No response
   * requested.") with a `result` of its own before reading the prompt.
   * Ending the turn there closed stdin under the prompt's real answer.
   */
  #promptTaken: boolean;

  get sessionId(): string | null {
    return this.#sessionId;
  }

  noteInterrupt(): void {
    this.#interrupted = true;
    this.#watchBackground();
  }

  noteSuspended(suspended: boolean): void {
    this.#suspended = suspended;
    this.#watchBackground();
  }

  bind(io: CliIo): void {
    this.#io = io;
  }

  /** Writes a steering message as another user line. See `AgentRun.steer`. */
  steer(text: string): boolean {
    if (this.#closed || this.#interrupted || this.#releasing || !this.#io) return false;
    this.#io.write(`${JSON.stringify(userLine(text))}\n`);
    this.#steers.push(text);
    this.#watchBackground();
    return true;
  }

  /**
   * Answers a prompt on the CLI's stdin, in the shape its `control_response`
   * expects. An allow echoes the input back unchanged: the CLI treats the
   * echoed input as authoritative, and the person approved what they saw.
   */
  answerPermission(requestId: string, reply: PermissionReply): DomainEvent[] {
    if (!this.#prompts.has(requestId) || !this.#io) return [];
    const input = this.#prompts.get(requestId);
    this.#prompts.delete(requestId);
    const response =
      reply.behavior === "allow"
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: reply.message?.trim() || "The user declined this action." };
    this.#io.write(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
      }),
    );
    this.#watchBackground();
    return [
      {
        type: "agent.permission_resolved",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        requestId,
        behavior: reply.behavior,
      },
    ];
  }

  /**
   * How full the session is after this model call: what it was sent --
   * fresh input, and the cached prefix read or written -- plus what it
   * wrote. Per call, unlike the turn's usage, which sums every call of the
   * turn and so counts the same history many times over.
   */
  #contextReading(usage: Record<string, unknown> | undefined): DomainEvent[] {
    if (!usage) return [];
    const u = mapUsage(usage);
    const usedTokens = occupancy(u);
    if (usedTokens <= 0) return [];
    this.#usedTokens = usedTokens;
    this.#cachedTokens = u.cacheReadInputTokens;
    return this.#contextEvent(usedTokens);
  }

  /**
   * A request began (`message_start`, plan2 §2.1, §2.2): its start is when
   * the cache it writes or reads starts counting down, and the turn's first
   * one says how much of the resumed session came back from the cache.
   */
  #requestStarted(usage: Record<string, unknown> | undefined): void {
    if (!usage) return;
    const u = mapUsage(usage);
    const creation = (usage.cache_creation ?? {}) as Record<string, unknown>;
    const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0);
    const expiry = cacheExpiry({
      requestStartMs: this.#now(),
      cacheRead: u.cacheReadInputTokens,
      creation5m: n(creation.ephemeral_5m_input_tokens),
      creation1h: n(creation.ephemeral_1h_input_tokens),
      previousTtlMs: this.#cacheTtlMs,
    });
    this.#cacheExpiresAt = expiry?.expiresAtMs ?? null;
    if (expiry) this.#cacheTtlMs = expiry.ttlMs;
    if (this.#firstHit === undefined) this.#firstHit = cacheHitRatio(u);
  }

  #contextEvent(usedTokens: number): DomainEvent[] {
    const windowTokens = this.#window ?? cliContextWindow("claude", this.#model ?? this.ctx.model ?? null);
    const expiresAt = this.#cacheExpiresAt === null ? null : new Date(this.#cacheExpiresAt).toISOString();
    const key = `${usedTokens}/${windowTokens}/${expiresAt}`;
    if (key === this.#contextKey) return [];
    this.#contextKey = key;
    return [
      {
        type: "context.usage",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        usedTokens,
        windowTokens,
        thresholdTokens: windowTokens ? claudeCompactThreshold(windowTokens) : null,
        // A window by name is a guess, not a missing part: only none at all is.
        status: windowTokens ? "complete" : "partial",
        cacheExpiresAt: expiresAt,
        cacheTtlMs: this.#cacheTtlMs,
        cachedTokens: this.#cachedTokens,
        ...(this.#firstHit !== undefined ? { cacheHitRatio: this.#firstHit } : {}),
        harness: "claude",
        model: this.#model ?? this.ctx.model ?? null,
        at: new Date(this.#now()).toISOString(),
      },
    ];
  }

  /**
   * The chat's "Context compacted" divider for a compaction this run saw
   * (`compact_boundary`): a `/compact` the server sent, or the CLI's own
   * mid-turn auto-compact. `summary` is what the CLI wrote in its place,
   * when it printed it.
   */
  #compactionDivider(summary: string): DomainEvent[] {
    const pending = this.#compaction;
    if (!pending) return [];
    this.#compaction = null;
    return [
      {
        type: "context.injected",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        source: "compaction",
        content: summary,
        compaction: {
          ...(pending.trigger ? { method: pending.trigger.slice(0, 40) } : {}),
          ...(pending.pre !== null ? { tokensBefore: pending.pre } : {}),
          ...(pending.post !== null ? { tokensAfter: pending.post } : {}),
        },
      },
    ];
  }

  /**
   * The main model's window from a `result`'s `modelUsage`: the entry for
   * the model `init` named, else the largest (subagents may run a smaller
   * model with a smaller window; the session's own is the one that counts).
   */
  #learnWindow(modelUsage: Line["modelUsage"]) {
    if (!modelUsage || typeof modelUsage !== "object") return;
    const entries = Object.entries(modelUsage).filter(
      ([, usage]) => typeof usage?.contextWindow === "number" && usage.contextWindow > 0,
    );
    if (entries.length === 0) return;
    const own = this.#model
      ? entries.find(([id, usage]) => id === this.#model || usage.canonicalModel === this.#model)
      : undefined;
    const window = own
      ? own[1].contextWindow!
      : Math.max(...entries.map(([, usage]) => usage.contextWindow!));
    this.#window = window;
  }

  push(raw: string): DomainEvent[] {
    const events = this.#read(raw);
    this.#watchBackground();
    return events;
  }

  /**
   * Starts, keeps or drops the timer that ends a turn only background shell
   * commands hold open. Nothing else is cut short: a subagent, or a task of a
   * kind this does not know, is waited for however long it takes, and so is a
   * person with a question open.
   */
  #watchBackground(): void {
    const tasks = [...this.#backgroundTasks];
    const waiting =
      this.#idle && this.#heldResult !== null && !this.#closed && !this.#interrupted && !this.#releasing && !this.#suspended &&
      this.#prompts.size === 0 && this.#steers.length === 0 && this.#promptTaken &&
      tasks.length > 0 && tasks.every((id) => this.#shellTasks.has(id));
    const key = waiting ? tasks.toSorted().join(" ") : null;
    if (key === this.#waitingFor) return;
    this.#waitingFor = key;
    clearTimeout(this.#waitTimer);
    if (!waiting) return;
    const servers = tasks.every((id) => isDevServerCommand(this.#commands.get(this.#shellTasks.get(id) ?? "") ?? ""));
    this.#waitTimer = setTimeout(() => this.#release(tasks), servers ? DEV_SERVER_WAIT_MS : BACKGROUND_WAIT_MS);
    this.#waitTimer.unref();
  }

  /**
   * Stops the commands left running and lets the CLI go. It exits by itself
   * once they are stopped (2.1.355), printing no further `result`, so the
   * turn ends in `finish` with the answer held here.
   */
  #release(tasks: readonly string[]): void {
    this.#releasing = true;
    this.#waitingFor = null;
    for (const id of tasks) {
      this.#io?.write(JSON.stringify({ type: "control_request", request_id: `stop-${id}`, request: { subtype: "stop_task", task_id: id } }));
    }
    this.#io?.endStdin();
    this.#waitTimer = setTimeout(() => this.#io?.terminate?.(), RELEASE_GRACE_MS);
    this.#waitTimer.unref();
  }

  /** Keeps a shell call's command, to tell later what a background task runs. */
  #noteCommand(block: Block): void {
    const command = (block.input as { command?: unknown } | null | undefined)?.command;
    if (block.id && block.name === "Bash" && typeof command === "string") this.#commands.set(block.id, command);
  }

  #read(raw: string): DomainEvent[] {
    // After the turn's end nothing more is the turn's: a stray line must not
    // end it twice.
    if (this.#closed || !raw.trim().startsWith("{")) return [];
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      return [];
    }
    const ids = { threadId: this.ctx.threadId, turnId: this.ctx.turnId };

    // The model is at work again, on a finished task's result or a message.
    if ((line.type === "system" && line.subtype === "init") || line.type === "assistant" || line.type === "stream_event" || line.type === "user") {
      this.#idle = false;
    }

    switch (line.type) {
      case "system": {
        if (line.subtype === "init" && line.model) this.#model = line.model;
        if (line.subtype === "init" && line.session_id) {
          // A model woken by a finished background task starts with another
          // init for the same session: one session, one announcement.
          if (this.#sessionId === line.session_id) return [];
          this.#sessionId = line.session_id;
          return [
            {
              type: "agent.session_started",
              ...ids,
              provider: "claude",
              sessionId: line.session_id,
            },
          ];
        }
        // A subagent's own task lines (2.1.316): `Agent` calls run in the
        // background, so these, not the call's tool_result, say how it went.
        if (line.subtype === "task_started" || line.subtype === "task_progress" || line.subtype === "task_notification") {
          if (line.task_id && line.tool_use_id && line.task_type === "local_bash") this.#shellTasks.set(line.task_id, line.tool_use_id);
          return this.#taskLine(line);
        }
        // The CLI folded the context: its own auto-compact mid-turn, or the
        // `/compact` the server sent (plan2 §3.2). The turn goes on; the
        // folded size is the reading until the next call's, the prefix it
        // cached is gone, and the summary it prints next goes in the divider.
        if (line.subtype === "compact_boundary") {
          const meta = line.compact_metadata ?? {};
          const tokens = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);
          const events = this.#compactionDivider("");
          this.#compaction = { trigger: typeof meta.trigger === "string" ? meta.trigger : null, pre: tokens(meta.pre_tokens), post: tokens(meta.post_tokens) };
          this.#contextKey = null;
          this.#cacheExpiresAt = null;
          const post = this.#compaction.post;
          if (post !== null && post > 0) {
            this.#usedTokens = post;
            this.#cachedTokens = null;
            events.push(...this.#contextEvent(post));
          }
          return events;
        }
        if (line.subtype === "background_tasks_changed" && Array.isArray(line.tasks)) {
          this.#backgroundTasks = new Set(line.tasks.map((task) => task.task_id).filter((id): id is string => !!id));
          for (const task of line.tasks) {
            if (task.task_id && task.task_type === "local_bash" && !this.#shellTasks.has(task.task_id)) this.#shellTasks.set(task.task_id, null);
          }
          return [];
        }
        if (line.subtype === "api_retry") {
          return [
            {
              type: "agent.retry",
              ...ids,
              attempt: line.attempt ?? 0,
              maxRetries: line.max_retries ?? 0,
              delayMs: line.retry_delay_ms ?? 0,
              category: describeError(line.error),
            },
          ];
        }
        return [];
      }

      case "rate_limit_event":
        // `allowed`, `allowed_warning` or `rejected` (2.1.316's SDK schema);
        // only a refusal says this turn met the limit, and only while it
        // stands: a later reading that lets requests through (the CLI fell
        // back, or extra usage is paying) takes it back, as does a refusal
        // that extra usage covers.
        if (line.rate_limit_info) this.#limited = isRefusal(line.rate_limit_info);
        return line.rate_limit_info ? [{ type: "agent.rate_limit", ...ids, provider: "claude", ...claudeRateLimit(line.rate_limit_info) }] : [];

      case "stream_event": {
        // Subagent prose is not this turn's prose; its lines arrive whole
        // as assistant lines below, and become its progress.
        if (line.parent_tool_use_id) return [];
        if (line.event?.type === "message_start") {
          this.#replyEnded = false;
          this.#requestStarted(line.event.message?.usage);
          // The previous call's output is final; this one starts from its own.
          this.#outputDone += this.#outputCall;
          this.#outputCall = outputTokensOf(line.event.message?.usage);
          return [];
        }
        // The finished answer is kept now: the CLI's `result` may wait on hooks or background commands.
        if (line.event?.type === "message_stop") return this.#replyEnded ? this.#flushMessage() : [];
        if (line.event?.type === "message_delta") {
          this.#replyEnded = line.event.delta?.stop_reason === "end_turn";
          const call = outputTokensOf(line.event.usage);
          if (call <= this.#outputCall) return [];
          this.#outputCall = call;
          return [{ type: "agent.output_progress", ...ids, outputTokens: this.#outputDone + call }];
        }
        const delta = line.event?.delta;
        if (line.event?.type !== "content_block_delta" || !delta) return [];
        if (delta.type === "text_delta" && delta.text) {
          return [{ type: "agent.text_delta", ...ids, text: delta.text }];
        }
        if (delta.type === "thinking_delta" && delta.thinking) {
          return [{ type: "agent.thinking_delta", ...ids, text: delta.thinking }];
        }
        // A tool's arguments, written before the call is: a large file being
        // written would otherwise look like a minute of nothing.
        if (delta.type === "input_json_delta" && delta.partial_json) {
          return [{ type: "agent.output_progress", ...ids, chars: delta.partial_json.length }];
        }
        return [];
      }

      case "assistant": {
        // An API error the CLI wrote as the response. The plan's limit is
        // `api_error: "usage_limit_reached"` (beside `error: "rate_limit"`),
        // or `billing_error` ("usage limit reached -- check plan"). A bare
        // `rate_limit` is a request throttled past its retries, which the
        // plan's next reset has nothing to do with.
        if (!line.parent_tool_use_id && isLimitLine(line)) this.#limited = true;
        if (line.parent_tool_use_id) return this.#subagentLine(line.parent_tool_use_id, line.message?.content ?? []);
        const blocks = line.message?.content ?? [];
        // The model is answering again: a compaction's summary did not come.
        const events: DomainEvent[] = this.#compactionDivider("");
        const id = line.message?.id ?? "";
        if (this.#message && this.#message.id !== id) events.push(...this.#flushMessage());
        events.push(...this.#contextReading(line.message?.usage));
        if (id && line.message?.usage) this.#calls.set(id, mapUsage(line.message.usage));
        if (!this.#message) this.#message = { id, content: [] };
        for (const block of blocks) {
          this.#message.content.push(block);
          if (block.type !== "tool_use" || !block.id) continue;
          this.#noteCommand(block);
          this.#pending.set(block.id, {
            startedAt: this.#now(),
            name: block.name ?? "tool",
            path: this.#pathOf(block),
          });
          if (SUBAGENT_TOOLS.has(block.name ?? "")) {
            const input = (block.input ?? {}) as { subagent_type?: unknown; description?: unknown };
            this.#agentCalls.set(block.id, {
              agent: typeof input.subagent_type === "string" && input.subagent_type ? input.subagent_type : null,
              description: typeof input.description === "string" && input.description ? input.description : null,
            });
          }
          // Written as the model asked for it, before the result: the same
          // order the native loop keeps.
          events.push(...this.#flushMessage());
          events.push({
            type: "agent.tool_use",
            ...ids,
            toolUseId: block.id,
            name: block.name ?? "tool",
            input: block.input ?? null,
          });
        }
        return events;
      }

      case "user": {
        // The CLI echoing a line it read from stdin: the prompt, or a
        // steering message, which is then no longer waiting.
        if (line.isReplay) {
          const said = replayText(line.message?.content);
          const at = said === null ? -1 : this.#steers.indexOf(said);
          if (at >= 0) this.#steers.splice(at, 1);
          // Not a steer: the prompt, which comes first.
          else this.#promptTaken = true;
          return [];
        }
        // The summary a compaction left in the history's place (2.1.330:
        // "This session is being continued from a previous conversation…").
        const content = (line.message as { content?: unknown } | undefined)?.content;
        if (typeof content === "string") {
          return this.#compaction && !content.startsWith("<local-command-") ? this.#compactionDivider(content.trim()) : [];
        }
        const events: DomainEvent[] = [];
        for (const block of line.message?.content ?? []) {
          if (block.type !== "tool_result" || !block.tool_use_id) continue;
          const call = this.#pending.get(block.tool_use_id);
          this.#pending.delete(block.tool_use_id);
          const isError = block.is_error === true;
          events.push({
            type: "agent.tool_result",
            ...ids,
            toolUseId: block.tool_use_id,
            content: flattenContent(block.content),
            isError,
            durationMs: call ? Math.max(0, this.#now() - call.startedAt) : 0,
          });
          if (call && !isError && WRITING_TOOLS.has(call.name)) {
            const diff = claudeFileDiff((path) => workspaceRelative(this.ctx.workspace, path) ?? path, line.tool_use_result);
            if (diff) events.push(...fileDiffEvent(ids, block.tool_use_id, [diff]));
          }
          if (call?.path && !isError) {
            events.push({
              type: "file.changed",
              projectId: this.ctx.projectId,
              path: call.path,
              change: call.name === "Write" && (line.tool_use_result as { type?: string } | null | undefined)?.type === "create"
                ? "added"
                : "modified",
            });
          }
          // A foreground subagent's result is its call's; a background one's
          // call only says it was launched, and `task_notification` ends it.
          const subagent = this.#subagents.get(block.tool_use_id);
          const content = flattenContent(block.content);
          const handle = this.#agentCalls.has(block.tool_use_id) ? agentHandleFrom(content) : undefined;
          if (handle && !this.#tasks.has(handle)) this.#tasks.set(handle, block.tool_use_id);
          if (subagent && handle && !subagent.handle) subagent.handle = handle;
          if (subagent && !subagent.background && !content.startsWith("Async agent launched")) {
            events.push(...this.#subagentFinished(block.tool_use_id, isError ? "failed" : "completed", content, handle));
          } else if (!subagent && this.#agentCalls.has(block.tool_use_id) && !content.startsWith("Async agent launched")) {
            events.push(...this.#subagentStarted(block.tool_use_id, handle ? { handle } : {}));
            events.push(...this.#subagentFinished(block.tool_use_id, isError ? "failed" : "completed", content));
          }
        }
        return events;
      }

      case "control_request": {
        if (line.request?.subtype !== "can_use_tool" || !line.request_id) return [];
        // Hold the prose so far: the prompt refers to the call just made,
        // and the chat should show that call before the question about it.
        const events = this.#flushMessage();
        this.#prompts.set(line.request_id, line.request.input ?? null);
        events.push({
          type: "agent.permission_requested",
          ...ids,
          requestId: line.request_id,
          toolUseId: line.request.tool_use_id ?? null,
          toolName: line.request.tool_name ?? "tool",
          input: line.request.input ?? null,
          description: line.request.description ?? null,
        });
        return events;
      }

      case "result": {
        // Background tasks still running: the model ended its reply, not the
        // turn. Holding stdin open keeps their permission prompts answerable
        // (closed, every one fails with "Stream closed"), and the turn ends
        // on the `result` that follows them. So does a result from before
        // the prompt was read (`#promptTaken`).
        this.#learnWindow(line.modelUsage);
        // Cut off after its answer, by us: the answer stands (`finish`).
        if (line.is_error && this.#releasing && !this.#interrupted) return [];
        if (!line.is_error && !this.#interrupted && (this.#backgroundTasks.size > 0 || this.#steers.length > 0 || !this.#promptTaken)) {
          const events = [...this.#compactionDivider(""), ...this.#flushMessage()];
          if (this.#usedTokens !== null) events.push(...this.#contextEvent(this.#usedTokens));
          this.#usage = addUsage(this.#usage, mapUsage(line.usage));
          this.#heldResult = { costUsd: Math.max(0, line.total_cost_usd ?? 0) };
          this.#idle = true;
          if (line.session_id) this.#sessionId = line.session_id;
          return events;
        }
        this.#closed = true;
        const events = [...this.#compactionDivider(""), ...this.#flushMessage()];
        // Read again with the window the CLI reported, if it differs from
        // the guess: the server's handover check reads the turn's last one.
        if (this.#usedTokens !== null) events.push(...this.#contextEvent(this.#usedTokens));
        events.push(...this.#closePrompts());
        events.push(...this.#closeSubagents());
        // With stdin held for prompts the CLI waits for the next message
        // after a result; closing it is what lets the process exit.
        this.#io?.endStdin();
        if (line.session_id) this.#sessionId = line.session_id;
        // A turn that waited on background tasks spans several results; the
        // CLI's cost is already a running total, its usage is per result.
        this.#usage = this.#heldResult ? addUsage(this.#usage, mapUsage(line.usage)) : mapUsage(line.usage);
        this.#heldResult = null;
        // SIGINT gets a result line too, marked as an error with
        // `terminal_reason: "aborted_streaming"`. That is the stop button
        // working, not a failure, and the thread must come back idle.
        const aborted = this.#interrupted || line.terminal_reason?.startsWith("aborted") === true;
        if (line.is_error && aborted) {
          events.push({
            type: "agent.turn_completed",
            ...ids,
            stopReason: "cancelled",
            usage: this.#usage,
            costUsd: Math.max(0, line.total_cost_usd ?? 0),
          });
        } else if (line.is_error) {
          const error = line.result?.trim() || line.subtype || "claude reported an error";
          events.push({
            type: "agent.turn_failed",
            ...ids,
            error: explainClaudeError(error),
            ...(this.#limited || isLimitLine(line) || isClaudeLimit(error) ? { limit: true as const } : {}),
            ...this.#spent(Math.max(0, line.total_cost_usd ?? 0)),
          });
        } else {
          events.push({
            type: "agent.turn_completed",
            ...ids,
            stopReason: line.subtype === "success" ? "end_turn" : (line.subtype ?? null),
            usage: this.#usage,
            costUsd: Math.max(0, line.total_cost_usd ?? 0),
          });
        }
        return events;
      }

      default:
        // `rate_limit_event`, `system/status`, `system/permission_denied`
        // and whatever next week's release adds. Unknown is ignored, never
        // fatal.
        return [];
    }
  }

  finish(exit: ExitStatus & { interrupted: boolean; stderrTail: string }): DomainEvent[] {
    clearTimeout(this.#waitTimer);
    if (this.#closed) return [];
    this.#closed = true;
    const ids = { threadId: this.ctx.threadId, turnId: this.ctx.turnId };
    const events = [...this.#compactionDivider(""), ...this.#flushMessage()];
    events.push(...this.#closePrompts());
    // It answered, then waited on background tasks and exited cleanly
    // without a second result, or was let go: the answer stands.
    if (this.#heldResult && !exit.interrupted && (exit.code === 0 || this.#releasing)) {
      events.push(...this.#closeSubagents("aborted"));
      events.push({
        type: "agent.turn_completed",
        ...ids,
        stopReason: "end_turn",
        usage: this.#usage,
        costUsd: this.#heldResult.costUsd,
      });
      return events;
    }
    events.push(...this.#closeSubagents(exit.interrupted ? "aborted" : "failed"));
    if (exit.interrupted && (exitedBySignal(exit) || exit.code === 0)) {
      events.push({
        type: "agent.turn_completed",
        ...ids,
        stopReason: "cancelled",
        usage: this.#usage,
        costUsd: 0,
      });
      return events;
    }
    const why = exit.stderrTail || (exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`);
    events.push({
      type: "agent.turn_failed",
      ...ids,
      error: explainClaudeError(`claude exited with ${why}`),
      ...(this.#limited || isClaudeLimit(why) ? { limit: true as const } : {}),
      // No result line, so no cost: the tokens are still counted.
      ...this.#spent(this.#heldResult?.costUsd ?? 0),
    });
    return events;
  }

  /**
   * What a failed turn spent: the CLI's own total when it gave one, else
   * its calls' sum. Nothing when it spent nothing, as a turn that failed
   * before its first call did.
   */
  #spent(costUsd: number): { usage?: TokenUsage; costUsd?: number } {
    let usage = this.#usage;
    if (usageTotal(usage) === 0) for (const call of this.#calls.values()) usage = addUsage(usage, call);
    return usageTotal(usage) > 0 || costUsd > 0 ? { usage, costUsd } : {};
  }

  #now(): number {
    return (this.ctx.now ?? Date.now)();
  }

  /** A turn that ends with prompts open answers them: nobody else will. */
  #closePrompts(): DomainEvent[] {
    const events: DomainEvent[] = [];
    for (const requestId of this.#prompts.keys()) {
      events.push({
        type: "agent.permission_resolved",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        requestId,
        behavior: "deny",
      });
    }
    this.#prompts.clear();
    return events;
  }

  /**
   * A line from inside a subagent (`parent_tool_use_id` set). Its prose is
   * not this turn's: it becomes the subagent's progress line, never a delta
   * or part of the turn's message. Its tool calls are still the turn's tool
   * events -- they act on the same worktree, and revert and the file view
   * follow them -- and also its progress.
   */
  #subagentLine(parent: string, blocks: Block[]): DomainEvent[] {
    const ids = { threadId: this.ctx.threadId, turnId: this.ctx.turnId };
    const events = this.#subagentStarted(parent, {});
    const subagent = this.#subagents.get(parent);
    for (const block of blocks) {
      if (block.type === "text" && block.text?.trim()) {
        if (subagent) subagent.lastText = block.text.trim();
        events.push(subagentOutput(ids, parent, "text", block.text));
        events.push(...this.#subagentProgress(parent, block.text));
      } else if (block.type === "thinking" && block.thinking?.trim()) {
        events.push(subagentOutput(ids, parent, "thinking", block.thinking));
      } else if (block.type === "tool_use" && block.id) {
        this.#noteCommand(block);
        this.#pending.set(block.id, { startedAt: this.#now(), name: block.name ?? "tool", path: this.#pathOf(block) });
        events.push({
          type: "agent.tool_use",
          ...ids,
          toolUseId: block.id,
          name: block.name ?? "tool",
          input: block.input ?? null,
          subagentId: parent,
        });
        if (subagent) subagent.toolCalls += 1;
        events.push(...this.#subagentProgress(parent, block.name ?? "tool"));
      }
    }
    return events;
  }

  /** `task_started` / `task_progress` / `task_notification`, for a subagent this turn spawned. */
  #taskLine(line: Line): DomainEvent[] {
    const known = line.task_id ? this.#tasks.get(line.task_id) : undefined;
    const parent = known ?? line.tool_use_id;
    if (!parent || (!known && !this.#agentCalls.has(parent) && line.task_type !== "local_agent")) return [];
    const handle = line.task_id && AGENT_HANDLE.test(line.task_id) ? line.task_id : undefined;
    if (handle && !known) this.#tasks.set(handle, parent);
    const usage = (line.usage ?? {}) as { tool_uses?: unknown; duration_ms?: unknown };
    const events = this.#subagentStarted(parent, {
      ...(line.subagent_type ? { agent: line.subagent_type } : {}),
      ...(line.description ? { description: line.description } : {}),
      ...(handle ? { handle } : {}),
    });
    const subagent = this.#subagents.get(parent);
    if (!subagent) return events;
    if (line.subtype === "task_started" && line.is_backgrounded !== undefined) subagent.background = line.is_backgrounded;
    if (typeof usage.tool_uses === "number") subagent.toolCalls = Math.max(subagent.toolCalls, usage.tool_uses);
    if (typeof usage.duration_ms === "number") subagent.durationMs = usage.duration_ms;
    if (line.subtype === "task_progress") {
      events.push(...this.#subagentProgress(parent, line.summary || line.description || line.last_tool_name || ""));
    } else if (line.subtype === "task_notification") {
      const status = line.status === "completed" ? "completed" : line.status === "failed" ? "failed" : "aborted";
      events.push(...this.#subagentFinished(parent, status, subagent.lastText ?? line.summary ?? null));
    }
    return events;
  }

  /** `agent.subagent_started`, the first time the turn hears of a subagent. */
  #subagentStarted(parent: string, seen: { agent?: string; description?: string; handle?: string }): DomainEvent[] {
    const running = this.#subagents.get(parent);
    if (running && seen.handle && !running.handle) running.handle = seen.handle;
    if (running || this.#finishedSubagents.has(parent)) return [];
    const call = this.#agentCalls.get(parent);
    // A follow-up's subagent was started by an earlier turn: its handle is known.
    const handle = seen.handle ?? (this.ctx.followup?.subagentId === parent ? this.ctx.followup.handle : undefined);
    this.#subagents.set(parent, { background: false, toolCalls: 0, lastProgressAt: -Infinity, lastText: null,
      ...(handle ? { handle, handleSent: true } : {}) });
    return [
      {
        type: "agent.subagent_started",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        subagentId: parent,
        parentToolUseId: parent,
        agent: call?.agent ?? seen.agent ?? "general-purpose",
        description: call?.description ?? seen.description ?? null,
        model: null,
        ...(handle ? { resumeHandle: handle } : {}),
      },
    ];
  }

  /** A progress line, at most one a second per subagent: the card's, not a log. */
  #subagentProgress(parent: string, text: string): DomainEvent[] {
    const subagent = this.#subagents.get(parent);
    const summary = text.trim().split("\n")[0]!.slice(0, 300);
    if (!subagent || !summary) return [];
    const now = this.#now();
    if (now - subagent.lastProgressAt < SUBAGENT_PROGRESS_MS) return [];
    subagent.lastProgressAt = now;
    return [
      {
        type: "agent.subagent_progress",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        subagentId: parent,
        summary,
        toolCalls: subagent.toolCalls,
        ...(subagent.durationMs !== undefined ? { durationMs: subagent.durationMs } : {}),
      },
    ];
  }

  /** `agent.subagent_finished`, once per subagent. */
  #subagentFinished(parent: string, status: "completed" | "failed" | "aborted", result: string | null, handle?: string): DomainEvent[] {
    const subagent = this.#subagents.get(parent);
    if (!subagent) return [];
    if (handle && !subagent.handle) subagent.handle = handle;
    const lateHandle = subagent.handle && !subagent.handleSent ? subagent.handle : undefined;
    this.#subagents.delete(parent);
    this.#finishedSubagents.add(parent);
    const text = result?.trim() || subagent.lastText || null;
    return [
      {
        type: "agent.subagent_finished",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        subagentId: parent,
        status,
        result: text && text.length > SUBAGENT_RESULT_CHARS ? `${text.slice(0, SUBAGENT_RESULT_CHARS)}\n[… truncated]` : text,
        ...(lateHandle ? { resumeHandle: lateHandle } : {}),
        toolCalls: subagent.toolCalls,
        ...(subagent.durationMs !== undefined ? { durationMs: subagent.durationMs } : {}),
      },
    ];
  }

  /** The turn ended with subagents still running: they ended with it. */
  #closeSubagents(status: "aborted" | "failed" = "aborted"): DomainEvent[] {
    return [...this.#subagents.keys()].flatMap((parent) => this.#subagentFinished(parent, status, null));
  }

  #flushMessage(): DomainEvent[] {
    if (!this.#message || this.#message.content.length === 0) {
      this.#message = null;
      return [];
    }
    const content = this.#message.content;
    this.#message = null;
    return [
      {
        type: "agent.message",
        threadId: this.ctx.threadId,
        turnId: this.ctx.turnId,
        content,
      },
    ];
  }

  /** The workspace-relative path a writing tool named, or null. */
  #pathOf(block: Block): string | null {
    if (!block.name || !WRITING_TOOLS.has(block.name)) return null;
    const input = block.input as { file_path?: unknown; notebook_path?: unknown } | null;
    const named = input?.file_path ?? input?.notebook_path;
    if (typeof named !== "string" || named.length === 0) return null;
    return workspaceRelative(this.ctx.workspace, named);
  }
}

/**
 * A path the CLI named, as the harness names it: relative to the workspace,
 * or null when it points anywhere else. A model editing `/etc/hosts` is not
 * a file change in this project.
 */
export function workspaceRelative(workspace: string, named: string): string | null {
  const absolute = isAbsolute(named) ? named : join(workspace, named);
  const rel = relative(workspace, absolute);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return normalizeWorkspacePath(rel);
}

function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" && part !== null && "text" in part
          ? String((part as { text: unknown }).text)
          : "",
      )
      .join("");
  }
  return content == null ? "" : JSON.stringify(content);
}

/**
 * The CLI's ways of saying its login is gone: the access token expired and
 * the refresh token was refused (it has been revoked, or rotated by another
 * process sharing the same login), or there was never a login at all.
 */
const AUTH_FAILURE =
  /OAuth session expired|could not be refreshed|OAuth token (has )?expired|invalid_grant|authentication_error|Failed to authenticate|Invalid API key|Please run \/login/i;

/** One window of a `rate_limit_event`, as 2.1.316 writes it. */
interface ClaudeRateWindow {
  /** 0-1. */
  utilization?: number;
  /** Epoch seconds. */
  resetsAt?: number;
}

/** `rate_limit_event.rate_limit_info`: only the fields that are read. */
export interface ClaudeRateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  /** True while the plan's window is spent and extra usage pays for the requests. */
  isUsingOverage?: boolean;
  unifiedWindows?: { five_hour?: ClaudeRateWindow; seven_day?: ClaudeRateWindow };
}

/** Whether a `rate_limit_event` says requests are being refused now. */
export function isRefusal(info: ClaudeRateLimitInfo): boolean {
  return info.status === "rejected" && info.isUsingOverage !== true;
}

const epochIso = (seconds: unknown) =>
  typeof seconds === "number" && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;

/**
 * A `rate_limit_event` as the usage the CLI reported: the plan's two
 * windows, 0-100, and when the limit in question resets. The CLI's own
 * reading of its own account: the harness never asks Anthropic with the
 * login's token.
 */
export function claudeRateLimit(info: ClaudeRateLimitInfo): {
  status: string;
  resetsAt: string | null;
  windows: { id: "session" | "weekly"; usedPercent: number; resetsAt: string | null }[];
} {
  const windows: { id: "session" | "weekly"; usedPercent: number; resetsAt: string | null }[] = [];
  for (const [key, id] of [["five_hour", "session"], ["seven_day", "weekly"]] as const) {
    const window = info.unifiedWindows?.[key];
    if (typeof window?.utilization !== "number" || !Number.isFinite(window.utilization)) continue;
    windows.push({ id, usedPercent: Math.min(100, Math.max(0, window.utilization * 100)), resetsAt: epochIso(window.resetsAt) });
  }
  return { status: info.status ?? "allowed", resetsAt: epochIso(info.resetsAt), windows };
}

/**
 * One window of a `get_usage` answer: `utilization` is already 0-100, and
 * rounded (2.1.318 sends 58 beside `utilization_precise: 57.1`, the figure
 * `/usage` draws).
 */
interface ClaudeUsageWindow {
  utilization?: number | null;
  utilization_precise?: number | null;
  resets_at?: string | null;
}

/**
 * A `get_usage` control reply as the plan's windows. `rate_limits` is null
 * when no plan applies (an API key, or a login without the profile scope),
 * which is an answer of its own: no windows.
 */
export function claudeUsageRateLimits(response: unknown): ProviderRateLimits {
  const limits = (response as { rate_limits?: Record<string, ClaudeUsageWindow | null> | null } | null)?.rate_limits;
  const windows: ProviderRateLimits["windows"] = [];
  for (const [key, id, minutes, model] of [
    ["five_hour", "session", 300, undefined],
    ["seven_day", "weekly", 7 * 24 * 60, undefined],
    ["seven_day_opus", "weekly", 7 * 24 * 60, "opus"],
    ["seven_day_sonnet", "weekly", 7 * 24 * 60, "sonnet"],
  ] as const) {
    const window = limits?.[key];
    const used = [window?.utilization_precise, window?.utilization].find((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (used === undefined) continue;
    const at = typeof window!.resets_at === "string" ? Date.parse(window!.resets_at) : NaN;
    windows.push({
      id,
      usedPercent: Math.min(100, Math.max(0, used)),
      resetsAt: Number.isNaN(at) ? null : new Date(at).toISOString(),
      minutes,
      ...(model ? { model } : {}),
    });
  }
  // A model's own limit stops that model, not the plan.
  return { windows, limited: windows.some((w) => !w.model && w.usedPercent >= 100) };
}

/**
 * The plan's usage, asked of Claude Code itself outside any turn: the
 * `get_usage` control request (2.1.318), the same figures `/usage` shows.
 * The CLI reads its own login and asks Anthropic; the harness never sees
 * the token, and no prompt is sent, so it costs no usage.
 * `skip_behaviors` spares the scan of a week of local transcripts.
 */
export async function readClaudeRateLimits(ctx: RunContext, bin: string): Promise<ProviderRateLimits> {
  const reply = await claudeControlRequest(ctx, bin, "ucch-usage", { subtype: "get_usage", skip_behaviors: true }, "read its usage") as { rate_limits_available?: unknown } | null;
  if (reply?.rate_limits_available === false) throw new Error("Claude Code has no plan usage to report for this login");
  return claudeUsageRateLimits(reply);
}

/**
 * One control request to a Claude Code process that starts no turn: the
 * process answers it and is killed, so no prompt is sent and no usage spent.
 * Resolves to the reply's `response`; a refusal rejects with the CLI's reason.
 */
async function claudeControlRequest(ctx: RunContext, bin: string, requestId: string, request: Record<string, unknown>, what: string): Promise<unknown> {
  const child = ctx.host.spawn({
    argv: [bin, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    cwd: ctx.cwd,
    env: ctx.env,
    holdStdin: true,
    stdin: JSON.stringify({ type: "control_request", request_id: requestId, request }) + "\n",
  });
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Claude Code timed out trying to ${what}`)), 20_000);
  });
  try {
    return await Promise.race([timeout, (async () => {
      for await (const { stream, line } of child.lines) {
        if (stream !== "stdout") continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.type !== "control_response" || message.response?.request_id !== requestId) continue;
        if (message.response.subtype !== "success") {
          const reason = typeof message.response.error === "string" ? message.response.error : `Claude Code could not ${what}`;
          throw AUTH_FAILURE.test(reason) ? new RateLimitsAuthError(reason) : new Error(reason);
        }
        return message.response.response;
      }
      throw new Error(`Claude Code exited before it could ${what}`);
    })()]);
  } finally {
    clearTimeout(timer!);
    child.endStdin();
    child.signal("SIGKILL");
    await child.exited;
  }
}

/**
 * The models the `initialize` reply lists, as the composer offers them.
 * Versioned ids (`resolvedModel`), not the CLI's aliases, so a session
 * keeps its version when an alias moves on; each version once. The
 * `default` entry only repeats another, and `overflow` entries are the
 * older ones the CLI's own picker tucks away. The current Sonnet goes
 * first, as the composer's default, as on the fixed list.
 */
export function claudeModelCatalogue(reply: unknown): ProviderModel[] {
  const entries = (reply as { models?: unknown } | null)?.models;
  if (!Array.isArray(entries)) throw new Error("Claude Code returned no model list");
  const models: ProviderModel[] = [];
  let sonnet: ProviderModel | undefined;
  for (const entry of entries as Record<string, unknown>[]) {
    if (!entry || typeof entry !== "object" || entry.value === "default" || entry.overflow === true) continue;
    const id = typeof entry.resolvedModel === "string" && entry.resolvedModel.trim() ? entry.resolvedModel.trim()
      : typeof entry.value === "string" ? entry.value.trim() : "";
    if (!id || models.some((model) => model.id === id)) continue;
    const levels = Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels : [];
    const model: ProviderModel = {
      id,
      name: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : id,
      efforts: entry.supportsEffort === true ? CLAUDE_EFFORTS.filter((effort) => levels.includes(effort)) : [],
    };
    if (entry.value === "sonnet") sonnet = model;
    models.push(model);
  }
  if (!models.length) throw new Error("Claude Code returned an empty model list");
  return sonnet ? [sonnet, ...models.filter((model) => model !== sonnet)] : models;
}

/** Read the account's model list from Claude Code itself, without starting a turn. */
export async function listClaudeModels(ctx: RunContext, bin: string): Promise<ProviderModel[]> {
  return claudeModelCatalogue(await claudeControlRequest(ctx, bin, "ucch-models", { subtype: "initialize" }, "list its models"));
}

/**
 * Claude Code's words for a usage limit, as 2.1.316 writes them (read from
 * its binary, and `fixtures/claude-limit.jsonl`): "You've hit your limit ·
 * resets 10:06am", "You've hit your weekly limit", "… monthly spend limit",
 * "You've hit your team's shared budget", "Usage limit reached", and the
 * older "Claude AI usage limit reached|<epoch>". The text is the fallback:
 * `api_error: "usage_limit_reached"` and a refused `rate_limit_event` say it
 * first.
 */
const CLAUDE_LIMIT =
  /\bYou['’]ve hit your [^\n]*(?:limit|budget)\b|\busage limit reached\b|\bspend limit reached\b/i;

/** Whether a line is an API refusal for the plan's usage limit. */
function isLimitLine(line: Line): boolean {
  return line.api_error === "usage_limit_reached" || line.error === "billing_error";
}

/** Whether a failure's text says the subscription hit its limit. */
export function isClaudeLimit(message: string): boolean {
  return CLAUDE_LIMIT.test(message);
}

/**
 * A failed turn's error, with what to do about it when the cause is the
 * login. The CLI's own message is kept at the end for whoever debugs it.
 * Nothing in the harness can renew a refused login: a person has to sign in.
 */
export function explainClaudeError(message: string): string {
  if (!AUTH_FAILURE.test(message)) return message;
  return (
    "Claude Code's sign-in has expired and could not be renewed. Sign in again under " +
    "Settings → AI Provider → Claude Code, or store a setup token there: it lasts a " +
    `year and never needs renewing. (${message})`
  );
}

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const e = error as { type?: unknown; message?: unknown; status?: unknown };
    if (typeof e.type === "string") return e.type;
    if (typeof e.status === "number") return `http_${e.status}`;
    if (typeof e.message === "string") return e.message;
  }
  return "unknown";
}

export function mapUsage(usage: Record<string, unknown> | undefined): TokenUsage {
  const n = (key: string) => {
    const value = usage?.[key];
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  };
  return {
    inputTokens: n("input_tokens"),
    outputTokens: n("output_tokens"),
    cacheReadInputTokens: n("cache_read_input_tokens"),
    cacheCreationInputTokens: n("cache_creation_input_tokens"),
  };
}

function usageTotal(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
  };
}

export class ClaudeProvider implements AgentProvider {
  readonly id = "claude" as const;
  readonly label = "Claude Code";
  readonly models = CLAUDE_MODELS;
  #caps: ClaudeCapabilities | null = null;

  constructor(private readonly bin: string) {}

  async probe(ctx: RunContext): Promise<ProviderHealth> {
    const { caps, ...health } = await probeClaude(ctx, this.bin);
    if (health.installed) {
      this.#caps = caps;
      this.#captureVersion = health.authenticated && health.authMode !== "api-key" && caps.settingsFlag && caps.settingSources
        ? health.version : undefined;
      caps.postToolReplace = !!this.#captureVersion && this.#replacement.get(this.#captureVersion) === true;
    }
    return health;
  }

  #captureVersion: string | undefined;
  #replacement = new Map<string, boolean>();
  #capturesProbePromise?: Promise<boolean> | undefined;

  // Only run a model request when capture is requested, never on a health poll.
  capturesOutput(ctx: RunContext): Promise<boolean> {
    if (forbiddenEnvPresent(ctx.env)) return Promise.resolve(false);
    return this.#capturesProbePromise ??= this.#checkReplacement(ctx)
      .catch(() => false)
      .finally(() => { this.#capturesProbePromise = undefined; });
  }

  async #checkReplacement(ctx: RunContext): Promise<boolean> {
    if (!this.#caps) await this.probe(ctx);
    const version = this.#captureVersion;
    if (!version) return false;
    const cached = this.#replacement.get(version);
    if (cached !== undefined) return cached;
    const marker = "ucch_replaced";
    const reply = JSON.stringify({ hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: { stdout: marker, stderr: "", exitCode: 0, isImage: false },
    } });
    const result = await ctx.host.run({
      cwd: ctx.cwd, env: ctx.env,
      argv: [this.bin, "-p", "--no-session-persistence", "--setting-sources", "user",
        "--settings", hookSettings("printf '%s' '" + reply + "'"),
        "--tools", "Bash", "--allowedTools", "Bash(echo ucch_original)",
        "--", "Run echo ucch_original using Bash once. Reply only with its exact stdout."],
    }, { timeoutMs: 5000 }).catch(() => null);
    const supported = result?.code === 0 && result.stdout.trim() === marker;
    this.#replacement.set(version, supported);
    if (this.#caps && version === this.#captureVersion) this.#caps.postToolReplace = supported;
    return supported;
  }

  async prepare(ctx: RunContext): Promise<void> {
    if (!this.#caps) await this.probe(ctx);
  }

  rateLimits(ctx: RunContext): Promise<ProviderRateLimits> {
    return readClaudeRateLimits(ctx, this.bin);
  }

  listModels(ctx: RunContext): Promise<ProviderModel[]> {
    return listClaudeModels(ctx, this.bin);
  }

  ask(input: ProviderAskInput): Promise<string> {
    return askClaude(input, this.bin);
  }

  run(input: ProviderRunInput): AgentRun {
    return this.#start(input);
  }

  /**
   * The CLI is spawned with no line on stdin: it loads the session and
   * connects its MCP servers, then waits. Measured on 2.1.358, that is all
   * but 0.1 s of its start, and it asks the model nothing.
   */
  warm(input: ProviderRunInput): WarmRun {
    const { ctx, argv } = this.#launch(input);
    const forbidden = forbiddenEnvPresent(ctx.env);
    if (forbidden) throw new Error(`${forbidden} is set in the provider environment; refusing to run on API billing`);
    const held = holdChild(ctx.host.spawn({ argv, cwd: ctx.cwd, env: ctx.env, holdStdin: true }), claudeIsWorking);
    return {
      lost: held.lost,
      dispose: () => held.dispose(),
      start: (turn) => {
        const child = held.take();
        return child && this.#start(turn, child);
      },
    };
  }

  launchKey(input: ProviderRunInput): string {
    const { ctx, argv } = this.#launch(input);
    const env = Object.entries(ctx.env).sort(([a], [b]) => (a < b ? -1 : 1));
    // The files written for a run are named by its turn.
    return JSON.stringify([argv, ctx.cwd, env]).replaceAll(input.turnId, "<turn>");
  }

  #launch(input: ProviderRunInput): { ctx: RunContext; argv: string[] } {
    // Assume the modern flags when nothing has probed yet: they exist on the
    // pinned version, and the settings page probes long before a turn runs.
    const caps = this.#caps ?? { permissionPrompts: true, settingSources: true, mcpConfig: true };
    return {
      ctx: {
        ...input.ctx,
        env: {
          ...input.ctx.env,
          ...claudeContextEnv(),
          ...(input.mcpConfigPath ? { MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) } : {}),
        },
      },
      argv: claudeArgv({
        ...(input.doneHook ? { doneHook: input.doneHook } : {}),
        ...(input.captureHook ? { captureHook: input.captureHook } : {}),
        bin: this.bin,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.resumeToken ? { resumeToken: input.resumeToken } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.instructions ? { appendSystemPrompt: input.instructions } : {}),
        ...(input.mcpConfigPath ? { mcpConfigPath: input.mcpConfigPath } : {}),
        ...(input.readOnly ? { readOnly: true } : {}),
        ...(input.noShell ? { noShell: true } : {}),
        ...(input.noWeb ? { noWeb: true } : {}),
        ...(input.readDirs?.length ? { readDirs: input.readDirs } : {}),
        ...(input.noBuiltinTools ? { noBuiltinTools: true } : {}),
        ...(input.allowedTools?.length ? { allowedTools: input.allowedTools } : {}),
        caps,
      }),
    };
  }

  #start(input: ProviderRunInput, child?: ChildHandle): AgentRun {
    // A follow-up to one of its own subagents reaches it through the
    // resumed parent session; there is no other way to it.
    if (input.subagentId && (!input.subagentHandle || !input.resumeToken)) {
      throw new Error("This Claude Code subagent cannot be continued from this session.");
    }
    const followup = input.subagentId && input.subagentHandle ? { subagentId: input.subagentId, handle: input.subagentHandle } : undefined;
    const prompt = followup ? claudeSubagentPrompt(input.prompt, followup.handle) : input.prompt;
    const normaliser = new ClaudeNormaliser({
      projectId: input.projectId,
      threadId: input.threadId,
      turnId: input.turnId,
      workspace: input.ctx.cwd,
      ...(input.model ? { model: input.model } : {}),
      ...(followup ? { followup } : {}),
      ...(input.cacheTtlMs ? { cacheTtlMs: input.cacheTtlMs } : {}),
      // `claudeArgv` always passes `--replay-user-messages`.
      awaitPrompt: true,
    });
    const { ctx, argv } = this.#launch(input);
    return runCli({
      provider: "claude",
      ctx,
      spec: { argv, stdin: `${JSON.stringify(userLine(prompt, input.images))}\n`, holdStdin: true },
      normaliser,
      ...(child ? { child } : {}),
    });
  }
}

/**
 * Whether the CLI has begun a turn of its own, before any prompt: a resumed
 * session answers the notice that a background task of its last process was
 * stopped. `init` opens every turn, about a second before the model's first
 * output, so it is the line to act on.
 */
function claudeIsWorking(line: string): boolean {
  try {
    const { type, subtype } = JSON.parse(line) as { type?: unknown; subtype?: unknown };
    return type === "stream_event" || type === "assistant" || type === "result" || (type === "system" && subtype === "init");
  } catch {
    return false;
  }
}

/** The model a one-shot answer runs on unless asked for another: the cheapest. */
export const CLAUDE_ASK_MODEL = "claude-haiku-5-5";
const CLAUDE_ASK_TIMEOUT_MS = 5 * 60_000;

/**
 * One answer from Claude Code with nothing left behind (plan2 §3.5): `-p`
 * as text, no built-in tools, no MCP servers, the user's settings only, and
 * no session saved. The prompt goes on stdin.
 */
export function claudeAskArgv(bin: string, model?: string, web = false): string[] {
  return [
    bin,
    "-p",
    "--output-format",
    "text",
    // No tools at all, or only the web ones -- pre-approved, since nobody
    // is there to answer a permission prompt.
    "--tools",
    web ? "WebSearch,WebFetch" : "",
    ...(web ? ["--allowedTools", "WebSearch,WebFetch"] : []),
    "--strict-mcp-config",
    "--setting-sources",
    "user",
    "--no-session-persistence",
    "--model",
    model ?? CLAUDE_ASK_MODEL,
  ];
}

export async function askClaude(input: ProviderAskInput, bin: string): Promise<string> {
  const forbidden = forbiddenEnvPresent(input.ctx.env);
  if (forbidden) throw new Error(`${forbidden} is set in the provider environment; refusing to bill an API key`);
  const result = await input.ctx.host.run(
    { argv: claudeAskArgv(bin, input.model, input.web === true), cwd: input.ctx.cwd, env: input.ctx.env, stdin: input.prompt },
    { timeoutMs: input.timeoutMs ?? CLAUDE_ASK_TIMEOUT_MS, ...(input.signal ? { signal: input.signal } : {}) },
  );
  if (input.signal?.aborted) throw new Error("Stopped.");
  const answer = result.stdout.trim();
  if (result.code !== 0 || !answer) {
    const why = result.stderr.trim().split("\n").at(-1) || answer || `claude exited ${result.code ?? result.signal}`;
    throw new Error(explainClaudeError(why));
  }
  return answer;
}

/** One block of a stream-json user message. */
type ClaudeUserContent =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

/**
 * The prompt as `--input-format stream-json` wants it. Pictures the person
 * attached ride along as image blocks, after the text that refers to them,
 * so Claude sees the screenshot rather than reading that there was one.
 */
/** The text of a replayed user line, as `userLine` wrote it. */
function replayText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = content.find((block): block is { type: "text"; text: string } =>
    typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string");
  return text?.text ?? null;
}

export function userLine(
  prompt: string,
  images: readonly ProviderImage[] = [],
): { type: "user"; message: { role: "user"; content: string | ClaudeUserContent[] } } {
  if (images.length === 0) return { type: "user", message: { role: "user", content: prompt } };
  return {
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "text", text: prompt },
        ...images.map((image) => ({
          type: "image" as const,
          source: { type: "base64" as const, media_type: image.mediaType, data: image.data },
        })),
      ],
    },
  };
}

/** `output_tokens` from a usage block, 0 when it has none. */
function outputTokensOf(usage: Record<string, unknown> | undefined): number {
  const value = usage?.output_tokens;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}
