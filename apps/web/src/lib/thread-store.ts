import { THREAD_WINDOW } from "@ucch/protocol/plain";
import type { DomainEvent, QueueReason } from "@ucch/protocol";
import type { ClientEvent } from "./client";
import { frameBatcher } from "./next-frame";

/**
 * One conversation's events, as the chat draws them.
 *
 * The client's own history is a capped window over everything the socket
 * hears, and a long answer used to stream into it a token at a time: every
 * delta took a row, so the answer pushed the user's own message and the
 * tool calls before it out of the window, and back only on reload. Here the
 * two kinds are kept apart.
 *
 * - **Durable**: the thread's logged events, sorted by sequence, each once
 *   (an event comes as the ack to the command that caused it and again as a
 *   push), and at most `THREAD_WINDOW` of them -- what the server replays.
 * - **Runs**: streamed tokens, and `agent.retry`, which are never logged.
 *   Consecutive deltas of one kind and turn are folded into one run, kept
 *   where it streamed: after the newest durable event at the time. A long
 *   answer is one run, not thousands of rows.
 *
 * Runs outlive their turn: a turn's thinking is never logged, so its run is
 * all there is to show, and an iteration whose `agent.message` came back
 * empty is drawn from what streamed. A run goes when the durable event it
 * follows leaves the window. A turn still open when the socket drops loses
 * its runs (`reset`): what streamed meanwhile is gone, and the logged
 * message replaces the lot once it lands.
 *
 * `rows` is what `toMessages` reads -- the durable events with each run
 * where it streamed, as the interleaved deltas it used to read. Split for
 * the chat, which folds the settled part once and redraws only the turn
 * that is streaming (`overlayLive`): `durable` is that without the runs of
 * turns still open, and `live` is each open turn's own events with its
 * runs. Two versions say what changed: `durableVersion` for the log and
 * for the runs of finished turns, `liveVersion` for the runs of turns still
 * open. Listeners hear at most once a frame.
 *
 * `queued` is how many turns are ahead of the thread's sent message while
 * it waits for the server to have a slot (`agent.queued`), and null once
 * its turn starts or is dropped. Live state too: it changes `liveVersion`.
 *
 * A long thread's newest turns arrive first and the older ones after, from
 * the newest of them back (`backfill`); `backfilling` while some are still to
 * come. They only add to the log: an old turn starting says nothing about
 * the one waiting now.
 *
 * `contextUsage` is the provider's newest measure of how full the context
 * is (`context.usage`): live while a turn runs, and the reading the server
 * keeps with the thread, sent after the replay, when the page opens. Null
 * when there is none, and again after a clear or a harness switch. Live
 * state as well; a newer one replaces it.
 */
export class ThreadStore {
  readonly threadId: string;
  #durable: ClientEvent[] = [];
  #seqs = new Set<number>();
  #runs: Run[] = [];
  /** Turns that have ended: their runs no longer change. */
  #ended = new Set<string>();
  #queued: number | null = null;
  /** What holds the waiting turn back, as the server last said; null when none waits or it did not say. */
  #queueReason: QueueReason | null = null;
  /** The wait is a started turn's, held back by the server's limits (`agent.queued`'s `held`). */
  #queueHeld = false;
  /** Sent messages the server has not acknowledged yet (`addPending`). */
  #pending: readonly ClientEvent[] = [];
  #contextUsage: ContextUsageEvent | null = null;
  #backfilling = false;
  #durableVersion = 0;
  #liveVersion = 0;
  #rows: { durable: number; live: number; rows: readonly ClientEvent[] } | null = null;
  #settled: { durable: number; rows: readonly ClientEvent[] } | null = null;
  #live: { durable: number; live: number; turns: readonly LiveTurn[] } | null = null;
  #listeners = new Set<() => void>();
  #notify = frameBatcher(() => {
    for (const listener of this.#listeners) listener();
  });
  readonly #window: number;

  constructor(threadId: string, options: { window?: number } = {}) {
    this.threadId = threadId;
    this.#window = options.window ?? THREAD_WINDOW;
  }

  get durableVersion(): number {
    return this.#durableVersion;
  }

  get liveVersion(): number {
    return this.#liveVersion;
  }

  /** Turns ahead of the thread's waiting one; null when none is waiting. */
  get queued(): number | null {
    return this.#queued;
  }

  /** Why the thread's waiting turn has not started (`agent.queued`'s reason); null when none waits. */
  get queueReason(): QueueReason | null {
    return this.#queueReason;
  }

  /** Whether the waiting turn has started and is held back by the server's limits, rather than not started yet. */
  get queueHeld(): boolean {
    return this.#queueHeld;
  }

  /** The provider's newest measure of the context, or null. */
  get contextUsage(): ContextUsageEvent | null {
    return this.#contextUsage;
  }

  /** Whether older history is still to come. */
  get backfilling(): boolean {
    return this.#backfilling;
  }

  /** Older events, put before what is here, and whether they were the last of the history. */
  backfill(older: readonly ClientEvent[], done: boolean): void {
    if (this.#backfilling === done) {
      this.#backfilling = !done;
      this.#notify.schedule();
    }
    const fresh = older.filter(
      (row) => row.seq !== null && "threadId" in row.event && row.event.threadId === this.threadId && !this.#seqs.has(row.seq),
    );
    const merged = [...fresh, ...this.#durable].sort((a, b) => a.seq! - b.seq!);
    // Never more than the window, and the newest are what it keeps.
    const kept = merged.slice(-this.#window);
    if (fresh.length === 0 || kept.length === this.#durable.length) return;
    this.#durable = kept;
    this.#seqs = new Set(kept.map((row) => row.seq!));
    for (const { event } of fresh) {
      if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") this.#ended.add(event.turnId);
    }
    this.#changed("durable");
  }

  /** Takes one event as the client heard it; anything not of this thread is ignored. */
  push(row: ClientEvent): void {
    const event = row.event;
    if (!("threadId" in event) || event.threadId !== this.threadId) return;
    if (row.seq !== null) {
      // The provider's last measure was of the context a clear just emptied,
      // or of the session a switch left behind (plan2 §1.6).
      if ((event.type === "thread.context_cleared" || event.type === "thread.harness_switched") && this.#contextUsage) {
        this.#contextUsage = null;
        this.#changed("live");
      }
      this.#pushDurable(row, row.seq);
    } else if (event.type === "agent.queued") {
      const reason = event.reason ?? null;
      const held = event.held === true;
      if (this.#queued === event.ahead && this.#queueReason === reason && this.#queueHeld === held) return;
      this.#queued = event.ahead;
      this.#queueReason = reason;
      this.#queueHeld = held;
      this.#changed("live");
    } else if (event.type === "agent.admitted") {
      // A held turn has room again: the agent goes on.
      if (this.#queued === null) return;
      this.#queued = null;
      this.#queueReason = null;
      this.#queueHeld = false;
      this.#changed("live");
    } else if (event.type === "context.usage") {
      this.#contextUsage = event;
      this.#changed("live");
    } else if (LIVE.has(event.type)) this.#pushRun(row);
  }

  /**
   * A message sent but not yet acknowledged, drawn at the end of the log at
   * once instead of after the server's checks and write. Returns the undo:
   * the sender calls it once the ack (which brings the stored message, ahead
   * of the dispatch's own promise) or a refusal is back.
   */
  addPending(event: Extract<DomainEvent, { type: "user.message" }>): () => void {
    const row: ClientEvent = { seq: null, event, receivedAt: Date.now() };
    this.#pending = [...this.#pending, row];
    this.#changed("durable");
    return () => {
      if (!this.#pending.includes(row)) return;
      this.#pending = this.#pending.filter((pending) => pending !== row);
      this.#changed("durable");
    };
  }

  /** Back from a drop: the runs of turns still open are missing what streamed meanwhile. */
  reset(): void {
    const kept = this.#runs.filter((run) => this.#ended.has(run.turnId));
    if (kept.length === this.#runs.length) return;
    this.#runs = kept;
    this.#changed("live");
  }

  /** For `useSyncExternalStore`: called at most once a frame after anything changes. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** The durable events with each run where it streamed. Unchanged until something is. */
  get rows(): readonly ClientEvent[] {
    const cached = this.#rows;
    if (cached && cached.durable === this.#durableVersion && cached.live === this.#liveVersion) return cached.rows;
    const rows = this.#withPending(this.#merge(this.#durable, this.#runs));
    this.#rows = { durable: this.#durableVersion, live: this.#liveVersion, rows };
    return rows;
  }

  /** `rows` without the runs of turns still open. Changes with `durableVersion` only. */
  get durable(): readonly ClientEvent[] {
    const cached = this.#settled;
    if (cached && cached.durable === this.#durableVersion) return cached.rows;
    const rows = this.#withPending(this.#merge(
      this.#durable,
      this.#runs.filter((run) => this.#ended.has(run.turnId)),
    ));
    this.#settled = { durable: this.#durableVersion, rows };
    return rows;
  }

  /** Each open turn that has streamed: its own durable events with its runs, in order. */
  get live(): readonly LiveTurn[] {
    const cached = this.#live;
    if (cached && cached.durable === this.#durableVersion && cached.live === this.#liveVersion) return cached.turns;
    const open = [...new Set(this.#runs.filter((run) => !this.#ended.has(run.turnId)).map((run) => run.turnId))];
    const turns = open.map((turnId) => ({
      turnId,
      rows: this.#merge(
        this.#durable.filter((row) => "turnId" in row.event && row.event.turnId === turnId),
        this.#runs.filter((run) => run.turnId === turnId),
      ),
    }));
    this.#live = { durable: this.#durableVersion, live: this.#liveVersion, turns };
    return turns;
  }

  /** Stops notifying: the chat moved to another thread or went away. */
  dispose(): void {
    this.#notify.cancel();
    this.#listeners.clear();
  }

  #pushDurable(row: ClientEvent, seq: number): void {
    if (this.#seqs.has(seq)) return;
    // Older than the whole window: already let go of, not to be let back.
    if (this.#durable.length >= this.#window && seq < (this.#durable[0]!.seq ?? -1)) return;
    this.#seqs.add(seq);
    // In order nearly always; a late ack is put back where it belongs.
    let at = this.#durable.length;
    while (at > 0 && (this.#durable[at - 1]!.seq ?? -1) > seq) at--;
    this.#durable.splice(at, 0, row);

    const event = row.event;
    let liveChanged = false;
    // The wait is over: the turn opened, or it never will.
    if ((event.type === "turn.started" || event.type === "turn.dequeued") && this.#queued !== null) {
      this.#queued = null;
      this.#queueReason = null;
      this.#queueHeld = false;
      liveChanged = true;
    }
    if ((event.type === "agent.turn_completed" || event.type === "agent.turn_failed") && !this.#ended.has(event.turnId)) {
      this.#ended.add(event.turnId);
      liveChanged = this.#runs.some((run) => run.turnId === event.turnId);
    }

    if (this.#durable.length > this.#window) {
      const dropped = this.#durable.splice(0, this.#durable.length - this.#window);
      for (const old of dropped) this.#seqs.delete(old.seq!);
      // A run follows a durable event; once that has gone, so has it.
      const first = this.#durable[0]!.seq!;
      this.#runs = this.#runs.filter((run) => run.after >= first);
    }
    this.#changed("durable");
    if (liveChanged) this.#changed("live");
  }

  #pushRun(row: ClientEvent): void {
    const event = row.event as LiveEvent;
    const after = this.#durable.at(-1)?.seq ?? -1;
    const last = this.#runs.at(-1);
    if (
      last &&
      last.after === after &&
      (event.type === "agent.text_delta" || event.type === "agent.thinking_delta") &&
      last.row.event.type === event.type &&
      last.turnId === event.turnId
    ) {
      const merged = last.row.event as Extract<LiveEvent, { text: string }>;
      last.row = { ...last.row, event: { ...merged, text: merged.text + event.text } };
    } else if (
      last &&
      last.after === after &&
      event.type === "agent.subagent_progress" &&
      last.row.event.type === event.type &&
      last.row.event.subagentId === event.subagentId
    ) {
      // Only the latest line is drawn, so a busy subagent keeps one run, not one a second.
      last.row = row;
    } else if (
      last &&
      last.after === after &&
      event.type === "agent.tool_progress" &&
      last.row.event.type === event.type &&
      last.row.event.toolUseId === event.toolUseId
    ) {
      // Likewise one reading per call: the newest.
      last.row = row;
    } else if (
      last &&
      last.after === after &&
      event.type === "agent.output_progress" &&
      last.row.event.type === event.type &&
      last.turnId === event.turnId
    ) {
      // Arguments stream a few characters at a time: one run that adds them
      // up, carrying the highest token count, rather than a row per chunk.
      const merged = last.row.event as Extract<LiveEvent, { type: "agent.output_progress" }>;
      const chars = (merged.chars ?? 0) + (event.chars ?? 0);
      // The larger: a stale report never takes the count back.
      const outputTokens =
        event.outputTokens === undefined || merged.outputTokens === undefined
          ? (event.outputTokens ?? merged.outputTokens)
          : Math.max(event.outputTokens, merged.outputTokens);
      last.row = {
        ...row,
        event: {
          ...event,
          ...(chars ? { chars } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
        },
      };
    } else {
      this.#runs.push({ after, turnId: event.turnId, row });
    }
    this.#changed(this.#ended.has(event.turnId) ? "durable" : "live");
  }

  /** The unacknowledged messages, after everything else: they are the newest. */
  #withPending(rows: readonly ClientEvent[]): readonly ClientEvent[] {
    return this.#pending.length === 0 ? rows : [...rows, ...this.#pending];
  }

  /** Durable rows with each run after the newest of them it streamed after. */
  #merge(durable: readonly ClientEvent[], runs: readonly Run[]): readonly ClientEvent[] {
    if (runs.length === 0) return durable.slice();
    const rows: ClientEvent[] = [];
    // Runs are in the order they streamed, so their `after` never goes down.
    let next = 0;
    const before = (limit: number) => {
      while (next < runs.length && runs[next]!.after < limit) rows.push(runs[next++]!.row);
    };
    before(durable[0]?.seq ?? Infinity);
    for (let i = 0; i < durable.length; i++) {
      rows.push(durable[i]!);
      before(durable[i + 1]?.seq ?? Infinity);
    }
    return rows;
  }

  #changed(kind: "durable" | "live"): void {
    if (kind === "durable") this.#durableVersion++;
    else this.#liveVersion++;
    this.#notify.schedule();
  }
}

export type ContextUsageEvent = Extract<DomainEvent, { type: "context.usage" }>;

type LiveEvent = Extract<
  DomainEvent,
  {
    type:
      | "agent.text_delta"
      | "agent.thinking_delta"
      | "agent.output_progress"
      | "agent.retry"
      | "agent.subagent_progress"
      | "agent.tool_progress"
      | "agent.checks_progress";
  }
>;

/** The unlogged events the chat draws. Composer and presence state are read elsewhere. */
const LIVE: ReadonlySet<DomainEvent["type"]> = new Set([
  "agent.text_delta",
  "agent.thinking_delta",
  "agent.output_progress",
  "agent.retry",
  "agent.subagent_progress",
  "agent.tool_progress",
  "agent.checks_progress",
]);

/** A turn still streaming, as `overlayLive` reads it. */
export interface LiveTurn {
  turnId: string;
  rows: readonly ClientEvent[];
}

interface Run {
  /** The durable sequence number it streamed after; -1 before any. */
  after: number;
  turnId: string;
  row: ClientEvent;
}
