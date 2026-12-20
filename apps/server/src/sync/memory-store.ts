import { randomUUID } from "node:crypto";
import { initialLease, type FileVersion, type LeaseState } from "@ucch/sync";
import type { ConflictRow, DeviceRow, SyncNode, SyncProject, SyncStore } from "./store.js";

/** `SyncStore` over memory, for tests and simulations. */
export class MemorySyncStore implements SyncStore {
  readonly projects = new Map<string, SyncProject>();
  readonly nodes = new Map<string, SyncNode>();
  readonly devicesOf = new Map<string, (Omit<DeviceRow, "name" | "ownerUserId">)[]>();
  readonly threads = new Map<string, { projectId: string; lease: LeaseState }>();
  readonly files = new Map<string, Record<string, FileVersion>>();
  readonly conflicts = new Map<string, (ConflictRow & { resolution: string | null })[]>();
  readonly messages = new Map<string, { seq: number; text: string; event: unknown }[]>();
  readonly uploads = new Map<string, { seq: number; branchTurnId: string | null }>();

  addThread(threadId: string, projectId: string) {
    this.threads.set(threadId, { projectId, lease: initialLease() });
  }

  async project(projectId: string) {
    return this.projects.get(projectId) ?? null;
  }

  async setLocation(projectId: string, next: Pick<SyncProject, "location" | "homeNodeId" | "syncArchivedAt">) {
    const p = this.projects.get(projectId);
    if (p) this.projects.set(projectId, { ...p, ...next });
  }

  async node(nodeId: string) {
    return this.nodes.get(nodeId) ?? null;
  }

  async devices(projectId: string): Promise<DeviceRow[]> {
    return (this.devicesOf.get(projectId) ?? []).map((d) => ({ ...d, name: this.nodes.get(d.nodeId)?.name ?? d.nodeId, ownerUserId: this.nodes.get(d.nodeId)?.ownerUserId ?? null }));
  }

  async addDevice(projectId: string, nodeId: string, localPath: string) {
    const list = (this.devicesOf.get(projectId) ?? []).filter((d) => d.nodeId !== nodeId);
    list.push({ nodeId, localPath, state: "cloning" });
    this.devicesOf.set(projectId, list);
  }

  async removeDevice(projectId: string, nodeId: string | null) {
    this.devicesOf.set(projectId, nodeId ? (this.devicesOf.get(projectId) ?? []).filter((d) => d.nodeId !== nodeId) : []);
  }

  async setDeviceState(projectId: string, nodeId: string, state: string) {
    for (const d of this.devicesOf.get(projectId) ?? []) if (d.nodeId === nodeId) d.state = state;
  }

  async thread(threadId: string) {
    const t = this.threads.get(threadId);
    return t ? { projectId: t.projectId, lease: { ...t.lease } } : null;
  }

  async saveLease(threadId: string, expectEpoch: number, state: LeaseState) {
    const t = this.threads.get(threadId);
    if (!t || t.lease.epoch !== expectEpoch) return false;
    t.lease = { ...state };
    return true;
  }

  async fileVersions(projectId: string) {
    return { ...(this.files.get(projectId) ?? {}) };
  }

  async putFileVersions(projectId: string, rows: Record<string, FileVersion>) {
    this.files.set(projectId, { ...(this.files.get(projectId) ?? {}), ...rows });
  }

  async openConflicts(projectId: string) {
    return (this.conflicts.get(projectId) ?? []).filter((c) => c.resolution === null);
  }

  async addConflict(projectId: string, row: Omit<ConflictRow, "id" | "createdAt">) {
    const list = this.conflicts.get(projectId) ?? [];
    if (list.some((c) => c.conflictPath === row.conflictPath)) return;
    list.push({ ...row, id: randomUUID(), createdAt: new Date(), resolution: null });
    this.conflicts.set(projectId, list);
  }

  async resolveConflict(projectId: string, conflictPath: string, resolution: string) {
    const c = (this.conflicts.get(projectId) ?? []).find((x) => x.conflictPath === conflictPath && x.resolution === null);
    if (!c) return null;
    c.resolution = resolution;
    return c;
  }

  async messagesAfter(threadId: string, afterSeq: number) {
    return (this.messages.get(threadId) ?? []).filter((m) => m.seq > afterSeq);
  }

  async deviceProjects(nodeId: string) {
    const out: { projectId: string; localPath: string }[] = [];
    for (const [projectId, list] of this.devicesOf) for (const d of list) if (d.nodeId === nodeId) out.push({ projectId, localPath: d.localPath });
    return out;
  }

  async heldThreads(projectId: string, nodeId: string) {
    return [...this.threads].filter(([, t]) => t.projectId === projectId && t.lease.holder === nodeId).map(([threadId, t]) => ({ threadId, epoch: t.lease.epoch, takenSeq: 0 }));
  }

  async uploaded(originNode: string, localSeq: number) {
    return this.uploads.get(`${originNode}\u0000${localSeq}`) ?? null;
  }
}
