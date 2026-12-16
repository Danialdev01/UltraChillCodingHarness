import type { Command, MessageImage, ProviderId, ReasoningEffort } from "@ucch/protocol";
import type { Principal } from "./auth.js";
import type { EventBus } from "./bus.js";
import type { EngineResult } from "./engine.js";

/** The most tasks one queue holds. */
export const SESSION_QUEUE_MAX = 50;
/** How long between tries while the session is busy (a turn, a compaction). */
export const BUSY_RETRY_MS = 3_000;
/** How long a task waits for a busy session before the queue gives up. */
export const BUSY_GIVE_UP_MS = 15 * 60_000;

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
        if (event.type === "agent.turn_completed") {
          if (event.stopReason === "cancelled") settle.reject(new Stopped("cancelled"));
          else settle.resolve();
        } else if (event.type === "agent.turn_failed") settle.reject(new Error(event.error));
        else if (event.type === "turn.dequeued") {
          settle.reject(event.reason === "cancelled" ? new Stopped("cancelled") : new Error("the agent could not start this turn"));
        }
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
