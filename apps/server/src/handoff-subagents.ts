import { and, eq } from "drizzle-orm";
import { agentRuns, type Database } from "@ucch/db";
import { isSubscription, subagentModel, type CatalogueModel, type DomainEvent, type ProviderId } from "@ucch/protocol";
import { harnessLabel } from "./choices.js";
import { maskSecrets } from "./log-redact.js";

/** The most subagents a brief lists, and how much of each one's task and last words. */
const MAX_LISTED = 12;
const TASK_CHARS = 2_000;
const RESULT_CHARS = 600;

type Started = Extract<DomainEvent, { type: "agent.subagent_started" }>;

export interface SubagentHandover {
  /** What the session runs on next. */
  provider: ProviderId;
  /** That harness's models, when it lists them. */
  models?: readonly CatalogueModel[] | undefined;
  /** The child sessions still running: the server carries those on itself. */
  running: ReadonlySet<string>;
}

/** The most random delay added to a resume at a usage limit's reset (plan15 L3b). */
export const LIMIT_RESUME_JITTER_MS = 60_000;

/**
 * When a session waiting out a usage limit goes on: the reset, plus up to
 * `LIMIT_RESUME_JITTER_MS` at random, so sessions limited together do not
 * all start at once against a plan that has only just reset.
 */
export function limitResumeAt(reset: string, random: () => number = Math.random): string {
  return new Date(Date.parse(reset) + Math.floor(Math.min(Math.max(random(), 0), 0.999_999) * LIMIT_RESUME_JITTER_MS)).toISOString();
}

/**
 * The `ucch_agent` runs still open -- of one parent, or (no parent) every
 * one: which children a switch's brief names as still running, and which a
 * restart has to continue or fail (`AgentMessaging.recover`, plan15 L3a).
 */
export function openSubagentRuns(db: Database, filter: { parentThreadId?: string; background?: boolean } = {}) {
  return db
    .select()
    .from(agentRuns)
    .where(and(
      eq(agentRuns.status, "running"),
      filter.parentThreadId ? eq(agentRuns.parentThreadId, filter.parentThreadId) : undefined,
      filter.background !== undefined ? eq(agentRuns.background, filter.background) : undefined,
    ));
}

/**
 * What a switch's brief says of the subagents a usage limit cut short: the
 * harness being left stopped them with its turn, so the one taking over has
 * to start them again, each on a model it has that is as strong as the old
 * one. Those still running are named too, so nobody starts them twice.
 * Null when the limit stopped none.
 *
 * Read off the log rather than left to the model that writes the brief: it
 * sees a clipped transcript, and may not mention them.
 */
export function subagentsToRecreate(events: readonly DomainEvent[], target: SubagentHandover): string | null {
  const turn = events.findLast((event) => event.type === "turn.started");
  const started: Started[] = [];
  const models = new Map<string, { provider: ProviderId; model: string | null }>();
  const finished = new Map<string, Extract<DomainEvent, { type: "agent.subagent_finished" }>>();
  const inputs = new Map<string, Record<string, unknown>>();
  for (const event of events) {
    // A reviewer's or the council's are the server's to run.
    if (event.type === "agent.subagent_started" && !event.deliberationId) started.push(event);
    else if (event.type === "agent.subagent_routed") models.set(event.subagentId, event);
    else if (event.type === "agent.subagent_finished") finished.set(event.subagentId, event);
    else if (event.type === "agent.tool_use" && typeof event.input === "object" && event.input !== null) {
      inputs.set(event.toolUseId, event.input as Record<string, unknown>);
    }
  }

  const running: string[] = [];
  const stopped: string[] = [];
  for (const one of started) {
    const name = `"${one.description ?? one.agent}"`;
    if (one.childThreadId && target.running.has(one.childThreadId)) {
      running.push(`- ${name} (session ${one.childThreadId})`);
      continue;
    }
    const end = finished.get(one.subagentId);
    // One an earlier turn lost is that turn's history.
    if (end?.status === "completed" || turn?.type !== "turn.started" || one.turnId !== turn.turnId) continue;
    const input = one.parentToolUseId ? inputs.get(one.parentToolUseId) : undefined;
    const routed = models.get(one.subagentId);
    const model = routed?.model ?? end?.model ?? one.model ?? text(input?.model);
    const task = text(input?.prompt) ?? text(input?.task);
    const lines = [`- ${name}${model ? `, which ran on ${model}` : ""}. ${runOn(target, model)}`];
    if (task) lines.push(`  Its task: ${clip(task, TASK_CHARS)}`);
    if (end?.result) lines.push(`  It last said: ${clip(end.result, RESULT_CHARS)}`);
    stopped.push(lines.join("\n"));
  }
  if (stopped.length === 0 && running.length === 0) return null;
  const parts: string[] = [];
  if (stopped.length > 0) {
    parts.push(
      "## Subagents to start again",
      "The usage limit stopped these before they finished. Start each again before going on, giving it its task and what is already done: check the working tree first, since it may hold part of their work.",
      ...stopped.slice(0, MAX_LISTED),
      ...(stopped.length > MAX_LISTED ? [`(${stopped.length - MAX_LISTED} more are not listed.)`] : []),
    );
  }
  if (running.length > 0) {
    parts.push("## Subagents still running", "These carry on by themselves and will report back. Do not start them again.", ...running.slice(0, MAX_LISTED));
  }
  return maskSecrets(parts.join("\n"));
}

/** The model to start one again on, from what it ran on. */
function runOn(target: SubagentHandover, model: string | null | undefined): string {
  if (!isSubscription(target.provider)) return "Name no model: the server picks one.";
  const next = subagentModel(target.provider, "standard", model ?? null, target.models);
  return next ? `Use ${next}.` : `Use ${harnessLabel(target.provider)}'s default model.`;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function clip(value: string, chars: number): string {
  const line = value.trim().replace(/\s*\n\s*/g, " ");
  return line.length > chars ? `${line.slice(0, chars)} […]` : line;
}
