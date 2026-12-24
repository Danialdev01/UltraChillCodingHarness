import { createHmac, timingSafeEqual } from "node:crypto";
import { applyRange, unsatisfiable } from "./http-range.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { mediaTypeFor, normalizeWorkspacePath, previewKindFor } from "@ucch/protocol";
import { EmailBody, NEW_PASSWORD_MIN, SignInBody, type EmailSignIn } from "./email-sign-in.js";
import {
  SHARE_MAX_PATHS,
  SHARE_MAX_RECIPIENTS,
  normalizeEmail,
  type FileShareService,
  type LiveShare,
  type ShareAccess,
} from "./file-shares.js";
import { PathError, StaleWriteError, contentVersion, type WorkspaceFiles } from "./files.js";

type Principal = { userId: string };

export interface FileShareRouteDeps {
  principalFor(cookies: Record<string, string | undefined>): Promise<Principal | null>;
  shares: Pick<
    FileShareService,
    "create" | "list" | "update" | "revoke" | "resolve" | "recipientAccess" | "sharedWith" | "isMember"
  >;
  /** Whether an address belongs to an account that is a member of the workspace. */
  isMemberEmail(workspaceId: string, email: string): Promise<boolean>;
  /** Signs the short-lived grants a shared website's sandboxed page loads its files with. */
  grantKey: Buffer;
  /** The caller's project by its hash, with its workspace, or null. */
  findProject(hash: string, userId: string): Promise<{ id: string; workspaceId: string } | null>;
  /** The address an account signs in with, or null. */
  emailOf(userId: string): Promise<string | null>;
  files: Pick<WorkspaceFiles, "readPublic" | "readBytesPublic" | "write" | "filesUnder">;
  emailSignIn: EmailSignIn;
  /** A visitor saved a shared file: the project's open editors and tree hear of it. */
  changed(projectId: string, path: string, change: "added" | "modified", userId: string | null): Promise<void>;
}

const Access = z.enum(["view", "edit"]);
const ShareBody = z.object({
  audience: z.enum(["public", "users", "members"]),
  publicAccess: Access.default("view"),
  recipients: z
    .array(z.object({ email: z.string().trim().max(320).email(), access: Access }))
    .max(SHARE_MAX_RECIPIENTS)
    .default([]),
});
const CreateBody = ShareBody.extend({
  paths: z.array(z.string().min(1).max(1024)).min(1).max(SHARE_MAX_PATHS),
});
const SaveBody = z.object({
  path: z.string().min(1).max(1024),
  content: z.string(),
  ifVersion: z.string().max(64).optional(),
});

/** How long a website preview's grant lasts: a page open longer reloads for a new one. */
export const SITE_GRANT_TTL_MS = 2 * 60 * 60 * 1000;

/** `{expiry}.{signature}` over the share and the expiry. */
export function siteGrant(key: Buffer, shareId: string, now = Date.now()): string {
  const exp = Math.floor((now + SITE_GRANT_TTL_MS) / 1000).toString(36);
  return `${exp}.${createHmac("sha256", key).update(`${shareId}.${exp}`).digest("base64url")}`;
}

export function checkSiteGrant(key: Buffer, shareId: string, grant: string, now = Date.now()): boolean {
  const match = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{43})$/.exec(grant);
  if (!match) return false;
  const [, exp, sig] = match;
  if (parseInt(exp!, 36) * 1000 < now) return false;
  const want = createHmac("sha256", key).update(`${shareId}.${exp}`).digest();
  const got = Buffer.from(sig!, "base64url");
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Media types a shared website is served under. Anything else goes out as
 * bytes: the page is sandboxed, so even a guessed type runs nowhere that
 * matters.
 */
const SITE_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  csv: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  pdf: "application/pdf",
};

/**
 * A shared website runs in its own opaque origin: the CSP `sandbox` without
 * `allow-same-origin` keeps its script away from the app's cookies and
 * storage, and the session cookie (SameSite=Lax) is not sent on its requests.
 */
const SITE_CSP = [
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
  "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'",
  "connect-src 'self' https:",
  "frame-ancestors 'self'",
].join("; ");

const STATUS = { not_found: 404, forbidden: 403, invalid: 400 } as const;
const Uuid = z.string().uuid();

/**
 * Sharing a project's files by link.
 *
 * The owner's side lives under the project (making a link) and the workspace
 * (listing, changing and revoking them, from Workspace Settings → Sharing).
 * The visitor's side is `/api/shares/:token`: the token is the grant for a
 * public link, and for a link to named people it is the grant together with a
 * session whose address is on the link. A visitor reaches exactly the files
 * the link names, never a secret, and writes only with edit access.
 */
export function registerFileShareRoutes(app: FastifyInstance, deps: FileShareRouteDeps): void {
  const { principalFor, shares, files } = deps;
  const unauthorized = { error: "unauthorized" };
  const gone = { error: "this link is invalid or has been revoked" };

  // -- The owner's side ---------------------------------------------------------

  app.post<{ Params: { hash: string } }>("/api/projects/:hash/shares", async (request, reply) => {
    const principal = await principalFor(request.cookies);
    if (!principal) return reply.code(401).send(unauthorized);
    const project = await deps.findProject(request.params.hash, principal.userId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const parsed = CreateBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "files and who to share them with are required" });
    const { paths, ...input } = parsed.data;
    const result = await shares.create(project, principal.userId, paths, input);
    if ("error" in result) return reply.code(STATUS[result.error]).send({ error: result.message });
    return reply.code(201).send(result);
  });

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/shares", async (request, reply) => {
    const principal = await principalFor(request.cookies);
    if (!principal) return reply.code(401).send(unauthorized);
    if (!Uuid.safeParse(request.params.id).success) return reply.code(404).send({ error: "workspace not found" });
    const list = await shares.list(request.params.id, principal.userId);
    if (!list) return reply.code(404).send({ error: "workspace not found" });
    return { shares: list };
  });

  app.patch<{ Params: { id: string; shareId: string } }>(
    "/api/workspaces/:id/shares/:shareId",
    async (request, reply) => {
      const principal = await principalFor(request.cookies);
      if (!principal) return reply.code(401).send(unauthorized);
      if (!Uuid.safeParse(request.params.id).success || !Uuid.safeParse(request.params.shareId).success) {
        return reply.code(404).send({ error: "share not found" });
      }
      const parsed = ShareBody.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "who to share with is required" });
      const result = await shares.update(request.params.id, principal.userId, request.params.shareId, parsed.data);
      if ("error" in result) return reply.code(STATUS[result.error]).send({ error: result.message });
      return result;
    },
  );

  app.delete<{ Params: { id: string; shareId: string } }>(
    "/api/workspaces/:id/shares/:shareId",
    async (request, reply) => {
      const principal = await principalFor(request.cookies);
      if (!principal) return reply.code(401).send(unauthorized);
      if (!Uuid.safeParse(request.params.id).success || !Uuid.safeParse(request.params.shareId).success) {
        return reply.code(404).send({ error: "share not found" });
      }
      const revoked = await shares.revoke(request.params.id, principal.userId, request.params.shareId);
      if (!revoked) return reply.code(404).send({ error: "share not found" });
      return reply.code(204).send();
    },
  );

  // -- The visitor's side -------------------------------------------------------

  type Token = { token: string };

  /**
   * The share and what this visitor may do with it, or null having answered:
   * 404 for a dead link, 401 with `signIn: true` for a named-people link the
   * visitor has not signed in to as one of those people.
   */
  async function visit(
    request: FastifyRequest<{ Params: Token }>,
    reply: FastifyReply,
  ): Promise<{ share: LiveShare; access: ShareAccess; userId: string | null; email: string | null } | null> {
    const share = await shares.resolve(request.params.token);
    if (!share) {
      void reply.code(404).send(gone);
      return null;
    }
    const principal = await principalFor(request.cookies);
    const email = principal ? await deps.emailOf(principal.userId) : null;
    if (share.audience === "public") {
      return { share, access: share.publicAccess, userId: principal?.userId ?? null, email };
    }
    if (share.audience === "members") {
      if (principal && (await shares.isMember(share.workspaceId, principal.userId))) {
        return { share, access: share.publicAccess, userId: principal.userId, email };
      }
      void reply.code(401).send({
        error: email
          ? `${email} is not a member of the workspace these files are in; sign in with a member's account`
          : "sign in with an account in the workspace these files are shared with",
        signIn: true,
        projectName: share.projectName,
        signedInAs: email,
      });
      return null;
    }
    const access = email ? await shares.recipientAccess(share.id, email) : null;
    if (!access) {
      void reply.code(401).send({
        error: email
          ? `this link was not shared with ${email}; sign in with the address it was sent to`
          : "sign in with the email address this link was shared with",
        signIn: true,
        projectName: share.projectName,
        signedInAs: email,
      });
      return null;
    }
    return { share, access, userId: principal!.userId, email };
  }

  /**
   * The path asked for, when the link names it or a folder it names holds
   * it; null having answered 404. A path inside a folder must already be in
   * its plain form, so `folder/../secret` cannot pass as inside `folder`.
   */
  function sharedPath(share: LiveShare, path: string | undefined, reply: FastifyReply): string | null {
    const covered =
      !!path &&
      (share.paths.includes(path) ||
        (normalizeWorkspacePath(path) === path && share.paths.some((p) => path.startsWith(`${p}/`))));
    if (!covered) {
      void reply.code(404).send({ error: "that file is not part of this link" });
      return null;
    }
    return path;
  }

  /** Whether an address may sign in to a link: on a named-people link, or a member's on a members-only one. */
  async function mayOpen(share: LiveShare, email: string): Promise<boolean> {
    if (share.audience === "users") return (await shares.recipientAccess(share.id, email)) !== null;
    if (share.audience === "members") return deps.isMemberEmail(share.workspaceId, normalizeEmail(email));
    return false;
  }

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/shared", async (request, reply) => {
    const principal = await principalFor(request.cookies);
    if (!principal) return reply.code(401).send(unauthorized);
    if (!Uuid.safeParse(request.params.id).success) return reply.code(404).send({ error: "workspace not found" });
    const list = await shares.sharedWith(request.params.id, principal.userId, await deps.emailOf(principal.userId));
    if (!list) return reply.code(404).send({ error: "workspace not found" });
    return { shares: list };
  });

  app.get<{ Params: Token }>("/api/shares/:token", async (request, reply) => {
    const seen = await visit(request, reply);
    if (!seen) return reply;
    // A shared folder is shared as it is now: its files are listed afresh on
    // every visit, so one added since the link was made is in it too.
    const paths: string[] = [];
    for (const path of seen.share.paths) {
      const inside = await files.filesUnder(seen.share.projectId, path, { hideSecrets: true }).catch(() => null);
      if (inside) paths.push(...inside.paths);
      else paths.push(path);
    }
    return {
      projectName: seen.share.projectName,
      paths: [...new Set(paths)],
      access: seen.access,
      audience: seen.share.audience,
      signedInAs: seen.email,
      siteGrant: siteGrant(deps.grantKey, seen.share.id),
    };
  });

  /** Step one of signing in: is the address on the link, and does it need a password made? */
  app.post<{ Params: Token }>(
    "/api/shares/:token/identify",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const share = await shares.resolve(request.params.token);
      if (!share) return reply.code(404).send(gone);
      const parsed = EmailBody.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "an email address is required" });
      if (!(await mayOpen(share, parsed.data.email))) {
        return reply.code(403).send({ error: "this link was not shared with that address" });
      }
      return { next: await deps.emailSignIn.next(parsed.data.email), minPassword: NEW_PASSWORD_MIN };
    },
  );

  app.post<{ Params: Token }>(
    "/api/shares/:token/sign-in",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const share = await shares.resolve(request.params.token);
      if (!share) return reply.code(404).send(gone);
      const parsed = SignInBody.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "an email address and a password are required" });
      if (!(await mayOpen(share, parsed.data.email))) {
        return reply.code(403).send({ error: "this link was not shared with that address" });
      }
      const userId = await deps.emailSignIn.signIn(request, reply, normalizeEmail(parsed.data.email), parsed.data.password);
      if (!userId) return reply;
      return { ok: true };
    },
  );

  app.get<{ Params: Token; Querystring: { path?: string } }>("/api/shares/:token/file", async (request, reply) => {
    const seen = await visit(request, reply);
    if (!seen) return reply;
    const path = sharedPath(seen.share, request.query.path, reply);
    if (!path) return reply;
    try {
      const result = await files.readPublic(seen.share.projectId, path);
      switch (result.kind) {
        case "text":
          return { path, content: result.content, version: result.version };
        case "binary":
          return reply.code(415).send({ error: "this file is not text" });
        case "too_large":
          return reply.code(413).send({ error: `this file is ${result.size} bytes, too large to open` });
        default:
          return reply.code(404).send({ error: "this file is no longer in the project" });
      }
    } catch (error) {
      if (error instanceof PathError) return reply.code(404).send({ error: "this file is no longer in the project" });
      throw error;
    }
  });

  /**
   * A shared file's bytes: inline for a picture or PDF the share page
   * previews, under the same sandboxing headers as the project's own
   * preview; as a download otherwise, or whenever `download=1` asks. The
   * preview cap holds only what the page loads whole: a download or a video
   * is streamed, and may be any size.
   */
  app.get<{ Params: Token; Querystring: { path?: string; download?: string } }>(
    "/api/shares/:token/raw",
    async (request, reply) => {
      const seen = await visit(request, reply);
      if (!seen) return reply;
      const path = sharedPath(seen.share, request.query.path, reply);
      if (!path) return reply;
      const mediaType = request.query.download ? null : mediaTypeFor(path);
      try {
        const result = await files.readBytesPublic(
          seen.share.projectId,
          path,
          request.headers.range,
          !mediaType || previewKindFor(path) === "video" ? Infinity : undefined,
        );
        if (result.kind === "unsatisfiable") return unsatisfiable(reply, result.size);
        if (result.kind === "too_large") {
          return reply.code(413).send({ error: `this file is ${result.size} bytes, too large to preview here` });
        }
        if (result.kind !== "file") return reply.code(404).send({ error: "this file is no longer in the project" });
        applyRange(reply, result.range, result.size);
        return reply
          .header("content-type", mediaType ?? "application/octet-stream")
          .header("x-content-type-options", "nosniff")
          .header(
            "content-security-policy",
            "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
          )
          .header("content-disposition", mediaType ? "inline" : "attachment")
          .header("cache-control", "private, no-store")
          .send(result.stream);
      } catch (error) {
        if (error instanceof PathError) return reply.code(404).send({ error: "this file is no longer in the project" });
        throw error;
      }
    },
  );

  /**
   * A shared website, file by file: `.../site/{grant}/index.html` and the
   * CSS, scripts and pictures it names relatively. The grant stands in for
   * the visitor's session, which the sandboxed page does not send; it was
   * handed only to someone the link let in, and only for a while.
   */
  app.get<{ Params: Token & { grant: string; "*": string } }>(
    "/api/shares/:token/site/:grant/*",
    { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const share = await shares.resolve(request.params.token);
      if (!share || !checkSiteGrant(deps.grantKey, share.id, request.params.grant)) {
        return reply.code(404).type("text/plain").send("This preview has expired. Reload the page to open it again.");
      }
      let path: string;
      try {
        path = decodeURIComponent(request.params["*"] ?? "");
      } catch {
        return reply.code(404).send({ error: "that file is not part of this link" });
      }
      if (path === "" || path.endsWith("/")) path += "index.html";
      if (!sharedPath(share, path, reply)) return reply;
      try {
        const result = await files.readBytesPublic(share.projectId, path, request.headers.range);
        if (result.kind === "unsatisfiable") return unsatisfiable(reply, result.size);
        if (result.kind === "too_large") return reply.code(413).send({ error: "this file is too large to serve here" });
        if (result.kind !== "file") return reply.code(404).send({ error: "this file is no longer in the project" });
        applyRange(reply, result.range, result.size);
        const ext = path.split("/").pop()!.split(".").pop()?.toLowerCase() ?? "";
        return reply
          .header("content-type", SITE_TYPES[ext] ?? "application/octet-stream")
          .header("x-content-type-options", "nosniff")
          .header("content-security-policy", SITE_CSP)
          // The share page frames it; the baseline's DENY would refuse that.
          .header("x-frame-options", "SAMEORIGIN")
          .header("referrer-policy", "no-referrer")
          .header("cache-control", "private, no-store")
          .send(result.stream);
      } catch (error) {
        if (error instanceof PathError) return reply.code(404).send({ error: "this file is no longer in the project" });
        throw error;
      }
    },
  );

  app.put<{ Params: Token }>(
    "/api/shares/:token/file",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const seen = await visit(request, reply);
      if (!seen) return reply;
      if (seen.access !== "edit") return reply.code(403).send({ error: "this link can only view its files" });
      const parsed = SaveBody.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "a path and content are required" });
      const path = sharedPath(seen.share, parsed.data.path, reply);
      if (!path) return reply;
      // Only over a file that is there and is text: an edit link edits, it
      // does not create, and never writes through to a secret.
      const current = await files.readPublic(seen.share.projectId, path).catch(() => null);
      if (current?.kind !== "text") return reply.code(409).send({ error: "this file can no longer be edited here" });
      try {
        const change = await files.write(seen.share.projectId, path, parsed.data.content, parsed.data.ifVersion);
        await deps.changed(seen.share.projectId, path, change === "added" ? "added" : "modified", seen.userId);
        return { path, version: contentVersion(parsed.data.content) };
      } catch (error) {
        if (error instanceof StaleWriteError) {
          return reply.code(409).send({
            error: "This file was changed elsewhere since you opened it.",
            content: error.content,
            version: error.version,
          });
        }
        if (error instanceof PathError) return reply.code(400).send({ error: error.message });
        throw error;
      }
    },
  );
}
