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
/** A session busy without a message, as with a compaction, is asked again this often, this many times. */
const FOLLOWUP_BUSY_MS = 5_000;
const FOLLOWUP_BUSY_TRIES = 24;

/** Tasks failing one after the other before the queue stops: past that, something is wrong with more than a task. */
export const FAILURES_IN_A_ROW = 2;
/** How long a session that looks idle after a restart gets to show that its turn goes on. */
const LOST_TURN_MS = 1_000;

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
  /** Why it stopped before its end, when nobody asked it to. */
  reason?: string;
}

/** A queue as it is kept through a restart. */
export interface SavedQueue {
  view: SessionQueueView;
  /** The messages of the tasks, by task id: gone once the queue has ended. */
  messages: Record<string, { text: string; images?: MessageImage[] }>;
  agent: QueueAgent;
  /** Tasks that failed in a row, up to now. */
  failures: number;
  /** The session's last event before the running task's message went; null when it was not tried yet. */
  sentAfter: number | null;
}

/** Where queues are kept, and what a session's log says happened meanwhile (`session-queue-store.ts`). */
export interface SessionQueueStore {
  /** Every queue still at work, and those that ended lately. */
  load(): Promise<SavedQueue[]>;
  /** Replaces the session's queue, messages and all. */
  create(queue: SavedQueue): Promise<void>;
  /** Everything but the messages; those are deleted once the queue has ended. */
  update(queue: Omit<SavedQueue, "messages" | "agent">): Promise<void>;
  remove(threadId: string): Promise<void>;
  /** The number of the session's last event; -1 before its first. */
  position(threadId: string): Promise<number>;
  /** What says how its turns went, after event `seq`. */
  since(threadId: string, seq: number): Promise<{ seq: number; event: DomainEvent }[]>;
  /** No turn is open, queued, or scheduled to go on. */
  idle(threadId: string): Promise<boolean>;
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
  /** Absent, queues live only as long as the server. */
  store?: SessionQueueStore;
  /**
   * Asked before each task of a queue a restart carried over, since anything may
   * have changed meanwhile: why the task is left out (`skip`), or the queue ends (`stop`).
   */
  recheck?: (threadId: string, taskId: string, userId: string) => Promise<{ skip: string } | { stop: string } | null>;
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
  /** The turn whose checks these are, still to end. */
  turnId: string;
  /** Who that turn ran for. */
  userId: string;
  /** What its checks found; promised when they run on after its end, null when nothing is left to fix. */
  report: string | Promise<string | null>;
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
  failures: number;
  sentAfter: number | null;
  /** Carried over from before a restart. */
  resumed: boolean;
}

/** A person stopped the turn: the queue stops there. */
class Stopped extends Error {}
/** The next task would fail the same way: the queue ends without trying it. */
class Hopeless extends Error {
  constructor(message: string, readonly reason: string) {
    super(message);
  }
}
const REFUSED = "the session took no more messages";
/** The server is going down: whatever happens now is for the next one to look at. */
class Frozen extends Error {}
/** Stopped before its message went: the task was never started. */
class NotStarted extends Error {}

/** How a turn ended, when `event` is its end: with an error unless it finished. */
function turnEnd(event: DomainEvent): { error?: Error } | null {
  // Paused for resources, or tried again after a provider failure: it goes on by itself.
  if (event.type === "agent.turn_completed" && (event.stopReason === "paused" || event.stopReason === "interrupted")) return null;
  if (event.type === "agent.turn_failed" && event.willRetry) return null;
  if (event.type === "thread.resume_cancelled") return { error: event.error ? new Hopeless(event.error, REFUSED) : new Stopped("cancelled") };
  if (event.type === "agent.turn_completed") return event.stopReason === "cancelled" ? { error: new Stopped("cancelled") } : {};
  if (event.type === "agent.turn_failed") {
    return { error: event.limit ? new Hopeless(event.error, "the usage limit was reached") : new Error(event.error) };
  }
  if (event.type === "turn.dequeued") {
    return { error: event.reason === "cancelled" ? new Stopped("cancelled") : new Error("the agent could not start this turn") };
  }
  return null;
}

/**
 * How a task's work ends, told from its session's events: live, or read back
 * from the log after a restart. A turn the supervisor stopped as stuck has
 * not ended it, since its follow-up goes out as the next message.
 */
class TaskWatch {
  readonly done: Promise<void>;
  ended: { error?: Error } | null = null;
  /** Its message, or one after it, reached the session. */
  sent = false;
  /** The last message was let go by a restart before its turn opened. */
  dequeued = false;
  /** Some turn of it finished. */
  finishedOnce = false;
  #settle!: { resolve: () => void; reject: (error: Error) => void };
  #stopped: string | null = null;
  #gaveUp: string | null = null;
  #awaitsFollowUp = false;

  constructor() {
    this.done = new Promise<void>((resolve, reject) => {
      this.#settle = { resolve, reject };
    });
    this.done.catch(() => {});
  }

  /** `replay`: an end already in the log may be followed by another turn there. */
  feed(event: DomainEvent, replay = false): void {
    if (event.type === "user.message") {
      this.sent = true;
      this.dequeued = false;
      this.#awaitsFollowUp = false;
      if (replay) this.ended = null;
      return;
    }
    if (event.type === "agent.supervised") {
      if (event.action === "stopped") this.#stopped = event.turnId;
      if (event.action === "gave_up") this.#gaveUp = event.turnId;
      return;
    }
    if (event.type === "steer.delivered") {
      if (event.mode === "dropped" && this.#awaitsFollowUp) this.#end({ error: new Error("the agent got stuck and was stopped") }, replay);
      return;
    }
    if (event.type === "turn.dequeued" && event.reason === "restart") {
      this.dequeued = true;
      return;
    }
    if (event.type === "agent.turn_completed" && event.stopReason === "cancelled") {
      if (event.turnId === this.#stopped) {
        this.#awaitsFollowUp = true;
        return;
      }
      if (event.turnId === this.#gaveUp) return this.#end({ error: new Error("the agent kept getting stuck and was stopped") }, replay);
    }
    const end = turnEnd(event);
    if (end) this.#end(end, replay);
  }

  #end(end: { error?: Error }, replay: boolean): void {
    this.ended = end;
    if (!end.error) this.finishedOnce = true;
    if (!replay) this.settle();
  }

  /** Lets `done` go with how it ended, if it has. */
  settle(): void {
    if (this.ended?.error) this.#settle.reject(this.ended.error);
    else if (this.ended) this.#settle.resolve();
  }
}

/**
 * Planned tasks run one after the other in one session (`/queue`, and the
 * Planned board's "run one after another"). Each task is linked to the
 * session and sent as a message of its own once the turn before it has
 * ended. A failed task does not stop the ones after it; two in a row do, and
 * so do a cancelled turn, a usage limit and a session that takes no more
 * messages. The tasks not reached stay Planned.
 *
 * Kept in the database: after a restart the queue looks at what became of
 * the task it was on, and goes on from there. One queue per session.
 */
export class SessionQueue {
  #queues = new Map<string, Queue>();
  #followups = new Map<string, Followup>();
  /** Each session's writes, in the order they were made. */
  #saving = new Map<string, Promise<unknown>>();
  #frozen = false;

  constructor(private readonly deps: SessionQueueDeps) {}

  /**
   * The queues of the process before this one, to be shown at once. They go
   * on with `resume`, called when the turns a restart cut off are scheduled.
   */
  async load(): Promise<void> {
    for (const saved of (await this.deps.store?.load()) ?? []) {
      const messages = Object.entries(saved.messages);
      this.#queues.set(saved.view.threadId, {
        view: saved.view,
        texts: new Map(messages.map(([id, message]) => [id, message.text])),
        images: new Map(messages.flatMap(([id, message]) => (message.images?.length ? [[id, message.images] as const] : []))),
        agent: saved.agent,
        principal: principalOf(saved.view.startedBy),
        failures: saved.failures,
        sentAfter: saved.sentAfter,
        resumed: true,
      });
    }
  }

  /** Carries the loaded queues on. Returns how many there are. */
  resume(): number {
    const queues = [...this.#queues.values()].filter((queue) => queue.resumed && this.active(queue.view.threadId));
    for (const queue of queues) void this.#run(queue).catch((error) => this.deps.onError(error, "session queue"));
    return queues.length;
  }

  /**
   * The server is going down. Nothing is sent or saved from here on, so turns
   * it cuts off do not read as cancelled tasks; settles once what was being
   * saved is.
   */
  async freeze(): Promise<void> {
    this.#frozen = true;
    await Promise.all(this.#saving.values());
  }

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
      principal: principalOf(userId),
      failures: 0,
      sentAfter: null,
      resumed: false,
    };
    this.#queues.set(threadId, queue);
    void this.#write(threadId, (store) =>
      store.create({
        ...saved(queue),
        agent,
        messages: Object.fromEntries(tasks.map((t) => [t.taskId, { text: t.text, ...(t.images?.length ? { images: t.images } : {}) }])),
      }),
    );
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
    } else void this.#save(queue);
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
      if (running) {
        queue.view.status = "stopping";
        void this.#save(queue);
      } else this.#finish(queue, "stopped");
      return this.get(threadId);
    }
    if (queue.view.status === "stopping") return this.get(threadId);
    this.#queues.delete(threadId);
    void this.#write(threadId, (store) => store.remove(threadId));
    return null;
  }

  /** Whether the session has a queue still at work. */
  active(threadId: string): boolean {
    const status = this.#queues.get(threadId)?.view.status;
    return status === "running" || status === "stopping";
  }

  /**
   * Sends a failed check's report back to its session once the turn has ended,
   * where no stop hook does. Call it before the turn's end is published: that
   * event is what sends it, and what keeps a queue's next task waiting for it.
   * A promised report is waited for, which holds the queue even with no round
   * left. False when there is nothing to send, or no round left.
   *
   * Sent once: a message that reaches the session first drops it. One the
   * session was too busy for is tried again for up to 2 minutes.
   */
  followUp(request: FollowupRequest): boolean {
    const { threadId, turnId } = request;
    const roundLeft = request.followups < FOLLOWUP_MAX;
    if (typeof request.report === "string" && (!request.report.trim() || !roundLeft)) return false;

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
    const watch = new TaskWatch();
    const settle = (error?: Error) => {
      if (state === "settled") return;
      state = "settled";
      unsubscribe();
      if (this.#followups.get(threadId) === followup) this.#followups.delete(threadId);
      if (error) reject(error);
      else resolve();
    };
    // A person's message meanwhile settles it.
    const waiting = () => state === "waiting";
    const send = async () => {
      const report = typeof request.report === "string" ? request.report : await request.report;
      if (!waiting()) return;
      if (!report?.trim() || !roundLeft) return settle();
      await this.#sleep(FOLLOWUP_GRACE_MS);
      if (!waiting()) return;
      const round = request.followups + 1;
      // Internal: a report that quotes an `@mention` is not asking for a review.
      const principal: Principal = { userId: request.userId, sessionId: "session-followup", scopes: ["exec"], internal: true };
      followupTurns.set(principal, { round, start: request.start });
      for (let tries = 0; ; tries++) {
        state = "sending";
        const result = await this.deps.dispatch(principal, {
          type: "thread.send",
          threadId,
          text: `Automatic follow-up ${round} of ${FOLLOWUP_MAX}: the checks run after your last turn.\n\n${report}`,
          provider: request.agent.provider,
          ...(request.agent.model ? { model: request.agent.model } : {}),
          ...(request.agent.effort ? { effort: request.agent.effort } : {}),
        });
        if (result.ok) return;
        if (result.code !== "conflict") this.deps.onError(new Error(result.message), "session follow-up");
        if (result.code !== "conflict" || tries >= FOLLOWUP_BUSY_TRIES) return settle();
        state = "waiting";
        await this.#sleep(FOLLOWUP_BUSY_MS);
        if (!waiting()) return;
      }
    };
    const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => {
      // Its message, or the one that gets it refused, and then its turn.
      if (state === "sending") {
        watch.feed(event);
        if (watch.ended) settle(watch.ended.error);
        return;
      }
      if (event.type === "user.message") return settle();
      const end = turnEnd(event);
      if (!end) {
        // The turn this follows did not finish: whatever carries it on is checked at its own end.
        const carriedOn = (event.type === "agent.turn_completed" && event.stopReason === "paused") || (event.type === "agent.turn_failed" && event.willRetry);
        if (state === "armed" && carriedOn) settle();
        return;
      }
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
    const { view } = queue;
    // The task a restart found running: what became of it, before anything else.
    let interrupted = queue.resumed ? view.items.find((i) => i.state === "running") : undefined;
    for (;;) {
      if (this.#frozen || this.#queues.get(view.threadId) !== queue) return;
      const item = interrupted ?? (view.status === "running" ? view.items.find((i) => i.state === "waiting") : undefined);
      if (!item) {
        if (view.status === "running") this.#finish(queue, "done");
        else if (view.status === "stopping") this.#finish(queue, "stopped");
        return;
      }
      item.state = "running";
      try {
        if (interrupted && queue.sentAfter !== null) await this.#pickUp(queue, item, queue.sentAfter);
        else {
          if (view.status !== "running") throw new NotStarted();
          if (queue.resumed && (await this.#leftOut(queue, item))) continue;
          await this.#carry(queue, item);
        }
        if (this.#frozen) return;
        item.state = "done";
        queue.failures = 0;
      } catch (error) {
        if (this.#frozen || error instanceof Frozen) return;
        if (error instanceof NotStarted) {
          item.state = "waiting";
          return this.#finish(queue, "stopped");
        }
        item.error = error instanceof Error ? error.message : String(error);
        if (error instanceof Stopped) {
          item.state = "cancelled";
          return this.#finish(queue, "stopped");
        }
        item.state = "failed";
        queue.failures += 1;
        if (error instanceof Hopeless) return this.#finish(queue, "failed", error.reason);
        if (queue.failures >= FAILURES_IN_A_ROW) return this.#finish(queue, "failed", `${FAILURES_IN_A_ROW} tasks failed in a row`);
      } finally {
        interrupted = undefined;
      }
      await this.#save(queue);
    }
  }

  #finish(queue: Queue, status: QueueStatus, reason?: string): void {
    queue.view.status = status;
    queue.view.endedAt = new Date(this.#now()).toISOString();
    if (reason) queue.view.reason = reason;
    for (const item of queue.view.items) if (item.state === "waiting") item.state = "skipped";
    queue.texts.clear();
    queue.images.clear();
    void this.#save(queue);
  }

  /** Whether a carried-over queue's next task is not to run any more; it is then marked so. */
  async #leftOut(queue: Queue, item: QueueItem): Promise<boolean> {
    const refusal = await this.deps.recheck?.(queue.view.threadId, item.taskId, queue.principal.userId);
    if (!refusal) return false;
    if ("stop" in refusal) throw new Hopeless(refusal.stop, refusal.stop);
    item.state = "skipped";
    item.error = refusal.skip;
    await this.#save(queue);
    return true;
  }

  /**
   * The task that was running when the server went down. Its message is sent
   * only if the log has none; otherwise its turn's end is there already, or
   * still to come from the turn that carries it on.
   */
  async #pickUp(queue: Queue, item: QueueItem, sentAfter: number): Promise<void> {
    const { threadId } = queue.view;
    const store = this.deps.store!;
    const again = () => {
      if (queue.view.status !== "running") throw new NotStarted();
      return this.#carry(queue, item);
    };
    const watch = new TaskWatch();
    // Listening before the log is read, so that nothing falls between.
    const heard: { seq: number | null; event: DomainEvent }[] = [];
    let live = false;
    const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ seq, event }) => {
      if (live) watch.feed(event);
      else heard.push({ seq, event });
    });
    try {
      const log = await store.since(threadId, sentAfter);
      const last = log.at(-1)?.seq ?? sentAfter;
      for (const { event } of [...log, ...heard.filter(({ seq }) => seq !== null && seq > last)]) watch.feed(event, true);
      live = true;
      if (!watch.sent) return await again();
      if (watch.dequeued && !watch.ended) {
        // A follow-up's message, after the task's own turn finished: that one counts.
        if (watch.finishedOnce) return;
        return await again();
      }
      watch.settle();
      if (!watch.ended && (await store.idle(threadId))) {
        await this.#sleep(LOST_TURN_MS);
        if (!watch.ended && (await store.idle(threadId))) throw new Error("the server restarted, and the turn could not be carried on");
      }
      await this.#ended(threadId, watch);
    } finally {
      unsubscribe();
    }
  }

  /** The task is not done while its checks are still being fixed. A follow-up's turn may lead to another, set before it ends. */
  async #ended(threadId: string, watch: TaskWatch): Promise<void> {
    await watch.done;
    for (let next; (next = this.#followups.get(threadId)); ) await next.settled;
  }

  async #carry(queue: Queue, item: QueueItem): Promise<void> {
    const { threadId } = queue.view;
    const text = queue.texts.get(item.taskId);
    if (!text) throw new Error("the task's plan is missing");
    const images = queue.images.get(item.taskId);

    const giveUpAt = this.#now() + BUSY_GIVE_UP_MS;
    for (;;) {
      if (this.deps.store) {
        // Saved before the message goes: a restart then finds out whether it did.
        queue.sentAfter = await this.deps.store.position(threadId);
        await this.#save(queue);
      }
      if (this.#frozen) throw new Frozen();
      // A fresh listener per try: a turn that ends while this send is
      // refused is somebody else's, not this task's.
      const watch = new TaskWatch();
      const unsubscribe = this.deps.bus.subscribe({ name: "thread", threadId }, ({ event }) => watch.feed(event));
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
          return await this.#ended(threadId, watch);
        }
        // A turn or a compaction in the session: wait for it, then try again.
        // Refusals that waiting never fixes (a settled session, another harness) end it now.
        if (result.code !== "conflict" || PERMANENT_CONFLICT.test(result.message) || this.#now() >= giveUpAt) {
          throw new Hopeless(result.message, REFUSED);
        }
      } finally {
        unsubscribe();
      }
      // Not sent: whatever the session logs meanwhile is not this task's.
      queue.sentAfter = null;
      await this.#save(queue);
      if (queue.view.status !== "running") throw new NotStarted();
      await this.#sleep(BUSY_RETRY_MS);
      if (queue.view.status !== "running") throw new NotStarted();
    }
  }

  #save(queue: Queue): Promise<void> {
    return this.#write(queue.view.threadId, (store) => store.update(saved(queue)));
  }

  /** One write after the other for a session. One that fails is reported: the queue itself goes on. */
  #write(threadId: string, write: (store: SessionQueueStore) => Promise<void>): Promise<void> {
    const { store } = this.deps;
    if (!store || this.#frozen) return Promise.resolve();
    const next = (this.#saving.get(threadId) ?? Promise.resolve())
      .then(() => write(store))
      .catch((error: unknown) => this.deps.onError(error, "saving a session queue"))
      .finally(() => {
        if (this.#saving.get(threadId) === next) this.#saving.delete(threadId);
      });
    this.#saving.set(threadId, next);
    return next;
  }

  #now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  #sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }
}

const principalOf = (userId: string): Principal => ({ userId, sessionId: "session-queue", scopes: ["read", "write", "exec"] });

/** What `update` keeps, as it is now: the write may come later. */
const saved = (queue: Queue) => ({ view: structuredClone(queue.view), failures: queue.failures, sentAfter: queue.sentAfter });
