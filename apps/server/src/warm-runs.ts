import type { WarmRun } from "@ucch/providers";
import { registry as metrics } from "./metrics.js";

/** A CLI waiting for its prompt, with what was set up for it. */
export interface WarmEntry<Extra> {
  /** What it was launched with (`AgentProvider.launchKey`): only a turn with the same may have it. */
  key: string;
  run: WarmRun;
  /** What the turn that claims it takes over; `dispose` frees it otherwise. */
  extra: Extra;
  dispose(): Promise<void>;
}

type Outcome = "used" | "mismatch" | "exited" | "active" | "expired" | "evicted" | "dropped";

const outcomes = metrics.counter("warm_runs_total", "Agents started while a message was being typed, by what became of them", ["outcome"]);

interface Slot<Extra> {
  ownerId: string;
  /** What the composer asked for, to tell a draft that goes on from one whose model changed. */
  asked: string;
  made: Promise<WarmEntry<Extra> | null>;
  over: boolean;
  /** It has a process; one that turned out to need none takes no room. */
  live: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface WarmRunsOptions {
  /** How many wait at once on this server. */
  max: number;
  /** How long one waits after the last keystroke. */
  idleMs: number;
  onError: (error: unknown) => void;
}

/** An emptied draft may be one being sent: the turn gets this long to claim its process. */
const EMPTIED_MS = 10_000;

/**
 * Agents started while their message is still being typed, one per session,
 * so a reply does not wait for the CLI to load (documentation/architecture.md).
 *
 * Nothing here decides whether one fits a turn: the turn sets itself up in
 * full, and has the waiting process only when it would launch the very same
 * one (`claim`). Any other is ended, and the turn starts its own.
 */
export class WarmRuns<Extra> {
  /** Least recently typed in first. */
  readonly #slots = new Map<string, Slot<Extra>>();
  /** Sessions whose CLI began to work unasked: left alone until their next turn is over. */
  readonly #unfit = new Set<string>();
  #closed = false;

  constructor(private readonly options: WarmRunsOptions) {}

  /** Someone is typing: prepares the session's agent, or keeps the one waiting. */
  offer(threadId: string, ownerId: string, asked: string, make: () => Promise<WarmEntry<Extra> | null>): void {
    if (this.#closed || this.options.max < 1 || this.#unfit.has(threadId)) return;
    const waiting = this.#slots.get(threadId);
    if (waiting && waiting.asked === asked && waiting.ownerId === ownerId) {
      this.#slots.delete(threadId);
      this.#slots.set(threadId, waiting);
      this.#expireIn(threadId, waiting, this.options.idleMs);
      return;
    }
    if (waiting) void this.#end(threadId, waiting, "dropped");
    const slot: Slot<Extra> = { ownerId, asked, over: false, live: false, timer: null, made: Promise.resolve(null) };
    slot.made = make().then(
      (entry) => {
        // Nothing to prepare. The slot stays, so the next keystroke does not look it all up again.
        if (!entry) return null;
        slot.live = true;
        this.#makeRoom(slot);
        void entry.run.lost.then((why) => {
          if (slot.over) return;
          if (why === "active") this.#unfit.add(threadId);
          void this.#end(threadId, slot, why === "active" ? "active" : "exited");
        });
        return entry;
      },
      (error: unknown) => {
        this.options.onError(error);
        return null;
      },
    );
    this.#slots.set(threadId, slot);
    this.#expireIn(threadId, slot, this.options.idleMs);
  }

  /** The draft was emptied: sent, or given up. */
  emptied(threadId: string): void {
    const slot = this.#slots.get(threadId);
    if (slot) this.#expireIn(threadId, slot, EMPTIED_MS);
  }

  /** The process waiting for this turn, when it is the one the turn would launch. The caller owns it from here. */
  async claim(threadId: string, key: string): Promise<WarmEntry<Extra> | null> {
    const slot = this.#slots.get(threadId);
    if (!slot) return null;
    // Out of the pool at once: nothing may end it while the turn waits for it.
    this.#forget(threadId, slot);
    const entry = await slot.made;
    if (!entry) return null;
    if (entry.key === key) {
      outcomes.inc({ outcome: "used" });
      return entry;
    }
    outcomes.inc({ outcome: "mismatch" });
    // Gone before the turn's own starts: two would resume one session.
    await entry.dispose().catch(this.options.onError);
    return null;
  }

  /** A turn of the session is over: what it left unclaimed resumed an older history. */
  async turnEnded(threadId: string): Promise<void> {
    this.#unfit.delete(threadId);
    await this.drop(threadId);
  }

  async drop(threadId: string): Promise<void> {
    const slot = this.#slots.get(threadId);
    if (slot) await this.#end(threadId, slot, "dropped");
  }

  /** The person's sign-ins changed: what started on the old ones goes. */
  dropOwner(ownerId: string): void {
    for (const [threadId, slot] of [...this.#slots]) if (slot.ownerId === ownerId) void this.#end(threadId, slot, "dropped");
  }

  /** Ends every waiting agent: for memory, or for good (`close`). How many there were. */
  async clear(): Promise<number> {
    const slots = [...this.#slots].filter(([, slot]) => slot.live);
    await Promise.all(slots.map(([threadId, slot]) => this.#end(threadId, slot, "dropped")));
    return slots.length;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#slots].map(([threadId, slot]) => this.#end(threadId, slot, "dropped")));
  }

  /** Ends the least recently typed in, past `max`. */
  #makeRoom(newest: Slot<Extra>): void {
    const live = [...this.#slots].filter(([, slot]) => slot.live);
    for (const [threadId, slot] of live.slice(0, Math.max(0, live.length - this.options.max))) {
      if (slot !== newest) void this.#end(threadId, slot, "evicted");
    }
  }

  #expireIn(threadId: string, slot: Slot<Extra>, ms: number): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = setTimeout(() => void this.#end(threadId, slot, "expired"), ms);
    slot.timer.unref?.();
  }

  #forget(threadId: string, slot: Slot<Extra>): void {
    slot.over = true;
    if (slot.timer) clearTimeout(slot.timer);
    if (this.#slots.get(threadId) === slot) this.#slots.delete(threadId);
  }

  async #end(threadId: string, slot: Slot<Extra>, outcome: Outcome): Promise<void> {
    if (slot.over) return;
    this.#forget(threadId, slot);
    const entry = await slot.made;
    if (!entry) return;
    outcomes.inc({ outcome });
    await entry.dispose().catch(this.options.onError);
  }
}
