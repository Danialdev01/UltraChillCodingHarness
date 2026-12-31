import type { ScheduledResume } from "@ucch/protocol";
import type { DomainEvent, FileDiff, MessageMode, PlanStage } from "@ucch/protocol";
import { estimateTokens, isUcchAgentTool, PLAN_CLOSE, PLAN_OPEN, planQuestionsIn, proposedPlanIn, QUESTIONS_OPEN, renderPlanQuestions, stripPlanTags, type PlanQuestion } from "@ucch/protocol/plain";
import { foldDeliberation, isDeliberationEvent, type DeliberationState } from "./deliberations";
import { parseAttachments, type MessageAttachment } from "./attachments.js";
import { describeEvaluationEvent, describeRunEvent } from "./run-state";

/**
 * Folding the event log into what the chat draws.
 *
 * Kept out of the component because it is the only part of the view with
 * real rules in it -- iteration ordering, the delta/message overlap, results
 * finding their calls -- and those are worth testing without a renderer.
 *
 * The client holds no independent model of the world (§6.7), so everything
 * here is derived: reloading mid-turn rebuilds the same screen from the same
 * events, because there is nothing else keeping it.
 */

/** A run of assistant prose. One per model response within a turn. */
export interface TextPart {
  kind: "text";
  text: string;
  /** Still being filled by deltas: no `agent.message` has settled it yet. */
  streaming: boolean;
}

/** A run of thinking, where it happened among the prose and the calls. */
export interface ThinkingPart {
  kind: "thinking";
  text: string;
  /** As on `TextPart`. */
  streaming: boolean;
}

/** One tool call and, once it lands, its result. */
export interface ToolPart {
  kind: "tool";
  id: string;
  name: string;
  input: unknown;
  /** null until `agent.tool_result` arrives -- the call is still running. */
  result: string | null;
  isError: boolean;
  durationMs: number | null;
  /** When it was made, Unix ms; absent when that was not seen. */
  startedAt?: number;
  /** What it did to the files it changed (`agent.file_diff`). */
  diffs?: FileDiff[];
  /** Paused on a permission prompt: the CLI is waiting, not working. */
  awaitingApproval?: boolean;
  /**
   * The subagents this call spawned (solution §6.3), in the order they
   * started: one per task for OMP's `task`, one for Claude Code's `Agent`.
   * Absent on any other call, and on a subagent call whose provider says
   * nothing about it (the bridge's `mcp__omp__omp_task`).
   */
  subagents?: SubagentRun[];
  /** Made for subagents whose call was never seen: it has no result of its own. */
  orphan?: true;
  /**
   * Its turn ended and no result came: a restart, a crash or a cut-off
   * stream lost it. Not running any more, and not known to have succeeded,
   * so it is drawn as neither.
   */
  unfinished?: true;
  /**
   * How far a long call has got (`agent.tool_progress`), 0 to 1, and what
   * it is doing: an image or a document being made. Live only.
   */
  progress?: number;
  stage?: string;
}

/** One subagent, as its events tell it: started, its latest progress, how it ended. */
export interface SubagentRun {
  id: string;
  /** The agent it runs as: OMP's `scout`, Claude Code's `Explore`, ... */
  agent: string;
  description: string | null;
  model: string | null;
  status: "running" | "completed" | "failed" | "aborted";
  /** The latest progress line. Live only: progress is not logged, so a reload has none. */
  summary: string | null;
  toolCalls: number | null;
  durationMs: number | null;
  costUsd: number | null;
  /** What it answered, truncated by the server. */
  result: string | null;
  /**
   * A `ucch_agent` subagent: the harness it runs on, its own session's
   * address (the full transcript), and how its harness was chosen. Absent
   * for a CLI's built-in subagent.
   */
  provider?: string;
  childHash?: string;
  childThreadId?: string;
  background?: boolean;
  routing?: string;
  /** It runs on another machine: which, and how it is there (plan17 D6). */
  delegated?: { machine: string; state: string; message?: string };
  /** A Claude Code built-in subagent its parent can continue: chatting with it goes through the parent. */
  resumeHandle?: string;
  /** Restart continues in a row: a server restart cut it off and it went on by itself (plan15 L3a). */
  restartAttempts?: number;
  /**
   * What a CLI's built-in subagent did, in order (Claude Code's): its prose,
   * its thinking (as a `<think>` text part), and its tool calls with their
   * results. Empty where the provider reports none.
   */
  steps: MessagePart[];
  /** OMP's rolling window of what it did lately, newest last. Live only. */
  recentTools?: string[];
  recentOutput?: string[];
}

/** The calls that spawn subagents, and draw as a subagent card. */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  "task",
  "Task",
  "Agent",
  "mcp__omp__omp_task",
  // A subagent on any harness, as each harness names the tool.
  "ucch_agent",
  "mcp__omp__ucch_agent",
]);

export function isSubagentCall(name: string): boolean {
  return SUBAGENT_TOOLS.has(name) || isUcchAgentTool(name);
}

/** The agent a subagent call asks for, before any subagent has started. */
export function agentOf(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of ["agent", "subagent_type"]) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

/** What a subagent call asks for, in a line, before any subagent has started. */
export function descriptionOf(input: unknown): string | null {
  if (typeof input === "string") return input || null;
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of ["description", "task", "prompt"]) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  if (Array.isArray(record.tasks)) return `${record.tasks.length} ${record.tasks.length === 1 ? "task" : "tasks"}`;
  return null;
}

/**
 * The prompt a subagent call gave, in full: the brief the subagent worked
 * from, not the one-line description. With several tasks in one call, the
 * one whose description (or id) is `pick`'s; null when none can be told.
 */
export function promptOf(input: unknown, pick?: { id?: string | null; description?: string | null }): string | null {
  if (typeof input === "string") return input || null;
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  const fromRecord = (r: Record<string, unknown>): string | null => {
    // `message`: a resumed subagent, sent on by `SendMessage`.
    for (const key of ["prompt", "task", "assignment", "message", "description"]) {
      const value = r[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  };
  if (Array.isArray(record.tasks)) {
    const tasks = record.tasks.filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null);
    const match =
      tasks.length === 1
        ? tasks[0]
        : tasks.find(
            (t) =>
              (pick?.id && t.id === pick.id) ||
              (pick?.description && (t.description === pick.description || t.id === pick.description)),
          );
    const own = match ? fromRecord(match) : null;
    // A shared context rides along with every task of the call.
    const context = typeof record.context === "string" && record.context.trim() ? record.context.trim() : null;
    if (own) return context ? `${context}\n\n${own}` : own;
    return context;
  }
  return fromRecord(record);
}

/** The calls that run a shell command, for the session card's terminal list. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "Bash", "shell", "local_shell", "exec_command"]);

export function isShellCall(name: string): boolean {
  return SHELL_TOOLS.has(name);
}

/**
 * The context compacted: older turns folded into a summary the model now
 * reads in their place. A divider in the answer where it happened.
 */
export interface CompactionPart {
  kind: "compaction";
  summary: string;
  /** How, as the provider names it (OMP's `soft`, `handoff`, ...). */
  method: string | null;
  tokensBefore: number | null;
  tokensAfter: number | null;
}

/**
 * A message typed to steer the turn while it ran (`user.steered`), where it
 * was sent. `pending` until the server says where it went: `live` the agent
 * read it mid-turn; `queued` it went on as the next message (which shows it,
 * so this one is not drawn); `dropped` the turn was stopped first, and it
 * went back to the composer.
 */
export interface SteerPart {
  kind: "steer";
  messageId: string;
  text: string;
  status: "pending" | "live" | "queued" | "dropped";
}

/**
 * The turn supervisor stepped in (`agent.supervised`): it saw the agent
 * looping, gone quiet or running long, and followed it up or stopped it.
 */
export interface SupervisorPart {
  kind: "supervisor";
  problem: Extract<DomainEvent, { type: "agent.supervised" }>["problem"];
  action: Extract<DomainEvent, { type: "agent.supervised" }>["action"];
  detail: string;
}

export type MessagePart = TextPart | ThinkingPart | ToolPart | CompactionPart | SteerPart | SupervisorPart;

/** A CLI's question, open until a person or the end of the turn answers it. */
export interface PermissionPrompt {
  requestId: string;
  turnId: string;
  toolUseId: string | null;
  toolName: string;
  input: unknown;
  description: string | null;
}

type ProviderId = Extract<DomainEvent, { type: "thread.handoff_requested" }>["targetProvider"];

/** A question the server put to the person with fixed answers (`agent.choice_requested`). */
export type ChoicePrompt = Omit<Extract<DomainEvent, { type: "agent.choice_requested" }>, "type" | "threadId">;

/** The session moved to another harness here (`thread.harness_switched`): a row in the transcript. */
export interface HarnessSwitch {
  from: ProviderId;
  to: ProviderId;
  model: string | null;
  brief: string;
  /** The harness it left had hit its usage limit. */
  limit: boolean;
  /** A handover on the same harness: the context was full, or someone asked for one. */
  context?: true;
  /** The subscription accounts it moved between, when one was named. */
  fromProfileId?: string | null;
  toProfileId?: string | null;
  /** The commit the work so far was saved in before the switch. */
  checkpointSha?: string;
  /** Why the brief is not OMP's (plan2 §3.5): another writer, or the conversation as it was said. */
  briefNote?: string;
}

/** The other end of a handoff: the thread, and its address. */
export interface HandoffLink {
  threadId: string;
  hash: string;
  /** What it runs on; known for the thread handed to. */
  provider?: ProviderId;
  /** The server handed off on its own: the provider hit its usage limit. */
  limit?: true;
  /** Why the brief is not OMP's (plan2 §3.5). */
  briefNote?: string;
}

/** The new thread's first message as the server writes it (`handoffMessage`). */
const BRIEF = /^<handoff-brief>\n([\s\S]*?)\n<\/handoff-brief>(?:\n\n([\s\S]*))?$/;

/** A handoff's message as its brief and what follows it, or null for any other. */
export function splitBrief(text: string): { brief: string; text: string } | null {
  const match = BRIEF.exec(text);
  return match ? { brief: match[1]!.trim(), text: (match[2] ?? "").trim() } : null;
}

/**
 * A `ucch_agent` subagent's first message: the server's preamble, then the
 * task in a `<task>` envelope (apps/server/src/subagents.ts). The task is
 * what the reader wants to see; the whole text is what a rerun sends again.
 */
const SUBAGENT_TASK = /^You are a subagent\.[\s\S]*?\n\n<task>\n([\s\S]*?)\n<\/task>\s*$/;

/** A subagent's opening message as its task, or null for any other message. */
export function splitSubagentTask(text: string): { task: string } | null {
  const match = SUBAGENT_TASK.exec(text);
  return match ? { task: match[1]!.trim() } : null;
}

export interface ChatMessage {
  role: "user" | "assistant";
  /** The user's text. An assistant's prose lives in `parts`. */
  text: string;
  /**
   * Files that rode along with a user message.
   *
   * Split back out of the stored text, which carries the ids and any inlined
   * contents the model needs: the reader gets a tag per file and the
   * sentence they actually typed.
   */
  attachments?: MessageAttachment[];
  /** How the message asked to be answered. Absent on an ordinary one. */
  mode?: MessageMode;
  /** Plan mode's stage (`/plan`): a draft to plan in, or the go-ahead to run the plan. */
  plan?: PlanStage;
  /**
   * The plan an answer proposed (`<proposed_plan>`), without its tags; the
   * prose in `parts` keeps the plan's Markdown and loses the tags.
   */
  proposedPlan?: string;
  /**
   * A plan-mode draft's questions (`<plan_questions>`), for the form above
   * the composer; the prose draws them as a list.
   */
  planQuestions?: PlanQuestion[];
  /**
   * The brief a handoff opened this thread with (`<handoff-brief>`, solution
   * §5.4), split from the request after it, which is `text`.
   */
  brief?: string;
  /**
   * A subagent's session opens with its task, wrapped in the server's
   * preamble: `text` is the task, and `raw` the stored message, which a
   * rerun sends again as it was.
   */
  subagentTask?: true;
  agentMessage?: { id: string; sessionId: string; hash?: string | null; direction: "from" | "to"; delivered: boolean; depth: number };
  raw?: string;
  parts: MessagePart[];
  /** Everything the turn changed in its tree (`agent.turn_diff`). */
  turnDiff?: { files: FileDiff[]; shared: boolean; omittedFiles: number };
  /** True while the turn is open: no `turn_completed` and no `turn_failed`. */
  streaming: boolean;
  /** Not a turn: the row where the session switched harness. */
  switched?: HarnessSwitch;
  /** Not a turn: the row where the session went to another server or computer. */
  moved?: { from: string; to: string; transcript: boolean };
  /** Not a turn: the row under a conversation that came from another computer or the cloud, or is a copy of one here. */
  arrived?: { from: string; copy: boolean };
  /** Not a turn: the row where the session's context was cleared. */
  cleared?: true;
  /** Not a turn: a line about the session's run (plan15 L1), as `describeRunEvent` words it. */
  runNote?: string;
  /** Not a turn: a `@reviewer` or `@council` run's card (plan4 §4.2, §4.3). */
  deliberation?: DeliberationState;
  /**
   * A message the Reviewer sent the agent (`peerReviewId`): its findings,
   * to fix. `text` is what was sent; the label names who sent it.
   */
  fromReviewer?: { peerReviewId: string; model: string | null };
  /** From `agent.turn_completed`. "cancelled" and "max_iterations" are not failures. */
  stopReason?: string | null;
  /** What the done gate found when the turn ended; absent when it did not run. */
  gate?: { rounds: number; passed: boolean; report?: string | undefined };
  /** Checks that had not finished when the turn ended, by label. */
  checksUnfinished?: string[];
  /** Its checks after the turn ended: still running, or stopped before they had an answer. */
  checksAfter?: "running" | "stopped";
  error?: string;
  turnId?: string;
  /**
   * When the turn began and ended, as Unix ms -- the two ends of the "cooked
   * for" line under an answer. Either is null when its event was never seen:
   * the log is capped, and a subscription can begin mid-turn.
   */
  startedAt: number | null;
  completedAt: number | null;
  /**
   * Which backend answered, from `turn.started`. Absent on turns written
   * before the field existed, which read as the native loop. Shown as a
   * label -- the one thing the chat says about a provider, so the reader
   * knows what a turn was billed to.
   */
  provider?: string;
  /** The turn's own model, from `turn.started`; absent when the CLI picked its default. */
  model?: string;
}

/**
 * Whether the conversation's latest turn is over and nothing carries it on:
 * it ended, and not because the server paused it or restarted. False with a
 * message sent since.
 */
export function lastTurnOver(messages: readonly ChatMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user") return false;
    // Rows that are not turns: a harness switch, a run's note.
    if (!message.turnId) continue;
    return !message.streaming && Boolean(message.stopReason) && message.stopReason !== "paused" && message.stopReason !== "interrupted";
  }
  return false;
}

/** The turn in flight, for the progress line above the composer. */
export interface TurnActivity {
  turnId: string;
  /**
   * When `turn.started` reached this browser, or null if it never did --
   * the frame carries no timestamp of its own, so a turn already running
   * when the page loaded has no start to measure from and the line shows
   * no clock rather than a wrong one.
   */
  startedAt: number | null;
  /** Characters the model has streamed back so far: prose, thinking, and
   * the arguments of every tool call. The basis of the token estimate. */
  chars: number;
  /** The harness has its session open, so the wait is the model's from here. */
  connected?: true;
  /**
   * The turn's output tokens as the provider counted them so far
   * (`agent.output_progress`), when it says. A report covers the calls that
   * finished; the count shown adds an estimate of what streamed since
   * (`turnTokens`), so it keeps moving between reports.
   */
  reportedTokens?: number;
  /** `chars` when `reportedTokens` was last raised: what streamed after it is the call still under way. */
  reportedAtChars?: number;
  /**
   * Argument characters already counted as they streamed, for the call not
   * yet made: its `agent.tool_use` adds only what is left, not all of it
   * again.
   */
  streamedArgs?: number;
  /** The provider is waiting out an API error. Cleared by the next output. */
  retry?: { attempt: number; maxRetries: number };
  /**
   * The done gate's checks (`agent.checks_progress`): waiting for the
   * server's check queue with `ahead` before them, or running. Cleared when
   * the gate has its answer, or by the next output.
   */
  checks?: { stage: "queued" | "running"; ahead?: number };
}

export interface ChatState {
  messages: ChatMessage[];
  /** A turn is in flight, so the composer offers Stop rather than Send. */
  running: boolean;
  /** Null unless a turn is running. */
  active: TurnActivity | null;
  /** When the newest message was sent, while no turn has opened for it. */
  startingSince: number | null;
  /**
   * Prompts the running turn is blocked on, oldest first. Empty once the
   * turn has ended: a `turn_completed` closes whatever was still open, and a
   * reload must not resurrect a question nobody can answer any more.
   */
  prompts: PermissionPrompt[];
  /**
   * A Compact or Hand off still running on the thread (`thread.compact`,
   * `thread.handoff`), or null. While it runs the thread is busy, as during
   * a turn, so `running` is true too.
   */
  compacting: "compact" | "handoff" | null;
  /** Why the newest compaction or handoff made nothing, until anything else happens on the thread. */
  compactionError: string | null;
  /**
   * The provider a handoff (`thread.handoff_to`) is writing the brief for,
   * while it does; the thread is `running` meanwhile.
   */
  handingOff: ProviderId | null;
  /** Where this thread's work went on, once it was handed off. */
  continuedIn: HandoffLink | null;
  /** Where it came from, when a handoff started this thread. */
  continuedFrom: HandoffLink | null;
  /** The harness a switch (`thread.switch_harness`) is writing the brief for, while it does. */
  switching: ProviderId | null;
  /**
   * Choice cards still open, oldest first: a limit's "carry on with which
   * harness?", the thread's own or one of its subagents'. A thread's own
   * closes when anything else moves the session on.
   */
  choices: ChoicePrompt[];
  /**
   * The turn waiting to continue by itself: one a usage limit stopped (for
   * the time the person set), or, with a `reason`, one the server's limits
   * or a restart stopped (plan6).
   */
  scheduledResume: ScheduledResume | null;
  /** The running turn is frozen while the server is at its CPU limit (plan6 §3). */
  frozen: "cpu" | "memory" | null;
}

/**
 * Four characters to a token, from `@ucch/protocol`.
 *
 * Re-exported rather than redefined: the server sizes the same conversation
 * when it decides whether to compact, and a meter that disagreed with that
 * decision would read as a rendering glitch rather than as the drift it is.
 * An estimate is the best that can be done live -- usage arrives once, on
 * `agent.turn_completed`, so anything shown during the turn is counted from
 * what has streamed. Whatever displays it says so.
 */
export { estimateTokens } from "@ucch/protocol/plain";

/**
 * A turn's output so far, in tokens: the provider's last report plus an
 * estimate of what has streamed since it, or the estimate alone when there
 * is no report. `exact` when there is a report to stand on.
 */
export function turnTokens(active: TurnActivity): { tokens: number; exact: boolean } {
  const estimate = estimateTokens(active.chars);
  if (active.reportedTokens === undefined) return { tokens: estimate, exact: false };
  const since = estimateTokens(Math.max(0, active.chars - (active.reportedAtChars ?? 0)));
  return { tokens: Math.max(estimate, active.reportedTokens + since), exact: true };
}

export function toMessages(
  events: readonly { event: DomainEvent; receivedAt?: number }[],
): ChatState {
  const messages: ChatMessage[] = [];
  const turns = new Map<string, ChatMessage>();
  const activity = new Map<string, TurnActivity>();
  let running = false;
  let activeTurn: string | null = null;
  let startingSince: number | null = null;
  let compacting: "compact" | "handoff" | null = null;
  let compactionError: string | null = null;
  /** The open switch is a quiet handover (the server's own, past the fallback line). */
  let quietSwitch = false;
  let handingOff: ProviderId | null = null;
  let continuedIn: HandoffLink | null = null;
  let continuedFrom: HandoffLink | null = null;
  let switching: ProviderId | null = null;
  const prompts = new Map<string, PermissionPrompt>();
  const choices = new Map<string, ChoicePrompt>();
  let scheduledResume: ScheduledResume | null = null;
  let frozen: "cpu" | "memory" | null = null;
  /** A new turn or switch overtakes the thread's own limit card. */
  const overtake = () => {
    for (const [id, choice] of choices) if (choice.kind === "harness_limit" || choice.kind === "provider_down") choices.delete(id);
  };

  /**
   * The bubble for a turn, created on demand.
   *
   * Not only at `turn.started`: the log is capped at the last 500 events and
   * a subscription can begin mid-turn, so any event of a turn may be the
   * first one seen.
   */
  const turn = (turnId: string): ChatMessage => {
    let message = turns.get(turnId);
    if (!message) {
      message = {
        role: "assistant",
        text: "",
        parts: [],
        streaming: true,
        turnId,
        startedAt: null,
        completedAt: null,
      };
      turns.set(turnId, message);
      messages.push(message);
    }
    return message;
  };

  /** The thought the current model response is streaming into. */
  const openThinking = (message: ChatMessage): ThinkingPart => {
    const last = message.parts.at(-1);
    if (last?.kind === "thinking" && last.streaming) return last;
    const part: ThinkingPart = { kind: "thinking", text: "", streaming: true };
    message.parts.push(part);
    return part;
  };

  /** The prose block the current model response is streaming into. */
  const openText = (message: ChatMessage): TextPart => {
    const last = message.parts.at(-1);
    if (last?.kind === "text" && last.streaming) return last;
    const part: TextPart = { kind: "text", text: "", streaming: true };
    message.parts.push(part);
    return part;
  };

  /**
   * Adds to a turn's streamed character count.
   *
   * Tolerates a turn whose `turn.started` was never seen: the log is capped
   * and a subscription can begin mid-turn, in which case the count starts
   * from whatever arrived first rather than being dropped.
   */
  const count = (turnId: string, chars: number): void => {
    const current = activity.get(turnId);
    if (current) {
      current.chars += chars;
      // Output again, so the wait is over.
      delete current.retry;
      delete current.checks;
    } else activity.set(turnId, { turnId, startedAt: null, chars });
  };

  const settle = (message: ChatMessage): void => {
    message.streaming = false;
    for (const part of message.parts) {
      if (part.kind === "text" || part.kind === "thinking") part.streaming = false;
      // Native children are observed by the parent's process. Independent
      // application child sessions can continue after their parent replies.
      if (part.kind === "tool") for (const run of part.subagents ?? []) if (run.status === "running" && !run.childThreadId) run.status = "aborted";
      // A call still waiting for its result when the turn ended will never
      // get one: draw it as lost, not as running forever. A call with
      // subagents is told by their runs, which have their own ends.
      if (part.kind === "tool" && part.result === null && !part.orphan && !part.subagents?.length) {
        part.unfinished = true;
        delete part.awaitingApproval;
      }
    }
    // A run resumed by this turn hangs from an earlier turn's card.
    for (const entry of runs.values()) {
      if (entry.turnId === message.turnId && entry.run.status === "running" && !entry.run.childThreadId) entry.run.status = "aborted";
    }
  };

  /**
   * Every subagent run in the thread by id, with the call it hangs from. Not
   * per turn: a subagent resumed in a later turn (`SendMessage` to it) is
   * started again under that turn, and it is the same run on the same card,
   * not a second card with the first one's id.
   */
  const runs = new Map<string, { run: SubagentRun; call: ToolPart; turnId: string }>();
  const subagent = (id: string): SubagentRun | undefined => runs.get(id)?.run;
  /** The calls subagents made, by id: their results land on them, not on the turn. */
  const subagentCalls = new Map<string, ToolPart>();

  /** Steering by id, for where it went; and any sent before its turn opened. */
  const steers = new Map<string, SteerPart>();
  let earlySteers: SteerPart[] = [];
  const deliveredMessages = new Set(events.flatMap(({ event }) => event.type === "agent.message_delivered" ? event.messageIds : event.type === "user.message" ? event.agentMessageIds ?? [] : []));
  /** Reviews and councils by id; each has one row, placed where it began. */
  const deliberations = new Map<string, DeliberationState>();
  // Evaluations of a run's features (plan15 L5): their subagents get cards.
  const evaluations = new Set<string>();
  for (const row of events) {
    const { event } = row;
    if (isDeliberationEvent(event)) {
      const opened = foldDeliberation(deliberations, event);
      // Its card says what is going on before the turn.
      startingSince = null;
      if (opened) messages.push({ role: "assistant", text: "", parts: [], streaming: false, deliberation: opened, startedAt: row.receivedAt ?? null, completedAt: null });
      continue;
    }
    if (event.type === "agent.evaluation_started") {
      // Its subagent is the evaluator: drawn on a card of its own, unlike a reviewer's.
      evaluations.add(event.deliberationId);
      continue;
    }
    if (event.type.startsWith("run.") || event.type === "agent.evaluation_recorded" || event.type === "agent.evaluation_overridden") {
      // A run's events stand outside its turns: a short line where each landed.
      const note = event.type.startsWith("run.") ? describeRunEvent(event) : describeEvaluationEvent(event);
      if (note) messages.push({ role: "assistant", text: "", parts: [], streaming: false, startedAt: null, completedAt: row.receivedAt ?? null, runNote: note });
      continue;
    }
    switch (event.type) {
      case "agent.session_message":
      case "agent.session_message_sent": {
        const incoming = event.type === "agent.session_message";
        messages.push({ role: "user", text: event.text, parts: [], streaming: false, startedAt: row.receivedAt ?? null, completedAt: null,
          agentMessage: { id: event.messageId, sessionId: incoming ? event.fromThreadId : event.toThreadId,
            hash: incoming ? event.fromHash : event.toHash, direction: incoming ? "from" : "to", depth: event.depth, delivered: deliveredMessages.has(event.messageId) } });
        break;
      }
      case "agent.subagent_routed": {
        const run = subagent(event.subagentId);
        if (run) { run.provider = event.provider; run.model = event.model; run.routing = event.routing; }
        break;
      }
      case "agent.subagent_delegated": {
        const run = subagent(event.subagentId);
        if (run) run.delegated = { machine: event.machine, state: event.state, ...(event.message ? { message: event.message } : {}) };
        break;
      }
      case "agent.subagent_resumed": {
        const run = subagent(event.subagentId);
        if (run) { run.status = "running"; run.restartAttempts = event.attempts; }
        break;
      }
      case "user.message": {
        scheduledResume = null;
        startingSince = row.receivedAt ?? null;
        if (event.agentMessageIds?.length) break;
        if (event.peerReviewId) {
          const review = deliberations.get(event.peerReviewId);
          const model = review?.kind === "peer_review" ? (review.reviewers[0]?.model ?? null) : null;
          messages.push({
            role: "user",
            text: event.text,
            fromReviewer: { peerReviewId: event.peerReviewId, model },
            parts: [],
            streaming: false,
            startedAt: row.receivedAt ?? null,
            completedAt: null,
          });
          break;
        }
        // The attachment block is for the model; the chat shows the sentence
        // that was typed, and a tag per file.
        const { text: typed, attachments } = parseAttachments(event.text);
        const handed = splitBrief(typed);
        const tasked = handed ? null : splitSubagentTask(typed);
        const text = handed ? handed.text : tasked ? tasked.task : typed;
        messages.push({
          role: "user",
          text,
          ...(handed ? { brief: handed.brief } : {}),
          ...(tasked ? { subagentTask: true as const, raw: event.text } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(event.mode ? { mode: event.mode } : {}),
          ...(event.plan ? { plan: event.plan } : {}),
          parts: [],
          streaming: false,
          startedAt: row.receivedAt ?? null,
          completedAt: null,
        });
        break;
      }

      case "user.steered": {
        const part: SteerPart = { kind: "steer", messageId: event.messageId, text: event.text, status: "pending" };
        steers.set(event.messageId, part);
        if (activeTurn) turn(activeTurn).parts.push(part);
        else earlySteers.push(part);
        break;
      }

      case "agent.supervised":
        turn(event.turnId).parts.push({ kind: "supervisor", problem: event.problem, action: event.action, detail: event.detail });
        break;

      case "steer.delivered":
        for (const id of event.messageIds) {
          const part = steers.get(id);
          if (part) part.status = event.mode;
        }
        break;

      case "turn.started":
        // The bubble appears the moment the turn is recorded, so the reader
        // sees the work start rather than a pause with nothing in it.
        turn(event.turnId).startedAt = row.receivedAt ?? null;
        if (earlySteers.length) {
          turn(event.turnId).parts.push(...earlySteers);
          earlySteers = [];
        }
        if (event.provider) turn(event.turnId).provider = event.provider;
        if (event.model) turn(event.turnId).model = event.model;
        running = true;
        startingSince = null;
        activeTurn = event.turnId;
        compactionError = null;
        overtake();
        activity.set(event.turnId, {
          turnId: event.turnId,
          startedAt: row.receivedAt ?? null,
          chars: 0,
          // The native loop has no CLI to start.
          ...(event.provider === "native" ? { connected: true as const } : {}),
        });
        break;

      case "agent.session_started": {
        const current = activity.get(event.turnId);
        if (current) current.connected = true;
        break;
      }

      case "agent.text_delta":
        openText(turn(event.turnId)).text += event.text;
        count(event.turnId, event.text.length);
        break;

      case "agent.thinking_delta":
        openThinking(turn(event.turnId)).text += event.text;
        count(event.turnId, event.text.length);
        break;

      case "agent.output_progress": {
        if (event.chars) {
          count(event.turnId, event.chars);
          const current = activity.get(event.turnId)!;
          current.streamedArgs = (current.streamedArgs ?? 0) + event.chars;
        }
        if (event.outputTokens !== undefined) {
          const current = activity.get(event.turnId) ?? { turnId: event.turnId, startedAt: null, chars: 0 };
          if (event.outputTokens > (current.reportedTokens ?? -1)) {
            current.reportedTokens = event.outputTokens;
            current.reportedAtChars = current.chars;
          }
          delete current.retry;
          activity.set(event.turnId, current);
        }
        break;
      }

      case "agent.message": {
        const message = turn(event.turnId);
        // One of these lands per iteration, and it closes that iteration's
        // prose and thoughts: what follows belongs to the next model
        // response, after the tools have run.
        settleResponse(message.parts, event.content);

        // Tool calls also ride in `content`, and are deliberately ignored
        // here: `agent.tool_use` carries the same calls as durable events of
        // their own, and drawing both would double every row.
        break;
      }

      case "agent.tool_use": {
        // Arguments the model wrote are output too, and a turn that spends a
        // minute writing one large file would otherwise look idle.
        // Less whatever of them already streamed in, as they were written.
        {
          const written = JSON.stringify(event.input ?? "").length;
          const current = activity.get(event.turnId);
          const streamed = current?.streamedArgs ?? 0;
          if (current) current.streamedArgs = 0;
          count(event.turnId, Math.max(0, written - streamed));
        }
        const call: ToolPart = {
          kind: "tool",
          id: event.toolUseId,
          name: event.name,
          input: event.input,
          result: null,
          isError: false,
          durationMs: null,
          ...(row.receivedAt ? { startedAt: row.receivedAt } : {}),
        };
        // A subagent's call is on its card and its page, not among the turn's.
        const owner = event.subagentId ? subagent(event.subagentId) : undefined;
        if (owner) {
          owner.steps.push(call);
          subagentCalls.set(call.id, call);
        } else turn(event.turnId).parts.push(call);
        break;
      }

      case "agent.file_diff": {
        const call =
          subagentCalls.get(event.toolUseId) ??
          turn(event.turnId).parts.find((part): part is ToolPart => part.kind === "tool" && part.id === event.toolUseId);
        if (call) call.diffs = [...(call.diffs ?? []), ...event.files];
        break;
      }

      case "agent.turn_diff":
        turn(event.turnId).turnDiff = { files: event.files, shared: event.shared, omittedFiles: event.omittedFiles };
        break;

      case "agent.subagent_output": {
        const run = subagent(event.subagentId);
        if (!run) break;
        run.steps.push({
          kind: "text",
          text: event.kind === "thinking" ? `<think>${event.text}</think>` : event.text,
          streaming: false,
        });
        break;
      }

      case "agent.permission_requested":
        if (event.toolUseId) {
          const call =
            subagentCalls.get(event.toolUseId) ??
            turn(event.turnId).parts.find(
              (part): part is ToolPart => part.kind === "tool" && part.id === event.toolUseId,
            );
          if (call) call.awaitingApproval = true;
        }
        prompts.set(event.requestId, {
          requestId: event.requestId,
          turnId: event.turnId,
          toolUseId: event.toolUseId,
          toolName: event.toolName,
          input: event.input,
          description: event.description,
        });
        break;

      case "agent.permission_resolved": {
        const toolUseId = prompts.get(event.requestId)?.toolUseId;
        if (toolUseId) {
          const call = turn(event.turnId).parts.find(
            (part): part is ToolPart => part.kind === "tool" && part.id === toolUseId,
          );
          if (call) delete call.awaitingApproval;
        }
        prompts.delete(event.requestId);
        break;
      }

      case "agent.tool_result": {
        const message = turn(event.turnId);
        const call =
          subagentCalls.get(event.toolUseId) ??
          message.parts.find((part): part is ToolPart => part.kind === "tool" && part.id === event.toolUseId);
        if (call) {
          call.result = event.content;
          call.isError = event.isError;
          call.durationMs = event.durationMs;
          delete call.unfinished;
        } else {
          // A result whose call was never seen -- the window slid past it.
          // Better a row with an unknown name than a silently dropped result.
          message.parts.push({
            kind: "tool",
            id: event.toolUseId,
            name: "tool",
            input: null,
            result: event.content,
            isError: event.isError,
            durationMs: event.durationMs,
          });
        }
        break;
      }

      case "agent.subagent_started": {
        // A reviewer or council member: drawn on its run's card, not as one of its own.
        if (event.deliberationId && !evaluations.has(event.deliberationId)) break;
        const message = turn(event.turnId);
        const known = subagent(event.subagentId);
        if (known) {
          // Resumed after it ended: running again on its own card.
          known.status = "running";
          known.summary = null;
          known.result = null;
          known.toolCalls = null;
          known.durationMs = null;
          known.costUsd = null;
          delete known.recentTools;
          delete known.recentOutput;
          if (event.resumeHandle) known.resumeHandle = event.resumeHandle;
          runs.get(known.id)!.turnId = event.turnId;
          break;
        }
        let call = event.parentToolUseId
          ? message.parts.find((part): part is ToolPart => part.kind === "tool" && part.id === event.parentToolUseId)
          : undefined;
        if (!call) {
          // Its call was never seen -- the window slid past it, or the
          // provider named none. A card of its own, rather than no card.
          call = {
            kind: "tool",
            id: event.parentToolUseId ?? `subagent:${event.subagentId}`,
            name: "task",
            input: event.description,
            result: null,
            isError: false,
            durationMs: null,
            orphan: true,
          };
          message.parts.push(call);
        }
        const run: SubagentRun = {
          id: event.subagentId,
          agent: event.agent,
          description: event.description,
          model: event.model,
          status: "running",
          summary: null,
          toolCalls: null,
          durationMs: null,
          costUsd: null,
          result: null,
          steps: [],
          ...(event.provider ? { provider: event.provider } : {}),
          ...(event.childHash ? { childHash: event.childHash } : {}),
          ...(event.childThreadId ? { childThreadId: event.childThreadId } : {}),
          ...(event.background ? { background: true } : {}),
          ...(event.routing ? { routing: event.routing } : {}),
          ...(event.resumeHandle ? { resumeHandle: event.resumeHandle } : {}),
        };
        (call.subagents ??= []).push(run);
        runs.set(run.id, { run, call, turnId: event.turnId });
        break;
      }

      case "agent.tool_progress": {
        const call =
          subagentCalls.get(event.toolUseId) ??
          turn(event.turnId).parts.find((part): part is ToolPart => part.kind === "tool" && part.id === event.toolUseId);
        // A reading that arrives after the result has nothing left to say.
        if (!call || call.result !== null) break;
        call.progress = Math.max(call.progress ?? 0, event.progress);
        if (event.stage) call.stage = event.stage;
        break;
      }

      case "agent.subagent_progress": {
        const run = subagent(event.subagentId);
        if (!run || run.status !== "running") break;
        run.summary = event.summary;
        if (event.recentTools) run.recentTools = event.recentTools;
        if (event.recentOutput) run.recentOutput = event.recentOutput;
        if (event.toolCalls !== undefined) run.toolCalls = event.toolCalls;
        if (event.model) run.model = event.model;
        if (event.durationMs !== undefined) run.durationMs = event.durationMs;
        if (event.costUsd !== undefined) run.costUsd = event.costUsd;
        break;
      }

      case "agent.subagent_finished": {
        const run = subagent(event.subagentId);
        if (!run) break;
        run.status = event.status;
        run.result = event.result;
        if (event.model) run.model = event.model;
        if (event.resumeHandle) run.resumeHandle = event.resumeHandle;
        if (event.toolCalls !== undefined) run.toolCalls = event.toolCalls;
        if (event.durationMs !== undefined) run.durationMs = event.durationMs;
        if (event.costUsd !== undefined) run.costUsd = event.costUsd;
        // A card made for a call never seen has no result of its own to wait for.
        const call = runs.get(run.id)?.call;
        if (call?.orphan && call.subagents!.every((r) => r.status !== "running")) {
          call.result = "";
          call.isError = call.subagents!.some((r) => r.status === "failed");
        }
        break;
      }

      case "turn.paused":
        frozen = event.reason;
        break;

      case "turn.resumed":
        frozen = null;
        break;

      case "agent.turn_completed": {
        const message = turn(event.turnId);
        settle(message);
        message.completedAt = row.receivedAt ?? null;
        message.stopReason = event.stopReason;
        if (event.gate) message.gate = event.gate;
        if (event.checksUnfinished?.length) message.checksUnfinished = event.checksUnfinished;
        if (event.checksPending) message.checksAfter = "running";
        running = false;
        frozen = null;
        prompts.clear();
        break;
      }

      case "agent.checks_finished": {
        // Only onto a turn that is shown: this is no start of one.
        const message = turns.get(event.turnId);
        if (!message) break;
        if (event.cancelled) message.checksAfter = "stopped";
        else delete message.checksAfter;
        if (event.gate) message.gate = event.gate;
        if (event.checksUnfinished?.length) message.checksUnfinished = event.checksUnfinished;
        break;
      }

      case "agent.turn_failed": {
        const message = turn(event.turnId);
        settle(message);
        message.completedAt = row.receivedAt ?? null;
        message.error = event.error;
        running = false;
        frozen = null;
        prompts.clear();
        break;
      }

      case "thread.cancel_requested":
        // Not the end of the turn: the loop is still unwinding, and the
        // `turn_completed` that follows carries `stopReason: "cancelled"`.
        break;

      case "turn.dequeued":
        startingSince = null;
        // The message was sent and no turn ever opened for it: stopped while
        // it waited, refused by the agent, or lost to a restart. A bubble of
        // its own, so the message does not read as still waiting.
        messages.push({
          role: "assistant",
          text: "",
          parts: [],
          streaming: false,
          // A Sync session a device runs: the message went to that device.
          stopReason: event.reason === "device" ? "device" : "dequeued",
          startedAt: null,
          completedAt: row.receivedAt ?? null,
        });
        break;

      case "context.injected": {
        // Only a compaction is the reader's business; the rest is what the
        // model was handed, and the log keeps it.
        if (event.source !== "compaction") break;
        // In the turn it happened in, or, for one with no turn, under the
        // answer before it.
        const message = event.turnId ? turn(event.turnId) : messages.findLast((m) => m.role === "assistant");
        if (!message) break;
        const last = message.parts.at(-1);
        if (last?.kind === "text") last.streaming = false;
        message.parts.push({
          kind: "compaction",
          summary: event.content,
          method: event.compaction?.method ?? null,
          tokensBefore: event.compaction?.tokensBefore ?? null,
          tokensAfter: event.compaction?.tokensAfter ?? null,
        });
        break;
      }

      case "thread.compaction_requested":
        compacting = event.method;
        compactionError = null;
        running = true;
        // Busy, but with no turn: the last one's progress is not this.
        activeTurn = null;
        break;

      case "thread.compaction_finished":
        compacting = null;
        running = false;
        compactionError = event.error
          ? `${event.method === "handoff" ? "The hand-off" : "Compacting"} did not happen: ${event.error}`
          : null;
        break;

      case "thread.handoff_requested":
        handingOff = event.targetProvider;
        compactionError = null;
        running = true;
        activeTurn = null;
        break;

      case "thread.handed_off":
        if (event.threadId === event.fromThreadId) {
          handingOff = null;
          running = false;
          continuedIn = {
            threadId: event.toThreadId,
            hash: event.toHash,
            provider: event.targetProvider,
            ...(event.reason === "limit" ? { limit: true as const } : {}),
            ...(event.briefNote ? { briefNote: event.briefNote } : {}),
          };
        } else {
          continuedFrom = { threadId: event.fromThreadId, hash: event.fromHash, ...(event.reason === "limit" ? { limit: true as const } : {}) };
        }
        break;

      case "thread.handoff_failed":
        handingOff = null;
        running = false;
        compactionError = `The handoff did not happen: ${event.error}`;
        break;

      case "thread.harness_switch_requested":
        // The server's own handover past the fallback line is quiet: the
        // session looks busy for the moment the brief takes, nothing more.
        quietSwitch = !!event.auto && event.reason === "context";
        if (!quietSwitch) switching = event.targetProvider;
        compactionError = null;
        running = true;
        activeTurn = null;
        overtake();
        break;

      case "thread.resume_scheduled": {
        const { type: _type, threadId: _thread, ...resume } = event;
        scheduledResume = resume;
        compactionError = null;
        break;
      }

      case "thread.resume_cancelled":
        if (scheduledResume?.resumeId === event.resumeId) scheduledResume = null;
        if (event.error) compactionError = `The session did not continue: ${event.error}`;
        break;

      case "thread.harness_switched":
        scheduledResume = null;
        switching = null;
        running = false;
        // A quiet handover (the server's own, past the fallback line) leaves
        // no row: the conversation simply goes on, as the CLI's own
        // compaction does.
        quietSwitch = false;
        // One whose brief could not be written as usual still says so.
        if (event.auto && event.reason === "context" && !event.briefNote) break;
        messages.push({
          role: "assistant",
          text: "",
          parts: [],
          streaming: false,
          startedAt: null,
          completedAt: row.receivedAt ?? null,
          switched: {
            from: event.fromProvider,
            to: event.toProvider,
            model: event.model ?? null,
            brief: event.brief,
            limit: event.reason === "limit",
            ...(event.reason === "context" ? { context: true as const } : {}),
            ...(event.fromProfileId !== undefined ? { fromProfileId: event.fromProfileId } : {}),
            ...(event.toProfileId !== undefined ? { toProfileId: event.toProfileId } : {}),
            ...(event.checkpointSha ? { checkpointSha: event.checkpointSha } : {}),
            ...(event.briefNote ? { briefNote: event.briefNote } : {}),
          },
        });
        break;

      case "thread.moved":
        messages.push({
          role: "assistant",
          text: "",
          parts: [],
          streaming: false,
          startedAt: null,
          completedAt: row.receivedAt ?? null,
          moved: { from: event.from, to: event.to, transcript: event.transcript },
        });
        break;

      case "thread.arrived":
        messages.push({
          role: "assistant",
          text: "",
          parts: [],
          streaming: false,
          startedAt: null,
          completedAt: row.receivedAt ?? null,
          arrived: { from: event.from, copy: event.copy === true },
        });
        break;

      case "thread.context_cleared":
        messages.push({
          role: "assistant",
          text: "",
          parts: [],
          streaming: false,
          startedAt: null,
          completedAt: row.receivedAt ?? null,
          cleared: true,
        });
        break;

      case "thread.harness_switch_failed":
        switching = null;
        running = false;
        // A quiet handover that failed changed nothing; the next turn's end
        // tries again, so there is nothing for the person to act on.
        if (!quietSwitch) compactionError = `The switch did not happen: ${event.error}`;
        quietSwitch = false;
        break;

      case "agent.choice_requested": {
        const { type: _type, threadId: _thread, ...choice } = event;
        choices.set(event.requestId, choice);
        break;
      }

      case "agent.choice_resolved":
        choices.delete(event.requestId);
        break;

      case "agent.retry": {
        const current = activity.get(event.turnId);
        if (current) current.retry = { attempt: event.attempt, maxRetries: event.maxRetries };
        break;
      }

      case "agent.checks_progress": {
        const current = activity.get(event.turnId);
        if (!current) break;
        if (event.stage === "done") delete current.checks;
        else current.checks = { stage: event.stage, ...(event.ahead !== undefined ? { ahead: event.ahead } : {}) };
        break;
      }
    }
  }

  // A plan an answer proposed: found across its prose, and its tags taken
  // out of what is drawn.
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const prose = message.parts.filter((part): part is TextPart => part.kind === "text");
    if (!prose.some((part) => part.text.includes(PLAN_OPEN) || part.text.includes(PLAN_CLOSE))) continue;
    const plan = proposedPlanIn(prose.map((part) => part.text).join(""));
    if (plan) message.proposedPlan = plan;
    for (const part of prose) part.text = stripPlanTags(part.text);
  }

  // Questions a draft asked: found the same way, and drawn as a list.
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const prose = message.parts.filter((part): part is TextPart => part.kind === "text");
    if (!prose.some((part) => part.text.includes(QUESTIONS_OPEN))) continue;
    const questions = planQuestionsIn(prose.map((part) => part.text).join(""));
    if (questions) message.planQuestions = questions;
    for (const part of prose) part.text = renderPlanQuestions(part.text);
  }

  return {
    messages,
    running,
    active: running && activeTurn ? (activity.get(activeTurn) ?? null) : null,
    startingSince: running || compacting || handingOff || switching ? null : startingSince,
    prompts: running ? [...prompts.values()] : [],
    compacting,
    compactionError,
    handingOff,
    continuedIn,
    continuedFrom,
    switching,
    choices: [...choices.values()],
    scheduledResume,
    frozen: running ? frozen : null,
  };
}

/**
 * The chat with the turns still streaming drawn over it.
 *
 * `base` is `toMessages` over everything settled -- the log, and what
 * finished turns streamed -- and is folded again only when that changes.
 * Each live turn is folded on its own, from its own events and what it has
 * streamed so far, and its message replaces the one in `base`: a bubble is
 * built only from its own turn's events, so this is the message the whole
 * fold would have made. Every other message keeps its identity, so only the
 * streaming one draws again.
 *
 * The turn's activity -- characters streamed, a retry being waited out --
 * comes from the same fold, for the turn the progress line is about.
 */
export function overlayLive(
  base: ChatState,
  live: readonly { turnId: string; rows: readonly { event: DomainEvent; receivedAt?: number }[] }[],
): ChatState {
  if (live.length === 0) return base;
  let messages = base.messages;
  let active = base.active;
  for (const { turnId, rows } of live) {
    const folded = toMessages(rows);
    const message = folded.messages.find((m) => m.turnId === turnId);
    if (!message) continue;
    const at = messages.findIndex((m) => m.turnId === turnId);
    messages = at >= 0 ? [...messages.slice(0, at), message, ...messages.slice(at + 1)] : [...messages, message];
    if (base.active?.turnId === turnId && folded.active) active = folded.active;
  }
  return { ...base, messages, active };
}

/** The done gate's result in a few words, for the chip under the turn. */
export function describeGate(gate: { rounds: number; passed: boolean }): string {
  const rounds = `${gate.rounds} ${gate.rounds === 1 ? "round" : "rounds"}`;
  if (gate.passed) return gate.rounds === 0 ? "Checks passed" : `Checks fixed after ${rounds}`;
  return gate.rounds === 0 ? "Checks failing" : `Checks still failing after ${rounds}`;
}

/**
 * How a turn ended, when that is worth saying.
 *
 * "cancelled" and "max_iterations" arrive as `turn_completed` rather than
 * `turn_failed` -- neither is a failure, and neither should be dressed as
 * one -- but both leave an answer that stops early, and a reader who is not
 * told why will read it as the model losing interest.
 */
export function describeStop(stopReason: string | null | undefined): string | null {
  if (stopReason === "cancelled") return "Stopped at your request.";
  // A `turn.dequeued`: there is no answer at all, early or otherwise.
  if (stopReason === "dequeued") return "Stopped before it started.";
  if (stopReason === "device") return "Sent to the device this session runs on. It runs there, and its answer arrives when the device syncs.";
  if (stopReason === "max_iterations") {
    return "Stopped after reaching the maximum number of steps for one turn.";
  }
  if (stopReason === "length") return "Stopped at the model's output limit.";
  // The server's doing, not the person's or the model's (plan6).
  if (stopReason === "paused") return "Paused while the server was at its resource limit. It continues by itself.";
  if (stopReason === "interrupted") return "Cut off by a server restart. Everything up to here is kept.";
  return null;
}

/** A one-line gloss of a call's arguments, for the collapsed row. */
export function summariseInput(input: unknown): string {
  if (typeof input === "string") return truncate(input);
  if (typeof input !== "object" || input === null) return "";

  const record = input as Record<string, unknown>;
  // The argument a reader wants to see first, by name, before falling back to
  // whatever the tool happens to call it.
  for (const key of ["path", "command", "sql", "pattern", "query", "url", "host", "old_string"]) {
    const value = record[key];
    if (typeof value === "string" && value) return truncate(value);
  }
  for (const value of Object.values(record)) {
    if (typeof value === "string" && value) return truncate(value);
  }
  return "";
}

/**
 * A compaction divider's line: "Context compacted (handoff) · 142k → 31k
 * tokens", with what the provider did not say left out.
 */
export function describeCompaction(part: Pick<CompactionPart, "method" | "tokensBefore" | "tokensAfter">): string {
  const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const what = part.method ? `Context compacted (${part.method})` : "Context compacted";
  const { tokensBefore: before, tokensAfter: after } = part;
  if (before !== null && after !== null) return `${what} · ${k(before)} → ${k(after)} tokens`;
  if (before !== null) return `${what} · from ${k(before)} tokens`;
  return what;
}

export function formatDuration(ms: number | null): string | null {
  if (ms === null) return null;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function truncate(value: string, max = 80): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Closes the parts a response streamed into with the stored message, which
 * is the authority on what they added up to. A kind of block the message
 * has none of keeps what streamed: an empty message was tool calls alone,
 * and a CLI may withhold its thinking from what it stores. With nothing
 * streamed -- a reload -- the blocks become the parts, in their order.
 */
function settleResponse(parts: MessagePart[], content: readonly unknown[]): void {
  const blocks: { kind: "text" | "thinking"; text: string }[] = [];
  for (const raw of content) {
    const block = (typeof raw === "object" && raw !== null ? raw : {}) as { type?: unknown; text?: unknown; thinking?: unknown };
    const kind = block.type === "text" ? "text" : block.type === "thinking" ? "thinking" : null;
    if (!kind) continue;
    const text = String((kind === "text" ? block.text : block.thinking) ?? "");
    if (kind === "thinking" ? !text.trim() : !text) continue;
    const last = blocks.at(-1);
    if (last?.kind === "text" && kind === "text") last.text += text;
    else blocks.push({ kind, text });
  }

  const open = parts.filter((p): p is TextPart | ThinkingPart => (p.kind === "text" || p.kind === "thinking") && p.streaming);
  for (const kind of ["text", "thinking"] as const) {
    const told = blocks.filter((b) => b.kind === kind);
    const streamed = open.filter((p) => p.kind === kind);
    streamed.forEach((part, i) => {
      // More streamed than was stored, or the other way: the last one takes the rest.
      const rest = i === streamed.length - 1 ? told.slice(i) : told.slice(i, i + 1);
      if (told.length > 0) part.text = rest.map((b) => b.text).join(kind === "thinking" ? "\n\n" : "");
    });
    if (streamed.length > 0 || told.length === 0) continue;
    const added = told.map((b): MessagePart => ({ kind: b.kind, text: b.text, streaming: false }));
    // Thoughts come before the prose they led to, when that is already drawn.
    const firstOpen = kind === "thinking" ? parts.findIndex((p) => p.kind === "text" && p.streaming) : -1;
    if (firstOpen >= 0) parts.splice(firstOpen, 0, ...added);
    else if (open.length > 0) parts.push(...added);
  }
  if (open.length === 0) parts.push(...blocks.map((b): MessagePart => ({ kind: b.kind, text: b.text, streaming: false })));
  for (const part of open) part.streaming = false;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (open.includes(part as TextPart) && !(part as TextPart).text) parts.splice(i, 1);
  }
}

/** A slice of a text part: what the model thought, or what it said. */
export interface TextSegment {
  kind: "think" | "answer";
  text: string;
}

/**
 * Splits prose at the `<think>` tags some models write inline.
 *
 * A model served through OpenRouter without native reasoning support puts
 * its thinking in the text itself, fenced as `<think>…</think>`. A `<think>`
 * runs to its `</think>` when there is one.
 *
 * Often there is not. Some providers strip the closing tag -- and the
 * whitespace around it -- on the way out, so what is stored reads
 * "…a concise but thorough answer.This is **BrainPanel** — a…": the thought
 * and the answer glued at a full stop with no space after it, which is
 * something prose never contains otherwise. That seam is the only delimiter
 * left, so an unclosed block ends at the first sentence end followed
 * directly by a capital letter or Markdown opener; with no seam at all it
 * runs to the end of the part. While the part streams that is exactly right,
 * and once settled the reader can still open the dropdown to read whatever
 * stayed folded. A part with no tag at all is one answer segment, whitespace
 * and all.
 *
 * Case-insensitive, and tolerant of a space inside the tag, because the tags
 * are model output rather than markup anyone validated.
 */
export function splitThinking(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const open = /<\s*think\s*>/gi;
  const close = /<\s*\/\s*think\s*>/gi;
  let cursor = 0;

  for (;;) {
    open.lastIndex = cursor;
    const start = open.exec(text);
    if (!start) break;

    if (start.index > cursor) segments.push({ kind: "answer", text: text.slice(cursor, start.index) });

    const from = start.index + start[0].length;
    close.lastIndex = from;
    const end = close.exec(text);
    let thoughtEnd: number;
    let next: number;
    if (end) {
      thoughtEnd = end.index;
      next = end.index + end[0].length;
    } else {
      const seam = findSeam(text, from);
      thoughtEnd = next = seam ?? text.length;
    }
    const thought = text.slice(from, thoughtEnd);
    if (thought.trim()) segments.push({ kind: "think", text: thought });
    cursor = next;
  }

  if (cursor < text.length) segments.push({ kind: "answer", text: text.slice(cursor) });
  // Only whitespace separated two thoughts, or the tag closed on nothing:
  // there is no answer in that, and drawing it would leave an empty bubble.
  return segments.filter((s) => s.kind === "think" || s.text.trim() || segments.length === 1);
}

/**
 * Where a stripped `</think>` used to be: the index just after the first
 * sentence end that a capital letter, a heading, bold, a list or code
 * follows with nothing in between. Null when the text has no such seam.
 */
function findSeam(text: string, from: number): number | null {
  const seam = /[.!?](?=[A-Z#*`\-])/g;
  seam.lastIndex = from;
  const match = seam.exec(text);
  return match ? match.index + 1 : null;
}

/**
 * A turn's cooking time and finish, for the line under its answer.
 *
 * "Cooked for 8m 49s · done 6:42 PM", or "paused", "cut off" or "stopped"
 * for a turn that did not get to finish. Either half is dropped when the event
 * behind it was not seen, and the whole line when neither was.
 *
 * `outstanding` is what the session still has out when this is its newest
 * turn ("1 subagent still working"): the turn replied, but the work is not
 * done, so it says "replied" and what is left rather than "done".
 */
export function describeTiming(
  message: Pick<ChatMessage, "startedAt" | "completedAt" | "stopReason">,
  locale?: string,
  outstanding?: string | null,
): string | null {
  const { startedAt, completedAt } = message;
  const parts: string[] = [];
  if (startedAt !== null && completedAt !== null && completedAt >= startedAt) {
    parts.push(`Cooked for ${formatCookTime(completedAt - startedAt)}`);
  }
  if (completedAt !== null) {
    const time = new Date(completedAt).toLocaleTimeString(locale, {
      hour: "numeric",
      minute: "2-digit",
    });
    const stopped = { paused: "paused", interrupted: "cut off", cancelled: "stopped" }[message.stopReason ?? ""];
    parts.push(`${stopped ?? (outstanding ? "replied" : "done")} ${time}`);
    if (outstanding) parts.push(outstanding);
  }
  return parts.length ? parts.join(" · ") : null;
}

/**
 * When a prompt was sent, for the line under it: "6:42 PM" today, and with
 * the date once it is not -- a conversation picked up next week should say
 * so. Null when the event carried no time. `now` is injectable for tests.
 */
export function describeSent(
  sentAt: number | null,
  locale?: string,
  now: Date = new Date(),
): string | null {
  if (sentAt === null) return null;
  const at = new Date(sentAt);
  const time = at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  if (sameDay) return time;
  const date = at.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${date}, ${time}`;
}

/** `8m 49s`, `49s`, `1h 2m` -- whole units, largest two. */
export function formatCookTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
