import { asc, eq, inArray } from "drizzle-orm";
import { threads, turns, type Database } from "@ucch/db";
import type { ContextReading, DomainEvent, SessionPrefix, StoredEvent, TokenUsage } from "@ucch/protocol";

/**
 * `/export-chat`: a session as one Markdown file, for debugging the harness --
 * every durable event of its log in order (messages, thinking, tool calls and
 * their results, context handed to the model, steering, permissions,
 * subagents), each turn's usage and context reading, and then every session
 * started under it (a `ucch_agent` subagent, a reviewer, a council member),
 * the same way. Nothing is shortened: it is meant to be read by a person or
 * a model looking for what went wrong, and a cut is where the bug hides.
 *
 * Token deltas, progress notes and other transient events are not in the log
 * and so not here; the complete blocks they make up are (`agent.message`).
 */

/** One session's rows, as the export reads them. */
export interface ExportThread {
  id: string;
  hash: string | null;
  title: string;
  status: string;
  provider: string | null;
  providerSessionId: string | null;
  branch: string | null;
  baseBranch: string | null;
  parentThreadId: string | null;
  readOnly: boolean;
  createdAt: Date;
  contextReading: ContextReading | null;
  sessionPrefix: SessionPrefix | null;
}

export interface ExportTurn {
  id: string;
  seq: number;
  model: string | null;
  usage: TokenUsage | null;
  costUsd: number;
  stopReason: string | null;
  error: string | null;
  toolCalls: number;
  toolErrors: number;
  /** Tool output in bytes (plan12 Phase 0): given to the model, produced, and stored instead of shown. */
  toolResultBytes: number;
  toolRawBytes: number;
  capturedOutputs: number;
  capturedBytes: number;
  contextReading: ContextReading | null;
  createdAt: Date;
  endedAt: Date | null;
}

export interface ExportSession {
  thread: ExportThread;
  turns: ExportTurn[];
  events: StoredEvent[];
}

export interface ExportInput {
  project: { name: string; hash: string };
  /** The exported session first, then the sessions under it, parents before children. */
  sessions: ExportSession[];
  exportedAt: Date;
  /** Sessions under it that were not read, past the cap. */
  omittedSessions?: number;
}

/** How many sessions one export reads at most: a runaway tree of subagents is still one file. */
export const EXPORT_MAX_SESSIONS = 200;

/** `{session name}-{session id}-{date}.md`, safe as a file name. */
export function exportFileName(thread: Pick<ExportThread, "title" | "hash" | "id">, at: Date): string {
  const name =
    thread.title
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/, "") || "session";
  return `${name}-${thread.hash ?? thread.id}-${at.toISOString().slice(0, 10)}.md`;
}

/** A fenced block that no backtick run inside `text` can close early. */
export function fence(text: string, lang = ""): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${lang}\n${text}${text.endsWith("\n") ? "" : "\n"}${ticks}`;
}

function json(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "undefined";
  } catch {
    return String(value);
  }
}

const n = (value: number | null | undefined) => (value === null || value === undefined ? "–" : value.toLocaleString("en-US"));
const usd = (value: number | null | undefined) => (value === null || value === undefined ? "–" : `$${value.toFixed(4)}`);
/** Tool output given to the model, and what the tools produced when that was more. */
const toolBytes = (turn: ExportTurn) =>
  turn.toolRawBytes > turn.toolResultBytes ? `${n(turn.toolResultBytes)} of ${n(turn.toolRawBytes)}` : n(turn.toolResultBytes);
const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function contextLine(reading: ContextReading | null): string {
  if (!reading) return "–";
  if (reading.usedTokens === null) return `unavailable (${reading.status})`;
  const window = reading.windowTokens ? ` / ${n(reading.windowTokens)} (${Math.round((reading.usedTokens / reading.windowTokens) * 100)}%)` : "";
  return `${n(reading.usedTokens)}${window}`;
}

function readingList(reading: ContextReading): string[] {
  return [
    `- Used: ${contextLine(reading)}${reading.status !== "complete" ? ` — status \`${reading.status}\`` : ""}`,
    `- Compacts at: ${n(reading.compactThreshold)}`,
    `- Cached tokens (last call): ${n(reading.cachedTokens)}`,
    `- Cache hit ratio (first call of the turn): ${reading.cacheHitRatio === null || reading.cacheHitRatio === undefined ? "–" : `${Math.round(reading.cacheHitRatio * 100)}%`}`,
    `- Cache expires: ${reading.cacheExpiresAt ?? "–"}${reading.cacheTtlMs ? ` (TTL ${Math.round(reading.cacheTtlMs / 1000)} s)` : ""}`,
    `- Taken by: ${reading.harness ?? "–"} · ${reading.model ?? "–"} at ${reading.at}${reading.turnId ? ` (turn \`${reading.turnId}\`)` : ""}`,
  ];
}

/** What a session is to its parent: the event that started it there, as a label. */
function childLabels(sessions: readonly ExportSession[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const { events } of sessions) {
    for (const { event } of events) {
      if (event.type === "agent.subagent_started" && event.childThreadId) {
        labels.set(
          event.childThreadId,
          `Subagent \`${event.subagentId}\` (${event.agent})${event.description ? ` — ${event.description}` : ""}`,
        );
      } else if (event.type === "agent.peer_review_started") {
        for (const member of event.reviewers) labels.set(member.childThreadId, `Reviewer \`${member.subagentId}\` (${member.model ?? member.provider})`);
      } else if (event.type === "agent.council_started") {
        for (const member of event.members) labels.set(member.childThreadId, `Council seat ${member.seat} (${member.model ?? member.provider})`);
      }
    }
  }
  return labels;
}

export function renderSessionExport(input: ExportInput): string {
  const [root, ...children] = input.sessions;
  if (!root) throw new Error("nothing to export");
  const labels = childLabels(input.sessions);
  const out: string[] = [];
  const t = root.thread;

  out.push(`# Session export: ${t.title}`, "");
  out.push(
    "UCCH chat export for debugging the harness: every durable event of the session's log, in order, then every session started under it. Token deltas and other transient events are not stored and so are not here; the complete blocks they make up are.",
    "",
  );
  out.push(`- Project: ${input.project.name} (\`${input.project.hash}\`)`);
  out.push(`- Exported: ${input.exportedAt.toISOString()}`);
  out.push(`- Sessions in this file: ${input.sessions.length}${input.omittedSessions ? ` (${input.omittedSessions} more under it left out)` : ""}`);
  out.push("");

  if (children.length > 0) {
    out.push("## Contents", "");
    out.push(`1. Main session — ${t.title}`);
    for (const child of children) out.push(`1. ${labels.get(child.thread.id) ?? "Child session"} — ${child.thread.title} (\`${child.thread.hash ?? child.thread.id}\`)`);
    out.push("");
  }

  out.push(...renderSession(root, "Main session", input.sessions));
  for (const child of children) {
    out.push("", "---", "");
    out.push(...renderSession(child, labels.get(child.thread.id) ?? "Child session", input.sessions));
  }
  return `${out.join("\n").trimEnd()}\n`;
}

function renderSession(session: ExportSession, label: string, all: readonly ExportSession[]): string[] {
  const { thread, turns, events } = session;
  const out: string[] = [];
  out.push(`# ${label}: ${thread.title}`, "");
  out.push(`- Session id: \`${thread.id}\``);
  if (thread.hash) out.push(`- Hash: \`${thread.hash}\``);
  if (thread.parentThreadId) {
    const parent = all.find((s) => s.thread.id === thread.parentThreadId);
    out.push(`- Parent session: \`${thread.parentThreadId}\`${parent ? ` (${parent.thread.title})` : ""}`);
  }
  out.push(`- Status: ${thread.status}${thread.readOnly ? " · read-only" : ""}`);
  out.push(`- Harness: ${thread.provider ?? "–"}${thread.providerSessionId ? ` · CLI session \`${thread.providerSessionId}\`` : ""}`);
  if (thread.branch) out.push(`- Branch: \`${thread.branch}\`${thread.baseBranch ? ` from \`${thread.baseBranch}\`` : ""}`);
  out.push(`- Created: ${thread.createdAt.toISOString()}`);
  out.push(`- Events: ${events.length} · Turns: ${turns.length}`);
  out.push("");

  // -- Context window ----------------------------------------------------------
  out.push("## Context window", "");
  if (thread.contextReading) {
    out.push("Latest reading (`threads.context_reading`):", "", ...readingList(thread.contextReading), "");
  } else {
    out.push("No current reading: none taken yet, or the session was cleared or switched since.", "");
  }
  const prefix = thread.sessionPrefix;
  if (prefix) {
    out.push("### Session prefix", "");
    out.push(`What the CLI session was started with and keeps for its life (\`threads.session_prefix\`).`, "");
    out.push(`- Provider: ${prefix.provider} · session \`${prefix.sessionId ?? "–"}\` · model ${prefix.model ?? "–"} · effort ${prefix.effort ?? "–"}`);
    out.push(`- sha256: \`${prefix.sha256}\``);
    out.push(`- Tools: ${Object.entries(prefix.tools).filter(([, on]) => on).map(([name]) => name).join(", ") || "none"}`);
    out.push("", "System prompt appended:", "", fence(prefix.text), "");
    if (prefix.knowledge) out.push("Project knowledge last seen:", "", fence(prefix.knowledge), "");
    if (prefix.workspaceKnowledge) out.push("Workspace knowledge catalog last seen:", "", fence(prefix.workspaceKnowledge), "");
  }

  // -- Turns ---------------------------------------------------------------------
  if (turns.length > 0) {
    out.push("## Turns", "");
    out.push("| # | Started | Model | Input | Output | Cache read | Cache write | Cost | Context after | Tools (errors) | Tool output bytes | Ended | Stop |");
    out.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    let total = 0;
    for (const turn of turns) {
      total += turn.costUsd;
      const u = turn.usage;
      out.push(
        `| ${turn.seq} | ${turn.createdAt.toISOString()} | ${cell(turn.model ?? "–")} | ${n(u?.inputTokens)} | ${n(u?.outputTokens)} | ${n(u?.cacheReadInputTokens)} | ${n(u?.cacheCreationInputTokens)} | ${usd(turn.costUsd)} | ${contextLine(turn.contextReading)} | ${turn.toolCalls} (${turn.toolErrors}) | ${toolBytes(turn)} | ${turn.endedAt?.toISOString() ?? "–"} | ${cell(turn.error ? `failed: ${turn.error}` : (turn.stopReason ?? "–"))} |`,
      );
    }
    out.push("", `Total cost: ${usd(total)}`, "");
  }

  // -- Timeline ------------------------------------------------------------------
  out.push("## Timeline", "");
  if (events.length === 0) out.push("_No events._", "");
  const turnById = new Map(turns.map((turn) => [turn.id, turn]));
  const toolNames = new Map<string, string>();
  for (const stored of events) out.push(...renderEvent(stored, turnById, toolNames), "");
  return out;
}

function stamp(stored: StoredEvent): string {
  return `${stored.createdAt} · seq ${stored.seq}`;
}

/** The event without what every one carries, for the generic rendering. */
function payload(event: DomainEvent): Record<string, unknown> {
  const { type: _type, threadId: _threadId, ...rest } = event as DomainEvent & { threadId?: string };
  return rest;
}

function renderEvent(stored: StoredEvent, turnById: Map<string, ExportTurn>, toolNames: Map<string, string>): string[] {
  const { event } = stored;
  const at = stamp(stored);
  switch (event.type) {
    case "user.message": {
      const notes = [
        event.mode && `mode \`${event.mode}\``,
        event.plan && `plan \`${event.plan}\``,
        event.subagentId && `to subagent \`${event.subagentId}\``,
        event.peerReviewId && `fix from review \`${event.peerReviewId}\``,
        event.directives && `directives ${JSON.stringify(event.directives)}`,
      ].filter(Boolean);
      const lines = [`### User message — ${at}`, ""];
      if (notes.length) lines.push(`- ${notes.join(" · ")}`);
      for (const image of event.images ?? []) lines.push(`- Attachment: ${image.name} (${image.type}, upload \`${image.uploadId}\`)`);
      if (notes.length || event.images?.length) lines.push("");
      lines.push(fence(event.text));
      return lines;
    }
    case "user.steered":
      return [`### User steered — ${at}`, "", `- Message \`${event.messageId}\``, "", fence(event.text)];
    case "steer.delivered":
      return [`- **Steer delivered** \`${event.mode}\` — ${event.messageIds.map((id) => `\`${id}\``).join(", ")} — ${at}`];
    case "turn.started": {
      const turn = turnById.get(event.turnId);
      return [
        `### Turn ${turn?.seq ?? "?"} started — ${at}`,
        "",
        `- Turn \`${event.turnId}\` · ${event.provider ?? "native"} · ${event.model ?? "unknown model"}`,
      ];
    }
    case "agent.session_started":
      return [`- **CLI session** ${event.provider} \`${event.sessionId}\` — ${at}`];
    case "context.injected": {
      const lines = [`#### Context injected: \`${event.source}\`${event.tokens !== undefined ? ` (${n(event.tokens)} tokens)` : ""} — ${at}`, ""];
      if (event.compaction) lines.push(`- Compaction: ${event.compaction.method ?? "–"} · ${n(event.compaction.tokensBefore)} → ${n(event.compaction.tokensAfter)} tokens`, "");
      lines.push(fence(event.content));
      return lines;
    }
    case "agent.message": {
      const lines: string[] = [];
      const calls: string[] = [];
      for (const raw of event.content) {
        const block = raw as { type?: string; text?: string; thinking?: string; name?: string; id?: string };
        if (block?.type === "text" && typeof block.text === "string") {
          if (block.text.trim()) lines.push(`#### Assistant${event.partial ? " (partial: cut off by a crash)" : ""} — ${at}`, "", fence(block.text), "");
        } else if (block?.type === "thinking" && typeof block.thinking === "string") {
          lines.push(`#### Thinking — ${at}`, "", fence(block.thinking), "");
        } else if (block?.type === "redacted_thinking") {
          lines.push(`#### Thinking (redacted) — ${at}`, "");
        } else if (block?.type === "tool_use") {
          // Drawn from `agent.tool_use`, which carries the same call.
          calls.push(`\`${block.name ?? "?"}\` \`${block.id ?? "?"}\``);
        } else {
          lines.push(`#### Assistant block \`${block?.type ?? "unknown"}\` — ${at}`, "", fence(json(raw), "json"), "");
        }
      }
      if (calls.length) lines.push(`- Response requested tools: ${calls.join(", ")}`);
      if (lines.length === 0) lines.push(`- **Assistant message** with no content — ${at}`);
      while (lines.at(-1) === "") lines.pop();
      return lines;
    }
    case "agent.tool_use": {
      toolNames.set(event.toolUseId, event.name);
      return [
        `#### Tool call: \`${event.name}\` — ${at}`,
        "",
        `- Call \`${event.toolUseId}\`${event.subagentId ? ` · by subagent \`${event.subagentId}\`` : ""}`,
        "",
        fence(json(event.input), "json"),
      ];
    }
    case "agent.tool_result": {
      const name = toolNames.get(event.toolUseId) ?? "?";
      return [
        `#### Tool result: \`${name}\` ${event.isError ? "**error**" : "ok"} in ${n(event.durationMs)} ms — ${at}`,
        "",
        `- Call \`${event.toolUseId}\` · ${n(event.content.length)} chars`,
        "",
        fence(event.content),
      ];
    }
    case "agent.permission_requested":
      return [
        `#### Permission asked: \`${event.toolName}\` — ${at}`,
        "",
        `- Request \`${event.requestId}\`${event.toolUseId ? ` · call \`${event.toolUseId}\`` : ""}${event.description ? ` · ${event.description}` : ""}`,
        "",
        fence(json(event.input), "json"),
      ];
    case "agent.permission_resolved":
      return [`- **Permission ${event.behavior}** — request \`${event.requestId}\` — ${at}`];
    case "agent.turn_completed": {
      const turn = turnById.get(event.turnId);
      const lines = [
        `#### Turn ${turn?.seq ?? "?"} completed — ${at}`,
        "",
        `- Stop reason: \`${event.stopReason ?? "none"}\``,
        `- Tokens: input ${n(event.usage.inputTokens)} · output ${n(event.usage.outputTokens)} · cache read ${n(event.usage.cacheReadInputTokens)} · cache write ${n(event.usage.cacheCreationInputTokens)}`,
        `- Cost: ${usd(event.costUsd)}`,
      ];
      if (turn) {
        lines.push(`- Tool calls: ${turn.toolCalls} (${turn.toolErrors} errors)`);
        lines.push(
          `- Tool output: ${n(turn.toolResultBytes)} bytes given to the model · ${n(turn.toolRawBytes)} produced · ${n(Math.max(0, turn.toolRawBytes - turn.toolResultBytes))} kept out · ${n(turn.capturedOutputs)} stored (${n(turn.capturedBytes)} bytes)`,
        );
      }
      if (turn?.contextReading) lines.push("- Context after the turn:", ...readingList(turn.contextReading).map((line) => `  ${line}`));
      return lines;
    }
    case "agent.turn_failed":
      return [
        `#### Turn ${turnById.get(event.turnId)?.seq ?? "?"} failed${event.limit ? " (usage limit)" : ""} — ${at}`,
        "",
        ...(event.usage
          ? [
              `- Tokens: input ${n(event.usage.inputTokens)} · output ${n(event.usage.outputTokens)} · cache read ${n(event.usage.cacheReadInputTokens)} · cache write ${n(event.usage.cacheCreationInputTokens)}`,
              `- Cost: ${usd(event.costUsd ?? 0)}`,
              "",
            ]
          : []),
        fence(event.error),
      ];
    case "agent.subagent_started":
      return [
        `#### Subagent started: \`${event.subagentId}\` (${event.agent}) — ${at}`,
        "",
        `- Model: ${event.model ?? "–"}${event.provider ? ` · harness ${event.provider}` : " · built into the CLI"}${event.routing ? ` · ${event.routing}` : ""}${event.background ? " · background" : ""}`,
        `- Spawned by call: ${event.parentToolUseId ? `\`${event.parentToolUseId}\`` : "–"}`,
        ...(event.childThreadId ? [`- Its session: \`${event.childThreadId}\` (exported below)`] : []),
        ...(event.description ? ["", fence(event.description)] : []),
      ];
    case "agent.subagent_output":
      return [`#### Subagent \`${event.subagentId}\` ${event.kind} — ${at}`, "", fence(event.text)];
    case "agent.subagent_finished":
      return [
        `#### Subagent finished: \`${event.subagentId}\` ${event.status} — ${at}`,
        "",
        `- Model: ${event.model ?? "–"} · tool calls ${n(event.toolCalls)} · ${n(event.durationMs)} ms · ${usd(event.costUsd)}`,
        ...(event.usage
          ? [`- Tokens: input ${n(event.usage.inputTokens)} · output ${n(event.usage.outputTokens)} · cache read ${n(event.usage.cacheReadInputTokens)} · cache write ${n(event.usage.cacheCreationInputTokens)}`]
          : []),
        ...(event.result ? ["", fence(event.result)] : []),
      ];
    case "agent.session_message":
      return [`#### Message from session \`${event.fromThreadId}\` — ${at}`, "", fence(event.text)];
    case "agent.session_message_sent":
      return [`#### Message sent to session \`${event.toThreadId}\` — ${at}`, "", fence(event.text)];
    default:
      return [`- \`${event.type}\` — ${at}`, "", fence(json(payload(event)), "json")];
  }
}

/**
 * The session and every session under it, parents before children, read
 * from the database and the log. Null when the session is not there.
 */
export async function loadSessionExport(
  db: Database,
  readThread: (threadId: string) => Promise<StoredEvent[]>,
  threadId: string,
  { maxSessions = EXPORT_MAX_SESSIONS }: { maxSessions?: number } = {},
): Promise<{ sessions: ExportSession[]; omittedSessions: number } | null> {
  const columns = {
    id: threads.id,
    hash: threads.hash,
    title: threads.title,
    status: threads.status,
    provider: threads.provider,
    providerSessionId: threads.providerSessionId,
    branch: threads.branch,
    baseBranch: threads.baseBranch,
    parentThreadId: threads.parentThreadId,
    readOnly: threads.readOnly,
    createdAt: threads.createdAt,
    contextReading: threads.contextReading,
    sessionPrefix: threads.sessionPrefix,
  };
  const [root] = await db.select(columns).from(threads).where(eq(threads.id, threadId)).limit(1);
  if (!root) return null;

  const found: ExportThread[] = [root];
  const seen = new Set([root.id]);
  let level = [root.id];
  let omitted = 0;
  while (level.length > 0) {
    const next = await db.select(columns).from(threads).where(inArray(threads.parentThreadId, level)).orderBy(asc(threads.createdAt));
    level = [];
    for (const child of next) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (found.length >= maxSessions) {
        omitted++;
        continue;
      }
      found.push(child);
      level.push(child.id);
    }
  }

  const sessions: ExportSession[] = [];
  for (const thread of found) {
    const [turnRows, events] = await Promise.all([
      db
        .select({
          id: turns.id,
          seq: turns.seq,
          model: turns.model,
          usage: turns.usage,
          costUsd: turns.costUsd,
          stopReason: turns.stopReason,
          error: turns.error,
          toolCalls: turns.toolCalls,
          toolErrors: turns.toolErrors,
          toolResultBytes: turns.toolResultBytes,
          toolRawBytes: turns.toolRawBytes,
          capturedOutputs: turns.capturedOutputs,
          capturedBytes: turns.capturedBytes,
          contextReading: turns.contextReading,
          createdAt: turns.createdAt,
          endedAt: turns.endedAt,
        })
        .from(turns)
        .where(eq(turns.threadId, thread.id))
        .orderBy(asc(turns.seq)),
      readThread(thread.id),
    ]);
    sessions.push({ thread, turns: turnRows, events });
  }
  return { sessions, omittedSessions: omitted };
}
