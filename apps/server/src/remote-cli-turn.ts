import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { namedToolset, runTool, type ApprovalDecision, type ApprovalRequest, type Complete, type Executor } from "@ucch/agent";
import type { DomainEvent, TokenUsage } from "@ucch/protocol";
import { cliContextWindow, isRemoteSshTool, REMOTE_CHAT_PROJECT_ID, REMOTE_SSH_TOOLS, type RemoteSshTool } from "@ucch/protocol/plain";
import { ompBridgeToolName, type HostToolSpec } from "@ucch/providers";
import { messageText } from "./omp-memory.js";
import { REMOTE_TOOLSET, type RemoteCliProvider } from "./remote-chat.js";

/**
 * The pure parts of a CLI harness's turn in the Terminal section's agent
 * (`AgentTurnReactor.runRemoteCliTurn`): the harness runs on UCCH's server,
 * in an empty scratch folder, and reaches the SSH host only through the
 * `ssh_*` tools -- the bridge's for Claude Code, Codex and Antigravity, host
 * tools for OMP -- which the server runs with the native remote toolset on
 * the conversation's connection, after the person approves each.
 */

/** Told to every harness on top of the conversation's own prompt. */
export const REMOTE_CLI_RULES =
  "You are running on UCCH's own machine, not on the SSH server this conversation is about. " +
  "Your built-in tools (shell, file reading and editing, search) are not on that server: do not use them, " +
  "and never run local commands. Act on the server only through the ssh_bash, ssh_read_file, ssh_write_file, " +
  "ssh_edit_file and ssh_delete_file tools, which run there. Paths in them are the server's; a relative path " +
  "starts at the login's home. The person approves each call that changes something; if they refuse one, do not retry it.";

/** What a harness is told when it tries one of its own tools. */
export const REMOTE_CLI_DENIAL =
  "Your own tools are not on the SSH server and are switched off here. Use the ssh_* tools instead.";

/** The conversation's prompt with the rules above. */
export function remoteCliInstructions(systemPrompt: string): string {
  const prompt = systemPrompt.trim();
  return prompt ? `${prompt}\n\n${REMOTE_CLI_RULES}` : REMOTE_CLI_RULES;
}

/** The native tool an ssh tool is: `ssh_bash` is `bash`, and so on. */
export function nativeToolOf(name: RemoteSshTool): (typeof REMOTE_TOOLSET)[number] {
  return name.slice("ssh_".length) as (typeof REMOTE_TOOLSET)[number];
}

/** The ssh tools as OMP's host tools: the native tools' own schemas and descriptions, under `ssh_` names. */
export function remoteSshHostTools(): HostToolSpec[] {
  const { tools, schemas } = namedToolset(REMOTE_TOOLSET);
  return REMOTE_SSH_TOOLS.map((name) => {
    const native = nativeToolOf(name);
    const at = tools.findIndex((tool) => tool.name === native);
    if (at < 0) throw new Error(`the native toolset has no ${native}`);
    return {
      name,
      label: name,
      description: `On the SSH server: ${tools[at]!.description}`,
      parameters: schemas[at]!.function.parameters as Record<string, unknown>,
    };
  });
}

/** Claude Code's names for the bridge's ssh tools, pre-approved: the server asks the person itself. */
export function claudeSshToolNames(): string[] {
  return REMOTE_SSH_TOOLS.map(ompBridgeToolName);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where a conversation's harness runs: `<creds>/<subject>/remote-chats/<chatId>`,
 * an empty folder of its own beside the subject's logins and outside every
 * workspace, so its own tools find nothing there.
 */
export function remoteScratchDir(credsRoot: string, userId: string, chatId: string): string {
  if (!UUID.test(chatId)) throw new Error(`not a conversation id: ${chatId}`);
  if (!/^[A-Za-z0-9_-]+$/.test(userId)) throw new Error(`not a subject: ${userId}`);
  return join(credsRoot, userId, "remote-chats", chatId);
}

/** The file a picture is written to in the scratch folder, for a CLI that takes paths (Codex). */
export function remoteImageName(turnId: string, index: number, mediaType: string): string {
  const ext = mediaType === "image/jpeg" ? "jpg" : mediaType === "image/webp" ? "webp" : mediaType === "image/gif" ? "gif" : "png";
  return `${turnId}-${index}.${ext}`;
}

/**
 * How a CLI's own permission prompt is answered: an ssh tool runs (the
 * server asks the person when it gets the call), anything else -- the
 * harness's own shell or editor, which would act on UCCH's machine -- is
 * refused. Claude Code names a bridge tool `mcp__omp__ssh_bash`;
 * Antigravity names a call by its title, so its own tools (`execute`,
 * `edit`, `delete`, `move`) are refused whatever the title says.
 */
export function remoteCliPermission(provider: RemoteCliProvider, toolName: string, input: unknown): "allow" | "deny" {
  const name = toolName.trim();
  const ssh = REMOTE_SSH_TOOLS.some((tool) => name === tool || name === ompBridgeToolName(tool) || new RegExp(`^(?:omp[/:._]{1,2})?${tool}(?:\\b|$)`).test(name));
  if (!ssh) return "deny";
  if (provider === "antigravity") {
    const kind = input && typeof input === "object" ? (input as { kind?: unknown }).kind : undefined;
    if (typeof kind === "string" && ["execute", "edit", "delete", "move"].includes(kind)) return "deny";
  }
  return "allow";
}

/** What a turn's events add up to, for the reactor's result. */
export interface RemoteCliTally {
  text: string;
  usage: TokenUsage;
  costUsd: number;
  sessionId: string | null;
  reading: { tokens: number; limit: number | null } | null;
  model: string | null;
}

export function remoteCliTally(): RemoteCliTally {
  return {
    text: "",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    costUsd: 0,
    sessionId: null,
    reading: null,
    model: null,
  };
}

/** Folds one of the harness's events into the tally. */
export function foldRemoteCliEvent(tally: RemoteCliTally, event: DomainEvent): void {
  switch (event.type) {
    case "agent.message": {
      const text = messageText(event.content);
      if (text) tally.text = text;
      break;
    }
    case "agent.turn_completed":
      tally.usage = event.usage;
      tally.costUsd = event.costUsd;
      break;
    case "agent.session_started":
      tally.sessionId = event.sessionId;
      break;
    case "context.usage":
      if (event.usedTokens != null) tally.reading = { tokens: event.usedTokens, limit: event.windowTokens };
      if (event.model) tally.model = event.model;
      break;
    default:
      break;
  }
}

/** The runner's result: the session to resume next (the one it resumed when none was named), the window filled in when the harness did not say. */
export function remoteCliResult(
  tally: RemoteCliTally,
  turn: { provider: RemoteCliProvider; model: string | undefined; resumeToken: string | null },
): { text: string; model: string; usage: TokenUsage; costUsd: number; providerSessionId: string | null; contextReading?: { tokens: number; limit: number | null } } {
  const model = turn.model ?? tally.model ?? "";
  const reading = tally.reading
    ? { tokens: tally.reading.tokens, limit: tally.reading.limit ?? cliContextWindow(turn.provider, model || null) }
    : null;
  return {
    text: tally.text,
    model,
    usage: tally.usage,
    costUsd: tally.costUsd,
    providerSessionId: tally.sessionId ?? turn.resumeToken,
    ...(reading ? { contextReading: reading } : {}),
  };
}

/** The tools run here never call a model; this says so if one ever tries. */
const noModel: Complete = () => Promise.reject(new Error("no model is available to the ssh tools"));

/**
 * One `ssh_*` call, run as a native remote turn runs the same tool: the
 * native tool by `runTool`, its arguments repaired and checked, approved
 * through the conversation's permission card (reads run unasked, as they
 * do natively), on the live turn's executor. A refusal is "the person
 * refused"; a tool's own failure is its message.
 */
export async function runRemoteSshTool(input: {
  chatId: string;
  turnId?: string | undefined;
  name: string;
  args: Record<string, unknown>;
  executor: () => Promise<Executor | null>;
  approve: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  signal: AbortSignal;
}): Promise<{ text: string } | { error: string }> {
  if (!isRemoteSshTool(input.name)) return { error: `there is no ssh tool called ${JSON.stringify(input.name)}` };
  const executor = await input.executor();
  if (!executor) return { error: "this conversation has no connection to the server: no turn is running, or it could not connect" };
  let refusal: string | null = null;
  const outcome = await runTool(
    { id: `ssh_${randomUUID()}`, type: "function", function: { name: nativeToolOf(input.name), arguments: JSON.stringify(input.args) } },
    {
      projectId: REMOTE_CHAT_PROJECT_ID,
      threadId: input.chatId,
      turnId: input.turnId ?? input.chatId,
      apiKey: "",
      model: "",
      preset: "minimal",
      registry: { widgets: false },
      toolset: REMOTE_TOOLSET,
      executor,
      complete: noModel,
      signal: input.signal,
      approve: async (request) => {
        // Shown under the name the harness called, not the native tool's.
        const decision = await input.approve({ ...request, toolName: input.name });
        if (decision.behavior === "deny") refusal = decision.message?.trim() || "the person refused";
        return decision;
      },
      append: async () => {},
    },
  );
  if (refusal) return { error: refusal };
  return outcome.isError ? { error: outcome.content } : { text: outcome.content };
}
