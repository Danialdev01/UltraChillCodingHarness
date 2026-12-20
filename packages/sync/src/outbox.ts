import { checkWrite, type LeaseState } from "./lease.js";

/**
 * The device event outbox and main's sequencer (plan14 §3).
 *
 * A device runner writes turn events while offline into its outbox, each
 * stamped `(thread, localSeq, originNode, epoch)`; `localSeq` counts up per
 * device across all threads and never repeats. On reconnect the device
 * uploads the outbox; main is the only sequencer and gives each event its
 * real `seq`. An upload is idempotent by `(originNode, localSeq)`: sending
 * the same event twice returns the seq it got the first time.
 *
 * Only the lease holder of the current epoch may write turn events. Events
 * from a device that lost the lease (its epoch is stale, or someone else
 * holds the thread now) are not refused -- the work happened -- but filed as
 * a **branch turn** ("ran offline on <device>"): appended together, after
 * what main already has, never interleaved with the live turn.
 */

export interface OutboxEvent<P = unknown> {
  threadId: string;
  localSeq: number;
  originNode: string;
  /** The lease epoch the device held when it wrote the event. */
  epoch: number;
  /** The device's turn the event belongs to, when it belongs to one. */
  turnId: string | null;
  type: string;
  payload: P;
}

export interface OutboxSnapshot<P = unknown> {
  nodeId: string;
  nextLocalSeq: number;
  pending: OutboxEvent<P>[];
}

/** A device's queue of events main has not acknowledged. Serializable, so it survives a restart. */
export class DeviceOutbox<P = unknown> {
  private nextLocalSeq: number;
  private readonly pending: OutboxEvent<P>[];

  constructor(
    readonly nodeId: string,
    snapshot?: OutboxSnapshot<P>,
  ) {
    if (snapshot && snapshot.nodeId !== nodeId) throw new Error("outbox snapshot belongs to another device");
    this.nextLocalSeq = snapshot?.nextLocalSeq ?? 1;
    this.pending = snapshot ? [...snapshot.pending] : [];
  }

  push(event: { threadId: string; epoch: number; turnId?: string | null; type: string; payload: P }): OutboxEvent<P> {
    const e: OutboxEvent<P> = { threadId: event.threadId, epoch: event.epoch, turnId: event.turnId ?? null, type: event.type, payload: event.payload, originNode: this.nodeId, localSeq: this.nextLocalSeq++ };
    this.pending.push(e);
    return e;
  }

  /** The next upload: the oldest `limit` events, in local order. */
  batch(limit = 500): OutboxEvent<P>[] {
    return this.pending.slice(0, limit);
  }

  get size(): number {
    return this.pending.length;
  }

  /** Drops what main acknowledged. */
  ack(localSeqs: Iterable<number>): void {
    const done = new Set(localSeqs);
    for (let i = this.pending.length - 1; i >= 0; i--) if (done.has(this.pending[i]!.localSeq)) this.pending.splice(i, 1);
  }

  snapshot(): OutboxSnapshot<P> {
    return { nodeId: this.nodeId, nextLocalSeq: this.nextLocalSeq, pending: [...this.pending] };
  }
}

export type UploadStatus = "accepted" | "duplicate" | "branch";

export interface UploadVerdict {
  localSeq: number;
  status: UploadStatus;
  seq: number;
  /** For a branch turn: the id it is filed under on main. */
  branchTurnId: string | null;
}

/** A batch of uploaded events main appends in one go, one thread, contiguous seqs. */
export interface AppendGroup<P = unknown> {
  threadId: string;
  originNode: string;
  /** Non-null: the events are a branch turn and not the live line. */
  branchTurnId: string | null;
  events: OutboxEvent<P>[];
}

/**
 * Storage the sequencer runs on: main's database in the server, a map in tests.
 * `append` must assign seqs and record each `(originNode, localSeq)` atomically,
 * and return null for an event already recorded by a racing upload.
 */
export interface SequencerBackend<P = unknown> {
  lookup(originNode: string, localSeq: number): Promise<{ seq: number; branchTurnId: string | null } | null>;
  lease(threadId: string): Promise<LeaseState>;
  append(group: AppendGroup<P>): Promise<number[]>;
}

/** The id a branch turn is filed under: one per thread, device, epoch and device turn. */
export function branchTurnId(e: Pick<OutboxEvent, "threadId" | "originNode" | "epoch" | "turnId">): string {
  return `branch:${e.originNode}:${e.epoch}:${e.turnId ?? "none"}`;
}

/**
 * Accepts an upload from a device. Events are taken in local order, grouped
 * by thread and by branch, and each group appended at once.
 */
export async function acceptUpload<P>(backend: SequencerBackend<P>, events: readonly OutboxEvent<P>[], now: number): Promise<UploadVerdict[]> {
  const ordered = [...events].sort((a, b) => a.localSeq - b.localSeq);
  const origin = ordered[0]?.originNode;
  if (ordered.some((e) => e.originNode !== origin)) throw new Error("an upload comes from one device");
  const verdicts = new Map<number, UploadVerdict>();
  const fresh: OutboxEvent<P>[] = [];
  for (const e of ordered) {
    if (verdicts.has(e.localSeq) || fresh.some((f) => f.localSeq === e.localSeq)) continue;
    const known = await backend.lookup(e.originNode, e.localSeq);
    if (known) verdicts.set(e.localSeq, { localSeq: e.localSeq, status: "duplicate", seq: known.seq, branchTurnId: known.branchTurnId });
    else fresh.push(e);
  }
  // One group per thread and branch, in the order their first event came.
  const groups: AppendGroup<P>[] = [];
  const leases = new Map<string, LeaseState>();
  for (const e of fresh) {
    let lease = leases.get(e.threadId);
    if (!lease) leases.set(e.threadId, (lease = await backend.lease(e.threadId)));
    const live = checkWrite(lease, { nodeId: e.originNode, epoch: e.epoch }, now).ok;
    const branch = live ? null : branchTurnId(e);
    const last = groups.findLast((g) => g.threadId === e.threadId);
    if (last && last.branchTurnId === branch) last.events.push(e);
    else groups.push({ threadId: e.threadId, originNode: e.originNode, branchTurnId: branch, events: [e] });
  }
  for (const g of groups) {
    const seqs = await backend.append(g);
    g.events.forEach((e, i) => {
      const seq = seqs[i];
      if (seq === undefined) throw new Error("sequencer returned fewer seqs than events");
      verdicts.set(e.localSeq, { localSeq: e.localSeq, status: g.branchTurnId ? "branch" : "accepted", seq, branchTurnId: g.branchTurnId });
    });
  }
  return ordered.flatMap((e) => {
    const v = verdicts.get(e.localSeq);
    if (!v) return [];
    verdicts.delete(e.localSeq);
    return [v];
  });
}

/** A sequencer over memory, for tests and the desktop's offline model. */
export class MemorySequencer<P = unknown> implements SequencerBackend<P> {
  readonly log = new Map<string, { seq: number; event: OutboxEvent<P> | { type: string; payload: P }; branchTurnId: string | null }[]>();
  readonly leases = new Map<string, LeaseState>();
  private readonly recorded = new Map<string, { seq: number; branchTurnId: string | null }>();

  async lookup(originNode: string, localSeq: number) {
    return this.recorded.get(`${originNode}\u0000${localSeq}`) ?? null;
  }

  async lease(threadId: string): Promise<LeaseState> {
    return this.leases.get(threadId) ?? { holder: null, epoch: 0, leaseUntil: null, runningTurn: null, pending: null, interrupted: null };
  }

  /** Main writing an event of its own (a message sent from the web, a server turn). */
  appendLocal(threadId: string, type: string, payload: P): number {
    const log = this.log.get(threadId) ?? [];
    const seq = log.length + 1;
    log.push({ seq, event: { type, payload }, branchTurnId: null });
    this.log.set(threadId, log);
    return seq;
  }

  async append(group: AppendGroup<P>) {
    const log = this.log.get(group.threadId) ?? [];
    const seqs: number[] = [];
    for (const e of group.events) {
      const seq = log.length + 1;
      log.push({ seq, event: e, branchTurnId: group.branchTurnId });
      this.recorded.set(`${e.originNode}\u0000${e.localSeq}`, { seq, branchTurnId: group.branchTurnId });
      seqs.push(seq);
    }
    this.log.set(group.threadId, log);
    return seqs;
  }
}
