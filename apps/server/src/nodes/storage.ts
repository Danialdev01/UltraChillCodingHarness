import { NodeCallError } from "@ucch/node-link";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import { ownerOfPath, relativeToRoot, setStorageRouter, type RemoteTarget, type StorageRouter } from "@ucch/workspace-fs";
import type { NodeRegistry } from "./registry.js";
import type { NodeStore, OwnerKind, WorkspacePlacement } from "./store.js";

/**
 * `storageFor` (plan10 C6): which node holds a path under `WORKSPACE_ROOT`.
 *
 * A project, resource store or knowledge base belongs to one workspace for
 * life, so that answer is cached for good. Where the workspace lives changes
 * (a move, a failover), so placements are cached until `forget` is called
 * with the workspace -- which every placement change does.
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
  nodeId: string;
  generation: number;
}

export class StorageResolver {
  private readonly owners = new Map<string, string | null>();
  private readonly placements = new Map<string, Promise<WorkspacePlacement | null>>();
  /** The same placements once known, for the few synchronous callers. */
  private readonly known = new Map<string, WorkspacePlacement | null>();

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

  /** The node a path's workspace lives on; null for a path main keeps (or that belongs to no workspace). */
  async locate(path: string): Promise<WorkspaceLocation | null> {
    const owner = ownerOfPath(this.options.workspaceRoot, path);
    if (!owner) return null;
    const workspaceId = await this.workspaceOf(owner.kind, owner.id);
    if (!workspaceId) return null;
    const placement = await this.placementOf(workspaceId);
    if (!placement) return null;
    return { workspaceId, nodeId: placement.primaryNodeId, generation: placement.generation };
  }

  /**
   * Whether a path is on a headless node, from what is already cached: for
   * synchronous code (the terminal's launch). Unknown counts as local; the
   * routed calls that follow find out for certain.
   */
  isRemoteCached(path: string): boolean {
    const owner = ownerOfPath(this.options.workspaceRoot, path);
    if (!owner) return false;
    const workspaceId = this.owners.get(`${owner.kind}:${owner.id}`);
    if (!workspaceId) return false;
    const placement = this.known.get(workspaceId);
    return Boolean(placement && placement.primaryNodeId !== LOCAL_NODE_ID);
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
    return { channel, rel, generation: where.generation, nodeId: where.nodeId, workspaceId: where.workspaceId };
  }

  install(): void {
    setStorageRouter(this.route);
  }
}
