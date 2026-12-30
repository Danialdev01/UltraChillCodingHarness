import type { OpenAsk, OpenAsks } from "@ucch/db";
import { PLAN_CLOSE, planQuestionsIn, proposedPlanIn, QUESTIONS_CLOSE, type DomainEvent } from "@ucch/protocol";

/** A turn's own card once it ended; a new message or switch overtakes it, as in the chat. */
const LIMIT_CARDS: ReadonlySet<string> = new Set(["harness_limit", "provider_down"]);
/** Why a run waits for the person, rather than for a limit, the server or a restart. */
const RUN_ASKS: ReadonlySet<string> = new Set(["question", "budget", "no_progress", "needs_person"]);

/**
 * What a session waits on its person for, after one more event: approvals,
 * choice cards, a draft's questions or plan, and a run that needs them.
 * Null when there is nothing to keep. The same object when nothing changed.
 *
 * The rules are the chat's (`chat-messages.ts`): it shows a card for exactly
 * these. Kept with the thread (`threads.open_asks`) by the engine's
 * projection, and followed live by `ProjectActivityPublisher`.
 */
export function reduceAsks(asks: OpenAsks | null, event: DomainEvent): OpenAsks | null {
  const add = (ask: OpenAsk) => next(asks, [...(asks?.open ?? []).filter((open) => open.id !== ask.id), ask]);
  const keep = (test: (ask: OpenAsk) => boolean) => next(asks, (asks?.open ?? []).filter(test));

  switch (event.type) {
    case "agent.permission_requested":
      return add({ id: event.requestId, kind: "permission" });
    case "agent.choice_requested":
      return add({ id: event.requestId, kind: LIMIT_CARDS.has(event.kind) ? "limit" : "choice" });
    case "agent.permission_resolved":
    case "agent.choice_resolved":
      return keep((ask) => ask.id !== event.requestId);
    case "run.waiting":
      return RUN_ASKS.has(event.reason) ? add({ id: event.runId, kind: "run" }) : keep((ask) => ask.id !== event.runId);
    case "run.resumed":
    case "run.paused":
    case "run.finished":
    case "run.session_started":
      return keep((ask) => ask.id !== event.runId);
    case "agent.message": {
      const text = planText(event);
      if (!text) return asks;
      // A run repeating the plan it carries out proposes nothing.
      const plan = !asks?.runningPlan && proposedPlanIn(text);
      return plan || planQuestionsIn(text) ? add({ id: event.turnId, kind: "plan" }) : asks;
    }
    // The person's reply, whatever it says, answers a plan or its questions.
    case "user.message": {
      const { open } = keep((ask) => ask.kind !== "plan" && ask.kind !== "limit") ?? { open: [] };
      const runningPlan = event.plan === "run";
      if (open.length === (asks?.open.length ?? 0) && runningPlan === Boolean(asks?.runningPlan)) return asks;
      return open.length || runningPlan ? { open, ...(runningPlan ? { runningPlan } : {}) } : null;
    }
    case "thread.harness_switch_requested":
      return keep((ask) => ask.kind !== "limit");
    case "turn.started":
      return keep((ask) => ask.kind === "run");
    case "agent.turn_completed":
      return keep((ask) => ask.kind !== "permission");
    // The chat offers no plan from an answer that ended in an error.
    case "agent.turn_failed":
      return keep((ask) => ask.kind !== "permission" && ask.kind !== "plan");
    case "thread.context_cleared":
      return keep((ask) => ask.kind !== "plan");
    // Carried on in another session, which has the question now.
    case "thread.handed_off":
      return event.threadId === event.fromThreadId ? keep((ask) => ask.kind !== "plan" && ask.kind !== "limit") : asks;
    default:
      return asks;
  }
}

/** Whether `reduceAsks` can change anything for this event, so the projection reads no row for the rest. */
export function touchesAsks(event: DomainEvent): boolean {
  if (event.type === "agent.message") return planText(event) !== null;
  return ASK_EVENTS.has(event.type);
}

const ASK_EVENTS: ReadonlySet<DomainEvent["type"]> = new Set([
  "agent.permission_requested",
  "agent.permission_resolved",
  "agent.choice_requested",
  "agent.choice_resolved",
  "run.waiting",
  "run.resumed",
  "run.paused",
  "run.finished",
  "run.session_started",
  "user.message",
  "thread.harness_switch_requested",
  "turn.started",
  "agent.turn_completed",
  "agent.turn_failed",
  "thread.context_cleared",
  "thread.handed_off",
]);

/** Whether the session waits for its person now. A plan counts once its turn has ended: until then it is being written. */
export function awaitsPerson(asks: OpenAsks | null | undefined, inTurn: boolean): boolean {
  return Boolean(asks?.open.some((ask) => !inTurn || (ask.kind !== "plan" && ask.kind !== "limit")));
}

function next(asks: OpenAsks | null, open: OpenAsk[]): OpenAsks | null {
  const before = asks?.open ?? [];
  if (open.length === before.length && open.every((ask, i) => ask.id === before[i]!.id && ask.kind === before[i]!.kind)) return asks;
  if (asks?.runningPlan) return { open, runningPlan: true };
  return open.length ? { open } : null;
}

/** A message's text when it closes a plan or a questions block, else null. */
function planText(event: Extract<DomainEvent, { type: "agent.message" }>): string | null {
  const text = event.content
    .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
    .join("");
  return text.includes(PLAN_CLOSE) || text.includes(QUESTIONS_CLOSE) ? text : null;
}
