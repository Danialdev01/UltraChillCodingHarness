import { execFile } from "node:child_process";
import * as nodeFs from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import {
  acceptUpload,
  acquire,
  assemble,
  chunkBytes,
  type ChunkStore,
  compareVectors,
  type AppendGroup,
  type ConflictRecord,
  createIgnore,
  DETACH_ARCHIVE_MS,
  type FileManifest,
  type FileVersion,
  FolderSide,
  type FolderFs,
  type LeaseEvent,
  type LeaseRefusal,
  type LeaseState,
  MAIN_NODE_ID,
  type ModeAction,
  type OutboxEvent,
  planModeChange,
  renew,
  requestHandover,
  resolveInterrupted,
  settle,
  touchesGit,
  turnEnded,
  turnStarted,
  type UploadVerdict,
  type VersionVector,
} from "@ucch/sync";
import type { SyncStore } from "./store.js";

/**
 * Sync mode on main (plan14 §3): runner leases, main's side of two-way file
 * sync, conflicts, the chat queue a runner picks up, the device outbox, and
 * moving projects between Cloud, Sync and Native.
 *
 * Devices call it over the node link (`syncHandlers`), people over HTTP
 * (`routes.ts`), and the agent engine through the run gate (`runnerFor`,
 * `mainTurnStarted`, `mainTurnEnded`).
 */

export class SyncError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 409,
    readonly reason: string = message,
  ) {
    super(message);
  }
}

export interface LeaseView {
  ok: boolean;
  reason: LeaseRefusal | null;
  holder: string | null;
  epoch: number;
  leaseUntil: number | null;
  cancelTurn: string | null;
}

export interface SyncServiceDeps {
  store: SyncStore;
  chunks: ChunkStore;
  /** Main's checkout of a project. */
  projectRoot(projectId: string): string;
  /** Routed file operations for main's checkouts; `node:fs/promises` by default. */
  fs?: FolderFs;
  /** Is this person a member of the workspace? */
  isMember(workspaceId: string, userId: string): Promise<boolean>;
  /** Appends uploaded device events to the thread's log in one transaction and returns their seqs. */
  appendUploaded(projectId: string, group: AppendGroup): Promise<number[]>;
  /** Lease changes, for the engine (cancel a main turn, notify clients). */
  onLease?(threadId: string, events: LeaseEvent[]): void;
  /** Runs `git update-index --refresh` in a checkout after a pull touched `.git`. */
  refreshGit?(root: string): Promise<void>;
  now?(): number;
}

const run = promisify(execFile);

export async function refreshGitIndex(root: string): Promise<void> {
  // Exit status 1 only means some files differ from the index: still refreshed.
  await run("git", ["update-index", "-q", "--refresh"], { cwd: root }).catch(() => {});
}

export class SyncService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly sides = new Map<string, FolderSide>();
  /** A forced handover's turn to cancel, until its device next calls. */
  private readonly cancels = new Map<string, { nodeId: string; turnId: string }>();
  private readonly now: () => number;

  constructor(private readonly deps: SyncServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** One lease change at a time per thread; the database's epoch check backs it across processes. */
  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.catch(() => {});
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return next;
  }

  // ------------------------------------------------------------------ access

  /** The calling device: an active personal node, and its owner. */
  async device(nodeId: string): Promise<{ nodeId: string; userId: string; name: string }> {
    const node = await this.deps.store.node(nodeId);
    if (!node || node.kind !== "personal" || !node.ownerUserId || node.status !== "active") throw new SyncError("only a signed-in personal device may do this", 403);
    return { nodeId, userId: node.ownerUserId, name: node.name };
  }

  /**
   * A device may work on a project when its owner is a member of the
   * project's workspace, the project is `sync`, and the device holds a clone
   * (plan14 §3 access: Sync projects only).
   */
  private async deviceProject(nodeId: string, projectId: string) {
    const device = await this.device(nodeId);
    const project = await this.deps.store.project(projectId);
    if (!project || !(await this.deps.isMember(project.workspaceId, device.userId))) throw new SyncError("project not found", 404);
    if (project.location !== "sync") throw new SyncError("this project is not synced to devices", 409, "not-sync");
    if (!(await this.deps.store.devices(projectId)).some((d) => d.nodeId === nodeId)) throw new SyncError("this device holds no clone of the project", 403, "not-cloned");
    return { device, project };
  }

  private async deviceThread(nodeId: string, threadId: string) {
    const thread = await this.deps.store.thread(threadId);
    if (!thread) throw new SyncError("session not found", 404);
    await this.deviceProject(nodeId, thread.projectId);
    return thread;
  }

  // ------------------------------------------------------------------ leases

  private view(state: LeaseState, ok: boolean, reason: LeaseRefusal | null, cancelTurn: string | null = null): LeaseView {
    return { ok, reason, holder: state.holder, epoch: state.epoch, leaseUntil: state.leaseUntil, cancelTurn };
  }

  /** Reads, changes and writes a thread's lease; retries once when another process moved it in between. */
  private async change(threadId: string, step: (s: LeaseState, now: number) => { ok: boolean; state: LeaseState; events: LeaseEvent[]; reason?: LeaseRefusal }) {
    return this.serial(threadId, async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const thread = await this.deps.store.thread(threadId);
        if (!thread) throw new SyncError("session not found", 404);
        const now = this.now();
        const result = step(thread.lease, now);
        const changed = JSON.stringify(result.state) !== JSON.stringify(thread.lease);
        if (changed && !(await this.deps.store.saveLease(threadId, thread.lease.epoch, result.state))) continue;
        for (const e of result.events) if (e.type === "cancel-turn" && e.nodeId) this.cancels.set(threadId, { nodeId: e.nodeId, turnId: e.turnId });
        if (result.events.length) this.deps.onLease?.(threadId, result.events);
        return { ...result, reason: result.reason ?? null };
      }
      throw new SyncError("the session's runner is changing; try again", 409, "busy");
    });
  }

  private takeCancel(threadId: string, nodeId: string): string | null {
    const c = this.cancels.get(threadId);
    if (!c || c.nodeId !== nodeId) return null;
    this.cancels.delete(threadId);
    return c.turnId;
  }

  /** `sync.lease` from a device. */
  async deviceLease(nodeId: string, threadId: string, op: "acquire" | "renew" | "release", epoch?: number): Promise<LeaseView> {
    await this.deviceThread(nodeId, threadId);
    const r = await this.change(threadId, (s, now) => {
      if (op === "acquire") return acquire(s, nodeId, now);
      if (op === "renew") return renew(s, nodeId, epoch ?? -1, now);
      const settled = settle(s, now);
      if (settled.state.holder !== nodeId) return { ok: false, state: settled.state, events: settled.events, reason: "not-holder" as const };
      return requestHandover(settled.state, null, now);
    });
    return this.view(r.state, r.ok, r.reason, this.takeCancel(threadId, nodeId));
  }

  /** `sync.turn` from a device. */
  async deviceTurn(nodeId: string, threadId: string, epoch: number, turnId: string, phase: "started" | "ended"): Promise<LeaseView> {
    await this.deviceThread(nodeId, threadId);
    const writer = { nodeId, epoch };
    const r = await this.change(threadId, (s, now) => (phase === "started" ? turnStarted(s, writer, turnId, now) : turnEnded(s, writer, turnId, now)));
    return this.view(r.state, r.ok, r.reason, this.takeCancel(threadId, nodeId));
  }

  /**
   * **Run here** (`to`: a device) / **Run on server** (`to: null`), from a
   * person. During a turn it waits for the boundary unless `force`.
   */
  async handover(userId: string, threadId: string, to: string | null, force = false): Promise<LeaseView> {
    const thread = await this.deps.store.thread(threadId);
    if (!thread) throw new SyncError("session not found", 404);
    const project = await this.deps.store.project(thread.projectId);
    if (!project || !(await this.deps.isMember(project.workspaceId, userId))) throw new SyncError("session not found", 404);
    if (to !== null) {
      if (project.location !== "sync") throw new SyncError("only a Sync project's sessions run on a device", 409, "not-sync");
      if (!(await this.deps.store.devices(project.id)).some((d) => d.nodeId === to)) throw new SyncError("that device holds no clone of the project", 409, "not-cloned");
    }
    const r = await this.change(threadId, (s, now) => requestHandover(s, to, now, { force }));
    return this.view(r.state, r.ok, r.reason);
  }

  /** The interrupted-turn card: rerun on the server, or wait for the device. Returns the turn to rerun. */
  async resolveInterrupted(userId: string, threadId: string, choice: "server" | "wait"): Promise<string | null> {
    const thread = await this.deps.store.thread(threadId);
    if (!thread) throw new SyncError("session not found", 404);
    const project = await this.deps.store.project(thread.projectId);
    if (!project || !(await this.deps.isMember(project.workspaceId, userId))) throw new SyncError("session not found", 404);
    let rerun: string | null = null;
    await this.change(threadId, (s, now) => {
      const r = resolveInterrupted(s, choice, now);
      rerun = r.rerun;
      return { ok: true, state: r.state, events: r.events };
    });
    return rerun;
  }

  /**
   * Where a thread's turns run now: null for main, else the device's node id.
   * Settles a lapsed device lease first (the thread returns to main, the
   * turn is marked interrupted). Cloud projects are always main.
   */
  async runnerFor(threadId: string): Promise<{ holder: string | null; epoch: number; interrupted: LeaseState["interrupted"] }> {
    const thread = await this.deps.store.thread(threadId);
    if (!thread || (thread.lease.holder === null && thread.lease.epoch === 0 && !thread.lease.interrupted)) return { holder: null, epoch: thread?.lease.epoch ?? 0, interrupted: null };
    const r = await this.change(threadId, (s, now) => ({ ok: true, ...settle(s, now) }));
    return { holder: r.state.holder, epoch: r.state.epoch, interrupted: r.state.interrupted };
  }

  /** Main starts a turn of a thread it holds. Refused when a device holds it, or a handover waits. */
  /**
   * `alive` says whether main still runs a turn of its own: one the lease
   * shows running that main no longer runs (a restart cut it off) is closed
   * first, at its boundary, so it cannot hold the session forever.
   */
  async mainTurnStarted(threadId: string, turnId: string, alive?: (turnId: string) => boolean): Promise<LeaseView> {
    const r = await this.change(threadId, (s, now) => {
      let state = s;
      const events: LeaseEvent[] = [];
      const settled = settle(s, now).state;
      if (alive && settled.holder === null && settled.runningTurn && settled.runningTurn !== turnId && !alive(settled.runningTurn)) {
        const closed = turnEnded(s, { nodeId: null, epoch: settled.epoch }, settled.runningTurn, now);
        if (closed.ok) {
          state = closed.state;
          events.push(...closed.events);
        }
      }
      const started = turnStarted(state, { nodeId: null, epoch: settle(state, now).state.epoch }, turnId, now);
      return { ...started, events: [...events, ...started.events] };
    });
    return this.view(r.state, r.ok, r.reason);
  }

  /** A device's name, for saying where a session runs. */
  async deviceName(nodeId: string): Promise<string | null> {
    return (await this.deps.store.node(nodeId))?.name ?? null;
  }

  /**
   * The Sync projects this device holds a clone of, and where: what its
   * sync loop works on (`sync.projects`).
   */
  async deviceProjects(nodeId: string): Promise<{ projectId: string; localPath: string; threads: Awaited<ReturnType<SyncStore["heldThreads"]>> }[]> {
    const device = await this.device(nodeId);
    const rows = await this.deps.store.deviceProjects(nodeId);
    const out: { projectId: string; localPath: string; threads: Awaited<ReturnType<SyncStore["heldThreads"]>> }[] = [];
    for (const row of rows) {
      const project = await this.deps.store.project(row.projectId);
      if (project?.location !== "sync" || !(await this.deps.isMember(project.workspaceId, device.userId))) continue;
      out.push({ projectId: row.projectId, localPath: row.localPath, threads: await this.deps.store.heldThreads(row.projectId, nodeId) });
    }
    return out;
  }

  async mainTurnEnded(threadId: string, turnId: string): Promise<LeaseView> {
    const r = await this.change(threadId, (s, now) => {
      const settled = settle(s, now).state;
      if (settled.holder !== null || settled.runningTurn !== turnId) return { ok: true, state: settled, events: [] };
      return turnEnded(s, { nodeId: null, epoch: settled.epoch }, turnId, now);
    });
    return this.view(r.state, r.ok, r.reason);
  }

  // ------------------------------------------------------------------ chat queue and outbox

  /** `sync.queue`: the messages a runner has not taken, in seq order. */
  async queue(nodeId: string, threadId: string, afterSeq: number) {
    await this.deviceThread(nodeId, threadId);
    return this.deps.store.messagesAfter(threadId, afterSeq);
  }

  /** `sync.upload`: the device outbox. */
  async upload(nodeId: string, batch: readonly OutboxEvent[]): Promise<UploadVerdict[]> {
    if (!batch.length) return [];
    if (batch.some((e) => e.originNode !== nodeId)) throw new SyncError("a device uploads only its own events", 403);
    const projectOf = new Map<string, string>();
    for (const threadId of new Set(batch.map((e) => e.threadId))) projectOf.set(threadId, (await this.deviceThread(nodeId, threadId)).projectId);
    // One upload per device at a time, so two reconnects cannot both claim the same events.
    return this.serial(`upload:${nodeId}`, () =>
      acceptUpload(
        {
          lookup: (origin, localSeq) => this.deps.store.uploaded(origin, localSeq),
          lease: async (threadId) => (await this.deps.store.thread(threadId))!.lease,
          append: (group) => this.deps.appendUploaded(projectOf.get(group.threadId)!, group),
        },
        batch,
        this.now(),
      ),
    );
  }

  // ------------------------------------------------------------------ files

  private side(projectId: string): FolderSide {
    let side = this.sides.get(projectId);
    if (!side) {
      const store = this.deps.store;
      side = new FolderSide({
        nodeId: MAIN_NODE_ID,
        root: this.deps.projectRoot(projectId),
        ...(this.deps.fs ? { fs: this.deps.fs } : {}),
        ignore: createIgnore(),
        versions: {
          load: () => store.fileVersions(projectId),
          save: async (versions, changed) => {
            const rows: Record<string, FileVersion> = {};
            for (const p of changed) if (versions[p]) rows[p] = versions[p];
            await store.putFileVersions(projectId, rows);
          },
        },
      });
      this.sides.set(projectId, side);
    }
    return side;
  }

  /** `sync.index`: main's files with their versions, after a rescan of main's checkout. */
  async index(nodeId: string, projectId: string): Promise<({ path: string } & FileVersion)[]> {
    await this.deviceProject(nodeId, projectId);
    const index = await this.serial(`files:${projectId}`, () => this.side(projectId).index());
    return Object.entries(index).map(([path, v]) => ({ path, ...v }));
  }

  /** `sync.read`: a file of main's as a manifest, its pieces put in the chunk store. */
  async read(nodeId: string, projectId: string, path: string): Promise<FileManifest | null> {
    await this.deviceProject(nodeId, projectId);
    const bytes = await this.side(projectId).read(path);
    if (!bytes) return null;
    const { manifest, pieces } = chunkBytes(bytes);
    for (let i = 0; i < pieces.length; i++) await this.deps.chunks.put(manifest.chunks[i]!.sha256, pieces[i]!);
    return manifest;
  }

  /**
   * `sync.write`: a device writes main's copy of a file. Refused (`stale`)
   * unless the new vector dominates main's current one: main changed the
   * file since the device planned, and the next round decides again.
   */
  async write(nodeId: string, projectId: string, path: string, version: FileVersion, manifest: FileManifest | null): Promise<{ ok: boolean; reason: string | null }> {
    await this.deviceProject(nodeId, projectId);
    if (createIgnore()(path)) return { ok: false, reason: "ignored" };
    return this.serial(`files:${projectId}`, async () => {
      const side = this.side(projectId);
      const current = await side.version(path);
      if (current) {
        const order = compareVectors(version.vector, current.vector);
        if (order !== "after" && !(order === "equal" && current.sha256 === version.sha256)) return { ok: false, reason: "stale" };
      }
      if ((manifest === null) !== (version.sha256 === null) || (manifest && manifest.sha256 !== version.sha256)) return { ok: false, reason: "manifest does not match the version" };
      const bytes = manifest ? await assemble(this.deps.chunks, manifest) : null;
      await side.write(path, bytes, version);
      return { ok: true, reason: null };
    });
  }

  /** `sync.record`: merges a vector for a file whose content is the same on both sides. */
  async record(nodeId: string, projectId: string, path: string, vector: VersionVector) {
    await this.deviceProject(nodeId, projectId);
    await this.serial(`files:${projectId}`, async () => {
      const side = this.side(projectId);
      const current = await side.version(path);
      // Only ever merges forward: a record never loses a counter main has.
      if (current && compareVectors(vector, current.vector) !== "before") await side.record(path, { ...current.vector, ...Object.fromEntries(Object.entries(vector).map(([k, n]) => [k, Math.max(n, current.vector[k] ?? 0)])) });
    });
  }

  /** `sync.done`: the end of a device's round. */
  async done(nodeId: string, projectId: string, changed: readonly string[], conflicts: readonly ConflictRecord[]) {
    await this.deviceProject(nodeId, projectId);
    for (const c of conflicts) await this.deps.store.addConflict(projectId, { path: c.path, conflictPath: c.conflictPath, nodeId: c.nodeId, sha256: c.sha256 });
    if (touchesGit(changed)) await (this.deps.refreshGit ?? refreshGitIndex)(this.deps.projectRoot(projectId));
    const open = (await this.deps.store.openConflicts(projectId)).length;
    await this.deps.store.setDeviceState(projectId, nodeId, open ? "conflict" : "in_sync");
  }

  async chunksMissing(nodeId: string, hashes: readonly string[]): Promise<string[]> {
    await this.device(nodeId);
    const out: string[] = [];
    for (const h of new Set(hashes)) if (!(await this.deps.chunks.has(h))) out.push(h);
    return out;
  }

  async chunkPut(nodeId: string, sha256: string, data: Buffer) {
    await this.device(nodeId);
    await this.deps.chunks.put(sha256, data);
  }

  async chunkGet(nodeId: string, sha256: string): Promise<Buffer | null> {
    await this.device(nodeId);
    return this.deps.chunks.get(sha256);
  }

  // ------------------------------------------------------------------ conflicts

  /**
   * Resolves a conflict from the web: `mine` puts the conflict copy's content
   * in place, `theirs` keeps main's, `discard` the same as theirs; each
   * removes the copy. The changes reach devices in their next round.
   */
  async resolveConflict(userId: string, projectId: string, conflictPath: string, resolution: "mine" | "theirs" | "discard") {
    const project = await this.deps.store.project(projectId);
    if (!project || !(await this.deps.isMember(project.workspaceId, userId))) throw new SyncError("project not found", 404);
    const row = (await this.deps.store.openConflicts(projectId)).find((c) => c.conflictPath === conflictPath);
    if (!row) throw new SyncError("no such conflict", 404);
    await this.serial(`files:${projectId}`, async () => {
      const fs = this.deps.fs ?? (nodeFs as unknown as FolderFs);
      const root = this.deps.projectRoot(projectId);
      const side = this.side(projectId);
      if (resolution === "mine") {
        const copy = await side.read(conflictPath);
        if (copy) await fs.writeFile(join(root, row.path), copy);
      }
      await fs.rm(join(root, conflictPath), { force: true });
      // The next index scan records both as main's own changes, so they win on every device.
      await side.index();
    });
    await this.deps.store.resolveConflict(projectId, conflictPath, resolution);
  }

  // ------------------------------------------------------------------ mode moves

  /**
   * Turn on cloud sync / Clone to this device / Detach / Remove from this
   * device, from a person signed in on that device (or on the web for
   * their own device). Snapshot transfer is the first sync round the device
   * runs afterwards: an empty side against a full one copies everything.
   */
  async modeChange(userId: string, projectId: string, action: ModeAction, nodeId: string, localPath?: string) {
    const project = await this.deps.store.project(projectId);
    if (!project || !(await this.deps.isMember(project.workspaceId, userId))) throw new SyncError("project not found", 404);
    const node = await this.deps.store.node(nodeId);
    if (!node || node.kind !== "personal" || node.ownerUserId !== userId) throw new SyncError("that is not one of your devices", 403);
    if ((action === "enable" || action === "clone") && !localPath) throw new SyncError("a folder on the device is required", 400);
    const devices = (await this.deps.store.devices(projectId)).map((d) => d.nodeId);
    const planned = planModeChange({ location: project.location, homeNodeId: project.homeNodeId, devices }, action, nodeId);
    if (!planned.ok) throw new SyncError(`cannot ${action}: ${planned.reason}`, 409, planned.reason);
    const { change } = planned;
    if (change.archiveMain) await this.deps.store.removeDevice(projectId, null);
    else if (change.device?.add) await this.deps.store.addDevice(projectId, nodeId, localPath!);
    else if (change.device) await this.deps.store.removeDevice(projectId, nodeId);
    await this.deps.store.setLocation(projectId, {
      location: change.next.location,
      homeNodeId: change.next.homeNodeId,
      syncArchivedAt: change.archiveMain ? new Date(this.now()) : change.next.location === "sync" ? null : project.syncArchivedAt,
    });
    return change;
  }

  /** When main's copy of a detached project may be deleted. */
  static archiveExpiry(archivedAt: Date | null): Date | null {
    return archivedAt ? new Date(archivedAt.getTime() + DETACH_ARCHIVE_MS) : null;
  }

  // ------------------------------------------------------------------ status

  async status(userId: string, projectId: string, threadId: string | null, online: (nodeId: string) => boolean) {
    const project = await this.deps.store.project(projectId);
    if (!project || !(await this.deps.isMember(project.workspaceId, userId))) throw new SyncError("project not found", 404);
    const devices = await this.deps.store.devices(projectId);
    const conflicts = await this.deps.store.openConflicts(projectId);
    let lease: LeaseState | null = null;
    if (threadId) {
      const thread = await this.deps.store.thread(threadId);
      if (!thread || thread.projectId !== projectId) throw new SyncError("session not found", 404);
      lease = settle(thread.lease, this.now()).state;
    }
    const nameOf = async (id: string | null) => (id ? (devices.find((d) => d.nodeId === id)?.name ?? (await this.deps.store.node(id))?.name ?? id) : null);
    return {
      mode: project.location,
      devices: devices.map((d) => ({ nodeId: d.nodeId, name: d.name, state: online(d.nodeId) ? d.state : "offline", localPath: d.localPath, online: online(d.nodeId), behind: 0 })),
      conflicts: conflicts.map((c) => ({ id: c.id, path: c.path, conflictPath: c.conflictPath, nodeId: c.nodeId, createdAt: c.createdAt.toISOString() })),
      runnerNodeId: lease?.holder ?? null,
      runnerName: await nameOf(lease?.holder ?? null),
      runnerEpoch: lease?.epoch ?? 0,
      leaseUntil: lease?.leaseUntil ? new Date(lease.leaseUntil).toISOString() : null,
      runningTurn: lease?.runningTurn ?? null,
      pendingHandover: lease?.pending ? { to: lease.pending.to } : null,
      interrupted: lease?.interrupted ? { turnId: lease.interrupted.turnId, nodeId: lease.interrupted.nodeId, nodeName: await nameOf(lease.interrupted.nodeId) } : null,
      archivedUntil: SyncService.archiveExpiry(project.syncArchivedAt)?.toISOString() ?? null,
    };
  }
}
