import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import { readdir, rm } from "@ucch/workspace-fs/fs";
import type { Principal } from "../auth.js";
import { CONFLICTS_DIR, PlacementError, type PlacementControl, type PlacementProgress } from "./placement-control.js";
import type { NodeRegistry } from "./registry.js";
import type { ReplicationRelay } from "./replication.js";
import type { NodeStore } from "./store.js";

/**
 * Workspace settings → Placement (plan10 D3, G2, G5): where the workspace
 * lives, its second copy and how fresh it is, moving it, switching over,
 * and the conflict folders a returning server left.
 *
 *   GET    /api/workspaces/:id/placement
 *   POST   /api/workspaces/:id/placement/move        {targetNodeId}   202, progress on the Placement page
 *   PUT    /api/workspaces/:id/placement/secondary   {nodeId|null}
 *   POST   /api/workspaces/:id/placement/switchover
 *   POST   /api/workspaces/:id/placement/resync
 *   DELETE /api/workspaces/:id/placement/conflicts   {root, folder}   Discard
 */

export interface PlacementRouteDeps {
  store: NodeStore;
  registry: NodeRegistry;
  relay: ReplicationRelay;
  control: PlacementControl;
  workspaceRoot: string;
  principal(request: FastifyRequest): Promise<Principal | null>;
  canManage(workspaceId: string, userId: string): Promise<boolean>;
  /** D1's refusal for a server as primary or secondary, or null. */
  refusal(nodeId: string, role: "primary" | "secondary", workspaceId: string): Promise<string | null>;
  /** The last progress line of each workspace's move or failover. */
  lastProgress(workspaceId: string): PlacementProgress | null;
}

export function registerPlacementRoutes(app: FastifyInstance, deps: PlacementRouteDeps): void {
  const manager = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply): Promise<Principal | null> => {
    const principal = await deps.principal(request);
    if (!principal) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (!z.string().uuid().safeParse(request.params.id).success || !(await deps.canManage(request.params.id, principal.userId))) {
      void reply.code(404).send({ error: "workspace not found" });
      return null;
    }
    return principal;
  };
  const failed = (reply: FastifyReply, error: unknown) => {
    if (error instanceof PlacementError) return reply.code(409).send({ error: error.message });
    throw error;
  };

  const nameOf = async (nodeId: string | null) => {
    if (!nodeId) return null;
    const node = await deps.store.getNode(nodeId);
    return { nodeId, name: nodeId === LOCAL_NODE_ID ? "Main server" : (node?.name ?? nodeId), online: nodeId === LOCAL_NODE_ID || deps.registry.channel(nodeId) !== null, availability: node?.availability ?? "always_on" };
  };

  /** Each root's `.ucch-conflicts/<time>/` folders, with their file counts. */
  const conflicts = async (workspaceId: string) => {
    const out: { root: string; folder: string; files: number }[] = [];
    for (const root of await deps.store.rootsOf(workspaceId)) {
      const dir = join(deps.workspaceRoot, root, CONFLICTS_DIR);
      const names = (await readdir(dir).catch(() => [])) as string[];
      for (const folder of names) {
        let files = 0;
        const count = async (d: string): Promise<void> => {
          for (const e of (await readdir(d, { withFileTypes: true }).catch(() => [])) as { name: string; isDirectory(): boolean }[]) {
            if (e.isDirectory()) await count(join(d, e.name));
            else files++;
          }
        };
        await count(join(dir, folder));
        out.push({ root, folder, files });
      }
    }
    return out;
  };

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/placement", async (request, reply) => {
    if (!(await manager(request, reply))) return;
    const id = request.params.id;
    const p = await deps.store.placementOf(id);
    if (!p) return reply.code(404).send({ error: "workspace not found" });
    const replicas = await Promise.all(
      (await deps.store.replicasOf(id)).map(async (r) => ({
        ...(await nameOf(r.nodeId))!,
        role: r.role,
        state: r.state,
        lagBytes: r.lagBytes,
        lastSyncedAt: r.lastSyncedAt?.toISOString() ?? null,
        error: r.error && !/^(retired|returning):/.test(r.error) ? r.error : null,
        retiring: Boolean(r.error?.startsWith("retired:")),
      })),
    );
    const servers = await Promise.all(
      (await deps.store.listNodes())
        // People's own devices never hold a workspace, and are not shown to its members (plan14 §1).
        .filter((n) => n.status === "active" && n.kind !== "personal")
        .map(async (n) => ({ ...(await nameOf(n.id))!, primaryRefusal: await deps.refusal(n.id, "primary", id), secondaryRefusal: await deps.refusal(n.id, "secondary", id) })),
    );
    return {
      primary: await nameOf(p.primaryNodeId),
      secondary: await nameOf(p.secondaryNodeId),
      redundancy: p.redundancy,
      generation: p.generation,
      placementState: p.placementState,
      replicas,
      servers,
      progress: deps.lastProgress(id),
      conflicts: await conflicts(id),
    };
  });

  app.post<{ Params: { id: string } }>("/api/workspaces/:id/placement/move", async (request, reply) => {
    const principal = await manager(request, reply);
    if (!principal) return;
    const body = z.object({ targetNodeId: z.string().min(1).max(64) }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "choose a server" });
    const refused = await deps.refusal(body.data.targetNodeId, "primary", request.params.id);
    if (refused) return reply.code(409).send({ error: refused });
    // Started here, followed on the Placement page: a move can take minutes.
    const p = await deps.store.placementOf(request.params.id);
    if (p?.primaryNodeId === body.data.targetNodeId) return reply.code(409).send({ error: "The workspace is already on that server." });
    if (p && p.placementState !== "ok" && p.placementState !== "degraded") return reply.code(409).send({ error: `The workspace is ${p.placementState.replace("_", " ")}.` });
    void deps.control.move(request.params.id, body.data.targetNodeId, principal.userId).catch(() => {});
    return reply.code(202).send({ started: true });
  });

  app.put<{ Params: { id: string } }>("/api/workspaces/:id/placement/secondary", async (request, reply) => {
    if (!(await manager(request, reply))) return;
    const body = z.object({ nodeId: z.string().min(1).max(64).nullable() }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "choose a server or none" });
    if (body.data.nodeId) {
      const refused = await deps.refusal(body.data.nodeId, "secondary", request.params.id);
      if (refused) return reply.code(409).send({ error: refused });
    }
    try {
      await deps.control.setSecondary(request.params.id, body.data.nodeId);
    } catch (error) {
      return failed(reply, error);
    }
    if (body.data.nodeId) void deps.relay.syncTo(request.params.id, body.data.nodeId).catch(() => {});
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/workspaces/:id/placement/switchover", async (request, reply) => {
    const principal = await manager(request, reply);
    if (!principal) return;
    const p = await deps.store.placementOf(request.params.id);
    if (!p?.secondaryNodeId) return reply.code(409).send({ error: "This workspace has no second server." });
    void deps.control.switchover(request.params.id, principal.userId).catch(() => {});
    return reply.code(202).send({ started: true });
  });

  app.post<{ Params: { id: string } }>("/api/workspaces/:id/placement/resync", async (request, reply) => {
    if (!(await manager(request, reply))) return;
    const p = await deps.store.placementOf(request.params.id);
    if (!p?.secondaryNodeId) return reply.code(409).send({ error: "This workspace has no second server." });
    void deps.control.resync(request.params.id).catch(() => {});
    return reply.code(202).send({ started: true });
  });

  app.delete<{ Params: { id: string } }>("/api/workspaces/:id/placement/conflicts", async (request, reply) => {
    if (!(await manager(request, reply))) return;
    const body = z.object({ root: z.string().min(1).max(512), folder: z.string().regex(/^[\w.-]{1,64}$/) }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "name the conflict folder" });
    if (!(await deps.store.rootsOf(request.params.id)).includes(body.data.root)) return reply.code(404).send({ error: "no such folder" });
    await rm(join(deps.workspaceRoot, body.data.root, CONFLICTS_DIR, body.data.folder), { recursive: true, force: true });
    return { ok: true };
  });
}
