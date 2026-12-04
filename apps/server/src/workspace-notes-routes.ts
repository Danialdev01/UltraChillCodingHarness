import type { FastifyInstance, FastifyReply } from "fastify";
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "@ucch/workspace-fs/fs";
import { randomUUID } from "node:crypto";
import { extname, join } from "node:path";
import { z } from "zod";
import {
  NOTE_CONTENT_MAX_BYTES,
  NOTE_QUERY_MAX,
  NOTE_TITLE_MAX,
  mediaTypeFor,
  noteText,
  type NoteDoc,
  type WorkspacePermission,
} from "@ucch/protocol";
import { textDelta, type AuditInput } from "./audit.js";
import { NOTE_SUMMARY_MAX, type NoteOwner, type NotesService } from "./notes.js";

type Principal = { userId: string };

export interface WorkspaceNoteRouteDeps {
  principalFor(cookies: Record<string, string | undefined>): Promise<Principal | null>;
  workspaceAllows(workspaceId: string, userId: string, permission: WorkspacePermission): Promise<boolean>;
  /** The workspace's name, for its root page; null when there is no such workspace. */
  workspaceName(workspaceId: string): Promise<string | null>;
  notes: NotesService;
  /** Where pictures pasted into workspace pages are kept: `<dir>/<workspaceId>/<asset>`. */
  assetsDir: string;
  maxImageBytes: number;
  audit(input: AuditInput): Promise<unknown>;
  /** Replaces a body through the collab service; false when it could not be reached. */
  writeContent?(noteId: string, content: NoteDoc): Promise<boolean>;
  /** A page was created, edited, moved or deleted: summaries and the agents' catalog follow. */
  changed(workspaceId: string, noteId: string | null): void;
}

const NoteId = z.string().uuid();
const AssetId = z.string().regex(/^[0-9a-f-]{36}\.[a-z0-9]{1,8}$/);
const Doc = z.object({ type: z.literal("doc"), content: z.array(z.unknown()).optional() });

const NoteCreate = z.object({
  parentId: NoteId,
  title: z.string().max(NOTE_TITLE_MAX).optional(),
  afterId: NoteId.optional(),
});

const NotePatch = z
  .object({
    title: z.string().max(NOTE_TITLE_MAX).optional(),
    icon: z.string().max(16).nullable().optional(),
    cover: z.string().max(2048).refine(isCoverUrl).nullable().optional(),
    content: Doc.optional(),
    summary: z.string().max(NOTE_SUMMARY_MAX * 2).nullable().optional(),
    ifUpdatedAt: z.string().datetime().optional(),
  })
  .refine(
    (p) =>
      p.title !== undefined ||
      p.icon !== undefined ||
      p.cover !== undefined ||
      p.content !== undefined ||
      p.summary !== undefined,
    { message: "nothing to change" },
  );

const NoteMove = z.object({
  parentId: NoteId,
  position: z.number().int().min(0),
  ifParentId: NoteId.optional(),
});

const NoteSearch = z.object({ q: z.string().trim().min(1).max(NOTE_QUERY_MAX) });

/** A cover is a picture this server keeps for workspace pages, or one on the web. */
function isCoverUrl(url: string): boolean {
  return /^\/api\/workspaces\/[0-9a-f-]{36}\/notes\/assets\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/.test(url) || url.startsWith("https://");
}

function changedFields(patch: Record<string, unknown>): string[] {
  return ["title", "icon", "cover", "content", "summary"].filter((key) => patch[key] !== undefined);
}

/**
 * A workspace's shared notes, under `/api/workspaces/:id/notes`: the same
 * page tree as a project's Knowledge tab, owned by the workspace instead.
 *
 * Reading is for anyone who can see the workspace; writing needs
 * `project.write` (members and up), as knowledge bases and Resources do. A
 * workspace the caller cannot see is a 404 throughout.
 *
 * There is no workspace event feed: a body is live through the collab
 * service, and the tree is refetched by the tabs that show it.
 */
export function registerWorkspaceNoteRoutes(app: FastifyInstance, deps: WorkspaceNoteRouteDeps): void {
  const { notes } = deps;

  async function allowed(
    request: { cookies: Record<string, string | undefined> },
    reply: FastifyReply,
    workspaceId: string,
    permission: WorkspacePermission,
  ): Promise<Principal | null> {
    if (!NoteId.safeParse(workspaceId).success) {
      void reply.code(404).send({ error: "workspace not found" });
      return null;
    }
    const principal = await deps.principalFor(request.cookies);
    if (!principal) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (!(await deps.workspaceAllows(workspaceId, principal.userId, "workspace.view"))) {
      void reply.code(404).send({ error: "workspace not found" });
      return null;
    }
    if (permission !== "workspace.view" && !(await deps.workspaceAllows(workspaceId, principal.userId, permission))) {
      void reply.code(403).send({ error: "your role in this workspace cannot change its notes" });
      return null;
    }
    return principal;
  }

  const owner = (workspaceId: string): NoteOwner => ({ workspaceId });
  const log = (workspaceId: string, userId: string, entry: Omit<AuditInput, "projectId" | "userId" | "clientId" | "targetType">) =>
    void deps.audit({
      projectId: null,
      userId,
      clientId: null,
      targetType: "workspace-note",
      ...entry,
      details: { workspaceId, ...(entry.details ?? {}) },
    });

  const ROOT = "/api/workspaces/:id/notes";
  type Ws = { Params: { id: string } };
  type WsNote = { Params: { id: string; noteId: string } };
  const missing = { error: "that page does not exist" };

  app.get<Ws>(ROOT, async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return;
    const name = await deps.workspaceName(request.params.id);
    if (name === null) return reply.code(404).send({ error: "workspace not found" });
    const root = await notes.ensureRoot(owner(request.params.id), name || "Workspace notes");
    return { notes: await notes.list(owner(request.params.id)), rootId: root.id };
  });

  app.post<Ws>(ROOT, async (request, reply) => {
    const principal = await allowed(request, reply, request.params.id, "project.write");
    if (!principal) return;
    const parsed = NoteCreate.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "a parent page is required" });
    const note = await notes.create(owner(request.params.id), parsed.data);
    if (!note) return reply.code(404).send({ error: "that parent page does not exist" });
    deps.changed(request.params.id, note.id);
    log(request.params.id, principal.userId, {
      action: "note.create",
      targetId: note.id,
      summary: `Created page “${note.title}” in workspace notes`,
      details: { parentId: note.parentId },
    });
    return reply.code(201).send({ note });
  });

  app.post<Ws & { Querystring: { name?: string } }>(
    `${ROOT}/assets`,
    { bodyLimit: deps.maxImageBytes },
    async (request, reply) => {
      if (!(await allowed(request, reply, request.params.id, "project.write"))) return;
      if (!Buffer.isBuffer(request.body)) {
        return reply.code(415).send({ error: "send the image as application/octet-stream" });
      }
      const name = request.query.name ?? "";
      const ext = extname(name).slice(1).toLowerCase();
      if (!name || !/^[a-z0-9]{1,8}$/.test(ext) || !mediaTypeFor(name)?.startsWith("image/")) {
        return reply.code(415).send({ error: "only images can be placed in a page" });
      }
      const id = `${randomUUID()}.${ext}`;
      const dir = join(deps.assetsDir, request.params.id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, id), request.body);
      const url = `/api/workspaces/${request.params.id}/notes/assets/${id}`;
      return reply.code(201).send({ asset: { id, name, url, size: request.body.length } });
    },
  );

  app.get<{ Params: { id: string; assetId: string } }>(`${ROOT}/assets/:assetId`, async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return;
    if (!AssetId.safeParse(request.params.assetId).success) return reply.code(404).send({ error: "not found" });
    const path = join(deps.assetsDir, request.params.id, request.params.assetId);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) return reply.code(404).send({ error: "not found" });
    return reply
      .header("content-type", mediaTypeFor(request.params.assetId) ?? "application/octet-stream")
      .header("content-length", info.size)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header("cache-control", "private, max-age=31536000, immutable")
      .send(createReadStream(path));
  });

  app.get<Ws & { Querystring: { q?: string } }>(`${ROOT}/search`, async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return;
    const parsed = NoteSearch.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "something to search for is required" });
    return { hits: await notes.search(owner(request.params.id), parsed.data.q, 50) };
  });

  app.get<Ws>(`${ROOT}/graph`, async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return;
    return notes.graph(owner(request.params.id));
  });

  app.get<Ws>(`${ROOT}/tags`, async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return;
    return { tags: await notes.tags(owner(request.params.id)) };
  });

  app.get<WsNote>(`${ROOT}/:noteId`, async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return;
    if (!NoteId.safeParse(request.params.noteId).success) return reply.code(404).send(missing);
    const note = await notes.get(owner(request.params.id), request.params.noteId);
    if (!note) return reply.code(404).send(missing);
    return { note };
  });

  app.get<WsNote>(`${ROOT}/:noteId/backlinks`, async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return;
    if (!NoteId.safeParse(request.params.noteId).success) return reply.code(404).send(missing);
    const links = await notes.backlinks(owner(request.params.id), request.params.noteId);
    if (!links) return reply.code(404).send(missing);
    return links;
  });

  app.patch<WsNote>(`${ROOT}/:noteId`, async (request, reply) => {
    const principal = await allowed(request, reply, request.params.id, "project.write");
    if (!principal) return;
    if (!NoteId.safeParse(request.params.noteId).success) return reply.code(404).send(missing);
    const parsed = NotePatch.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "nothing to change" });
    if (parsed.data.content && Buffer.byteLength(JSON.stringify(parsed.data.content)) > NOTE_CONTENT_MAX_BYTES) {
      return reply.code(413).send({
        error: `the page is larger than the ${Math.round(NOTE_CONTENT_MAX_BYTES / (1024 * 1024))} MB limit`,
      });
    }
    const result = await writeWorkspaceNote(deps, request.params.id, request.params.noteId, parsed.data);
    if (!result) return reply.code(404).send(missing);
    if ("conflict" in result) {
      return reply.code(409).send({ error: "the page changed elsewhere", note: result.conflict });
    }
    deps.changed(request.params.id, request.params.noteId);
    const renamed = parsed.data.title !== undefined && result.before.title !== result.note.title;
    log(request.params.id, principal.userId, {
      action: renamed ? "note.rename" : "note.update",
      targetId: result.note.id,
      summary: renamed
        ? `Renamed “${result.before.title}” to “${result.note.title}” in workspace notes`
        : `Edited “${result.note.title}” in workspace notes`,
      details: {
        fields: changedFields(parsed.data),
        ...(parsed.data.content !== undefined ? textDelta(result.before.text, noteText(result.note.content)) : {}),
      },
      coalesce: true,
    });
    const { content: _content, ...summary } = result.note;
    return { note: summary };
  });

  app.post<WsNote>(`${ROOT}/:noteId/move`, async (request, reply) => {
    const principal = await allowed(request, reply, request.params.id, "project.write");
    if (!principal) return;
    if (!NoteId.safeParse(request.params.noteId).success) return reply.code(404).send(missing);
    const parsed = NoteMove.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "a destination is required" });
    const result = await notes.move(owner(request.params.id), request.params.noteId, parsed.data);
    if (result === null) return reply.code(404).send(missing);
    if (result === "conflict") {
      return reply
        .code(409)
        .send({ error: "that page was moved elsewhere in the meantime", notes: await notes.list(owner(request.params.id)) });
    }
    if (result === "root") return reply.code(400).send({ error: "the root page cannot be moved" });
    if (result === "cycle") return reply.code(400).send({ error: "a page cannot be moved inside itself" });
    deps.changed(request.params.id, request.params.noteId);
    const moved = result.find((n) => n.id === request.params.noteId);
    log(request.params.id, principal.userId, {
      action: "note.move",
      targetId: request.params.noteId,
      summary: `Moved “${moved?.title ?? "a page"}” in workspace notes`,
      details: { parentId: parsed.data.parentId, position: parsed.data.position },
    });
    return { notes: result };
  });

  app.delete<WsNote>(`${ROOT}/:noteId`, async (request, reply) => {
    const principal = await allowed(request, reply, request.params.id, "project.write");
    if (!principal) return;
    if (!NoteId.safeParse(request.params.noteId).success) return reply.code(404).send(missing);
    const result = await notes.remove(owner(request.params.id), request.params.noteId);
    if (result === false) return reply.code(404).send(missing);
    if (result === "root") return reply.code(400).send({ error: "the root page cannot be deleted" });
    deps.changed(request.params.id, null);
    log(request.params.id, principal.userId, {
      action: "note.delete",
      targetId: request.params.noteId,
      summary: `Deleted page “${result.title}” from workspace notes`,
      details: { parentId: result.parentId },
    });
    return { ok: true, parentId: result.parentId };
  });
}

type Patch = z.infer<typeof NotePatch>;

/**
 * A workspace page's writes: the body through the collab service when it is
 * up, so open editors receive it as an edit; everything else on the row.
 * Shared by the PATCH route and the agents' `note_write`.
 */
export async function writeWorkspaceNote(
  deps: Pick<WorkspaceNoteRouteDeps, "notes" | "writeContent">,
  workspaceId: string,
  noteId: string,
  patch: Patch,
) {
  return writeOwnedNote(deps, { workspaceId }, noteId, patch);
}

/** The same, for any note's owner: the agents' `note_write` uses it for project pages too. */
export async function writeOwnedNote(
  deps: Pick<WorkspaceNoteRouteDeps, "notes" | "writeContent">,
  owner: NoteOwner,
  noteId: string,
  patch: Patch,
) {
  const { notes, writeContent } = deps;
  if (patch.content === undefined || !writeContent) return notes.update(owner, noteId, patch);
  const current = await notes.get(owner, noteId);
  if (!current) return null;
  if (patch.ifUpdatedAt && current.updatedAt !== new Date(patch.ifUpdatedAt).toISOString()) {
    return { conflict: current };
  }
  if (!(await writeContent(noteId, patch.content))) return notes.update(owner, noteId, patch);
  const before = { title: current.title, text: noteText(current.content) };
  const { content: _content, ifUpdatedAt: _ifUpdatedAt, ...rest } = patch;
  const others = Object.values(rest).some((value) => value !== undefined);
  const written = others ? await notes.update(owner, noteId, rest) : null;
  if (written && "conflict" in written) return written;
  const note = written?.note ?? (await notes.get(owner, noteId));
  return note ? { note, before } : null;
}
