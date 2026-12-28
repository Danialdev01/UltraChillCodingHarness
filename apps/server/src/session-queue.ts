import type { Command, DomainEvent, MessageImage, ProviderId, ReasoningEffort } from "@ucch/protocol";
import type { Principal } from "./auth.js";
import type { EventBus } from "./bus.js";
import type { EngineResult } from "./engine.js";

/** The most tasks one queue holds. */
export const SESSION_QUEUE_MAX = 50;
/** How long between tries while the session is busy (a turn, a compaction). */
export const BUSY_RETRY_MS = 3_000;
/** How long a task waits for a busy session before the queue gives up. */
export const BUSY_GIVE_UP_MS = 15 * 60_000;

/** The most automatic follow-ups one message leads to. */
export const FOLLOWUP_MAX = 2;
/** What a person sent as the turn ended goes first: how long a follow-up leaves them. */
export const FOLLOWUP_GRACE_MS = 1_000;

/** A conflict that says to start a new session or thread: it will not clear by waiting. */
const PERMANENT_CONFLICT = /start a new (session|thread)/i;

export type QueueItemState = "waiting" | "running" | "done" | "failed" | "cancelled" | "skipped";
export type QueueStatus = "running" | "stopping" | "stopped" | "done" | "failed";

export interface QueueItem {
  taskId: string;
  title: string;
  state: QueueItemState;
  /** Why it failed or was cancelled. */
  error?: string;
}

/** What the chat shows of a session's queue. */
export interface SessionQueueView {
  threadId: string;
  status: QueueStatus;
  items: QueueItem[];
  startedBy: string;
  startedAt: string;
  /** When the last item finished, or the queue stopped. */
  endedAt: string | null;
}

export interface QueueTask {
  taskId: string;
  title: string;
  /** The message that starts it: the task's plan and its attachments' manifest, written by the browser. */
  text: string;
  /** The task's attached pictures, for the model to look at (`thread.send`'s `images`). */
  images?: MessageImage[];
}

export interface QueueAgent {
  provider: ProviderId;
  model?: string;
  effort?: ReasoningEffort;
}

export interface SessionQueueDeps {
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  bus: Pick<EventBus, "subscribe">;
  /** Links the task to the session and puts it In progress; a reason when it cannot. */
  startTask(taskId: string, threadId: string, userId: string): Promise<string | null>;
  onError(error: unknown, context: string): void;
  /** Overridable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** What a follow-up's turn carries on from the turn it follows. */
export interface FollowupTurn {
  /** Which follow-up this is: 1 to `FOLLOWUP_MAX`. */
  round: number;
  /**
   * Where the work being checked began, before the first of these turns. The
   * follow-up opens on a tree that already fails, and compared with that one
   * every failure would look like an old one.
   */
  start: { tree: string; base: string | null };
}

export interface FollowupRequest {
  threadId: string;
  /** The turn that failed its checks, still to end. */
  turnId: string;
  /** Who that turn ran for. */
  userId: string;
  report: string;
  /** How many follow-ups led to that turn: `followupOf(principal)?.round ?? 0`. */
  followups: number;
  start: FollowupTurn["start"];
  agent: QueueAgent;
}

// By the principal itself: no client can claim to be a follow-up, and
// nothing is left behind once its turn is gone.
const followupTurns = new WeakMap<Principal, FollowupTurn>();

/** The follow-up a turn's principal was made for; undefined for every other message. */
export function followupOf(principal: Principal | undefined): FollowupTurn | undefined {
  return principal && followupTurns.get(principal);
}

/** Settles with the follow-up: dropped, or its turn ended. Rejects as that turn's end would. */
interface Followup {
  settled: Promise<void>;
}

interface Queue {
  view: SessionQueueView;
  texts: Map<string, string>;
  images: Map<string, MessageImage[]>;
  agent: QueueAgent;
  principal: Principal;
}

/** A turn that ended without finishing its work: the queue stops there. */
class Stopped extends Error {}
/** Stopped before its message went: the task was never started. */
class NotStarted extends Error {}

/** How a turn ended, when `event` is its end: with an error unless it finished. */
function turnEnd(event: DomainEvent): { error?: Error } | null {
  // Paused for resources, or tried again after a provider failure: it goes on by itself.
  if (event.type === "agent.turn_completed" && event.stopReason === "paused") return null;
  if (event.type === "agent.turn_failed" && event.willRetry) return null;
  if (event.type === "thread.resume_cancelled") return { error: event.error ? new Error(event.error) : new Stopped("cancelled") };
  if (event.type === "agent.turn_completed") return event.stopReason === "cancelled" ? { error: new Stopped("cancelled") } : {};
  if (event.type === "agent.turn_failed") return { error: new Error(event.error) };
  if (event.type === "turn.dequeued") {
    return { error: event.reason === "cancelled" ? new Stopped("cancelled") : new Error("the agent could not start this turn") };
  }
  return null;
}

/**
 * Planned tasks run one after the other in one session (`/queue`, and the
 * Planned board's "run one after another"). Each task is linked to the
 * session and sent as a message of its own once the turn before it has
 * ended; a cancelled or failed turn stops the queue, so nothing runs on top
 * of work that went wrong.
 *
 * Kept in memory: a restart of the server ends every queue, and the tasks
 * not reached stay Planned. One queue per session.
 */
export class SessionQueue {
  #queues = new Map<string, Queue>();
  #followups = new Map<string, Followup>();

  constructor(private readonly deps: SessionQueueDeps) {}

  get(threadId: string): SessionQueueView | null {
    const queue = this.#queues.get(threadId);
    return queue ? structuredClone(queue.view) : null;
  }

  /** Starts a queue in the session; refused while one is still running there. */
  start(threadId: string, userId: string, tasks: readonly QueueTask[], agent: QueueAgent): SessionQueueView | string {
    const current = this.#queues.get(threadId);
    if (current && (current.view.status === "running" || current.view.status === "stopping")) {
      return "this session is already running a queue";
    }
    if (tasks.length === 0) return "pick at least one task";
    if (tasks.length > SESSION_QUEUE_MAX) return `a queue holds at most ${SESSION_QUEUE_MAX} tasks`;
    const ids = new Set(tasks.map((t) => t.taskId));
    if (ids.size !== tasks.length) return "a task is in the queue twice";

    const queue: Queue = {
      view: {
        threadId,
        status: "running",
        items: tasks.map((t) => ({ taskId: t.taskId, title: t.title, state: "waiting" })),
        startedBy: userId,
        startedAt: new Date(this.#now()).toISOString(),
        endedAt: null,
      },
      texts: new Map(tasks.map((t) => [t.taskId, t.text])),
      images: new Map(tasks.flatMap((t) => (t.images?.length ? [[t.taskId, t.images] as const] : []))),
      agent,
      principal: { userId, sessionId: "session-queue", scopes: ["read", "write", "exec"] },
    };
    this.#queues.set(threadId, queue);
    void this.#run(queue).catch((error) => this.deps.onError(error, "session queue"));
    return this.get(threadId)!;
  }

  /**
   * The waiting tasks in a new order. Waiting tasks left out of `order` are
   * taken off the queue; ids that are not waiting are refused.
   */
  reorder(threadId: string, order: readonly string[]): SessionQueueView | string {
    const queue = this.#queues.get(threadId);
    if (!queue) return "this session has no queue";
    const waiting = queue.view.items.filter((i) => i.state === "waiting");
    const byId = new Map(waiting.map((i) => [i.taskId, i]));
    if (new Set(order).size !== order.length) return "a task is in the order twice";
    if (order.some((id) => !byId.has(id))) return "only tasks still waiting can be moved";
    const settled = queue.view.items.filter((i) => i.state !== "waiting");
    queue.view.items = [...settled, ...order.map((id) => byId.get(id)!)];
    for (const item of waiting) {
      if (order.includes(item.taskId)) continue;
      queue.texts.delete(item.taskId);
      queue.images.delete(item.taskId);
    }
    if (queue.view.status === "running" && !queue.view.items.some((i) => i.state === "waiting" || i.state === "running")) {
      this.#finish(queue, "done");
    }
    return this.get(threadId)!;
  }

  /**
   * Stops after the task running now; the rest stay Planned. A finished
   * queue is cleared instead.
   */
  stop(threadId: string): SessionQueueView | null {
    const queue = this.#queues.get(threadId);
    if (!queue) return null;
    if (queue.view.status === "running") {
      const running = queue.view.items.some((i) => i.state === "running");
      if (running) queue.view.status = "stopping";
      else this.#finish(queue, "stopped");
      return this.get(threadId);
    }
    if (queue.view.status === "stopping") return this.get(threadId);
    this.#queues.delete(threadId);
    return null;
  }

  /** Whether the session has a queue still at work. */
  active(threadId: string): boolean {
    const status = this.#queues.get(threadId)?.view.status;
    return status === "running" || status === "stopping";
  }

  /**
   * Sends a failed check's report back to its session once the turn has ended,
   * for a harness with no stop hook. Call it before the turn's end is
   * published: that event is what sends it, and what keeps a queue's next task
   * waiting for it. False when there is nothing to send, or no round left.
   *
   * Sent once, never retried: a message that reaches the session first, or
   * whatever else has it busy, drops the follow-up.
   */
  followUp(request: FollowupRequest): boolean {
    const { threadId, turnId } = request;
    if (!request.report.trim() || request.followups >= FOLLOWUP_MAX) return false;

    let state: "armed" | "waiting" | "sending" | "settled" = "armed";
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const followup: Followup = {
      settled: new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
    };
    followup.settled.catch(() => {});
    const settle = (error?: Error) => {
      if (state === "settled") return;
      state = "settled";
      unsubscribe();
      if (this.#followups.get(threadId) === followup) this.#followups.delete(threadId);
      if (error) reject(error);
      else resolve();
    };
    const send = async () => {
      await this.#sleep(FOLLOWUP_GRACE_MS);
      if (state !== "waiting") return;
      state = "sending";
      const round = request.followups + 1;
      // Internal: a report that quotes an `@mention` is not asking for a review.
      const principal: Principal = { userId: request.userId, sessionId: "session-followup", scopes: ["exec"], internal: true };
      followupTurns.set(principal, { round, start: request.start });
      const result = await this.deps.dispatch(principal, {
        type: "thread.send",
        threadId,
        text: `Automatic follow-up ${round} of ${FOLLOWUP_MAX}: the checks run after your last turn.\n\n${request.report}`,
        provider: request.agent.provider,
        ...(request.agent.model ? { model: request.agent.model } : {}),
        ...(request.agent.effort ? { effort: request.agent.effort } : {}),
      });
      if (result.ok) return;
      if (result.code !== "conflict") this.deps.onError(new Error(result.message), "session follow-up");
      settle();
    };
    const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => {
      if (event.type === "user.message") {
        // While sending it is this one, or the one that gets it refused.
        if (state !== "sending") settle();
        return;
      }
      const end = turnEnd(event);
      if (!end) {
        // The turn this follows did not finish: whatever carries it on is checked at its own end.
        const carriedOn = (event.type === "agent.turn_completed" && event.stopReason === "paused") || (event.type === "agent.turn_failed" && event.willRetry);
        if (state === "armed" && carriedOn) settle();
        return;
      }
      if (state === "sending") return settle(end.error);
      const finished = event.type === "agent.turn_completed" && event.turnId === turnId && event.stopReason !== "paused";
      if (state !== "armed" || end.error || !finished) return settle();
      state = "waiting";
      void send().catch((error: unknown) => {
        this.deps.onError(error, "session follow-up");
        settle();
      });
    });
    this.#followups.set(threadId, followup);
    return true;
  }

  async #run(queue: Queue): Promise<void> {
    for (;;) {
      if (this.#queues.get(queue.view.threadId) !== queue) return;
      if (queue.view.status !== "running") {
        if (queue.view.status === "stopping") this.#finish(queue, "stopped");
        return;
      }
      const item = queue.view.items.find((i) => i.state === "waiting");
      if (!item) return this.#finish(queue, "done");
      item.state = "running";
      try {
        await this.#carry(queue, item);
        item.state = "done";
      } catch (error) {
        if (error instanceof NotStarted) {
          item.state = "waiting";
          return this.#finish(queue, "stopped");
        }
        const message = error instanceof Error ? error.message : String(error);
        item.state = error instanceof Stopped && message === "cancelled" ? "cancelled" : "failed";
        item.error = message;
        return this.#finish(queue, item.state === "cancelled" ? "stopped" : "failed");
      }
    }
  }

  #finish(queue: Queue, status: QueueStatus): void {
    queue.view.status = status;
    queue.view.endedAt = new Date(this.#now()).toISOString();
    for (const item of queue.view.items) if (item.state === "waiting") item.state = "skipped";
  }

  async #carry(queue: Queue, item: QueueItem): Promise<void> {
    const { threadId } = queue.view;
    const text = queue.texts.get(item.taskId);
    if (!text) throw new Error("the task's plan is missing");
    const images = queue.images.get(item.taskId);

    const giveUpAt = this.#now() + BUSY_GIVE_UP_MS;
    for (;;) {
      // A fresh listener per try: a turn that ends while this send is
      // refused is somebody else's, not this task's.
      let settle!: { resolve: () => void; reject: (error: Error) => void };
      const done = new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
      done.catch(() => {});
      const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => {
        const end = turnEnd(event);
        if (end?.error) settle.reject(end.error);
        else if (end) settle.resolve();
      });
      try {
        const result = await this.deps.dispatch(queue.principal, {
          type: "thread.send",
          threadId,
          text,
          provider: queue.agent.provider,
          ...(queue.agent.model ? { model: queue.agent.model } : {}),
          ...(queue.agent.effort ? { effort: queue.agent.effort } : {}),
          ...(images?.length ? { images } : {}),
        });
        if (result.ok) {
          // Its message went: linked to the session, In progress.
          const refused = await this.deps.startTask(item.taskId, threadId, queue.principal.userId).catch((e: unknown) =>
            e instanceof Error ? e.message : String(e),
          );
          if (refused) this.deps.onError(new Error(refused), `session queue: linking task ${item.taskId}`);
          await done;
          // The task is not done while its checks are still being fixed. A
          // follow-up's turn may lead to another, set before it ends.
          for (let next; (next = this.#followups.get(threadId)); ) await next.settled;
          return;
        }
        // A turn or a compaction in the session: wait for it, then try again.
        // Refusals that waiting never fixes (a settled session, another harness) end it now.
        if (result.code !== "conflict" || PERMANENT_CONFLICT.test(result.message) || this.#now() >= giveUpAt) {
          throw new Error(result.message);
        }
      } finally {
        unsubscribe();
      }
      if (queue.view.status !== "running") throw new NotStarted();
      await this.#sleep(BUSY_RETRY_MS);
      if (queue.view.status !== "running") throw new NotStarted();
    }
  }

  #now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  #sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }
}
