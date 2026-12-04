import { join } from "node:path";
import type { LinkChannel } from "@ucch/node-link";
import { LOCAL_NODE_ID, type ReplicaState } from "@ucch/protocol";
import { Journals, type JournalEntry } from "@ucch/workspace-fs";
import type { NodeRegistry } from "./registry.js";
import type { NodeStore, ReplicaRow } from "./store.js";

/**
 * Replication (plan10 G1, G2): keeping a second copy of a workspace in step
 * with the first, through main.
 *
 * Each copy is a `ReplicaEndpoint`: a node over its link, or main's own disk
 * for `local`, both backed by `@ucch/workspace-fs`'s `Journal`. The relay
 * asks the source to scan, pulls the changes since the target's last
 * acknowledged sequence, and pipes each file's bytes from the source's
 * `journal.blob` straight into the target's `journal.apply` -- main holds
 * no file. The target's tree hash is compared with the source's at the end.
 */

/** A copy is `in_sync` while its last sync is this recent and this little is waiting. */
export const IN_SYNC_MS = 60_000;
export const IN_SYNC_BYTES = 50 * 1024 * 1024;
const PAGE = 2_000;

export interface ReplicaEndpoint {
  readonly nodeId: string;
  scan(roots: string[]): Promise<{ head: number; files: number; treeHash: string; changed: number }>;
  since(seq: number, limit?: number): Promise<{ entries: JournalEntry[]; head: number }>;
  blob(path: string, sha256: string): AsyncIterable<Buffer>;
  apply(entries: JournalEntry[], bodies: AsyncIterable<Buffer>, generation: number): Promise<{ seq: number; treeHash: string }>;
  tree(roots?: string[]): Promise<{ treeHash: string; files: number; head: number }>;
  promote(generation: number, role: "primary" | "secondary"): Promise<void>;
  drop(roots: string[]): Promise<void>;
}

/** A copy on a headless node. */
export class NodeEndpoint implements ReplicaEndpoint {
  constructor(
    readonly nodeId: string,
    private readonly channel: LinkChannel,
    private readonly workspaceId: string,
  ) {}

  scan(roots: string[]) {
    return this.channel.call("journal.scan", { workspaceId: this.workspaceId, roots }, { deadlineMs: 0 });
  }

  since(seq: number, limit?: number) {
    return this.channel.call("journal.since", { workspaceId: this.workspaceId, seq, ...(limit ? { limit } : {}) }) as Promise<{ entries: JournalEntry[]; head: number }>;
  }

  async *blob(path: string, sha256: string): AsyncIterable<Buffer> {
    const call = this.channel.open("journal.blob", { workspaceId: this.workspaceId, path, sha256 }, { deadlineMs: 0 });
    call.input.end();
    let failed: unknown = null;
    call.result.catch((e: unknown) => (failed = e));
    for await (const chunk of call.out) yield chunk;
    await call.result;
    if (failed) throw failed;
  }

  async apply(entries: JournalEntry[], bodies: AsyncIterable<Buffer>, generation: number) {
    const call = this.channel.open("journal.apply", { workspaceId: this.workspaceId, entries }, { deadlineMs: 0, generation, workspaceId: this.workspaceId });
    const send = (async () => {
      try {
        for await (const chunk of bodies) await call.input.write(chunk);
      } finally {
        call.input.end();
      }
    })();
    const [result] = await Promise.all([call.result, send]);
    return result;
  }

  tree(roots?: string[]) {
    return this.channel.call("journal.tree", { workspaceId: this.workspaceId, ...(roots ? { roots } : {}) });
  }

  async promote(generation: number, role: "primary" | "secondary") {
    await this.channel.call("journal.promote", { workspaceId: this.workspaceId, generation, role });
  }

  async drop(roots: string[]) {
    await this.channel.call("journal.drop", { workspaceId: this.workspaceId, roots }, { deadlineMs: 0 });
  }
}

/** The copy on main's own disk (`local`), journaled under `WORKSPACE_ROOT/.journal`. */
export class LocalEndpoint implements ReplicaEndpoint {
  readonly nodeId = LOCAL_NODE_ID;

  constructor(
    private readonly journals: Journals,
    private readonly workspaceId: string,
  ) {}

  private get j() {
    return this.journals.of(this.workspaceId);
  }

  scan(roots: string[]) {
    return this.j.scan(roots);
  }

  since(seq: number, limit?: number) {
    return this.j.since(seq, limit);
  }

  async *blob(path: string, sha256: string): AsyncIterable<Buffer> {
    const { stream } = await this.j.open(path, sha256);
    for await (const chunk of stream) yield chunk as Buffer;
  }

  apply(entries: JournalEntry[], bodies: AsyncIterable<Buffer>) {
    return this.j.apply(entries, bodies);
  }

  async tree(roots?: string[]) {
    return { ...(await this.j.treeHash(roots)), head: await this.j.head() };
  }

  async promote() {
    // Main's disk takes no fenced writes: nothing to tell it.
  }

  async drop(roots: string[]) {
    await this.j.drop(roots);
    this.journals.forget(this.workspaceId);
  }
}

export function localJournals(workspaceRoot: string): Journals {
  return new Journals(workspaceRoot, join(workspaceRoot, ".journal"));
}

export interface SyncResult {
  /** The source's sequence the target now holds. */
  seq: number;
  applied: number;
  bytes: number;
  sourceTree: string;
  targetTree: string;
  matched: boolean;
}

/** A file went away (or changed) between being journaled and being read: a rescan sorts it out. */
function vanished(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  return e?.code === "ENOENT" || /ENOENT|changed since it was journaled|ended .* bytes early|expected sha256/.test(e?.message ?? "");
}

/**
 * Copies what changed on one endpoint to another, from `fromSeq`. Files
 * that change under it (git repacking, an agent still writing) make the
 * page fail; it is rescanned and tried again, a few times.
 */
export async function syncEndpoints(source: ReplicaEndpoint, target: ReplicaEndpoint, roots: string[], fromSeq: number, generation: number, onPage?: (seq: number) => Promise<void>): Promise<SyncResult> {
  let scanned = await source.scan(roots);
  let seq = fromSeq;
  let applied = 0;
  let bytes = 0;
  let retries = 0;
  for (;;) {
    const { entries, head } = await source.since(seq, PAGE);
    if (!entries.length) {
      seq = Math.max(seq, head);
      break;
    }
    async function* bodies(): AsyncIterable<Buffer> {
      for (const e of entries) if (e.op === "put") yield* source.blob(e.path, e.sha256);
    }
    try {
      await target.apply(entries, bodies(), generation);
    } catch (error) {
      if (!vanished(error) || ++retries > 5) throw error;
      scanned = await source.scan(roots);
      continue;
    }
    applied += entries.length;
    bytes += entries.reduce((n, e) => n + (e.op === "put" ? e.size : 0), 0);
    seq = head;
    await onPage?.(seq);
    if (head >= scanned.head) break;
  }
  const targetTree = (await target.tree(roots)).treeHash;
  return { seq, applied, bytes, sourceTree: scanned.treeHash, targetTree, matched: targetTree === scanned.treeHash };
}

export interface RelayOptions {
  store: NodeStore;
  registry: NodeRegistry;
  journals: Journals;
  now?: () => number;
  log?: (m: string) => void;
  /** A replica's state changed: the Placement page and the header badge. */
  onState?: (workspaceId: string, nodeId: string, state: ReplicaState) => void;
}

export class ReplicationRelay {
  private readonly busy = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: RelayOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** A workspace's copy on a node, or null when that node is offline. */
  endpoint(workspaceId: string, nodeId: string): ReplicaEndpoint | null {
    if (nodeId === LOCAL_NODE_ID) return new LocalEndpoint(this.options.journals, workspaceId);
    const channel = this.options.registry.channel(nodeId);
    return channel ? new NodeEndpoint(nodeId, channel, workspaceId) : null;
  }

  /** One workspace at a time: two syncs of the same copy would race. */
  async exclusive<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    while (this.busy.has(workspaceId)) await new Promise((r) => setTimeout(r, 25));
    this.busy.add(workspaceId);
    try {
      return await work();
    } finally {
      this.busy.delete(workspaceId);
    }
  }

  /**
   * Brings the copy on `targetNodeId` up to the workspace's primary, from
   * that copy's recorded sequence, and records how it went.
   */
  async syncTo(workspaceId: string, targetNodeId: string, options: { locked?: boolean } = {}): Promise<SyncResult> {
    const run = async () => {
      const store = this.options.store;
      const placement = await store.placementOf(workspaceId);
      if (!placement) throw new Error(`no workspace ${workspaceId}`);
      const source = this.endpoint(workspaceId, placement.primaryNodeId);
      const target = this.endpoint(workspaceId, targetNodeId);
      const replica = (await store.replicasOf(workspaceId)).find((r) => r.nodeId === targetNodeId);
      const role = "secondary" as const;
      if (!source || !target) {
        await this.record(workspaceId, targetNodeId, replica, { error: !source ? "the primary server is offline" : "this server is offline" });
        throw new Error(!source ? "the primary server is offline" : "the target server is offline");
      }
      try {
        // A node learns it holds a copy (and the generation) before it takes any.
        await target.promote(placement.generation, role);
        const roots = await store.rootsOf(workspaceId);
        const result = await syncEndpoints(source, target, roots, replica?.journalSeq ?? 0, placement.generation, async (seq) => {
          await store.upsertReplica({ workspaceId, nodeId: targetNodeId, role, journalSeq: seq });
        });
        await this.record(workspaceId, targetNodeId, replica, { seq: result.seq, matched: result.matched });
        return result;
      } catch (error) {
        await this.record(workspaceId, targetNodeId, replica, { error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    };
    return options.locked ? run() : this.exclusive(workspaceId, run);
  }

  private async record(workspaceId: string, nodeId: string, before: ReplicaRow | undefined, outcome: { seq?: number; matched?: boolean; error?: string }): Promise<void> {
    const now = new Date(this.now());
    let state: ReplicaState;
    if (outcome.error) {
      // A failed round keeps a fresh copy's state until it is a minute old.
      const last = before?.lastSyncedAt?.getTime() ?? 0;
      state = !last ? "failed" : this.now() - last > IN_SYNC_MS ? "stale" : (before?.state ?? "stale");
    } else {
      state = outcome.matched ? "in_sync" : "stale";
    }
    await this.options.store.upsertReplica({
      workspaceId,
      nodeId,
      role: "secondary",
      state,
      ...(outcome.seq !== undefined ? { journalSeq: outcome.seq, lastSyncedAt: now, lagBytes: 0 } : {}),
      error: outcome.error ?? null,
    });
    if (state !== before?.state) this.options.onState?.(workspaceId, nodeId, state);
  }

  /** Syncs every mirrored workspace whose copies are both online. */
  async tick(): Promise<void> {
    for (const p of await this.options.store.mirrored()) {
      if (!p.secondaryNodeId || p.placementState !== "ok") continue;
      if (this.busy.has(p.workspaceId)) continue;
      await this.syncTo(p.workspaceId, p.secondaryNodeId).catch((e: unknown) => this.options.log?.(`replication of ${p.workspaceId} failed: ${String(e)}`));
    }
  }

  start(everyMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
