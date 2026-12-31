import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import type { ProjectMover } from "./project-move.js";
import type { NodeRegistry } from "./registry.js";
import type { NodeStore } from "./store.js";

/**
 * Which server each project and session of a workspace is on, and moving a
 * project (Project Settings → Server).
 *
 *   GET  /api/workspaces/:id/servers          any member: names and online only
 *   GET  /api/projects/:hash/server
 *   POST /api/projects/:hash/server/move      {targetNodeId}   202, progress on GET
 */
export interface ProjectServerRouteDeps {
  store: NodeStore;
  registry: NodeRegistry;
  mover: ProjectMover;
  principal(request: FastifyRequest): Promise<Principal | null>;
  canView(workspaceId: string, userId: string): Promise<boolean>;
  /** Projects and sessions of a workspace with a server of their own. */
  placedIn(workspaceId: string): Promise<{ projects: { id: string; nodeId: string }[]; sessions: { id: string; nodeId: string }[] }>;
  /** The projects and sessions of a workspace that are on people's own computers. */
  onComputers(workspaceId: string): Promise<{ id: string; nodeId: string }[]>;
  /** The project by its address, for a member; `movable` is why not, or null. */
  project(hash: string, userId: string): Promise<{ id: string; nodeId: string; canWrite: boolean; refusal: string | null } | null>;
  /** The placements (a workspace, project or session id) whose agents go on on this server without main. */
  waitingFor(nodeId: string): string[];
  /** Why a server cannot take a project, or null. */
  refusal(nodeId: string): Promise<string | null>;
}

export function registerProjectServerRoutes(app: FastifyInstance, deps: ProjectServerRouteDeps): void {
  const serverOf = async (nodeId: string) => {
    const node = await deps.store.getNode(nodeId);
    const local = nodeId === LOCAL_NODE_ID;
    return { id: nodeId, name: node?.name ?? (local ? "Main server" : nodeId), local, online: local || deps.registry.isOnline(nodeId) };
  };

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/servers", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    if (!z.string().uuid().safeParse(request.params.id).success || !(await deps.canView(request.params.id, principal.userId))) return reply.code(404).send({ error: "workspace not found" });
    const home = (await deps.store.placementOf(request.params.id))?.primaryNodeId ?? LOCAL_NODE_ID;
    const placed = await deps.placedIn(request.params.id);
    const ids = new Set([home, ...placed.projects.map((p) => p.nodeId), ...placed.sessions.map((s) => s.nodeId)]);
    const away = await deps.onComputers(request.params.id);
    const ours = new Set([request.params.id, ...placed.projects.map((p) => p.id), ...placed.sessions.map((s) => s.id)]);
    return {
      home,
      waiting: [...ids].flatMap((id) => deps.waitingFor(id)).filter((scope) => ours.has(scope)),
      servers: await Promise.all([...ids].map(serverOf)),
      computers: await Promise.all([...new Set(away.map((a) => a.nodeId))].map(serverOf)),
      onComputers: Object.fromEntries(away.map((a) => [a.id, a.nodeId])),
      projects: Object.fromEntries(placed.projects.map((p) => [p.id, p.nodeId])),
      sessions: Object.fromEntries(placed.sessions.map((s) => [s.id, s.nodeId])),
    };
  });

  app.get<{ Params: { hash: string } }>("/api/projects/:hash/server", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const project = await deps.project(request.params.hash, principal.userId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    return { projectId: project.id, server: await serverOf(project.nodeId), canMove: project.canWrite, refusal: project.refusal, progress: deps.mover.progress(project.id) };
  });

  app.post<{ Params: { hash: string } }>("/api/projects/:hash/server/move", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const project = await deps.project(request.params.hash, principal.userId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (!project.canWrite) return reply.code(403).send({ error: "you cannot move this project" });
    const body = z.object({ targetNodeId: z.string().min(1).max(64) }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "choose a server" });
    if (project.refusal) return reply.code(409).send({ error: project.refusal });
    if (project.nodeId === body.data.targetNodeId) return reply.code(409).send({ error: "The project is already on that server." });
    const refused = await deps.refusal(body.data.targetNodeId);
    if (refused) return reply.code(409).send({ error: refused });
    const phase = deps.mover.progress(project.id)?.phase;
    if (phase && phase !== "done" && phase !== "failed") return reply.code(409).send({ error: "This project is already being moved." });
    // Started here, followed on the page: a copy can take minutes.
    void deps.mover.move(project.id, body.data.targetNodeId, principal.userId).catch(() => {});
    return reply.code(202).send({ started: true });
  });
}
