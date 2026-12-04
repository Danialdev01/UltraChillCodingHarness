import { randomBytes, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import { exportWorkspace } from "./export.js";
import { DuplicateImportError, importWorkspace, type ImportSink } from "./import.js";
import type { BackupSource } from "./source.js";
import { WrongPassphraseError } from "./ucchws.js";
import { UCCHWS_CONTENT_TYPE } from "./routes.js";

/**
 * The shell's way in, for `ucch-workspace-export` and `ucch-workspace-import`
 * (plan10 H5): the same exporter and importer as the browser, reached over
 * loopback with a token only root in the container can read
 * (`BACKUP_DIR/.cli-token`, written at start and new every start).
 *
 *   POST /api/cli/workspaces/export   {workspace: id|hash|slug, passphrase?}  → the .ucchws
 *   POST /api/cli/workspaces/import?node=&as=&name=&onDuplicate=           ← the .ucchws
 */

export const CLI_TOKEN_FILE = ".cli-token";

export interface CliDeps {
  tokenDir: string;
  source: BackupSource;
  sink: ImportSink;
  workspaceRoot: string;
  ucchVersion: string;
  tmpDir: string;
  /** A workspace by id, hash or slug; an ambiguous slug is an error naming the choices. */
  findWorkspace(ref: string): Promise<{ id: string; primaryNodeId: string } | { ambiguous: string[] } | null>;
  nodeName(nodeId: string): Promise<string>;
  /** Who an import acts as: the account with this email, or the first server admin. */
  actor(email: string | null): Promise<string | null>;
  placementRefusal(primaryNodeId: string, secondaryNodeId: string | null): Promise<string | null>;
  onWorkspaceCreated?(workspaceId: string): void;
}

/** Writes a new token; the routes accept only it, from loopback. */
export async function registerCliRoutes(app: FastifyInstance, deps: CliDeps): Promise<void> {
  const token = randomBytes(32).toString("hex");
  await mkdir(deps.tokenDir, { recursive: true, mode: 0o700 });
  await writeFile(join(deps.tokenDir, CLI_TOKEN_FILE), `${token}\n`, { mode: 0o600 });
  const expected = Buffer.from(token);

  const allowed = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const remote = request.socket.remoteAddress ?? "";
    const given = Buffer.from(String(request.headers["x-ucch-cli-token"] ?? ""));
    const local = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (!local || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      void reply.code(403).send({ error: "the CLI endpoints answer only ucch-workspace-* inside the container" });
      return false;
    }
    return true;
  };

  app.post("/api/cli/workspaces/export", async (request, reply) => {
    if (!allowed(request, reply)) return;
    const body = z.object({ workspace: z.string().min(1).max(128), passphrase: z.string().max(512).optional() }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "name the workspace" });
    const found = await deps.findWorkspace(body.data.workspace);
    if (!found) return reply.code(404).send({ error: `no workspace “${body.data.workspace}”` });
    if ("ambiguous" in found) return reply.code(409).send({ error: `“${body.data.workspace}” names more than one workspace; use one of these ids: ${found.ambiguous.join(", ")}` });
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { "content-type": "application/zip", "cache-control": "no-store" });
    try {
      await exportWorkspace({
        source: deps.source,
        workspaceRoot: deps.workspaceRoot,
        workspaceId: found.id,
        out: raw,
        passphrase: body.data.passphrase || null,
        ucchVersion: deps.ucchVersion,
        sourceNode: { id: found.primaryNodeId, name: await deps.nodeName(found.primaryNodeId) },
      });
      raw.end();
    } catch (error) {
      // The status is gone; a cut-off body fails the zip check on the other side.
      app.log.error({ err: error }, "CLI export failed");
      raw.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });

  app.post<{ Querystring: Record<string, string> }>("/api/cli/workspaces/import", async (request, reply) => {
    if (!allowed(request, reply)) return;
    const query = z
      .object({
        node: z.string().min(1).max(64).default(LOCAL_NODE_ID),
        secondary: z.string().min(1).max(64).optional(),
        as: z.string().email().optional(),
        name: z.string().trim().min(1).max(100).optional(),
        onDuplicate: z.enum(["replace", "keep_both"]).optional(),
      })
      .safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: query.error.issues[0]?.message ?? "invalid import" });
    const userId = await deps.actor(query.data.as ?? null);
    if (!userId) return reply.code(404).send({ error: query.data.as ? `no account ${query.data.as}` : "no server admin to import as; pass --as <email>" });
    const refused = await deps.placementRefusal(query.data.node, query.data.secondary ?? null);
    if (refused) return reply.code(409).send({ error: refused });
    if (request.headers["content-type"] !== UCCHWS_CONTENT_TYPE || !request.body) return reply.code(415).send({ error: `send the file as ${UCCHWS_CONTENT_TYPE}` });
    const header = request.headers["x-backup-passphrase"];
    await mkdir(deps.tmpDir, { recursive: true, mode: 0o700 });
    const file = join(deps.tmpDir, `cli-${randomBytes(8).toString("hex")}.ucchws`);
    try {
      await pipeline(request.body as Readable, createWriteStream(file, { mode: 0o600 }));
      const report = await importWorkspace({
        file,
        sink: deps.sink,
        userId,
        workspaceRoot: deps.workspaceRoot,
        targetNodeId: query.data.node,
        secondaryNodeId: query.data.secondary ?? null,
        passphrase: typeof header === "string" && header ? decodeURIComponent(header) : null,
        nameOverride: query.data.name ?? null,
        ...(query.data.onDuplicate ? { onDuplicate: query.data.onDuplicate } : {}),
        ...(deps.onWorkspaceCreated ? { onWorkspaceCreated: deps.onWorkspaceCreated } : {}),
      });
      return { report };
    } catch (error) {
      if (error instanceof DuplicateImportError) return reply.code(409).send({ code: error.code, error: `${error.message} Pass --replace or --keep-both.` });
      if (error instanceof WrongPassphraseError) return reply.code(422).send({ code: "WRONG_PASSPHRASE", error: error.message });
      if (error instanceof Error && /manifest|checksum|not a zip|damaged|backup/.test(error.message)) return reply.code(422).send({ error: error.message });
      throw error;
    } finally {
      await rm(file, { force: true });
    }
  });
}
