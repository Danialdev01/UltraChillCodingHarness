import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { events, nodes, projectDevices, projectFileVersions, projects, syncConflicts, syncEventUploads, threads, type Database } from "@ucch/db";
import type { FileVersion, LeaseState, ProjectLocation } from "@ucch/sync";

/**
 * What the Sync service reads and writes in main's database (plan14 §2, §3).
 * An interface so the service is tested over memory (`service.test.ts`).
 */

export interface SyncProject {
  id: string;
  workspaceId: string;
  location: ProjectLocation;
  homeNodeId: string | null;
  syncArchivedAt: Date | null;
}

export interface DeviceRow {
  nodeId: string;
  name: string;
  localPath: string;
  state: string;
  ownerUserId: string | null;
}

export interface ConflictRow {
  id: string;
  path: string;
  conflictPath: string;
  nodeId: string;
  sha256: string;
  createdAt: Date;
}

export interface SyncNode {
  id: string;
  name: string;
  kind: string;
  status: string;
  ownerUserId: string | null;
}

export interface SyncStore {
  project(projectId: string): Promise<SyncProject | null>;
  setLocation(projectId: string, next: { location: ProjectLocation; homeNodeId: string | null; syncArchivedAt: Date | null }): Promise<void>;
  node(nodeId: string): Promise<SyncNode | null>;
  devices(projectId: string): Promise<DeviceRow[]>;
  addDevice(projectId: string, nodeId: string, localPath: string): Promise<void>;
  /** Drops one device's row, or all of them with `nodeId: null`. */
  removeDevice(projectId: string, nodeId: string | null): Promise<void>;
  setDeviceState(projectId: string, nodeId: string, state: string): Promise<void>;
  thread(threadId: string): Promise<{ projectId: string; lease: LeaseState } | null>;
  /** Writes a lease if its epoch is still `expectEpoch`. False when another writer moved it first. */
  saveLease(threadId: string, expectEpoch: number, state: LeaseState): Promise<boolean>;
  fileVersions(projectId: string): Promise<Record<string, FileVersion>>;
  putFileVersions(projectId: string, rows: Record<string, FileVersion>): Promise<void>;
  openConflicts(projectId: string): Promise<ConflictRow[]>;
  addConflict(projectId: string, row: Omit<ConflictRow, "id" | "createdAt">): Promise<void>;
  resolveConflict(projectId: string, conflictPath: string, resolution: string): Promise<ConflictRow | null>;
  /** `user.message` events of a thread after `afterSeq`. */
  messagesAfter(threadId: string, afterSeq: number): Promise<{ seq: number; text: string; event: unknown }[]>;
  uploaded(originNode: string, localSeq: number): Promise<{ seq: number; branchTurnId: string | null } | null>;
  /** The projects a device holds a clone of, and where on it. */
  deviceProjects(nodeId: string): Promise<{ projectId: string; localPath: string }[]>;
  /**
   * A project's sessions whose runner lease `nodeId` holds, with the epoch it
   * holds them at and `takenSeq`, the seq of the session's last `turn.started`:
   * messages after it are the ones no runner has taken.
   */
  heldThreads(projectId: string, nodeId: string): Promise<{ threadId: string; epoch: number; takenSeq: number }[]>;
}

type ThreadLeaseRow = Pick<typeof threads.$inferSelect, "runnerNodeId" | "runnerLeaseUntil" | "runnerEpoch" | "runnerState">;

export function leaseFromRow(row: ThreadLeaseRow): LeaseState {
  const extra = row.runnerState ?? { runningTurn: null, pending: null, interrupted: null };
  return {
    holder: row.runnerNodeId,
    epoch: row.runnerEpoch,
    leaseUntil: row.runnerNodeId ? (row.runnerLeaseUntil?.getTime() ?? 0) : null,
    runningTurn: extra.runningTurn,
    pending: extra.pending,
    interrupted: extra.interrupted,
  };
}

export class DrizzleSyncStore implements SyncStore {
  constructor(private readonly db: Database) {}

  async project(projectId: string): Promise<SyncProject | null> {
    const [row] = await this.db
      .select({ id: projects.id, workspaceId: projects.workspaceId, location: projects.location, homeNodeId: projects.homeNodeId, syncArchivedAt: projects.syncArchivedAt })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    return row ? { ...row, location: row.location as ProjectLocation } : null;
  }

  async setLocation(projectId: string, next: { location: ProjectLocation; homeNodeId: string | null; syncArchivedAt: Date | null }) {
    await this.db.update(projects).set(next).where(eq(projects.id, projectId));
  }

  async node(nodeId: string): Promise<SyncNode | null> {
    const [row] = await this.db.select({ id: nodes.id, name: nodes.name, kind: nodes.kind, status: nodes.status, ownerUserId: nodes.ownerUserId, label: nodes.deviceLabel }).from(nodes).where(eq(nodes.id, nodeId)).limit(1);
    return row ? { id: row.id, name: row.label ?? row.name, kind: row.kind, status: row.status, ownerUserId: row.ownerUserId } : null;
  }

  async devices(projectId: string): Promise<DeviceRow[]> {
    const rows = await this.db
      .select({ nodeId: projectDevices.nodeId, localPath: projectDevices.localPath, state: projectDevices.state, name: nodes.name, label: nodes.deviceLabel, ownerUserId: nodes.ownerUserId })
      .from(projectDevices)
      .innerJoin(nodes, eq(nodes.id, projectDevices.nodeId))
      .where(eq(projectDevices.projectId, projectId))
      .orderBy(asc(projectDevices.createdAt));
    return rows.map((r) => ({ nodeId: r.nodeId, name: r.label ?? r.name, localPath: r.localPath, state: r.state, ownerUserId: r.ownerUserId }));
  }

  async addDevice(projectId: string, nodeId: string, localPath: string) {
    await this.db
      .insert(projectDevices)
      .values({ projectId, nodeId, localPath, state: "cloning" })
      .onConflictDoUpdate({ target: [projectDevices.projectId, projectDevices.nodeId], set: { localPath, state: "cloning", updatedAt: new Date() } });
  }

  async removeDevice(projectId: string, nodeId: string | null) {
    await this.db.delete(projectDevices).where(nodeId ? and(eq(projectDevices.projectId, projectId), eq(projectDevices.nodeId, nodeId)) : eq(projectDevices.projectId, projectId));
  }

  async setDeviceState(projectId: string, nodeId: string, state: string) {
    await this.db
      .update(projectDevices)
      .set({ state, updatedAt: new Date() })
      .where(and(eq(projectDevices.projectId, projectId), eq(projectDevices.nodeId, nodeId)));
  }

  async thread(threadId: string) {
    const [row] = await this.db
      .select({ projectId: threads.projectId, runnerNodeId: threads.runnerNodeId, runnerLeaseUntil: threads.runnerLeaseUntil, runnerEpoch: threads.runnerEpoch, runnerState: threads.runnerState })
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    return row ? { projectId: row.projectId, lease: leaseFromRow(row) } : null;
  }

  async saveLease(threadId: string, expectEpoch: number, state: LeaseState) {
    const rows = await this.db
      .update(threads)
      .set({
        runnerNodeId: state.holder,
        runnerLeaseUntil: state.leaseUntil === null ? null : new Date(state.leaseUntil),
        runnerEpoch: state.epoch,
        runnerState: { runningTurn: state.runningTurn, pending: state.pending, interrupted: state.interrupted },
      })
      .where(and(eq(threads.id, threadId), eq(threads.runnerEpoch, expectEpoch)))
      .returning({ id: threads.id });
    return rows.length > 0;
  }

  async fileVersions(projectId: string) {
    const rows = await this.db.select().from(projectFileVersions).where(eq(projectFileVersions.projectId, projectId));
    const out: Record<string, FileVersion> = {};
    for (const r of rows) {
      out[r.path] = { vector: r.vector, sha256: r.deleted ? null : r.sha256, size: r.size, ...(r.mtime !== null ? { mtime: r.mtime } : {}) };
    }
    return out;
  }

  async putFileVersions(projectId: string, rows: Record<string, FileVersion>) {
    const values = Object.entries(rows).map(([path, v]) => ({
      projectId,
      path,
      vector: { ...v.vector },
      sha256: v.sha256 ?? "",
      size: v.size ?? 0,
      mtime: v.mtime === undefined ? null : Math.floor(v.mtime),
      deleted: v.sha256 === null,
      updatedAt: new Date(),
    }));
    for (let i = 0; i < values.length; i += 1000) {
      await this.db
        .insert(projectFileVersions)
        .values(values.slice(i, i + 1000))
        .onConflictDoUpdate({
          target: [projectFileVersions.projectId, projectFileVersions.path],
          set: { vector: sql`excluded.vector`, sha256: sql`excluded.sha256`, size: sql`excluded.size`, mtime: sql`excluded.mtime`, deleted: sql`excluded.deleted`, updatedAt: sql`excluded.updated_at` },
        });
    }
  }

  async openConflicts(projectId: string) {
    return this.db
      .select({ id: syncConflicts.id, path: syncConflicts.path, conflictPath: syncConflicts.conflictPath, nodeId: syncConflicts.nodeId, sha256: syncConflicts.sha256, createdAt: syncConflicts.createdAt })
      .from(syncConflicts)
      .where(and(eq(syncConflicts.projectId, projectId), isNull(syncConflicts.resolvedAt)))
      .orderBy(asc(syncConflicts.createdAt));
  }

  async addConflict(projectId: string, row: Omit<ConflictRow, "id" | "createdAt">) {
    await this.db.insert(syncConflicts).values({ projectId, ...row }).onConflictDoNothing();
  }

  async resolveConflict(projectId: string, conflictPath: string, resolution: string) {
    const [row] = await this.db
      .update(syncConflicts)
      .set({ resolvedAt: new Date(), resolution })
      .where(and(eq(syncConflicts.projectId, projectId), eq(syncConflicts.conflictPath, conflictPath), isNull(syncConflicts.resolvedAt)))
      .returning();
    return row ? { id: row.id, path: row.path, conflictPath: row.conflictPath, nodeId: row.nodeId, sha256: row.sha256, createdAt: row.createdAt } : null;
  }

  async messagesAfter(threadId: string, afterSeq: number) {
    const rows = await this.db
      .select({ seq: events.seq, payload: events.payload })
      .from(events)
      .where(and(eq(events.threadId, threadId), gt(events.seq, afterSeq), inArray(events.type, ["user.message"])))
      .orderBy(asc(events.seq))
      .limit(500);
    return rows.map((r) => ({ seq: r.seq, text: (r.payload as { text?: string }).text ?? "", event: r.payload }));
  }

  async deviceProjects(nodeId: string) {
    return this.db.select({ projectId: projectDevices.projectId, localPath: projectDevices.localPath }).from(projectDevices).where(eq(projectDevices.nodeId, nodeId)).orderBy(asc(projectDevices.createdAt));
  }

  async heldThreads(projectId: string, nodeId: string) {
    return this.db
      .select({
        threadId: threads.id,
        epoch: threads.runnerEpoch,
        takenSeq: sql<number>`coalesce((select max(${events.seq}) from ${events} where ${events.threadId} = ${threads.id} and ${events.type} = 'turn.started'), 0)::int`,
      })
      .from(threads)
      .where(and(eq(threads.projectId, projectId), eq(threads.runnerNodeId, nodeId)))
      .limit(200);
  }

  async uploaded(originNode: string, localSeq: number) {
    const [row] = await this.db
      .select({ seq: syncEventUploads.seq, branchTurnId: syncEventUploads.branchTurnId })
      .from(syncEventUploads)
      .where(and(eq(syncEventUploads.originNodeId, originNode), eq(syncEventUploads.localSeq, localSeq)))
      .limit(1);
    return row ? { seq: row.seq ?? 0, branchTurnId: row.branchTurnId } : null;
  }
}
