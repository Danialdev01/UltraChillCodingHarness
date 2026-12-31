import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { devicePairings, knowledgeBases, nodeJoinTokens, nodes, placementCleanups, projects, threads, workspaceReplicas, workspaces, type Database } from "@ucch/db";
import { DEVICE_NODE_SCOPE, LOCAL_NODE_ID, SERVER_NODE_SCOPE, type NodeAvailability, type NodeCapacity, type NodeKind, type NodePlacementWeight, type NodeStatus, type PlacementState, type Redundancy, type ReplicaState } from "@ucch/protocol";
import { DEVICE_SCOPES, hashPairingCode, newDeviceCode, newUserCode, normalizeUserCode } from "../connect/pairing.js";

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
  /** `personal`: a UCCH Native desktop (plan14 §1), owned by `ownerUserId`. */
  kind: NodeKind;
  ownerUserId: string | null;
  deviceLabel: string | null;
  /** From the node's last hello. */
  protocol: number | null;
  appVersion: string | null;
  shellVersion: string | null;
  remoteControlDefault: boolean;
  placementWeight: NodePlacementWeight;
  /** What a personal computer has that a task may need. */
  abilities: string[];
  /** The harnesses signed in on it, with their models. */
  harnesses: { provider: string; models: { id: string; name: string }[] }[];
}

/** What a desktop said about itself when it asked to sign in (plan14 §1), and where it asked from. */
export interface DeviceSignInInfo {
  name: string;
  label: string | null;
  os: string;
  arch: string;
  hostname: string | null;
  appVersion: string | null;
  shellVersion: string | null;
  ip: string | null;
  /** `server`: a headless server asking to join, which only an admin may approve. Absent on older rows. */
  kind?: NodeRow["kind"];
}

const signInKind = (device: DeviceSignInInfo): NodeRow["kind"] => device.kind ?? "personal";

/** A desktop sign-in still waiting for approval. */
export interface PendingDeviceSignInRow {
  id: string;
  userCode: string;
  device: DeviceSignInInfo;
  expiresAt: Date;
}

/** What the desktop's poll finds: still waiting, refused, or its new node. Null: unknown, spent or expired. */
export type DeviceSignInClaim = { status: "pending" } | { status: "denied" } | { status: "approved"; node: NodeRow } | null;

export type NodePatch = Partial<
  Pick<
    NodeRow,
    | "name"
    | "availability"
    | "labels"
    | "directUrl"
    | "status"
    | "version"
    | "capabilities"
    | "hostname"
    | "os"
    | "arch"
    | "deviceLabel"
    | "protocol"
    | "appVersion"
    | "shellVersion"
    | "remoteControlDefault"
    | "placementWeight"
    | "abilities"
    | "harnesses"
  >
>;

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

/** Where a project is: a server of its own, or (`nodeId` null) its workspace's. */
export interface ProjectPlacement {
  projectId: string;
  workspaceId: string;
  nodeId: string | null;
  generation: number;
  placementState: "ok" | "moving";
}

/** The session a worktree folder belongs to, and its server when that is not the project's. */
export interface SessionPlacement {
  threadId: string;
  nodeId: string | null;
  /** The fence of its own folder on a server of its own; goes up with each move. */
  generation: number;
}

/** What a cleanup or a move needs of a session, by its thread's id. */
export interface PlacedSession extends SessionPlacement {
  projectId: string;
  hash: string;
  /** Its folder is there: made, and not removed by settling. */
  live: boolean;
}

/** What is on a server by itself, beside its workspaces: the Servers page, and the check before a revoke. */
export interface HostedWork {
  projects: { id: string; name: string; hash: string }[];
  sessions: { id: string; title: string; hash: string; projectId: string }[];
}

/** An old copy to delete once its day is up. `scope` is the placement key it was written under. */
export interface PlacementCleanup {
  id: string;
  scope: string;
  nodeId: string;
  roots: string[];
  deleteAfter: Date;
}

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
  updateNode(id: string, patch: NodePatch): Promise<NodeRow | null>;
  touchNode(id: string, patch: { lastSeenAt: Date; capacity?: NodeCapacity }): Promise<void>;
  /**
   * Every placement key with files on a node, and the node's role there: a
   * workspace's id, a project's when it has a server of its own, and a
   * session's thread id when it is on another server than its project.
   */
  placementsOn(nodeId: string): Promise<{ workspaceId: string; role: "primary" | "secondary"; generation: number }[]>;
  /** The workspaces first on this node that have a second copy: they fail over when it is lost. */
  fencedOn(nodeId: string): Promise<string[]>;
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
  // -- Projects and sessions with a server of their own --
  projectPlacement(projectId: string): Promise<ProjectPlacement | null>;
  setProjectPlacement(projectId: string, patch: { nodeId?: string | null; placementState?: "ok" | "moving" }): Promise<void>;
  /** Bumps a project's write fence and returns the new generation. */
  bumpProjectGeneration(projectId: string): Promise<number>;
  /** The session whose worktree folder `hash` names in a project; null when there is none. */
  sessionPlacement(projectId: string, hash: string): Promise<SessionPlacement | null>;
  placedSession(threadId: string): Promise<PlacedSession | null>;
  /**
   * The folders of a project on its own server: not those of its sessions
   * elsewhere. `named`: every worktree by name even when none is elsewhere.
   */
  projectRootsOf(projectId: string, options?: { named?: boolean }): Promise<string[]>;
  hostedOn(nodeId: string): Promise<HostedWork>;
  addCleanup(row: Omit<PlacementCleanup, "id">): Promise<void>;
  dueCleanups(now: Date): Promise<PlacementCleanup[]>;
  /** Forgets the cleanups of a scope on a node: it is wanted there again. */
  cancelCleanups(scope: string, nodeId: string): Promise<void>;
  removeCleanup(id: string): Promise<void>;

  /** Every workspace with a second copy: what the replication relay keeps in step. */
  mirrored(): Promise<WorkspacePlacement[]>;

  // -- Personal devices (plan14 §1, D12) --
  /** One person's personal nodes, oldest first, revoked ones included. */
  listOwnedNodes(userId: string): Promise<NodeRow[]>;
  /**
   * A desktop asks to sign in with its key. Throws `{ code: "23505" }` when
   * the key already belongs to a node. Earlier waiting sign-ins of the same
   * key are dropped.
   */
  startDeviceSignIn(input: { publicKey: string; device: DeviceSignInInfo; ttlMs: number }): Promise<{ id: string; deviceCode: string; userCode: string; expiresAt: Date }>;
  /** A sign-in waiting for approval under this user code; null when unknown, decided or expired. */
  findDeviceSignIn(userCode: string): Promise<PendingDeviceSignInRow | null>;
  /**
   * Approves a waiting sign-in for `userId`, spending the user code and
   * registering its node, atomically: a personal one they own, or a server
   * nobody owns. Null when the code is unknown, decided or expired, or asks
   * for the other `kind`: the caller says which one it has checked.
   */
  approveDeviceSignIn(userCode: string, userId: string, kind?: NodeRow["kind"]): Promise<NodeRow | null>;
  /** Refuses a waiting sign-in. False when there was none. */
  denyDeviceSignIn(userCode: string, userId: string): Promise<boolean>;
  /** The desktop's poll. A decision is handed out once: the device code is spent with it. */
  claimDeviceSignIn(deviceCode: string): Promise<DeviceSignInClaim>;
}

/** The folders under the workspace root that belong to a workspace with these projects and knowledge bases. */
export function workspaceRoots(workspaceId: string, projects: readonly { id: string; hashes: readonly string[]; elsewhere: boolean }[], baseIds: readonly string[]): string[] {
  return [
    ...projects.flatMap((p) => projectRoots(p.id, p)),
    `.resources/${workspaceId}`,
    ...baseIds.map((b) => `.knowledge/${b}`),
  ];
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A session's fence before its first move, and that of a kept repository, which never moves. */
export const SESSION_GENERATION = 1;

/**
 * What a server is told of the old copies on it: their scope is somewhere
 * else now, at this generation. Without it a server that reconnects would
 * have forgotten them, and take a late call made before the move.
 */
function marked(cleanups: readonly { scope: string }[], generationOf: ReadonlyMap<string, number>): { workspaceId: string; role: "secondary"; generation: number }[] {
  return [...new Set(cleanups.map((c) => c.scope))].flatMap((scope) => (generationOf.has(scope) ? [{ workspaceId: scope, role: "secondary" as const, generation: generationOf.get(scope)! }] : []));
}

/** The worktree folders a project's threads have on the project's own server, and whether any are elsewhere. */
export function sessionFolders(rows: readonly { hash: string; treeHash: string | null; nodeId: string | null; branch: string | null }[]): { hashes: string[]; elsewhere: boolean } {
  return {
    hashes: [...new Set(rows.filter((r) => r.nodeId === null && r.branch !== null).map((r) => r.treeHash ?? r.hash))],
    elsewhere: rows.some((r) => r.nodeId !== null),
  };
}

/**
 * One project's folders on its own server. With sessions on other servers
 * its worktrees are named one by one: such a session's clone has the same
 * path on its server, which may be the very one being copied to.
 */
export function projectRoots(projectId: string, sessions: { hashes: readonly string[]; elsewhere: boolean }): string[] {
  const base = [projectId, `.uploads/${projectId}`];
  if (!sessions.elsewhere) return [...base, `.worktrees/${projectId}`, `.snapshots/${projectId}`];
  return [...base, ...sessions.hashes.flatMap((h) => [`.worktrees/${projectId}/${h}`, `.snapshots/${projectId}/${h}`])];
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
    kind: r.kind as NodeKind,
    ownerUserId: r.ownerUserId,
    deviceLabel: r.deviceLabel,
    protocol: r.protocol,
    appVersion: r.appVersion,
    shellVersion: r.shellVersion,
    remoteControlDefault: r.remoteControlDefault,
    placementWeight: r.placementWeight as NodePlacementWeight,
    abilities: r.abilities,
    harnesses: r.harnesses,
  };
}

/**
 * The columns of a node registered by an approved sign-in. A person's
 * computer is always `intermittent` and owned; a server is `always_on` and
 * nobody's, as one that joined with a token.
 */
function signedInNodeValues(id: string, publicKey: string, device: DeviceSignInInfo, approvedBy: string) {
  const server = signInKind(device) === "server";
  return {
    id,
    name: device.name,
    hostname: device.hostname,
    os: device.os,
    arch: device.arch,
    publicKey,
    status: "active" as const,
    availability: server ? ("always_on" as const) : ("intermittent" as const),
    labels: [] as string[],
    version: device.appVersion,
    capabilities: [] as string[],
    kind: signInKind(device),
    ownerUserId: server ? null : approvedBy,
    deviceLabel: server ? null : device.label,
    appVersion: server ? null : device.appVersion,
    shellVersion: server ? null : device.shellVersion,
    createdBy: approvedBy,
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

  async updateNode(id: string, patch: NodePatch) {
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
    const own = await this.db.select({ id: projects.id, generation: projects.placementGeneration }).from(projects).where(eq(projects.nodeId, nodeId));
    const sessions = await this.db.select({ id: threads.id, generation: threads.placementGeneration }).from(threads).where(eq(threads.nodeId, nodeId));
    const old = await this.db.select({ scope: placementCleanups.scope }).from(placementCleanups).where(eq(placementCleanups.nodeId, nodeId));
    const ids = old.map((c) => c.scope).filter((scope) => UUID.test(scope));
    const away = ids.length
      ? [
          ...(await this.db.select({ id: threads.id, generation: threads.placementGeneration }).from(threads).where(and(inArray(threads.id, ids), or(isNull(threads.nodeId), ne(threads.nodeId, nodeId))))),
          ...(await this.db.select({ id: projects.id, generation: projects.placementGeneration }).from(projects).where(and(inArray(projects.id, ids), or(isNull(projects.nodeId), ne(projects.nodeId, nodeId))))),
        ]
      : [];
    return [
      ...rows.map((r) => ({ workspaceId: r.id, role: (r.primary === nodeId ? "primary" : "secondary") as "primary" | "secondary", generation: r.generation })),
      ...own.map((p) => ({ workspaceId: p.id, role: "primary" as const, generation: p.generation })),
      ...sessions.map((s) => ({ workspaceId: s.id, role: "primary" as const, generation: s.generation })),
      ...marked(old, new Map(away.map((a) => [a.id, a.generation]))),
    ];
  }

  async fencedOn(nodeId: string) {
    const rows = await this.db.select({ id: workspaces.id }).from(workspaces).where(and(eq(workspaces.primaryNodeId, nodeId), isNotNull(workspaces.secondaryNodeId)));
    return rows.map((r) => r.id);
  }

  async projectPlacement(projectId: string): Promise<ProjectPlacement | null> {
    const [r] = await this.db
      .select({ workspaceId: projects.workspaceId, nodeId: projects.nodeId, generation: projects.placementGeneration, state: projects.placementState })
      .from(projects)
      .where(eq(projects.id, projectId));
    return r ? { projectId, workspaceId: r.workspaceId, nodeId: r.nodeId, generation: r.generation, placementState: r.state as "ok" | "moving" } : null;
  }

  async setProjectPlacement(projectId: string, patch: { nodeId?: string | null; placementState?: "ok" | "moving" }) {
    await this.db.update(projects).set(patch).where(eq(projects.id, projectId));
  }

  async bumpProjectGeneration(projectId: string) {
    const [r] = await this.db
      .update(projects)
      .set({ placementGeneration: sql`${projects.placementGeneration} + 1` })
      .where(eq(projects.id, projectId))
      .returning({ generation: projects.placementGeneration });
    if (!r) throw new Error(`no project ${projectId}`);
    return r.generation;
  }

  async sessionPlacement(projectId: string, hash: string): Promise<SessionPlacement | null> {
    // By `tree_hash` too: a handoff's thread carries on in a folder whose own thread may be gone.
    const rows = await this.db
      .select({ threadId: threads.id, nodeId: threads.nodeId, generation: threads.placementGeneration, hash: threads.hash })
      .from(threads)
      .where(and(eq(threads.projectId, projectId), or(eq(threads.hash, hash), eq(threads.treeHash, hash))));
    return rows.find((r) => r.hash === hash) ?? rows[0] ?? null;
  }

  async placedSession(threadId: string): Promise<PlacedSession | null> {
    const [r] = await this.db
      .select({ projectId: threads.projectId, hash: threads.hash, nodeId: threads.nodeId, generation: threads.placementGeneration, state: threads.worktreeState })
      .from(threads)
      .where(eq(threads.id, threadId));
    return r ? { threadId, projectId: r.projectId, hash: r.hash, nodeId: r.nodeId, generation: r.generation, live: r.state !== "settled" } : null;
  }

  async projectRootsOf(projectId: string, options: { named?: boolean } = {}) {
    const rows = await this.db
      .select({ hash: threads.hash, treeHash: threads.treeHash, nodeId: threads.nodeId, branch: threads.branch })
      .from(threads)
      .where(eq(threads.projectId, projectId));
    const folders = sessionFolders(rows);
    return projectRoots(projectId, { ...folders, elsewhere: folders.elsewhere || options.named === true });
  }

  async hostedOn(nodeId: string): Promise<HostedWork> {
    const own = await this.db.select({ id: projects.id, name: projects.name, hash: projects.hash }).from(projects).where(eq(projects.nodeId, nodeId)).orderBy(projects.name);
    const sessions = await this.db
      .select({ id: threads.id, title: threads.title, hash: threads.hash, projectId: threads.projectId })
      .from(threads)
      // A settled session's clone is gone: nothing of it is on the server.
      .where(and(eq(threads.nodeId, nodeId), isNull(threads.treeHash), or(isNull(threads.worktreeState), ne(threads.worktreeState, "settled"))))
      .orderBy(threads.title);
    return { projects: own, sessions };
  }

  async addCleanup(row: Omit<PlacementCleanup, "id">) {
    await this.db.insert(placementCleanups).values(row);
  }

  async dueCleanups(now: Date) {
    return this.db
      .select({ id: placementCleanups.id, scope: placementCleanups.scope, nodeId: placementCleanups.nodeId, roots: placementCleanups.roots, deleteAfter: placementCleanups.deleteAfter })
      .from(placementCleanups)
      .where(lte(placementCleanups.deleteAfter, now));
  }

  async cancelCleanups(scope: string, nodeId: string) {
    await this.db.delete(placementCleanups).where(and(eq(placementCleanups.scope, scope), eq(placementCleanups.nodeId, nodeId)));
  }

  async removeCleanup(id: string) {
    await this.db.delete(placementCleanups).where(eq(placementCleanups.id, id));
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
    // A project with a server of its own is not the workspace's to copy.
    const ps = await this.db.select({ id: projects.id }).from(projects).where(and(eq(projects.workspaceId, workspaceId), isNull(projects.nodeId)));
    const bs = await this.db.select({ id: knowledgeBases.id }).from(knowledgeBases).where(eq(knowledgeBases.workspaceId, workspaceId));
    const rows = await this.db
      .select({ projectId: threads.projectId, hash: threads.hash, treeHash: threads.treeHash, nodeId: threads.nodeId, branch: threads.branch })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.nodeId)));
    const byProject = new Map<string, typeof rows>();
    for (const r of rows) byProject.set(r.projectId, [...(byProject.get(r.projectId) ?? []), r]);
    return workspaceRoots(workspaceId, ps.map((p) => ({ id: p.id, ...sessionFolders(byProject.get(p.id) ?? []) })), bs.map((b) => b.id));
  }

  async mirrored() {
    const rows = await this.db.select().from(workspaces).where(isNotNull(workspaces.secondaryNodeId));
    return rows.map(toPlacement);
  }

  async listOwnedNodes(userId: string) {
    const rows = await this.db
      .select()
      .from(nodes)
      .where(and(eq(nodes.ownerUserId, userId), eq(nodes.kind, "personal")))
      .orderBy(nodes.createdAt);
    return rows.map(toNode);
  }

  async startDeviceSignIn(input: { publicKey: string; device: DeviceSignInInfo; ttlMs: number }) {
    const now = new Date(this.now());
    const [taken] = await this.db.select({ id: nodes.id }).from(nodes).where(eq(nodes.publicKey, input.publicKey)).limit(1);
    if (taken) throw Object.assign(new Error("this key already belongs to a node"), { code: "23505" });
    const deviceCode = newDeviceCode();
    const userCode = newUserCode();
    const expiresAt = new Date(now.getTime() + input.ttlMs);
    return this.db.transaction(async (tx) => {
      // A restarted sign-in replaces the one before it: one waiting code per key.
      await tx
        .delete(devicePairings)
        .where(and(eq(devicePairings.publicKey, input.publicKey), isNull(devicePairings.usedAt)));
      const [row] = await tx
        .insert(devicePairings)
        .values({
          userId: null,
          tokenHash: hashPairingCode(userCode),
          deviceCodeHash: hashPairingCode(deviceCode),
          scopes: signInKind(input.device) === "server" ? [SERVER_NODE_SCOPE] : [...DEVICE_SCOPES],
          label: input.device.name,
          publicKey: input.publicKey,
          device: { ...input.device },
          expiresAt,
        })
        .returning({ id: devicePairings.id });
      return { id: row!.id, deviceCode, userCode, expiresAt };
    });
  }

  /** The condition of a sign-in that can still be decided. */
  private waiting(userCode: string, now: Date) {
    return and(
      eq(devicePairings.tokenHash, hashPairingCode(userCode)),
      isNotNull(devicePairings.deviceCodeHash),
      isNull(devicePairings.usedAt),
      gt(devicePairings.expiresAt, now),
    );
  }

  async findDeviceSignIn(userCode: string) {
    const code = normalizeUserCode(userCode);
    if (!code) return null;
    const [r] = await this.db.select().from(devicePairings).where(this.waiting(code, new Date(this.now()))).limit(1);
    if (!r) return null;
    return { id: r.id, userCode: code, device: r.device as unknown as DeviceSignInInfo, expiresAt: r.expiresAt };
  }

  async approveDeviceSignIn(userCode: string, userId: string, kind: NodeRow["kind"] = "personal") {
    const code = normalizeUserCode(userCode);
    if (!code) return null;
    const now = new Date(this.now());
    return this.db.transaction(async (tx) => {
      // One atomic update spends the user code: two approvals cannot both register a node.
      const [spent] = await tx
        .update(devicePairings)
        .set({ usedAt: now, approvedAt: now, userId })
        .where(and(this.waiting(code, now), sql`${devicePairings.scopes} ? ${kind === "server" ? SERVER_NODE_SCOPE : DEVICE_NODE_SCOPE}`))
        .returning();
      if (!spent?.publicKey) return null;
      const id = randomUUID();
      const [row] = await tx
        .insert(nodes)
        .values(signedInNodeValues(id, spent.publicKey, spent.device as unknown as DeviceSignInInfo, userId))
        .returning();
      await tx.update(devicePairings).set({ nodeId: id }).where(eq(devicePairings.id, spent.id));
      return toNode(row!);
    });
  }

  async denyDeviceSignIn(userCode: string, userId: string) {
    const code = normalizeUserCode(userCode);
    if (!code) return false;
    const now = new Date(this.now());
    const rows = await this.db
      .update(devicePairings)
      .set({ usedAt: now, deniedAt: now, userId })
      .where(this.waiting(code, now))
      .returning({ id: devicePairings.id });
    return rows.length > 0;
  }

  async claimDeviceSignIn(deviceCode: string) {
    if (!/^ucch_dev_[A-Za-z0-9_-]{43}$/.test(deviceCode)) return null;
    const now = new Date(this.now());
    const [r] = await this.db.select().from(devicePairings).where(eq(devicePairings.deviceCodeHash, hashPairingCode(deviceCode))).limit(1);
    if (!r) return null;
    if (!r.usedAt) return r.expiresAt > now ? { status: "pending" as const } : null;
    // Decided: hand the answer out once, by spending the device code.
    const [claimed] = await this.db
      .update(devicePairings)
      .set({ deviceCodeHash: null })
      .where(and(eq(devicePairings.id, r.id), isNotNull(devicePairings.deviceCodeHash)))
      .returning({ id: devicePairings.id });
    if (!claimed) return null;
    if (r.deniedAt || !r.nodeId) return { status: "denied" as const };
    const node = await this.getNode(r.nodeId);
    return node && node.status !== "revoked" ? { status: "approved" as const, node } : { status: "denied" as const };
  }
}

/** The personal-device fields of a server node. */
const SERVER_DEFAULTS = {
  kind: "server",
  ownerUserId: null,
  deviceLabel: null,
  protocol: null,
  appVersion: null,
  shellVersion: null,
  remoteControlDefault: false,
  placementWeight: "normal",
      abilities: [],
  harnesses: [],
} as const satisfies Partial<NodeRow>;

interface MemorySignIn {
  id: string;
  userCodeHash: string;
  deviceCodeHash: string | null;
  publicKey: string;
  device: DeviceSignInInfo;
  expiresAt: Date;
  usedAt: Date | null;
  userId: string | null;
  deniedAt: Date | null;
  nodeId: string | null;
}

/** The store in memory: for tests, and for the in-process harness (plan10 implementation notes). */
export class MemoryNodeStore implements NodeStore {
  nodes = new Map<string, NodeRow>();
  tokens = new Map<string, JoinTokenRow & { hash: string; createdBy: string }>();
  workspaces = new Map<string, WorkspacePlacement>();
  replicas = new Map<string, ReplicaRow>();
  owners = new Map<string, string>();
  names = new Map<string, string>();
  projectNodes = new Map<string, { nodeId: string | null; generation: number; placementState: "ok" | "moving" }>();
  /** Sessions by `project/hash`. */
  sessions = new Map<string, Omit<SessionPlacement, "generation"> & { generation?: number }>();
  cleanups = new Map<string, PlacementCleanup>();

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
      ...SERVER_DEFAULTS,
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
      ...SERVER_DEFAULTS,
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
      .map((w) => ({ workspaceId: w.workspaceId, role: (w.primaryNodeId === nodeId ? "primary" : "secondary") as "primary" | "secondary", generation: w.generation }))
      .concat(
        [...this.projectNodes].filter(([, p]) => p.nodeId === nodeId).map(([id, p]) => ({ workspaceId: id, role: "primary" as const, generation: p.generation })),
        [...this.sessions.values()].filter((s) => s.nodeId === nodeId).map((s) => ({ workspaceId: s.threadId, role: "primary" as const, generation: s.generation ?? SESSION_GENERATION })),
        marked(
          [...this.cleanups.values()].filter((c) => c.nodeId === nodeId),
          new Map([
            ...[...this.sessions.values()].filter((s) => s.nodeId !== nodeId).map((s) => [s.threadId, s.generation ?? SESSION_GENERATION] as const),
            ...[...this.projectNodes].filter(([, p]) => p.nodeId !== nodeId).map(([id, p]) => [id, p.generation] as const),
          ]),
        ) as never[],
      );
  }
  async fencedOn(nodeId: string) {
    return [...this.workspaces.values()].filter((w) => w.primaryNodeId === nodeId && w.secondaryNodeId).map((w) => w.workspaceId);
  }
  async workspaceCountOn(nodeId: string) {
    return [...this.workspaces.values()].filter((w) => w.primaryNodeId === nodeId || w.secondaryNodeId === nodeId).length;
  }
  async projectPlacement(projectId: string) {
    const workspaceId = this.owners.get(`project:${projectId}`);
    if (!workspaceId) return null;
    return { projectId, workspaceId, ...(this.projectNodes.get(projectId) ?? { nodeId: null, generation: 1, placementState: "ok" as const }) };
  }
  private ownPlacement(projectId: string) {
    const p = this.projectNodes.get(projectId) ?? { nodeId: null, generation: 1, placementState: "ok" as const };
    this.projectNodes.set(projectId, p);
    return p;
  }
  async setProjectPlacement(projectId: string, patch: { nodeId?: string | null; placementState?: "ok" | "moving" }) {
    Object.assign(this.ownPlacement(projectId), patch);
  }
  async bumpProjectGeneration(projectId: string) {
    return ++this.ownPlacement(projectId).generation;
  }
  async sessionPlacement(projectId: string, hash: string) {
    const s = this.sessions.get(`${projectId}/${hash}`);
    return s ? { ...s, generation: s.generation ?? SESSION_GENERATION } : null;
  }
  async placedSession(threadId: string) {
    const found = [...this.sessions].find(([, s]) => s.threadId === threadId);
    if (!found) return null;
    const [projectId, hash] = found[0].split("/") as [string, string];
    return { ...found[1], generation: found[1].generation ?? SESSION_GENERATION, projectId, hash, live: true };
  }
  private foldersOf(projectId: string) {
    const rows = [...this.sessions].filter(([k]) => k.startsWith(`${projectId}/`)).map(([k, s]) => ({ hash: k.slice(projectId.length + 1), treeHash: null, nodeId: s.nodeId, branch: "b" }));
    return sessionFolders(rows);
  }
  async projectRootsOf(projectId: string, options: { named?: boolean } = {}) {
    const folders = this.foldersOf(projectId);
    return projectRoots(projectId, { ...folders, elsewhere: folders.elsewhere || options.named === true });
  }
  async hostedOn(nodeId: string) {
    return {
      projects: [...this.projectNodes].filter(([, p]) => p.nodeId === nodeId).map(([id]) => ({ id, name: this.names.get(id) ?? id, hash: id })),
      sessions: [...this.sessions].filter(([, s]) => s.nodeId === nodeId).map(([k, s]) => ({ id: s.threadId, title: k, hash: k.split("/")[1]!, projectId: k.split("/")[0]! })),
    };
  }
  async addCleanup(row: Omit<PlacementCleanup, "id">) {
    const id = randomUUID();
    this.cleanups.set(id, { id, ...row });
  }
  async dueCleanups(now: Date) {
    return [...this.cleanups.values()].filter((c) => c.deleteAfter <= now);
  }
  async cancelCleanups(scope: string, nodeId: string) {
    for (const [id, c] of this.cleanups) if (c.scope === scope && c.nodeId === nodeId) this.cleanups.delete(id);
  }
  async removeCleanup(id: string) {
    this.cleanups.delete(id);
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
    const own = of("project").filter((p) => !this.projectNodes.get(p)?.nodeId);
    return workspaceRoots(workspaceId, own.map((id) => ({ id, ...this.foldersOf(id) })), of("kbase"));
  }
  async mirrored() {
    return [...this.workspaces.values()].filter((w) => w.secondaryNodeId !== null);
  }

  signIns = new Map<string, MemorySignIn>();

  async listOwnedNodes(userId: string) {
    return [...this.nodes.values()].filter((n) => n.kind === "personal" && n.ownerUserId === userId);
  }
  async startDeviceSignIn(input: { publicKey: string; device: DeviceSignInInfo; ttlMs: number }) {
    if ([...this.nodes.values()].some((n) => n.publicKey === input.publicKey)) throw Object.assign(new Error("duplicate key"), { code: "23505" });
    for (const [id, s] of this.signIns) if (s.publicKey === input.publicKey && !s.usedAt) this.signIns.delete(id);
    const id = randomUUID();
    const deviceCode = newDeviceCode();
    const userCode = newUserCode();
    const expiresAt = new Date(this.now() + input.ttlMs);
    this.signIns.set(id, { id, userCodeHash: hashPairingCode(userCode), deviceCodeHash: hashPairingCode(deviceCode), publicKey: input.publicKey, device: { ...input.device }, expiresAt, usedAt: null, userId: null, deniedAt: null, nodeId: null });
    return { id, deviceCode, userCode, expiresAt };
  }
  private waitingSignIn(userCode: string): MemorySignIn | null {
    const code = normalizeUserCode(userCode);
    if (!code) return null;
    const h = hashPairingCode(code);
    return [...this.signIns.values()].find((s) => s.userCodeHash === h && s.deviceCodeHash && !s.usedAt && s.expiresAt.getTime() > this.now()) ?? null;
  }
  async findDeviceSignIn(userCode: string) {
    const s = this.waitingSignIn(userCode);
    return s ? { id: s.id, userCode: normalizeUserCode(userCode)!, device: s.device, expiresAt: s.expiresAt } : null;
  }
  async approveDeviceSignIn(userCode: string, userId: string, kind: NodeRow["kind"] = "personal") {
    const s = this.waitingSignIn(userCode);
    if (!s || signInKind(s.device) !== kind) return null;
    if ([...this.nodes.values()].some((n) => n.publicKey === s.publicKey)) throw Object.assign(new Error("duplicate key"), { code: "23505" });
    s.usedAt = new Date(this.now());
    s.userId = userId;
    const id = randomUUID();
    const { createdBy: _c, ...values } = signedInNodeValues(id, s.publicKey, s.device, userId);
    const row: NodeRow = { ...values, protocol: null, remoteControlDefault: false, placementWeight: "normal",
      abilities: [], harnesses: [], capacity: null, directUrl: null, lastSeenAt: null, createdAt: new Date(this.now()) };
    this.nodes.set(id, row);
    s.nodeId = id;
    return row;
  }
  async denyDeviceSignIn(userCode: string, userId: string) {
    const s = this.waitingSignIn(userCode);
    if (!s) return false;
    s.usedAt = s.deniedAt = new Date(this.now());
    s.userId = userId;
    return true;
  }
  async claimDeviceSignIn(deviceCode: string): Promise<DeviceSignInClaim> {
    const h = hashPairingCode(deviceCode);
    const s = [...this.signIns.values()].find((x) => x.deviceCodeHash === h);
    if (!s) return null;
    if (!s.usedAt) return s.expiresAt.getTime() > this.now() ? { status: "pending" } : null;
    s.deviceCodeHash = null;
    const node = s.nodeId ? this.nodes.get(s.nodeId) : undefined;
    return node && node.status !== "revoked" ? { status: "approved", node } : { status: "denied" };
  }
}

