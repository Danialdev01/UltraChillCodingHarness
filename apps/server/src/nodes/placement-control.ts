import { LOCAL_NODE_ID, type PlacementState } from "@ucch/protocol";
import type { JournalEntry } from "@ucch/workspace-fs";
import type { NodeRegistry, RegistryEvent } from "./registry.js";
import type { ReplicationRelay, ReplicaEndpoint } from "./replication.js";
import type { RunGate } from "./run-gate.js";
import type { NodeStore, WorkspacePlacement } from "./store.js";

/**
 * Changing where a workspace lives (plan10 D3, G3, G4, G5):
 *
 * - **move**: to any server, by hand. A `pre_move` backup, a full copy,
 *   new runs held and running ones waited for, a last copy of what changed,
 *   then the generation is bumped and the primary swapped. The old copy is
 *   removed a day later.
 * - **switchover**: the same to the workspace's secondary, which keeps the
 *   old primary as its copy. By hand, or when the primary is full (G4).
 * - **failover**: the primary is gone for 30 s and the secondary is fresh:
 *   it is promoted without waiting. The fence (`generation`) keeps the old
 *   primary from writing when it comes back.
 * - **demotion** of that old primary when it returns: what it had not yet
 *   copied goes to `.ucch-conflicts/<time>/` on the new primary, then it
 *   starts over as the secondary.
 */

export const DRAIN_MS = 10 * 60_000;
export const FAILOVER_GRACE_MS = 30_000;
export const CLEANUP_AFTER_MS = 24 * 3600_000;
export const CAPACITY_FULL_FOR_MS = 5 * 60_000;
export const CONFLICTS_DIR = ".ucch-conflicts";

export type PlacementPhase = "backup" | "copy" | "drain" | "final" | "swap" | "done" | "failed";

export interface PlacementProgress {
  workspaceId: string;
  kind: "move" | "switchover" | "failover" | "demotion";
  phase: PlacementPhase;
  message: string;
  targetNodeId?: string;
}

export interface PlacementControlOptions {
  store: NodeStore;
  registry: NodeRegistry;
  relay: ReplicationRelay;
  gate: RunGate;
  /** Placement changed: routed storage must ask again. */
  forget(workspaceId: string): void;
  /** The `pre_move` backup (H1). */
  backup?(workspaceId: string, userId: string | null): Promise<void>;
  /** Whether a node is full (D1), and why; `factor` 2 asks for twice the room (hysteresis). */
  isFull?(nodeId: string, factor?: number): Promise<{ full: boolean; why?: string }>;
  onProgress?(p: PlacementProgress): void;
  /** Runs on the old primary were cut off (G6). */
  onInterrupted?(workspaceId: string, fromNodeId: string, toNodeId: string): void;
  /** Both servers of a workspace are full: tell the admins (G4). */
  onBothFull?(workspaceId: string, why: string): void;
  audit?(entry: { action: string; workspaceId: string; summary: string; details?: Record<string, unknown> }): Promise<void>;
  nodeName?(nodeId: string): Promise<string>;
  now?: () => number;
  drainMs?: number;
  graceMs?: number;
  cleanupMs?: number;
  log?(m: string): void;
}

export class PlacementError extends Error {}

/** Where a conflicting file goes: under its own root, so it stays in the workspace. */
export function conflictPath(path: string, roots: readonly string[], stamp: string): string | null {
  const root = [...roots].sort((a, b) => b.length - a.length).find((r) => path.startsWith(`${r}/`));
  if (!root) return null;
  return `${root}/${CONFLICTS_DIR}/${stamp}/${path.slice(root.length + 1)}`;
}

export class PlacementControl {
  private readonly graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fullSince = new Map<string, number>();
  /** Workspaces moved off a full server, and that server: not back until it has twice the room. */
  private readonly movedForCapacity = new Map<string, string>();
  private readonly bothFull = new Set<string>();
  private readonly running = new Set<string>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: PlacementControlOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private progress(p: PlacementProgress): void {
    this.options.onProgress?.(p);
  }

  private async name(nodeId: string): Promise<string> {
    if (nodeId === LOCAL_NODE_ID) return "main";
    return (await this.options.nodeName?.(nodeId)) ?? (await this.options.store.getNode(nodeId))?.name ?? nodeId;
  }

  private endpoint(workspaceId: string, nodeId: string): ReplicaEndpoint {
    const e = this.options.relay.endpoint(workspaceId, nodeId);
    if (!e) throw new PlacementError(`Server “${nodeId}” is offline.`);
    return e;
  }

  private async placement(workspaceId: string): Promise<WorkspacePlacement> {
    const p = await this.options.store.placementOf(workspaceId);
    if (!p) throw new PlacementError("no such workspace");
    return p;
  }

  private async setState(workspaceId: string, placementState: PlacementState): Promise<void> {
    await this.options.store.setPlacement(workspaceId, { placementState });
    this.options.forget(workspaceId);
  }

  /** One change per workspace at a time. */
  private async once<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    if (this.running.has(workspaceId)) throw new PlacementError("This workspace is already being moved.");
    this.running.add(workspaceId);
    try {
      return await work();
    } finally {
      this.running.delete(workspaceId);
    }
  }

  /**
   * The planned path shared by move and switchover: copy, hold runs, last
   * copy, swap. `keepOld` leaves the old primary as the secondary.
   */
  private async planned(workspaceId: string, targetNodeId: string, kind: "move" | "switchover", userId: string | null): Promise<void> {
    const { store, relay, gate } = this.options;
    const before = await this.placement(workspaceId);
    if (before.primaryNodeId === targetNodeId) throw new PlacementError("The workspace is already on that server.");
    if (before.placementState !== "ok" && before.placementState !== "degraded") throw new PlacementError(`The workspace is ${before.placementState.replace("_", " ")}.`);
    const target = await this.name(targetNodeId);
    const oldPrimary = before.primaryNodeId;
    const toSecondary = before.secondaryNodeId === targetNodeId;
    const say = (phase: PlacementPhase, message: string) => this.progress({ workspaceId, kind, phase, message, targetNodeId });
    await this.setState(workspaceId, "moving");
    try {
      if (kind === "move" && this.options.backup) {
        say("backup", "Taking a backup first");
        await this.options.backup(workspaceId, userId);
      }
      await relay.exclusive(workspaceId, async () => {
        if (!toSecondary) await store.upsertReplica({ workspaceId, nodeId: targetNodeId, role: "secondary", state: "syncing", journalSeq: 0 });
        say("copy", `Copying to ${target}`);
        await relay.syncTo(workspaceId, targetNodeId, { locked: true });

        say("drain", "Waiting for running agents to finish");
        gate.pause(workspaceId, `This workspace is moving to ${target}. Try again in a minute.`);
        try {
          if (!(await gate.waitIdle(workspaceId, this.options.drainMs ?? DRAIN_MS))) {
            throw new PlacementError("Agents are still running in this workspace. Stop them, then move it again.");
          }
          say("final", "Copying the last changes");
          const last = await relay.syncTo(workspaceId, targetNodeId, { locked: true });
          if (!last.matched) throw new PlacementError("The copy does not match the original; nothing was switched. Try again.");

          say("swap", `Switching to ${target}`);
          const generation = await store.bumpGeneration(workspaceId);
          // The new primary first: from here the old one's writes are refused.
          await this.endpoint(workspaceId, targetNodeId).promote(generation, "primary");
          const oldEnd = relay.endpoint(workspaceId, oldPrimary);
          await oldEnd?.promote(generation, "secondary").catch(() => {});
          const newHead = (await this.endpoint(workspaceId, targetNodeId).tree()).head;
          const secondaryNodeId = kind === "switchover" ? oldPrimary : before.secondaryNodeId === targetNodeId ? null : before.secondaryNodeId;
          await store.setPlacement(workspaceId, { primaryNodeId: targetNodeId, secondaryNodeId, placementState: "ok" });
          await store.removeReplica(workspaceId, targetNodeId);
          await store.upsertReplica({ workspaceId, nodeId: targetNodeId, role: "primary", state: "in_sync", journalSeq: newHead, lastSyncedAt: new Date(this.now()), error: null });
          if (kind === "switchover") {
            // Identical at the swap: the old primary follows the new one's journal from its head.
            await store.upsertReplica({ workspaceId, nodeId: oldPrimary, role: "secondary", state: "in_sync", journalSeq: newHead, lastSyncedAt: new Date(this.now()), error: null });
          } else {
            await store.upsertReplica({ workspaceId, nodeId: oldPrimary, role: "secondary", state: "failed", journalSeq: 0, error: `retired:${this.now() + (this.options.cleanupMs ?? CLEANUP_AFTER_MS)}` });
            // A secondary that followed the old primary's journal starts over from the new one's.
            if (secondaryNodeId) await store.upsertReplica({ workspaceId, nodeId: secondaryNodeId, role: "secondary", state: "syncing", journalSeq: 0 });
          }
          this.options.forget(workspaceId);
        } finally {
          gate.resume(workspaceId);
        }
      });
      say("done", `Now on ${target}`);
      await this.options.audit?.({ action: `workspace.${kind}`, workspaceId, summary: `Moved the workspace to ${target}`, details: { from: oldPrimary, to: targetNodeId } });
    } catch (error) {
      // A partial copy on a server that was not already the secondary is left for the sweep.
      const now = await store.placementOf(workspaceId);
      if (!toSecondary && now?.primaryNodeId !== targetNodeId) {
        await store.upsertReplica({ workspaceId, nodeId: targetNodeId, role: "secondary", state: "failed", journalSeq: 0, error: `retired:${this.now()}` });
      }
      await this.setState(workspaceId, before.placementState === "degraded" ? "degraded" : "ok");
      say("failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  move(workspaceId: string, targetNodeId: string, userId: string | null): Promise<void> {
    return this.once(workspaceId, () => this.planned(workspaceId, targetNodeId, "move", userId));
  }

  async switchover(workspaceId: string, userId: string | null = null): Promise<void> {
    const p = await this.placement(workspaceId);
    if (!p.secondaryNodeId) throw new PlacementError("This workspace has no second server.");
    return this.once(workspaceId, () => this.planned(workspaceId, p.secondaryNodeId!, "switchover", userId));
  }

  /** Keeps a copy on `secondaryNodeId` from now on (or none, with null). */
  async setSecondary(workspaceId: string, secondaryNodeId: string | null): Promise<void> {
    const { store } = this.options;
    const p = await this.placement(workspaceId);
    if (secondaryNodeId === p.primaryNodeId) throw new PlacementError("The second server must be another one.");
    const old = p.secondaryNodeId;
    await store.setPlacement(workspaceId, { secondaryNodeId, redundancy: secondaryNodeId ? "mirror" : "none" });
    if (old && old !== secondaryNodeId) {
      await store.upsertReplica({ workspaceId, nodeId: old, role: "secondary", state: "failed", journalSeq: 0, error: `retired:${this.now()}` });
    }
    if (secondaryNodeId) await store.upsertReplica({ workspaceId, nodeId: secondaryNodeId, role: "secondary", state: "syncing", journalSeq: 0, error: null });
    this.options.forget(workspaceId);
  }

  /** Starts over: the secondary's copy is checked and refilled from the primary. */
  async resync(workspaceId: string): Promise<void> {
    const p = await this.placement(workspaceId);
    if (!p.secondaryNodeId) throw new PlacementError("This workspace has no second server.");
    await this.options.store.upsertReplica({ workspaceId, nodeId: p.secondaryNodeId, role: "secondary", state: "syncing", journalSeq: 0, error: null });
    await this.options.relay.syncTo(workspaceId, p.secondaryNodeId);
  }

  /** The primary is gone: promote the secondary if its copy is fresh enough (G3). */
  async failover(workspaceId: string): Promise<boolean> {
    return this.once(workspaceId, async () => {
      const { store, relay } = this.options;
      const p = await this.placement(workspaceId);
      const secondary = p.secondaryNodeId;
      const replica = secondary ? (await store.replicasOf(workspaceId)).find((r) => r.nodeId === secondary) : undefined;
      const up = secondary ? relay.endpoint(workspaceId, secondary) : null;
      if (!secondary || !up || !replica || (replica.state !== "in_sync" && replica.state !== "stale")) {
        await this.setState(workspaceId, "offline");
        this.progress({ workspaceId, kind: "failover", phase: "failed", message: "The server is offline and there is no fresh copy to switch to." });
        return false;
      }
      const from = p.primaryNodeId;
      await this.setState(workspaceId, "failing_over");
      this.progress({ workspaceId, kind: "failover", phase: "swap", message: `Switching to ${await this.name(secondary)}`, targetNodeId: secondary });
      const generation = await store.bumpGeneration(workspaceId);
      await up.promote(generation, "primary");
      const head = (await up.tree()).head;
      await store.setPlacement(workspaceId, { primaryNodeId: secondary, secondaryNodeId: from, placementState: "ok" });
      await store.upsertReplica({ workspaceId, nodeId: secondary, role: "primary", state: "in_sync", journalSeq: head, error: null });
      // What the old primary's journal had reached on this copy: newer entries there are conflicts (G5).
      await store.upsertReplica({ workspaceId, nodeId: from, role: "secondary", state: "failed", journalSeq: 0, error: `returning:${replica.journalSeq}` });
      this.options.forget(workspaceId);
      this.progress({ workspaceId, kind: "failover", phase: "done", message: `${await this.name(from)} went offline; the workspace now runs on ${await this.name(secondary)}`, targetNodeId: secondary });
      this.options.onInterrupted?.(workspaceId, from, secondary);
      await this.options.audit?.({ action: "workspace.failover", workspaceId, summary: `Failed over from ${await this.name(from)} to ${await this.name(secondary)}`, details: { from, to: secondary, generation, lostAfterSeq: replica.journalSeq } });
      return true;
    });
  }

  /**
   * An old primary is back after a failover (G5): what it changed that the
   * new primary never got goes to `.ucch-conflicts/<time>/` there, then its
   * copy is wiped and filled again as the secondary.
   */
  async demote(workspaceId: string, nodeId: string, ackSeq: number): Promise<{ conflicts: number; folder: string | null }> {
    return this.once(workspaceId, () =>
      this.options.relay.exclusive(workspaceId, async () => {
        const { store } = this.options;
        const p = await this.placement(workspaceId);
        const old = this.endpoint(workspaceId, nodeId);
        const fresh = this.endpoint(workspaceId, p.primaryNodeId);
        await old.promote(p.generation, "secondary");
        const roots = await store.rootsOf(workspaceId);
        await old.scan(roots);
        const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
        const lost: JournalEntry[] = [];
        for (let seq = ackSeq; ; ) {
          const { entries, head } = await old.since(seq, 2_000);
          lost.push(...entries.filter((e) => e.op === "put"));
          if (!entries.length || head <= seq) break;
          seq = head;
        }
        const moved = lost.flatMap((e) => {
          const to = conflictPath(e.path, roots, stamp);
          return to ? [{ from: e, to: { ...e, path: to } }] : [];
        });
        if (moved.length) {
          async function* bodies(): AsyncIterable<Buffer> {
            for (const m of moved) yield* old.blob(m.from.path, m.from.sha256);
          }
          await fresh.apply(
            moved.map((m) => m.to),
            bodies(),
            p.generation,
          );
        }
        await old.drop(roots);
        await store.upsertReplica({ workspaceId, nodeId, role: "secondary", state: "syncing", journalSeq: 0, error: null });
        await this.options.relay.syncTo(workspaceId, nodeId, { locked: true });
        await this.setState(workspaceId, "ok");
        const folder = moved.length ? `${CONFLICTS_DIR}/${stamp}` : null;
        this.progress({ workspaceId, kind: "demotion", phase: "done", message: moved.length ? `${moved.length} files changed on ${await this.name(nodeId)} during the outage were kept in ${folder}` : `${await this.name(nodeId)} is back as the second copy` });
        await this.options.audit?.({ action: "workspace.demotion", workspaceId, summary: `${await this.name(nodeId)} returned and is the second copy again`, details: { nodeId, conflicts: moved.length, folder } });
        return { conflicts: moved.length, folder };
      }),
    );
  }

  /** Reacts to servers going down and coming back. */
  listen(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.options.registry.on((e: RegistryEvent) => {
      if (e.type === "down") void this.nodeDown(e.nodeId).catch((err: unknown) => this.options.log?.(`after ${e.nodeId} went down: ${String(err)}`));
      if (e.type === "up") void this.nodeUp(e.nodeId).catch((err: unknown) => this.options.log?.(`after ${e.nodeId} came back: ${String(err)}`));
    });
  }

  close(): void {
    this.unsubscribe?.();
    for (const t of this.graceTimers.values()) clearTimeout(t);
    this.graceTimers.clear();
  }

  async nodeDown(nodeId: string): Promise<void> {
    for (const p of await this.options.store.mirrored()) {
      if (p.secondaryNodeId === nodeId && p.placementState === "ok") await this.setState(p.workspaceId, "degraded");
      if (p.primaryNodeId !== nodeId || this.graceTimers.has(p.workspaceId)) continue;
      const timer = setTimeout(() => {
        this.graceTimers.delete(p.workspaceId);
        if (this.options.registry.channel(nodeId)) return;
        void this.failover(p.workspaceId).catch((err: unknown) => this.options.log?.(`failover of ${p.workspaceId}: ${String(err)}`));
      }, this.options.graceMs ?? FAILOVER_GRACE_MS);
      timer.unref?.();
      this.graceTimers.set(p.workspaceId, timer);
    }
  }

  async nodeUp(nodeId: string): Promise<void> {
    const { store, relay } = this.options;
    for (const p of await store.mirrored()) {
      if (p.primaryNodeId === nodeId) {
        const t = this.graceTimers.get(p.workspaceId);
        if (t) clearTimeout(t);
        this.graceTimers.delete(p.workspaceId);
        if (p.placementState === "offline") await this.setState(p.workspaceId, "ok");
      }
      if (p.secondaryNodeId !== nodeId) continue;
      const replica = (await store.replicasOf(p.workspaceId)).find((r) => r.nodeId === nodeId);
      const returning = replica?.error?.match(/^returning:(\d+)$/);
      if (returning) {
        await this.demote(p.workspaceId, nodeId, Number(returning[1]));
        continue;
      }
      if (p.placementState === "degraded") await this.setState(p.workspaceId, "ok");
      void relay.syncTo(p.workspaceId, nodeId).catch(() => {});
    }
  }

  /** Removes copies left behind by moves once their day is up. */
  async sweepRetired(workspaceIds: readonly string[]): Promise<number> {
    const { store, relay } = this.options;
    let removed = 0;
    for (const workspaceId of workspaceIds) {
      for (const r of await store.replicasOf(workspaceId)) {
        const due = r.error?.match(/^retired:(\d+)$/);
        if (!due || Number(due[1]) > this.now()) continue;
        const end = relay.endpoint(workspaceId, r.nodeId);
        if (!end) continue;
        const p = await this.placement(workspaceId);
        if (p.primaryNodeId === r.nodeId || p.secondaryNodeId === r.nodeId) {
          await store.removeReplica(workspaceId, r.nodeId);
          continue;
        }
        await end.drop(await store.rootsOf(workspaceId));
        await store.removeReplica(workspaceId, r.nodeId);
        removed++;
      }
    }
    return removed;
  }

  /**
   * A primary full for five minutes hands over to a secondary that is not
   * (G4); with both full, new runs are held and the admins told.
   */
  async checkCapacity(): Promise<void> {
    const isFull = this.options.isFull;
    if (!isFull) return;
    for (const p of await this.options.store.mirrored()) {
      if (!p.secondaryNodeId || this.running.has(p.workspaceId)) continue;
      const primary = await isFull(p.primaryNodeId);
      if (!primary.full) {
        this.fullSince.delete(p.workspaceId);
        if (this.bothFull.delete(p.workspaceId)) this.options.gate.resume(p.workspaceId);
        continue;
      }
      const since = this.fullSince.get(p.workspaceId) ?? this.now();
      this.fullSince.set(p.workspaceId, since);
      // Back to a server it left for want of room only with twice the room.
      const factor = this.movedForCapacity.get(p.workspaceId) === p.secondaryNodeId ? 2 : 1;
      const secondary = await isFull(p.secondaryNodeId, factor);
      if (secondary.full) {
        if (!this.bothFull.has(p.workspaceId)) {
          this.bothFull.add(p.workspaceId);
          this.options.gate.pause(p.workspaceId, "Both servers are out of space.");
          this.options.onBothFull?.(p.workspaceId, primary.why ?? "full");
        }
        continue;
      }
      if (this.bothFull.delete(p.workspaceId)) this.options.gate.resume(p.workspaceId);
      if (this.now() - since < CAPACITY_FULL_FOR_MS) continue;
      const replica = (await this.options.store.replicasOf(p.workspaceId)).find((r) => r.nodeId === p.secondaryNodeId);
      if (replica?.state !== "in_sync") continue;
      const from = p.primaryNodeId;
      this.progress({ workspaceId: p.workspaceId, kind: "switchover", phase: "copy", message: `${await this.name(from)} is full (${primary.why}): switching to ${await this.name(p.secondaryNodeId)}`, targetNodeId: p.secondaryNodeId });
      await this.switchover(p.workspaceId).then(
        () => {
          this.movedForCapacity.set(p.workspaceId, from);
          this.fullSince.delete(p.workspaceId);
        },
        (err: unknown) => this.options.log?.(`capacity switchover of ${p.workspaceId}: ${String(err)}`),
      );
    }
  }
}
