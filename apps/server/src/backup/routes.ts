import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { encryptSecret } from "../crypto.js";
import { DuplicateImportError, importWorkspace, inspectBackup, type ImportSink } from "./import.js";
import type { DrizzleBackupRecords } from "./records.js";
import { BackupSettings, BackupTargetError, targetRefusal, type BackupRow, type BackupService } from "./service.js";
import { WrongPassphraseError } from "./ucchws.js";

/**
 * Workspace settings → Backups, and importing a workspace (plan10 H3–H5).
 *
 *   GET    /api/workspaces/:id/backups                 settings, past backups, the targets to choose from
 *   PUT    /api/workspaces/:id/backups/settings        schedule, target, retention
 *   POST   /api/workspaces/:id/backups/passphrase      a new scheduled-backup passphrase, shown once
 *   DELETE /api/workspaces/:id/backups/passphrase      scheduled backups leave secrets out again
 *   POST   /api/workspaces/:id/backups                 back up now
 *   GET    /api/workspaces/:id/backups/:backupId/download
 *   DELETE /api/workspaces/:id/backups/:backupId
 *   POST   /api/workspaces/import[/inspect]            the file is the body (application/x-ucchws), streamed to disk
 *
 * The passphrase of an import travels in the `x-backup-passphrase` header,
 * never in the URL.
 */

export const UCCHWS_CONTENT_TYPE = "application/x-ucchws";

export interface BackupRouteDeps {
  service: BackupService;
  records: DrizzleBackupRecords;
  sink: ImportSink;
  principal(request: FastifyRequest): Promise<Principal | null>;
  /** Whether the person may manage this workspace (owner or admin). */
  canManage(workspaceId: string, userId: string): Promise<boolean>;
  canCreateWorkspaces(userId: string): Promise<boolean>;
  /** The servers and buckets a backup can go to. */
  targets(workspaceId: string): Promise<{ value: string; label: string; online: boolean }[]>;
  /** Refuses a node no new workspace may go on (D1), or null. */
  placementRefusal(primaryNodeId: string, secondaryNodeId: string | null): Promise<string | null>;
  secretKey: string | null;
  workspaceRoot: string;
  /** Where an upload waits while it is checked and imported. */
  tmpDir: string;
  maxImportBytes: number;
  onWorkspaceCreated?(workspaceId: string): void;
  audit(entry: { userId: string; action: string; targetType: string; targetId: string; summary: string; details?: Record<string, unknown> }): Promise<void>;
}

function view(row: BackupRow) {
  return {
    id: row.id,
    target: row.target,
    size: row.size,
    sha256: row.sha256,
    encrypted: row.encrypted,
    trigger: row.trigger,
    createdAt: row.createdAt.toISOString(),
    sourceNodeId: row.sourceNodeId,
  };
}

export function registerBackupRoutes(app: FastifyInstance, deps: BackupRouteDeps): void {
  // The backup file is the body, streamed: never buffered whole.
  app.addContentTypeParser(UCCHWS_CONTENT_TYPE, { bodyLimit: deps.maxImportBytes }, (_request, payload, done) => done(null, payload));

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

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/backups", async (request, reply) => {
    if (!(await manager(request, reply))) return;
    const ws = await deps.records.workspace(request.params.id);
    if (!ws) return reply.code(404).send({ error: "workspace not found" });
    const targets = await deps.targets(request.params.id);
    return {
      settings: ws.settings,
      hasPassphrase: ws.passphrase !== null,
      primaryNodeId: ws.primaryNodeId,
      targets: targets.map((t) => ({ ...t, refused: targetRefusal(t.value, ws.primaryNodeId) })),
      backups: (await deps.records.list(request.params.id)).map(view),
    };
  });

  app.put<{ Params: { id: string } }>("/api/workspaces/:id/backups/settings", async (request, reply) => {
    const principal = await manager(request, reply);
    if (!principal) return;
    const parsed = BackupSettings.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid settings" });
    const ws = await deps.records.workspace(request.params.id);
    if (!ws) return reply.code(404).send({ error: "workspace not found" });
    const refusal = targetRefusal(parsed.data.target, ws.primaryNodeId);
    if (refusal) return reply.code(409).send({ error: refusal });
    if (!(await deps.targets(request.params.id)).some((t) => t.value === parsed.data.target)) return reply.code(400).send({ error: "no such backup target" });
    await deps.records.setSettings(request.params.id, parsed.data);
    await deps.audit({ userId: principal.userId, action: "workspace.backup_settings", targetType: "workspace", targetId: request.params.id, summary: `Set backups of “${ws.name}” to ${parsed.data.frequency}`, details: parsed.data });
    return { settings: parsed.data };
  });

  app.post<{ Params: { id: string } }>("/api/workspaces/:id/backups/passphrase", async (request, reply) => {
    const principal = await manager(request, reply);
    if (!principal) return;
    if (!deps.secretKey) return reply.code(409).send({ error: "Saving a backup passphrase needs SECRET_KEY on this server." });
    // Six groups of five: easy to copy into a password manager, 150 bits.
    const passphrase = Array.from({ length: 6 }, () => randomBytes(4).toString("base64url").replace(/[-_]/g, "x").slice(0, 5)).join("-");
    await deps.records.setPassphrase(request.params.id, encryptSecret(passphrase, deps.secretKey));
    await deps.audit({ userId: principal.userId, action: "workspace.backup_passphrase", targetType: "workspace", targetId: request.params.id, summary: "Made a new backup passphrase" });
    reply.header("cache-control", "no-store");
    return { passphrase };
  });

  app.delete<{ Params: { id: string } }>("/api/workspaces/:id/backups/passphrase", async (request, reply) => {
    const principal = await manager(request, reply);
    if (!principal) return;
    await deps.records.setPassphrase(request.params.id, null);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/workspaces/:id/backups", async (request, reply) => {
    const principal = await manager(request, reply);
    if (!principal) return;
    const parsed = z
      .object({ passphrase: z.string().max(512).optional(), useSavedPassphrase: z.boolean().optional(), target: z.string().optional() })
      .safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid backup" });
    const passphrase = parsed.data.passphrase ? parsed.data.passphrase : parsed.data.useSavedPassphrase ? undefined : null;
    try {
      const row = await deps.service.run(request.params.id, { trigger: "manual", userId: principal.userId, passphrase, ...(parsed.data.target ? { target: parsed.data.target } : {}) });
      await deps.audit({ userId: principal.userId, action: "workspace.backup", targetType: "workspace", targetId: request.params.id, summary: `Backed up the workspace to ${row.target}`, details: { backupId: row.id, size: row.size, encrypted: row.encrypted } });
      return { backup: view(row) };
    } catch (error) {
      if (error instanceof BackupTargetError) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });

  const owned = async (request: FastifyRequest<{ Params: { id: string; backupId: string } }>): Promise<BackupRow | null> => {
    if (!z.string().uuid().safeParse(request.params.backupId).success) return null;
    const row = await deps.records.get(request.params.backupId);
    return row && row.workspaceId === request.params.id ? row : null;
  };

  app.get<{ Params: { id: string; backupId: string } }>("/api/workspaces/:id/backups/:backupId/download", async (request, reply) => {
    if (!(await manager(request, reply))) return;
    const row = await owned(request);
    if (!row) return reply.code(404).send({ error: "no such backup" });
    let stream: Readable;
    try {
      stream = await deps.service.open(row);
    } catch (error) {
      if (error instanceof BackupTargetError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    const name = `${row.workspaceName.replace(/[^\w.-]+/g, "-")}-${row.createdAt.toISOString().slice(0, 10)}.ucchws`;
    return reply
      .header("content-type", "application/zip")
      .header("content-length", String(row.size))
      .header("content-disposition", `attachment; filename="${name}"`)
      .header("cache-control", "no-store")
      .send(stream);
  });

  app.delete<{ Params: { id: string; backupId: string } }>("/api/workspaces/:id/backups/:backupId", async (request, reply) => {
    const principal = await manager(request, reply);
    if (!principal) return;
    const row = await owned(request);
    if (!row) return reply.code(404).send({ error: "no such backup" });
    try {
      await deps.service.remove(row);
    } catch (error) {
      if (error instanceof BackupTargetError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    return { ok: true };
  });

  // -- Import ------------------------------------------------------------------------

  const Query = z.object({
    targetNodeId: z.string().min(1).max(64).default(LOCAL_NODE_ID),
    secondaryNodeId: z.string().min(1).max(64).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    onDuplicate: z.enum(["replace", "keep_both"]).optional(),
  });

  /** Streams the body to a temp file and hands it to `work`; the file is removed after. */
  const withUpload = async <T>(request: FastifyRequest, reply: FastifyReply, work: (file: string) => Promise<T>): Promise<T | undefined> => {
    if (request.headers["content-type"] !== UCCHWS_CONTENT_TYPE || !request.body) {
      void reply.code(415).send({ error: `send the backup file as ${UCCHWS_CONTENT_TYPE}` });
      return undefined;
    }
    await mkdir(deps.tmpDir, { recursive: true, mode: 0o700 });
    const file = join(deps.tmpDir, `${randomUUID()}.ucchws`);
    try {
      await pipeline(request.body as Readable, createWriteStream(file, { mode: 0o600 }));
      return await work(file);
    } finally {
      await rm(file, { force: true });
    }
  };

  app.post("/api/workspaces/import/inspect", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    try {
      const result = await withUpload(request, reply, inspectBackup);
      if (!result) return;
      return { manifest: { ...result.manifest, files: result.manifest.files.length }, hasSecrets: result.hasSecrets };
    } catch (error) {
      return reply.code(422).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Querystring: Record<string, string> }>("/api/workspaces/import", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    if (!(await deps.canCreateWorkspaces(principal.userId))) return reply.code(403).send({ error: "your account cannot create workspaces" });
    const query = Query.safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: query.error.issues[0]?.message ?? "invalid import" });
    const { targetNodeId, secondaryNodeId, name, onDuplicate } = query.data;
    const refused = await deps.placementRefusal(targetNodeId, secondaryNodeId ?? null);
    if (refused) return reply.code(409).send({ error: refused });
    const header = request.headers["x-backup-passphrase"];
    const passphrase = typeof header === "string" && header ? decodeURIComponent(header) : null;
    try {
      const report = await withUpload(request, reply, (file) =>
        importWorkspace({
          file,
          sink: deps.sink,
          userId: principal.userId,
          workspaceRoot: deps.workspaceRoot,
          targetNodeId,
          secondaryNodeId: secondaryNodeId ?? null,
          passphrase,
          nameOverride: name ?? null,
          ...(onDuplicate ? { onDuplicate } : {}),
          ...(deps.onWorkspaceCreated ? { onWorkspaceCreated: deps.onWorkspaceCreated } : {}),
        }),
      );
      if (!report) return;
      return { report };
    } catch (error) {
      if (error instanceof DuplicateImportError) return reply.code(409).send({ code: error.code, error: error.message, existing: error.existing });
      if (error instanceof WrongPassphraseError) return reply.code(422).send({ code: "WRONG_PASSPHRASE", error: error.message });
      if (error instanceof Error && /manifest|checksum|not a zip|damaged|backup/.test(error.message)) return reply.code(422).send({ error: error.message });
      throw error;
    }
  });
}
