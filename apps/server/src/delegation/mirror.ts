import { eq } from "drizzle-orm";
import { threads, type Transaction } from "@ucch/db";
import { DomainEvent, isTransient } from "@ucch/protocol";
import { applyProjection } from "../engine.js";

/**
 * Copying a session that runs on another machine into one here (plan17 D4):
 * the transcript, the live view and the status then work as for any other.
 *
 * What arrives was written by another machine, so only these events are
 * taken, each one checked and pointed at the mirror. Nothing in them may name
 * a session, an account or money here, and none may make this side act: a
 * scheduled resume, for one, would start the session's turn on this machine.
 */
const COPIED: ReadonlySet<string> = new Set([
  "user.message",
  "user.steered",
  "steer.delivered",
  "turn.started",
  "turn.paused",
  "turn.resumed",
  "turn.dequeued",
  "agent.thinking_delta",
  "agent.text_delta",
  "agent.tool_use",
  "agent.tool_progress",
  "agent.tool_result",
  "agent.message",
  "agent.file_diff",
  "agent.turn_diff",
  "agent.permission_requested",
  "agent.permission_resolved",
  "agent.choice_requested",
  "agent.choice_resolved",
  "agent.turn_completed",
  "agent.checks_finished",
  "agent.turn_failed",
  "agent.subagent_started",
  "agent.subagent_routed",
  "agent.subagent_progress",
  "agent.subagent_output",
  "agent.subagent_finished",
  "thread.cancel_requested",
  "thread.compaction_requested",
  "thread.compaction_finished",
  "thread.context_cleared",
  "thread.harness_switch_requested",
  "thread.harness_switched",
  "thread.harness_switch_failed",
]);

const NOTHING = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

/** Whether a host sends this event at all. */
export function isCopied(type: string): boolean {
  return COPIED.has(type);
}

/** One of the host's events as the mirror's, or null when it is not one to copy. */
export function mirrored(raw: unknown, threadId: string): DomainEvent | null {
  if (!raw || typeof raw !== "object" || !COPIED.has(String((raw as { type?: unknown }).type))) return null;
  const parsed = DomainEvent.safeParse({ ...raw, threadId });
  if (!parsed.success) return null;
  const event = parsed.data;
  switch (event.type) {
    case "user.message": {
      const { credentialUserId: _c, agentMessageIds: _a, images: _i, peerReviewId: _p, ...rest } = event;
      return rest;
    }
    case "turn.started": {
      const { credentialUserId: _c, ...rest } = event;
      return rest;
    }
    // The host counts what it spent: here it would be counted twice.
    case "agent.turn_completed":
      return { ...event, usage: NOTHING, costUsd: 0 };
    case "agent.turn_failed": {
      const { usage: _u, costUsd: _c, ...rest } = event;
      return rest;
    }
    // The whole output is kept there, not here.
    case "agent.tool_result": {
      const { outputId: _o, ...rest } = event;
      return rest;
    }
    case "agent.subagent_started": {
      const { childThreadId: _t, childHash: _h, deliberationId: _d, ...rest } = event;
      return rest;
    }
    case "agent.choice_requested": {
      const { childThreadId: _t, ...rest } = event;
      return rest;
    }
    case "thread.harness_switched": {
      const { toProfileId: _p, ...rest } = event;
      return rest;
    }
    default:
      return event;
  }
}

/**
 * The projection of mirrored events. The host decided these, in this order,
 * so a message is never refused here because the mirror's own status is behind.
 */
export async function projectMirror(tx: Transaction, events: readonly DomainEvent[]): Promise<void> {
  for (const event of events) {
    if (isTransient(event.type)) continue;
    if (event.type === "user.message" || event.type === "thread.compaction_requested" || event.type === "thread.harness_switch_requested") {
      await tx.update(threads).set({ status: "idle" }).where(eq(threads.id, event.threadId));
    }
    await applyProjection(tx, [event], null);
  }
}
