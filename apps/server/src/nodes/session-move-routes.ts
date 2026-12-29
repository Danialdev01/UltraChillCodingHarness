import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { PlacementError } from "./placement-control.js";
import type { NodeRegistry } from "./registry.js";
import { MoveNeedsConfirmError, type SessionMover } from "./session-move.js";
import { CannotMoveError } from "./session-transfer.js";
import type { NodeStore } from "./store.js";

/**
 * Moving a session to another server (plan17 Phase 7), from its menu.
 *
 *   GET    /api/sessions/:hash/move          where it is, why it cannot move, how a move is going; `?files=1`: what git ignores
 *   POST   /api/sessions/:hash/move          {targetNodeId, files?, confirmed?}   202, progress on GET
 *   DELETE /api/sessions/:hash/move          stops one that has not switched yet
 */
export interface SessionMoveRouteDeps {
  store: NodeStore;
  registry: NodeRegistry;
  mover: SessionMover;
  enabled: boolean;
  principal(request: FastifyRequest): Promise<Principal | null>;
  /** The session by its address, for a member of its workspace. */
  session(principal: Principal, hash: string): Promise<{ threadId: string; projectId: string; nodeId: string; busy: boolean; write: boolean } | null>;
  /** Why a server cannot take a session, or null. */
  refusal(nodeId: string): Promise<string | null>;
}

const MoveBody = z.object({ targetNodeId: z.string().min(1).max(64), files: z.array(z.string().min(1).max(1024)).max(200).optional(), confirmed: z.boolean().optional() }).strict();
const OFF = "Moving sessions is turned off on this server.";

export function registerSessionMoveRoutes(app: FastifyInstance, deps: SessionMoveRouteDeps): void {
  app.get<{ Params: { hash: string }; Querystring: { files?: string } }>("/api/sessions/:hash/move", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const principal = await deps.principal(request);
    if (!principal || principal.pending) return reply.code(401).send({ error: "unauthorized" });
    const found = await deps.session(principal, request.params.hash);
    if (!found) return reply.code(404).send({ error: "no such session" });
    const node = await deps.store.getNode(found.nodeId);
    const local = found.nodeId === LOCAL_NODE_ID;
    const moving = deps.enabled ? await deps.mover.describe(found.threadId) : null;
    const online = local || deps.registry.isOnline(found.nodeId);
    let files: { files: string[]; rebuilt: string[]; more: number } | null = null;
    if (request.query.files && found.write && moving && !moving.refusal && online) files = await deps.mover.ignored(moving).catch(() => null);
    return {
      projectId: found.projectId,
      server: { id: found.nodeId, name: node?.name ?? (local ? "Main server" : found.nodeId), local, online },
      canMove: found.write,
      refusal: deps.enabled ? (moving?.refusal ?? null) : OFF,
      busy: found.busy,
      progress: deps.mover.progress(found.threadId),
      ignored: files,
    };
  });

  app.post<{ Params: { hash: string } }>("/api/sessions/:hash/move", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal || principal.pending) return reply.code(401).send({ error: "unauthorized" });
    const found = await deps.session(principal, request.params.hash);
    if (!found) return reply.code(404).send({ error: "no such session" });
    if (!found.write) return reply.code(403).send({ error: "you cannot move this session" });
    if (!deps.enabled) return reply.code(409).send({ error: OFF });
    const body = MoveBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "choose a server" });
    const refused = await deps.refusal(body.data.targetNodeId);
    if (refused) return reply.code(409).send({ error: refused });
    try {
      await deps.mover.start({ threadId: found.threadId, targetNodeId: body.data.targetNodeId, files: body.data.files ?? [], confirmed: body.data.confirmed ?? false, userId: principal.userId });
    } catch (error) {
      if (error instanceof MoveNeedsConfirmError) return reply.code(409).send({ error: error.message, code: "confirm", bytes: error.bytes });
      if (error instanceof PlacementError || error instanceof CannotMoveError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    return reply.code(202).send({ started: true });
  });

  app.delete<{ Params: { hash: string } }>("/api/sessions/:hash/move", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal || principal.pending) return reply.code(401).send({ error: "unauthorized" });
    const found = await deps.session(principal, request.params.hash);
    if (!found) return reply.code(404).send({ error: "no such session" });
    if (!found.write) return reply.code(403).send({ error: "you cannot move this session" });
    if (!deps.mover.cancel(found.threadId)) return reply.code(409).send({ error: "There is no move to stop." });
    return { ok: true };
  });
}
