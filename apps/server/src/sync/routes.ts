import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { eq, and } from "drizzle-orm";
import { syncEventUploads, type Database } from "@ucch/db";
import { DomainEvent, isTransient, parseNodeParams } from "@ucch/protocol";
import type { AppendGroup, FileManifest } from "@ucch/sync";
import type { EventStore } from "../eventstore.js";
import { SyncError, type SyncService } from "./service.js";

/**
 * Sync mode's routes (plan14 §3).
 *
 * People, over HTTP:
 *   GET  /api/projects/:hash/sync?threadId=   mode, devices, conflicts, the session's runner
 *   POST /api/projects/:hash/sync             {action, ...}: enable | clone | detach | remove
 *                                             | runner | interrupted | mine | theirs | discard
 *
 * Devices, over the node link: the `sync.*` methods (`syncHandlers`).
 */

export interface SyncRouteDeps {
  sync: SyncService;
  /** The project a hash names for the signed-in caller, and that caller. */
  resolve(request: FastifyRequest<{ Params: { hash: string } }>): Promise<{ projectId: string; userId: string; canWrite: boolean } | null>;
  online(nodeId: string): boolean;
  /** Before a project that was only on a computer is synced: a repository here for its files, whose own Git history stays there. */
  prepare?(projectId: string): Promise<void>;
  /** Reruns an interrupted turn on main after the person chose the server. */
  rerun?(threadId: string, turnId: string, userId: string): Promise<void>;
}

const Action = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["enable", "clone"]), nodeId: z.string().min(1).max(200), localPath: z.string().min(1).max(4096) }),
  z.object({ action: z.enum(["detach", "remove"]), nodeId: z.string().min(1).max(200) }),
  z.object({ action: z.literal("runner"), threadId: z.string().uuid(), nodeId: z.string().min(1).max(200).nullable(), force: z.boolean().optional() }),
  z.object({ action: z.literal("interrupted"), threadId: z.string().uuid(), choice: z.enum(["server", "wait"]) }),
  z.object({ action: z.enum(["mine", "theirs", "discard"]), conflictPath: z.string().min(1).max(4096) }),
]);

export function registerSyncRoutes(app: FastifyInstance, deps: SyncRouteDeps): void {
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof SyncError) return reply.code(error.status).send({ error: error.message, reason: error.reason });
    throw error;
  };

  app.get<{ Params: { hash: string }; Querystring: { threadId?: string } }>("/api/projects/:hash/sync", async (request, reply) => {
    const who = await deps.resolve(request);
    if (!who) return reply.code(404).send({ error: "project not found" });
    const threadId = request.query.threadId;
    if (threadId !== undefined && !z.string().uuid().safeParse(threadId).success) return reply.code(400).send({ error: "threadId must be a session id" });
    try {
      return await deps.sync.status(who.userId, who.projectId, threadId ?? null, deps.online);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { hash: string } }>("/api/projects/:hash/sync", async (request, reply) => {
    const who = await deps.resolve(request);
    if (!who) return reply.code(404).send({ error: "project not found" });
    if (!who.canWrite) return reply.code(403).send({ error: "you cannot change where this project runs" });
    const parsed = Action.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") });
    const body = parsed.data;
    let threadId: string | null = null;
    try {
      switch (body.action) {
        case "enable":
        case "clone":
          if (body.action === "enable") await deps.prepare?.(who.projectId);
          await deps.sync.modeChange(who.userId, who.projectId, body.action, body.nodeId, body.localPath);
          break;
        case "detach":
        case "remove":
          await deps.sync.modeChange(who.userId, who.projectId, body.action, body.nodeId);
          break;
        case "runner":
          threadId = body.threadId;
          // A computer has nothing that runs the messages it would be handed, and its owner never agreed to run them (plan17 item 7).
          if (body.nodeId !== null) return reply.code(409).send({ error: "A session cannot be handed to a computer here. Start one there with Run on, My computer, or move it from its menu.", reason: "not-supported" });
          await deps.sync.handover(who.userId, body.threadId, body.nodeId, body.force ?? false);
          break;
        case "interrupted": {
          threadId = body.threadId;
          const rerun = await deps.sync.resolveInterrupted(who.userId, body.threadId, body.choice);
          if (rerun) await deps.rerun?.(body.threadId, rerun, who.userId);
          break;
        }
        default:
          await deps.sync.resolveConflict(who.userId, who.projectId, body.conflictPath, body.action);
      }
      return { ok: true, ...(await deps.sync.status(who.userId, who.projectId, threadId, deps.online)) };
    } catch (error) {
      return fail(reply, error);
    }
  });
}

/** The node-link handlers a connected device gets for `sync.*`. */
export function syncHandlers(nodeId: string, sync: SyncService) {
  return {
    "sync.index": async (params: unknown) => {
      const { projectId } = parseNodeParams("sync.index", params);
      return { files: await sync.index(nodeId, projectId) };
    },
    "sync.read": async (params: unknown) => {
      const { projectId, path } = parseNodeParams("sync.read", params);
      return { manifest: await sync.read(nodeId, projectId, path) };
    },
    "sync.write": async (params: unknown) => {
      const { projectId, path, version, manifest } = parseNodeParams("sync.write", params);
      return sync.write(nodeId, projectId, path, version, manifest as FileManifest | null);
    },
    "sync.record": async (params: unknown) => {
      const { projectId, path, vector } = parseNodeParams("sync.record", params);
      await sync.record(nodeId, projectId, path, vector);
      return { ok: true };
    },
    "sync.done": async (params: unknown) => {
      const { projectId, changed, conflicts } = parseNodeParams("sync.done", params);
      await sync.done(nodeId, projectId, changed, conflicts);
      return { ok: true };
    },
    "sync.chunks.missing": async (params: unknown) => {
      const { sha256 } = parseNodeParams("sync.chunks.missing", params);
      return { missing: await sync.chunksMissing(nodeId, sha256) };
    },
    "sync.chunk.put": async (params: unknown) => {
      const { sha256, data } = parseNodeParams("sync.chunk.put", params);
      await sync.chunkPut(nodeId, sha256, Buffer.from(data, "base64"));
      return { ok: true };
    },
    "sync.chunk.get": async (params: unknown) => {
      const { sha256 } = parseNodeParams("sync.chunk.get", params);
      const data = await sync.chunkGet(nodeId, sha256);
      return { data: data ? data.toString("base64") : null };
    },
    "sync.lease": async (params: unknown) => {
      const { threadId, op, epoch } = parseNodeParams("sync.lease", params);
      return sync.deviceLease(nodeId, threadId, op, epoch);
    },
    "sync.turn": async (params: unknown) => {
      const { threadId, epoch, turnId, phase } = parseNodeParams("sync.turn", params);
      return sync.deviceTurn(nodeId, threadId, epoch, turnId, phase);
    },
    "sync.upload": async (params: unknown) => {
      const { events } = parseNodeParams("sync.upload", params);
      return { verdicts: await sync.upload(nodeId, events.map((e) => ({ ...e, payload: e.payload as unknown }))) };
    },
    "sync.projects": async (params: unknown) => {
      parseNodeParams("sync.projects", params ?? {});
      return { projects: await sync.deviceProjects(nodeId) };
    },
    "sync.queue": async (params: unknown) => {
      const { threadId, afterSeq } = parseNodeParams("sync.queue", params);
      return { messages: await sync.queue(nodeId, threadId, afterSeq) };
    },
  };
}

/**
 * `SyncServiceDeps.appendUploaded` over main's event store: validates each
 * event as a domain event, claims every `(origin, localSeq)` in the same
 * transaction as the append (a racing duplicate rolls the whole group
 * back), then records the seqs main gave them.
 */
export function eventStoreAppender(db: Database, store: Pick<EventStore, "append">) {
  return async (projectId: string, group: AppendGroup): Promise<number[]> => {
    const domain = group.events.map((e) => {
      const parsed = DomainEvent.safeParse(e.payload);
      if (!parsed.success || parsed.data.type !== e.type) throw new SyncError(`event ${e.localSeq} is not a valid ${e.type}`, 400);
      if (isTransient(parsed.data.type)) throw new SyncError(`event ${e.localSeq} (${e.type}) is live-only and is not uploaded`, 400);
      return parsed.data;
    });
    const stored = await store.append({ projectId, threadId: group.threadId }, domain, async (tx) => {
      const claimed = await tx
        .insert(syncEventUploads)
        .values(group.events.map((e) => ({ originNodeId: e.originNode, localSeq: e.localSeq, threadId: group.threadId, epoch: e.epoch, branchTurnId: group.branchTurnId })))
        .onConflictDoNothing()
        .returning({ localSeq: syncEventUploads.localSeq });
      if (claimed.length !== group.events.length) throw new SyncError("another upload of these events is in progress", 409, "busy");
    });
    const seqs = stored.map((s) => s.seq);
    for (const [i, e] of group.events.entries()) {
      await db
        .update(syncEventUploads)
        .set({ seq: seqs[i]! })
        .where(and(eq(syncEventUploads.originNodeId, e.originNode), eq(syncEventUploads.localSeq, e.localSeq)));
    }
    return seqs;
  };
}
