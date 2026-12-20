import type { Runner } from "./lease.js";

/**
 * The chat queue across places (plan14 §3): a message sent from anywhere is
 * written to main's log first, with its seq, and only then delivered to the
 * thread's runner. Main is the only sequencer. A runner keeps a cursor, the
 * last seq it has taken; a device that was offline asks for everything after
 * its cursor on reconnect and gets the messages in seq order. A message that
 * arrives while a turn is running waits behind it, as the pause and queue
 * cards show; a handover hands the rest of the queue to the new runner.
 */

export interface QueuedMessage {
  threadId: string;
  seq: number;
  messageId: string;
  /** Where it was typed: a device's node id, or null for main and the web. */
  from: Runner;
  text: string;
  at: number;
}

export class ChatQueue {
  private readonly byThread = new Map<string, QueuedMessage[]>();
  /** Per thread and runner, the last seq that runner took. */
  private readonly cursors = new Map<string, number>();
  private readonly seqs = new Map<string, number>();
  /** Per thread, the highest seq any runner took. */
  private readonly takenMax = new Map<string, number>();
  /** A message id already queued, so a client's retry does not double it. */
  private readonly ids = new Map<string, QueuedMessage>();

  /** Main appends a message and gives it the thread's next seq. Re-sending the same id returns the first. */
  enqueue(input: Omit<QueuedMessage, "seq">): QueuedMessage {
    const known = this.ids.get(`${input.threadId}\u0000${input.messageId}`);
    if (known) return known;
    const seq = (this.seqs.get(input.threadId) ?? 0) + 1;
    this.seqs.set(input.threadId, seq);
    const m: QueuedMessage = { ...input, seq };
    const list = this.byThread.get(input.threadId) ?? [];
    list.push(m);
    this.byThread.set(input.threadId, list);
    this.ids.set(`${input.threadId}\u0000${input.messageId}`, m);
    return m;
  }

  private key(threadId: string, runner: Runner) {
    return `${threadId}\u0000${runner ?? ""}`;
  }

  /** What `runner` has not yet taken, in seq order. */
  pendingFor(threadId: string, runner: Runner): QueuedMessage[] {
    const cursor = this.cursors.get(this.key(threadId, runner)) ?? this.taken(threadId);
    return (this.byThread.get(threadId) ?? []).filter((m) => m.seq > cursor);
  }

  /** The runner took messages up to `seq` (it started the turn for them). */
  take(threadId: string, runner: Runner, seq: number): void {
    const k = this.key(threadId, runner);
    this.cursors.set(k, Math.max(this.cursors.get(k) ?? 0, seq));
    this.takenMax.set(threadId, Math.max(this.taken(threadId), seq));
  }

  /** The highest seq any runner took: where a new runner starts after a handover. */
  taken(threadId: string): number {
    return this.takenMax.get(threadId) ?? 0;
  }

  /** A handover: the new runner continues after whatever the old one took. */
  handOver(threadId: string, to: Runner): QueuedMessage[] {
    this.cursors.set(this.key(threadId, to), this.taken(threadId));
    return this.pendingFor(threadId, to);
  }

  /** Messages waiting behind the running turn, for the queue card. */
  waiting(threadId: string): number {
    return (this.byThread.get(threadId) ?? []).filter((m) => m.seq > this.taken(threadId)).length;
  }
}
