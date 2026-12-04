import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { knowledgeBases, nodeJoinTokens, nodes, projects, workspaceReplicas, workspaces, type Database } from "@ucch/db";
import { LOCAL_NODE_ID, type NodeAvailability, type NodeCapacity, type NodeStatus, type PlacementState, type Redundancy, type ReplicaState } from "@ucch/protocol";

/**
 * Where main keeps what it knows about nodes and placements (plan10 A2, C).
 * An interface, so the registry, routes and placement logic are tested
 * against the in-memory store below and run against Postgres.
 */

export interface NodeRow {
  id: string;
  name: string;
  hostname: string | null;
  os: string | null;
  arch: string | null;
  publicKey: string | null;
  status: NodeStatus;
  availability: NodeAvailability;
  labels: string[];
  version: string | null;
  capabilities: string[];
  capacity: NodeCapacity | null;
  directUrl: string | null;
  lastSeenAt: Date | null;
  createdAt: Date;
}

export interface JoinTokenRow {
  id: string;
  name: string;
  availability: NodeAvailability;
  labels: string[];
  expiresAt: Date;
  usedAt: Date | null;
  nodeId: string | null;
}

export interface WorkspacePlacement {
  workspaceId: string;
  primaryNodeId: string;
  secondaryNodeId: string | null;
  redundancy: Redundancy;
  generation: number;
  placementState: PlacementState;
}

export interface ReplicaRow {
  workspaceId: string;
  nodeId: string;
  role: "primary" | "secondary";
  state: ReplicaState;
  journalSeq: number;
  lagBytes: number;
  lastSyncedAt: Date | null;
  error: string | null;
}

export type OwnerKind = "project" | "workspace" | "kbase";

export interface NodeStore {
  listNodes(): Promise<NodeRow[]>;
  getNode(id: string): Promise<NodeRow | null>;
  createJoinToken(input: { name: string; availability: NodeAvailability; labels: string[]; createdBy: string; ttlMs: number }): Promise<{ id: string; token: string; expiresAt: Date } | null>;
  /** An unspent, unexpired token, without spending it: the installer script reads its name. */
  findOpenToken(token: string): Promise<JoinTokenRow | null>;
  /** Spends a token and creates the node, atomically; null when the token is unknown, spent or expired. */
  joinWithToken(
    token: string,
    node: { publicKey: string; name?: string | undefined; hostname: string; os: string; arch: string; version: string; capabilities: string[] },
  ): Promise<NodeRow | null>;
  updateNode(id: string, patch: Partial<Pick<NodeRow, "name" | "availability" | "labels" | "directUrl" | "status" | "version" | "capabilities" | "hostname" | "os" | "arch">>): Promise<NodeRow | null>;
  touchNode(id: string, patch: { lastSeenAt: Date; capacity?: NodeCapacity }): Promise<void>;
  /** Every workspace with a copy on a node, and the node's role there. */
  placementsOn(nodeId: string): Promise<{ workspaceId: string; role: "primary" | "secondary"; generation: number }[]>;
  workspaceCountOn(nodeId: string): Promise<number>;
  /** The workspaces with a copy on a node, by name: the Servers page's Workspaces tab. */
  workspacesOn(nodeId: string): Promise<{ workspaceId: string; name: string; role: "primary" | "secondary"; placementState: PlacementState }[]>;
  placementOf(workspaceId: string): Promise<WorkspacePlacement | null>;
  setPlacement(workspaceId: string, patch: Partial<Omit<WorkspacePlacement, "workspaceId">>): Promise<WorkspacePlacement | null>;
  /** Bumps a workspace's generation by one and returns the new value: the step of every failover. */
  bumpGeneration(workspaceId: string): Promise<number>;
  replicasOf(workspaceId: string): Promise<ReplicaRow[]>;
  upsertReplica(row: Partial<ReplicaRow> & { workspaceId: string; nodeId: string; role: "primary" | "secondary" }): Promise<void>;
  removeReplica(workspaceId: string, nodeId: string): Promise<void>;
  /** The workspace a path owner belongs to. */
  workspaceOf(kind: OwnerKind, id: string): Promise<string | null>;
  /** A workspace's top folders under the workspace root: what replication and moves copy (plan10 G1). */
  rootsOf(workspaceId: string): Promise<string[]>;
  /** Every workspace with a second copy: what the replication relay keeps in step. */
  mirrored(): Promise<WorkspacePlacement[]>;
}

/** The folders under the workspace root that belong to a workspace with these projects and knowledge bases. */
export function workspaceRoots(workspaceId: string, projectIds: readonly string[], baseIds: readonly string[]): string[] {
  return [
    ...projectIds.flatMap((p) => [p, `.worktrees/${p}`, `.uploads/${p}`, `.snapshots/${p}`]),
    `.resources/${workspaceId}`,
    ...baseIds.map((b) => `.knowledge/${b}`),
  ];
}

export const JOIN_TOKEN_TTL_MS = 15 * 60 * 1000;
export const JOIN_TOKENS_OPEN_MAX = 5;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newJoinToken(): string {
  return `ucch_join_${randomBytes(24).toString("base64url")}`;
}

function toNode(r: typeof nodes.$inferSelect): NodeRow {
  return {
    id: r.id,
    name: r.name,
    hostname: r.hostname,
    os: r.os,
    arch: r.arch,
    publicKey: r.publicKey,
    status: r.status as NodeStatus,
    availability: r.availability as NodeAvailability,
    labels: r.labels ?? [],
    version: r.version,
    capabilities: r.capabilities ?? [],
    capacity: (r.capacity as NodeCapacity | null) ?? null,
    directUrl: r.directUrl,
    lastSeenAt: r.lastSeenAt,
    createdAt: r.createdAt,
  };
}

function toPlacement(r: Pick<typeof workspaces.$inferSelect, "id" | "primaryNodeId" | "secondaryNodeId" | "redundancy" | "generation" | "placementState">): WorkspacePlacement {
  return {
    workspaceId: r.id,
    primaryNodeId: r.primaryNodeId,
    secondaryNodeId: r.secondaryNodeId,
    redundancy: r.redundancy as Redundancy,
    generation: r.generation,
    placementState: r.placementState as PlacementState,
  };
}

export class DrizzleNodeStore implements NodeStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  async listNodes(): Promise<NodeRow[]> {
    return (await this.db.select().from(nodes).orderBy(nodes.createdAt)).map(toNode);
  }

  async getNode(id: string): Promise<NodeRow | null> {
    const [r] = await this.db.select().from(nodes).where(eq(nodes.id, id));
    return r ? toNode(r) : null;
  }

  async createJoinToken(input: { name: string; availability: NodeAvailability; labels: string[]; createdBy: string; ttlMs: number }) {
    const now = new Date(this.now());
    const [open] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(nodeJoinTokens)
      .where(and(isNull(nodeJoinTokens.usedAt), gt(nodeJoinTokens.expiresAt, now)));
    if ((open?.n ?? 0) >= JOIN_TOKENS_OPEN_MAX) return null;
    const token = newJoinToken();
    const expiresAt = new Date(now.getTime() + input.ttlMs);
    const [row] = await this.db
      .insert(nodeJoinTokens)
      .values({ tokenHash: hashToken(token), name: input.name, availability: input.availability, labels: input.labels, createdBy: input.createdBy, expiresAt })
      .returning({ id: nodeJoinTokens.id });
    return { id: row!.id, token, expiresAt };
  }

  async findOpenToken(token: string): Promise<JoinTokenRow | null> {
    const [r] = await this.db
      .select()
      .from(nodeJoinTokens)
      .where(and(eq(nodeJoinTokens.tokenHash, hashToken(token)), isNull(nodeJoinTokens.usedAt), gt(nodeJoinTokens.expiresAt, new Date(this.now()))));
    if (!r) return null;
    return { id: r.id, name: r.name, availability: r.availability as NodeAvailability, labels: r.labels ?? [], expiresAt: r.expiresAt, usedAt: r.usedAt, nodeId: r.nodeId };
  }

  async joinWithToken(token: string, node: { publicKey: string; name?: string | undefined; hostname: string; os: string; arch: string; version: string; capabilities: string[] }) {
    const now = new Date(this.now());
    return this.db.transaction(async (tx) => {
      // One atomic update spends the token: two machines racing for it cannot both win.
      const [spent] = await tx
        .update(nodeJoinTokens)
        .set({ usedAt: now })
        .where(and(eq(nodeJoinTokens.tokenHash, hashToken(token)), isNull(nodeJoinTokens.usedAt), gt(nodeJoinTokens.expiresAt, now)))
        .returning();
      if (!spent) return null;
      const id = randomUUID();
      const [row] = await tx
        .insert(nodes)
        .values({
          id,
          name: spent.name || node.name || node.hostname,
          hostname: node.hostname,
          os: node.os,
          arch: node.arch,
          publicKey: node.publicKey,
          status: "active",
          availability: spent.availability,
          labels: spent.labels ?? [],
          version: node.version,
          capabilities: node.capabilities,
          createdBy: spent.createdBy,
        })
        .returning();
      await tx.update(nodeJoinTokens).set({ nodeId: id }).where(eq(nodeJoinTokens.id, spent.id));
      return toNode(row!);
    });
  }

  async updateNode(id: string, patch: Partial<Pick<NodeRow, "name" | "availability" | "labels" | "directUrl" | "status" | "version" | "capabilities" | "hostname" | "os" | "arch">>) {
    if (Object.keys(patch).length === 0) return this.getNode(id);
    const [r] = await this.db.update(nodes).set(patch).where(eq(nodes.id, id)).returning();
    return r ? toNode(r) : null;
  }

  async touchNode(id: string, patch: { lastSeenAt: Date; capacity?: NodeCapacity }) {
    await this.db
      .update(nodes)
      .set({ lastSeenAt: patch.lastSeenAt, ...(patch.capacity ? { capacity: patch.capacity } : {}) })
      .where(eq(nodes.id, id));
  }

  async placementsOn(nodeId: string) {
    const rows = await this.db
      .select({ id: workspaces.id, primary: workspaces.primaryNodeId, secondary: workspaces.secondaryNodeId, generation: workspaces.generation })
      .from(workspaces)
      .where(or(eq(workspaces.primaryNodeId, nodeId), eq(workspaces.secondaryNodeId, nodeId)));
    return rows.map((r) => ({ workspaceId: r.id, role: (r.primary === nodeId ? "primary" : "secondary") as "primary" | "secondary", generation: r.generation }));
  }

  async workspaceCountOn(nodeId: string) {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(workspaces)
      .where(or(eq(workspaces.primaryNodeId, nodeId), eq(workspaces.secondaryNodeId, nodeId)));
    return r?.n ?? 0;
  }

  async workspacesOn(nodeId: string) {
    const rows = await this.db
      .select({ id: workspaces.id, name: workspaces.name, primary: workspaces.primaryNodeId, state: workspaces.placementState })
      .from(workspaces)
      .where(or(eq(workspaces.primaryNodeId, nodeId), eq(workspaces.secondaryNodeId, nodeId)))
      .orderBy(workspaces.name);
    return rows.map((r) => ({ workspaceId: r.id, name: r.name, role: (r.primary === nodeId ? "primary" : "secondary") as "primary" | "secondary", placementState: r.state as PlacementState }));
  }

  async placementOf(workspaceId: string) {
    const [r] = await this.db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    return r ? toPlacement(r) : null;
  }

  async setPlacement(workspaceId: string, patch: Partial<Omit<WorkspacePlacement, "workspaceId">>) {
    const [r] = await this.db.update(workspaces).set(patch).where(eq(workspaces.id, workspaceId)).returning();
    return r ? toPlacement(r) : null;
  }

  async bumpGeneration(workspaceId: string) {
    const [r] = await this.db
      .update(workspaces)
      .set({ generation: sql`${workspaces.generation} + 1` })
      .where(eq(workspaces.id, workspaceId))
      .returning({ generation: workspaces.generation });
    if (!r) throw new Error(`no workspace ${workspaceId}`);
    return r.generation;
  }

  async replicasOf(workspaceId: string) {
    const rows = await this.db.select().from(workspaceReplicas).where(eq(workspaceReplicas.workspaceId, workspaceId));
    return rows.map((r) => ({
      workspaceId: r.workspaceId,
      nodeId: r.nodeId,
      role: r.role as "primary" | "secondary",
      state: r.state as ReplicaState,
      journalSeq: r.journalSeq,
      lagBytes: r.lagBytes,
      lastSyncedAt: r.lastSyncedAt,
      error: r.error,
    }));
  }

  async upsertReplica(row: Partial<ReplicaRow> & { workspaceId: string; nodeId: string; role: "primary" | "secondary" }) {
    const { workspaceId, nodeId, ...rest } = row;
    await this.db
      .insert(workspaceReplicas)
      .values({ workspaceId, nodeId, ...rest, updatedAt: new Date(this.now()) })
      .onConflictDoUpdate({ target: [workspaceReplicas.workspaceId, workspaceReplicas.nodeId], set: { ...rest, updatedAt: new Date(this.now()) } });
  }

  async removeReplica(workspaceId: string, nodeId: string) {
    await this.db.delete(workspaceReplicas).where(and(eq(workspaceReplicas.workspaceId, workspaceId), eq(workspaceReplicas.nodeId, nodeId)));
  }

  async workspaceOf(kind: OwnerKind, id: string) {
    if (kind === "workspace") return id;
    if (kind === "project") {
      const [r] = await this.db.select({ w: projects.workspaceId }).from(projects).where(eq(projects.id, id));
      return r?.w ?? null;
    }
    const [r] = await this.db.select({ w: knowledgeBases.workspaceId }).from(knowledgeBases).where(eq(knowledgeBases.id, id));
    return r?.w ?? null;
  }

  async rootsOf(workspaceId: string) {
    const ps = await this.db.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, workspaceId));
    const bs = await this.db.select({ id: knowledgeBases.id }).from(knowledgeBases).where(eq(knowledgeBases.workspaceId, workspaceId));
    return workspaceRoots(workspaceId, ps.map((p) => p.id), bs.map((b) => b.id));
  }

  async mirrored() {
    const rows = await this.db.select().from(workspaces).where(isNotNull(workspaces.secondaryNodeId));
    return rows.map(toPlacement);
  }
}

/** The store in memory: for tests, and for the in-process harness (plan10 implementation notes). */
export class MemoryNodeStore implements NodeStore {
  nodes = new Map<string, NodeRow>();
  tokens = new Map<string, JoinTokenRow & { hash: string; createdBy: string }>();
  workspaces = new Map<string, WorkspacePlacement>();
  replicas = new Map<string, ReplicaRow>();
  owners = new Map<string, string>();
  names = new Map<string, string>();

  constructor(private readonly now: () => number = Date.now) {
    this.nodes.set(LOCAL_NODE_ID, {
      id: LOCAL_NODE_ID,
      name: "This server",
      hostname: null,
      os: null,
      arch: null,
      publicKey: null,
      status: "active",
      availability: "always_on",
      labels: [],
      version: null,
      capabilities: [],
      capacity: null,
      directUrl: null,
      lastSeenAt: null,
      createdAt: new Date(0),
    });
  }

  addWorkspace(workspaceId: string, placement: Partial<WorkspacePlacement> = {}, owners: { projects?: string[]; kbases?: string[] } = {}): void {
    this.workspaces.set(workspaceId, {
      workspaceId,
      primaryNodeId: LOCAL_NODE_ID,
      secondaryNodeId: null,
      redundancy: "none",
      generation: 1,
      placementState: "ok",
      ...placement,
    });
    for (const p of owners.projects ?? []) this.owners.set(`project:${p}`, workspaceId);
    for (const k of owners.kbases ?? []) this.owners.set(`kbase:${k}`, workspaceId);
  }

  async listNodes() {
    return [...this.nodes.values()];
  }
  async getNode(id: string) {
    return this.nodes.get(id) ?? null;
  }
  async createJoinToken(input: { name: string; availability: NodeAvailability; labels: string[]; createdBy: string; ttlMs: number }) {
    const open = [...this.tokens.values()].filter((t) => !t.usedAt && t.expiresAt.getTime() > this.now()).length;
    if (open >= JOIN_TOKENS_OPEN_MAX) return null;
    const token = newJoinToken();
    const id = randomUUID();
    const expiresAt = new Date(this.now() + input.ttlMs);
    this.tokens.set(id, { id, hash: hashToken(token), name: input.name, availability: input.availability, labels: input.labels, createdBy: input.createdBy, expiresAt, usedAt: null, nodeId: null });
    return { id, token, expiresAt };
  }
  async findOpenToken(token: string) {
    const t = [...this.tokens.values()].find((x) => x.hash === hashToken(token) && !x.usedAt && x.expiresAt.getTime() > this.now());
    if (!t) return null;
    const { hash: _h, createdBy: _c, ...row } = t;
    return row;
  }
  async joinWithToken(token: string, node: { publicKey: string; name?: string | undefined; hostname: string; os: string; arch: string; version: string; capabilities: string[] }) {
    const t = [...this.tokens.values()].find((x) => x.hash === hashToken(token) && !x.usedAt && x.expiresAt.getTime() > this.now());
    if (!t) return null;
    if ([...this.nodes.values()].some((n) => n.publicKey === node.publicKey)) throw Object.assign(new Error("duplicate key"), { code: "23505" });
    t.usedAt = new Date(this.now());
    const id = randomUUID();
    t.nodeId = id;
    const row: NodeRow = {
      id,
      name: t.name || node.name || node.hostname,
      hostname: node.hostname,
      os: node.os,
      arch: node.arch,
      publicKey: node.publicKey,
      status: "active",
      availability: t.availability,
      labels: t.labels,
      version: node.version,
      capabilities: node.capabilities,
      capacity: null,
      directUrl: null,
      lastSeenAt: null,
      createdAt: new Date(this.now()),
    };
    this.nodes.set(id, row);
    return row;
  }
  async updateNode(id: string, patch: Partial<NodeRow>) {
    const n = this.nodes.get(id);
    if (!n) return null;
    Object.assign(n, patch);
    return n;
  }
  async touchNode(id: string, patch: { lastSeenAt: Date; capacity?: NodeCapacity }) {
    const n = this.nodes.get(id);
    if (!n) return;
    n.lastSeenAt = patch.lastSeenAt;
    if (patch.capacity) n.capacity = patch.capacity;
  }
  async placementsOn(nodeId: string) {
    return [...this.workspaces.values()]
      .filter((w) => w.primaryNodeId === nodeId || w.secondaryNodeId === nodeId)
      .map((w) => ({ workspaceId: w.workspaceId, role: (w.primaryNodeId === nodeId ? "primary" : "secondary") as "primary" | "secondary", generation: w.generation }));
  }
  async workspaceCountOn(nodeId: string) {
    return (await this.placementsOn(nodeId)).length;
  }
  async workspacesOn(nodeId: string) {
    return [...this.workspaces.values()]
      .filter((w) => w.primaryNodeId === nodeId || w.secondaryNodeId === nodeId)
      .map((w) => ({ workspaceId: w.workspaceId, name: this.names.get(w.workspaceId) ?? w.workspaceId, role: (w.primaryNodeId === nodeId ? "primary" : "secondary") as "primary" | "secondary", placementState: w.placementState }));
  }
  async placementOf(workspaceId: string) {
    return this.workspaces.get(workspaceId) ?? null;
  }
  async setPlacement(workspaceId: string, patch: Partial<Omit<WorkspacePlacement, "workspaceId">>) {
    const w = this.workspaces.get(workspaceId);
    if (!w) return null;
    Object.assign(w, patch);
    return w;
  }
  async bumpGeneration(workspaceId: string) {
    const w = this.workspaces.get(workspaceId);
    if (!w) throw new Error(`no workspace ${workspaceId}`);
    return ++w.generation;
  }
  async replicasOf(workspaceId: string) {
    return [...this.replicas.values()].filter((r) => r.workspaceId === workspaceId);
  }
  async upsertReplica(row: Partial<ReplicaRow> & { workspaceId: string; nodeId: string; role: "primary" | "secondary" }) {
    const key = `${row.workspaceId}:${row.nodeId}`;
    const current = this.replicas.get(key);
    this.replicas.set(key, {
      state: "syncing",
      journalSeq: 0,
      lagBytes: 0,
      lastSyncedAt: null,
      error: null,
      ...current,
      ...row,
    } as ReplicaRow);
  }
  async removeReplica(workspaceId: string, nodeId: string) {
    this.replicas.delete(`${workspaceId}:${nodeId}`);
  }
  async workspaceOf(kind: OwnerKind, id: string) {
    if (kind === "workspace") return this.workspaces.has(id) ? id : null;
    return this.owners.get(`${kind}:${id}`) ?? null;
  }
  async rootsOf(workspaceId: string) {
    const of = (kind: string) => [...this.owners].filter(([k, w]) => w === workspaceId && k.startsWith(`${kind}:`)).map(([k]) => k.slice(kind.length + 1));
    return workspaceRoots(workspaceId, of("project"), of("kbase"));
  }
  async mirrored() {
    return [...this.workspaces.values()].filter((w) => w.secondaryNodeId !== null);
  }
}

