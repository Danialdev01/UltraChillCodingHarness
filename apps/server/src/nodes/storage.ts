import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { NodeCallError } from "@ucch/node-link";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import { ownerOfPath, relativeToRoot, setStorageRouter, type RemoteTarget, type StorageRouter } from "@ucch/workspace-fs";
import type { NodeRegistry } from "./registry.js";
import { SESSION_GENERATION, type NodeStore, type OwnerKind, type ProjectPlacement, type SessionPlacement, type WorkspacePlacement } from "./store.js";

/**
 * `storageFor` (plan10 C6): which node holds a path under `WORKSPACE_ROOT`.
 *
 * The most specific answer wins: a session on a server of its own, then a
 * project's own server, then its workspace's. A resource store or knowledge
 * base is always its workspace's.
 *
 * A project, resource store or knowledge base belongs to one workspace for
 * life, so those are cached for good. Where a workspace, project or session
 * lives changes (a move, a failover), so placements are cached until
 * `forget`, `forgetProject` or `forgetSession` -- which every change calls.
 *
 * A workspace on `local` routes nowhere: its paths stay plain `node:fs`. A
 * workspace on a node that is offline fails fast with that node's name
 * rather than hanging (plan10 C7).
 */

export class NodeOfflineError extends NodeCallError {
  constructor(readonly nodeName: string) {
    super("ENODE_DOWN", `Server “${nodeName}” is offline`);
  }
}

export interface WorkspaceLocation {
  workspaceId: string;
  /**
   * What the files are fenced, journaled and held under: the workspace's
   * id, or the project's or session's own when it has a server of its own.
   */
  scope: string;
  nodeId: string;
  generation: number;
}

const KEPT = ".repos";
const PROJECT_REPO = /^([0-9a-f-]{36})\.git$/;

/** What `placement_cleanups` and the write fence know a kept repository by. */
export const keptRepoScope = (projectId: string) => `repo-${projectId}`;
export const keptRepoRoot = (projectId: string, nodeId: string) => `${KEPT}/${nodeId}/${projectId}.git`;

/**
 * The commits of a project a server keeps for its next clone there (plan17
 * Phase 3): a bare repository beside the sessions' folders, never anybody's
 * work. Its path names its server, as it belongs to no session.
 */
export function keptRepo(workspaceRoot: string, projectId: string, nodeId: string): string {
  return join(workspaceRoot, keptRepoRoot(projectId, nodeId));
}

function keptRepoOf(workspaceRoot: string, path: string): { nodeId: string; scope: string } | null {
  const [first, nodeId, repo] = (relativeToRoot(workspaceRoot, path) ?? "").split("/");
  const projectId = first === KEPT && nodeId && repo ? PROJECT_REPO.exec(repo)?.[1] : undefined;
  return projectId ? { nodeId: nodeId!, scope: keptRepoScope(projectId) } : null;
}

export class StorageResolver {
  private readonly owners = new Map<string, string | null>();
  private readonly placements = new Map<string, Promise<WorkspacePlacement | null>>();
  /** The same placements once known, for the few synchronous callers. */
  private readonly known = new Map<string, WorkspacePlacement | null>();
  private readonly projects = new Map<string, Promise<ProjectPlacement | null>>();
  private readonly knownProjects = new Map<string, ProjectPlacement>();
  private readonly sessions = new Map<string, SessionPlacement>();
  /** Set while a move works on one of a session's two copies: its path means that one. */
  private readonly aside = new AsyncLocalStorage<{ key: string; placement: SessionPlacement }>();

  constructor(
    private readonly options: { store: NodeStore; registry: NodeRegistry; workspaceRoot: string },
  ) {}

  /** Placement changed: the next path of this workspace asks the store again. */
  forget(workspaceId?: string): void {
    if (workspaceId) {
      this.placements.delete(workspaceId);
      this.known.delete(workspaceId);
    } else {
      this.placements.clear();
      this.known.clear();
    }
  }

  /** A project's server changed, or its row did. */
  forgetProject(projectId: string): void {
    this.projects.delete(projectId);
    this.knownProjects.delete(projectId);
  }

  /** Where a project says it is; `nodeId` null when it follows its workspace. */
  projectPlacementOf(projectId: string): Promise<ProjectPlacement | null> {
    const cached = this.projects.get(projectId);
    if (cached) return cached;
    const p: Promise<ProjectPlacement | null> = this.options.store.projectPlacement(projectId).then(
      (placement) => {
        // A miss is not cached: the row may simply not be written yet. Nor
        // is an answer from before a `forgetProject`.
        if (this.projects.get(projectId) === p) {
          if (placement) this.knownProjects.set(projectId, placement);
          else this.projects.delete(projectId);
        }
        return placement;
      },
      (e) => {
        if (this.projects.get(projectId) === p) this.projects.delete(projectId);
        throw e;
      },
    );
    this.projects.set(projectId, p);
    return p;
  }

  /** A session moved: the next path of its folder asks the store again. */
  forgetSession(threadId: string): void {
    for (const [key, placement] of this.sessions) if (placement.threadId === threadId) this.sessions.delete(key);
  }

  /**
   * Runs `work` with a session's folder taken to be where `placement` says,
   * whatever the store says: how a move reaches the old copy and the new one
   * by the one path both have. Everybody else still gets the store's answer.
   */
  as<T>(session: { projectId: string; hash: string }, placement: SessionPlacement, work: () => Promise<T>): Promise<T> {
    return this.aside.run({ key: `${session.projectId}/${session.hash}`, placement }, work);
  }

  private asideOf(key: string): SessionPlacement | null {
    const aside = this.aside.getStore();
    return aside?.key === key ? aside.placement : null;
  }

  private async sessionOf(projectId: string, hash: string): Promise<SessionPlacement | null> {
    const key = `${projectId}/${hash}`;
    const aside = this.asideOf(key);
    if (aside) return aside;
    const cached = this.sessions.get(key);
    if (cached) return cached;
    const session = await this.options.store.sessionPlacement(projectId, hash);
    if (session) this.sessions.set(key, session);
    return session;
  }

  /** Whether a session's folder is a clone on a server of its own, rather than a worktree of the project's repository. */
  async sessionElsewhere(projectId: string, hash: string): Promise<boolean> {
    return Boolean((await this.sessionOf(projectId, hash))?.nodeId);
  }

  /** The server a project's checkout is on. */
  async nodeOfProject(projectId: string): Promise<string> {
    const project = await this.projectPlacementOf(projectId);
    if (!project) return LOCAL_NODE_ID;
    return project.nodeId ?? (await this.placementOf(project.workspaceId))?.primaryNodeId ?? LOCAL_NODE_ID;
  }

  /** The server a thread's work runs on. */
  async nodeOfThread(thread: { projectId: string; nodeId?: string | null }): Promise<string> {
    return thread.nodeId ?? this.nodeOfProject(thread.projectId);
  }

  async workspaceOf(kind: OwnerKind, id: string): Promise<string | null> {
    const key = `${kind}:${id}`;
    if (this.owners.has(key)) return this.owners.get(key)!;
    const workspaceId = await this.options.store.workspaceOf(kind, id);
    // A miss is not cached: the row may simply not be written yet.
    if (workspaceId) this.owners.set(key, workspaceId);
    return workspaceId;
  }

  placementOf(workspaceId: string): Promise<WorkspacePlacement | null> {
    let p = this.placements.get(workspaceId);
    if (!p) {
      p = this.options.store.placementOf(workspaceId).then(
        (placement) => {
          this.known.set(workspaceId, placement);
          return placement;
        },
        (e) => {
          this.placements.delete(workspaceId);
          throw e;
        },
      );
      this.placements.set(workspaceId, p);
    }
    return p;
  }

  /** The server a session's folder is on when it is a clone on another server than its project's; null for a worktree. */
  async nodeOfSession(projectId: string, hash: string): Promise<string | null> {
    return (await this.sessionOf(projectId, hash))?.nodeId ?? null;
  }

  /** The node a path's workspace lives on; null for a path main keeps (or that belongs to no workspace). */
  async locate(path: string): Promise<WorkspaceLocation | null> {
    const kept = keptRepoOf(this.options.workspaceRoot, path);
    if (kept) return { workspaceId: kept.scope, scope: kept.scope, nodeId: kept.nodeId, generation: SESSION_GENERATION };
    const owner = ownerOfPath(this.options.workspaceRoot, path);
    if (!owner) return null;
    let workspaceId: string | null;
    if (owner.kind === "project") {
      const project = await this.projectPlacementOf(owner.id);
      if (!project) return null;
      workspaceId = project.workspaceId;
      const session = owner.session ? await this.sessionOf(owner.id, owner.session) : null;
      if (session?.nodeId) return { workspaceId, scope: session.threadId, nodeId: session.nodeId, generation: session.generation };
      if (project.nodeId) return { workspaceId, scope: project.projectId, nodeId: project.nodeId, generation: project.generation };
    } else {
      workspaceId = await this.workspaceOf(owner.kind, owner.id);
    }
    if (!workspaceId) return null;
    const placement = await this.placementOf(workspaceId);
    if (!placement) return null;
    return { workspaceId, scope: workspaceId, nodeId: placement.primaryNodeId, generation: placement.generation };
  }

  /** What can hold a run in this folder (`RunGate`): a move of its workspace, of its project, or of the session. */
  async holdsOf(path: string): Promise<string[]> {
    const where = await this.locate(path);
    if (!where) return [];
    const owner = ownerOfPath(this.options.workspaceRoot, path);
    // A session on another server stays put whatever else moves.
    const project = owner?.kind === "project" ? owner.id : null;
    const session = project && owner?.session ? await this.sessionOf(project, owner.session) : null;
    return session?.nodeId ? [where.scope] : [...new Set([where.scope, ...(project ? [project] : []), ...(session ? [session.threadId] : [])])];
  }

  /**
   * Whether a path is on a headless node, from what is already cached: for
   * synchronous code (the terminal's launch). Unknown counts as local; the
   * routed calls that follow find out for certain.
   */
  isRemoteCached(path: string): boolean {
    const owner = ownerOfPath(this.options.workspaceRoot, path);
    if (!owner) return false;
    const key = `${owner.id}/${owner.session}`;
    const session = owner.session ? (this.asideOf(key) ?? this.sessions.get(key)) : undefined;
    if (session?.nodeId) return session.nodeId !== LOCAL_NODE_ID;
    const project = owner.kind === "project" ? this.knownProjects.get(owner.id) : undefined;
    if (project?.nodeId) return project.nodeId !== LOCAL_NODE_ID;
    const workspaceId = project?.workspaceId ?? this.owners.get(`${owner.kind}:${owner.id}`);
    if (!workspaceId) return false;
    const placement = this.known.get(workspaceId);
    return Boolean(placement && placement.primaryNodeId !== LOCAL_NODE_ID);
  }

  /** Reads ahead where these are, so `isRemoteCached` answers for them from the start. */
  async warm(placed: readonly { projectId: string; hash?: string }[]): Promise<void> {
    for (const { projectId, hash } of placed) {
      await this.nodeOfProject(projectId);
      if (hash) await this.sessionOf(projectId, hash);
    }
  }

  /** The `StorageRouter` for `@ucch/workspace-fs`. */
  readonly route: StorageRouter = async (path) => {
    const where = await this.locate(path);
    if (!where || where.nodeId === LOCAL_NODE_ID) return null;
    return this.target(where, relativeToRoot(this.options.workspaceRoot, path)!);
  };

  /** The link to a workspace's node, or the offline error. */
  async target(where: WorkspaceLocation, rel: string): Promise<RemoteTarget> {
    const channel = this.options.registry.channel(where.nodeId);
    if (!channel) {
      const node = await this.options.store.getNode(where.nodeId);
      throw new NodeOfflineError(node?.name ?? where.nodeId);
    }
    return { channel, rel, generation: where.generation, nodeId: where.nodeId, workspaceId: where.scope };
  }

  install(): void {
    setStorageRouter(this.route);
  }
}
