import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { threads, type Database } from "@ucch/db";
import { isFinalDelegation, type SessionDestinations } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { PlacementError } from "../nodes/placement-control.js";
import { ignoredOf, measureMove, MOVE_ASKS_OVER, size } from "../nodes/session-move.js";
import { CannotMoveError } from "../nodes/session-transfer.js";
import type { LeaveDeps } from "./leave.js";
import { moveStatus } from "./leave.js";
import { person, type PrincipalOf } from "./routes.js";
import type { DelegationService } from "./service.js";
import type { OriginRow } from "./store.js";

/**
 * Moving a session between a person's computer and the cloud (plan17 D8),
 * from its menu. The same routes on both sides: a desktop's server knows one
 * destination, main its caller's computers.
 *
 *   GET    /api/sessions/:hash/leave         how its last move is, and where it can go; `?files=1`: what git ignores
 *   POST   /api/sessions/:hash/leave         {to, files?, confirmed?}   202, progress on GET
 *   DELETE /api/sessions/:hash/leave         "Stop the move", and "Continue here" while that is safe
 *   POST   /api/sessions/:hash/leave/copy    "Make a copy here", when nobody can tell where the session is
 */

export interface MoveRouteDeps {
  db: Database;
  service: DelegationService;
  leave: LeaveDeps;
  enabled: boolean;
  principal: PrincipalOf;
  session(principal: Principal, hash: string): Promise<{ id: string; write: boolean } | null>;
  online(nodeId: string | null): boolean;
  /** Why this server's own disk cannot hold what is packed, or null. */
  room(bytes: number): Promise<string | null>;
  audit(entry: { userId: string; projectId: string; action: string; targetId: string; summary: string }): Promise<unknown>;
}

const Body = z.object({ to: z.string().min(1).max(64), files: z.array(z.string().min(1).max(1_024)).max(200).optional(), confirmed: z.boolean().optional() }).strict();

export function registerMoveRoutes(app: FastifyInstance, deps: MoveRouteDeps): void {
  const { db, service, leave } = deps;
  type Found = { principal: Principal; threadId: string; title: string; createdBy: string | null; last: OriginRow | null };

  /** The session, for someone who may write in it; the refusal is sent otherwise. */
  const writable = async (request: FastifyRequest<{ Params: { hash: string } }>, reply: FastifyReply): Promise<Found | null> => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return null;
    const session = await deps.session(principal, request.params.hash);
    const [thread] = session ? await db.select({ title: threads.title, createdBy: threads.createdByUserId }).from(threads).where(eq(threads.id, session.id)).limit(1) : [];
    if (!session || !thread) {
      void reply.code(404).send({ error: "no such session" });
      return null;
    }
    if (!session.write) {
      void reply.code(403).send({ error: "you cannot move this session" });
      return null;
    }
    const last = await service.records.origin.ofThread(session.id);
    return { principal, threadId: session.id, ...thread, last: last?.kind === "move" ? last : null };
  };
  /** It leaves the workspace with everything in it: only the person whose session it is may take it. */
  const theirs = (found: Pick<Found, "principal" | "createdBy">) => found.createdBy === null || found.createdBy === found.principal.userId;

  app.get<{ Params: { hash: string }; Querystring: { files?: string } }>("/api/sessions/:hash/leave", async (request, reply): Promise<SessionDestinations | undefined> => {
    reply.header("cache-control", "no-store");
    const principal = await deps.principal(request);
    if (!principal || principal.pending) return reply.code(401).send({ error: "unauthorized" });
    const session = await deps.session(principal, request.params.hash);
    const [thread] = session ? await db.select({ createdBy: threads.createdByUserId }).from(threads).where(eq(threads.id, session.id)).limit(1) : [];
    if (!session || !thread) return reply.code(404).send({ error: "no such session" });
    const last = await service.records.origin.ofThread(session.id);
    const move = last?.kind === "move" ? moveStatus(last, deps.online(last.peerNodeId), session.write && last.ownerUserId === principal.userId) : null;
    // The banner only asks how the move is.
    if (!request.query.files) return { machines: [], refusal: null, busy: false, move, ignored: null };
    const leaving = session.write ? await leave.session(session.id) : null;
    const refusal = !session.write
      ? "You cannot move this session."
      : !theirs({ principal, createdBy: thread.createdBy })
        ? "Only the person who started this session can move it to a computer."
        : !leaving
          ? "This session cannot be moved."
          : leaving.refusal;
    return {
      machines: await service.destinations(principal.userId),
      refusal,
      busy: leaving ? await leave.busy(session.id) : false,
      move,
      ignored: leaving && !refusal ? await ignoredOf(leaving.tree).catch(() => null) : null,
    };
  });

  app.post<{ Params: { hash: string } }>("/api/sessions/:hash/leave", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const found = await writable(request, reply);
    if (!found) return;
    const body = Body.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "choose where it goes" });
    if (!deps.enabled) return reply.code(409).send({ error: "Moving sessions between computers is turned off here." });
    if (!theirs(found)) return reply.code(403).send({ error: "Only the person who started this session can move it to a computer." });
    const { principal, threadId, title } = found;
    const machine = await service.destination(principal.userId, body.data.to);
    if (!machine) return reply.code(404).send({ error: "That computer is not yours, or was signed out." });
    if (machine.blocked) return reply.code(409).send({ error: machine.blocked });
    const session = await leave.session(threadId);
    if (!session) return reply.code(404).send({ error: "no such session" });
    if (session.refusal) return reply.code(409).send({ error: session.refusal });
    const files = [...new Set(body.data.files ?? [])];
    try {
      const bytes = await measureMove(session.tree, files);
      const full = await deps.room(bytes);
      if (full) return reply.code(409).send({ error: full });
      const secrets = await service.secretsIn(session.projectId, session.tree, machine.nodeId);
      if (!body.data.confirmed && (bytes > MOVE_ASKS_OVER || secrets.length)) {
        const shown = secrets.slice(0, 5).join(", ");
        const asks = [
          ...(bytes > MOVE_ASKS_OVER ? [`This sends up to ${size(bytes)}, which can take a while.`] : []),
          ...(secrets.length ? [`These files look like they hold secrets, git does not ignore them, and they are sent too: ${shown}${secrets.length > 5 ? ` and ${secrets.length - 5} more` : ""}.`] : []),
        ];
        return reply.code(409).send({ error: asks.join(" "), code: "confirm" });
      }
      const started = await service.client.startMove({ threadId, projectId: session.projectId, userId: principal.userId, machine: { nodeId: machine.nodeId, name: machine.name }, title, names: files, secrets });
      if ("error" in started) return reply.code(409).send({ error: sentence(started.error) });
      await deps.audit({ userId: principal.userId, projectId: session.projectId, action: "session.leave", targetId: threadId, summary: `Started moving a session to ${machine.name}` });
      return reply.code(202).send({ started: true });
    } catch (error) {
      if (error instanceof PlacementError || error instanceof CannotMoveError) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });

  /** The move, for the person whose it is. */
  const own = (found: Found, reply: FastifyReply): OriginRow | null => {
    if (found.last && found.last.ownerUserId === found.principal.userId) return found.last;
    void reply.code(found.last ? 403 : 409).send({ error: found.last ? "Only the person who started the move can do this." : "There is no move." });
    return null;
  };

  app.delete<{ Params: { hash: string } }>("/api/sessions/:hash/leave", async (request, reply) => {
    const found = await writable(request, reply);
    const row = found && own(found, reply);
    if (!found || !row) return;
    if (isFinalDelegation(row.state)) return reply.code(409).send({ error: "There is no move to stop." });
    if (!(await service.client.stopMove(row.id))) return reply.code(409).send({ error: `It is too late to stop: ${row.peerName} may have the session already.` });
    return { ok: true };
  });

  app.post<{ Params: { hash: string } }>("/api/sessions/:hash/leave/copy", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const found = await writable(request, reply);
    const row = found && own(found, reply);
    if (!found || !row) return;
    const made = await service.copyHere(row);
    if ("error" in made) return reply.code(409).send({ error: sentence(made.error) });
    await deps.audit({ userId: found.principal.userId, projectId: row.projectId!, action: "session.copy", targetId: found.threadId, summary: `Made a copy of a session that may have moved to ${row.peerName}` });
    return reply.code(201).send(made);
  });
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;
