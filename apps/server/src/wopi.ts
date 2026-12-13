import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { contentVersion, StaleWriteError } from "./files.js";
import type { TreeTarget } from "./trees.js";

/**
 * A WOPI host for Collabora Online: Office and PDF files in the file view
 * open in Collabora's editor, embedded, and it reads and saves them here.
 *
 * The browser asks `GET /api/projects/:hash/collabora?path=` for the editor's
 * URL and an access token, and posts the token to that URL in an iframe.
 * Collabora then calls back, server to server, on `/api/wopi/files/:id`:
 * CheckFileInfo, GetFile and PutFile. It carries no cookie, only the token,
 * which is signed here and names the person, the project, the session's
 * tree and the one file -- and every call checks again that the person is
 * still a member, so a token outlives no one's access.
 *
 * The file id is the project, session and path, not a random one, so two
 * people opening the same file share one document in Collabora and edit it
 * together.
 */

/** Extensions Collabora opens, by the kind of editor, for the client's choice. */
export const COLLABORA_EXTENSIONS = [
  "doc", "docx", "odt", "rtf",
  "xls", "xlsx", "ods",
  "ppt", "pptx", "odp",
  "pdf",
] as const;

const TOKEN_TTL_MS = 10 * 60 * 60 * 1000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

export interface WopiFile {
  /** The project's hash. */
  h: string;
  /** The session's thread hash, or null for the project's checkout. */
  s: string | null;
  /** The path in the tree. */
  f: string;
}

interface TokenClaims extends WopiFile {
  /** The person. */
  u: string;
  /** Expiry, ms since the epoch. */
  x: number;
}

const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");

export function fileId(file: WopiFile): string {
  return b64(JSON.stringify([file.h, file.s, file.f]));
}

export function parseFileId(id: string): WopiFile | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [h, s, f] = value as unknown[];
    if (typeof h !== "string" || (s !== null && typeof s !== "string") || typeof f !== "string" || !f) return null;
    return { h, s, f };
  } catch {
    return null;
  }
}

/** Signs and checks access tokens. Without a configured key one is made per process: tokens then end with it. */
export class WopiTokens {
  readonly #key: Buffer;

  constructor(secretKeyHex: string | undefined) {
    this.#key = secretKeyHex
      ? createHmac("sha256", Buffer.from(secretKeyHex, "hex")).update("ucch-wopi-token").digest()
      : randomBytes(32);
  }

  sign(claims: Omit<TokenClaims, "x">, now = Date.now()): { token: string; expires: number } {
    const expires = now + TOKEN_TTL_MS;
    const body = b64(JSON.stringify({ ...claims, x: expires }));
    return { token: `${body}.${this.#mac(body)}`, expires };
  }

  verify(token: string, now = Date.now()): TokenClaims | null {
    const [body, mac] = token.split(".");
    if (!body || !mac) return null;
    const expected = Buffer.from(this.#mac(body));
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenClaims;
      return typeof claims.x === "number" && claims.x > now ? claims : null;
    } catch {
      return null;
    }
  }

  #mac(body: string): string {
    return createHmac("sha256", this.#key).update(body).digest("base64url");
  }
}

/**
 * The editor's URL for each extension, from Collabora's discovery XML: the
 * `edit` action where there is one, `view` otherwise. The `<ui=...&>`
 * placeholders some servers put in `urlsrc` are dropped.
 */
export function parseDiscovery(xml: string): Map<string, string> {
  const out = new Map<string, { action: string; url: string }>();
  for (const match of xml.matchAll(/<action\b([^>]*)\/?>/g)) {
    const attrs = new Map<string, string>();
    for (const attr of match[1]!.matchAll(/([\w-]+)="([^"]*)"/g)) attrs.set(attr[1]!, decodeXml(attr[2]!));
    const ext = attrs.get("ext")?.toLowerCase();
    const action = attrs.get("name");
    const url = attrs.get("urlsrc");
    if (!ext || !url || (action !== "edit" && action !== "view")) continue;
    if (out.get(ext)?.action === "edit") continue;
    out.set(ext, { action, url: url.replace(/<[^>]*>/g, "") });
  }
  return new Map([...out].map(([ext, { url }]) => [ext, url]));
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** `urlsrc` with `WOPISrc` appended, whether or not it already has a query string. */
export function editorUrl(urlsrc: string, wopiSrc: string, lang?: string): string {
  const sep = urlsrc.includes("?") ? (/[?&]$/.test(urlsrc) ? "" : "&") : "?";
  return `${urlsrc}${sep}WOPISrc=${encodeURIComponent(wopiSrc)}${lang ? `&lang=${encodeURIComponent(lang)}` : ""}`;
}

export interface WopiProject {
  id: string;
  /** Whether this person may change the project's files. */
  canWrite: boolean;
}

export interface WopiDeps<P extends WopiProject = WopiProject> {
  tokens: WopiTokens;
  /** The Collabora server in use, or null for none. */
  collaboraUrl(): string | null;
  /** The largest document Collabora may save. */
  bodyLimit: number;
  /** The origin Collabora calls back on. */
  hostOrigin: string;
  /** The web app's origin, for Collabora's postMessage. */
  webOrigin: string;
  /** The person behind a browser request. */
  principalFor(request: FastifyRequest): Promise<{ userId: string } | null>;
  /** The project a person reaches by hash, or null. */
  project(hash: string, userId: string): Promise<P | null>;
  /** The tree a session hash names in that project (null for the checkout), or null when none. */
  tree(project: P, session: string | null): Promise<TreeTarget | null>;
  displayName(userId: string): Promise<string>;
  resolve(tree: TreeTarget, path: string): string;
  readBytes(tree: TreeTarget, path: string): Promise<Buffer | null>;
  writeBytes(tree: TreeTarget, path: string, bytes: Buffer): Promise<"added" | "modified">;
  /** A storage refusal for the project, or null. */
  overQuota(projectId: string): Promise<string | null>;
  saved(tree: TreeTarget, projectId: string, path: string, change: "added" | "modified", userId: string): Promise<void>;
  fetch?: typeof fetch;
  log: { warn(obj: unknown, msg: string): void };
}

export function registerWopiRoutes<P extends WopiProject>(app: FastifyInstance, deps: WopiDeps<P>): void {
  const doFetch = deps.fetch ?? fetch;
  let discovery: { server: string; at: number; urls: Map<string, string> } | null = null;

  async function urlsFor(server: string): Promise<Map<string, string>> {
    if (discovery && discovery.server === server && Date.now() - discovery.at < DISCOVERY_TTL_MS) return discovery.urls;
    const response = await doFetch(`${server}/hosting/discovery`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Collabora's discovery answered ${response.status}`);
    const urls = parseDiscovery(await response.text());
    if (urls.size === 0) throw new Error("Collabora's discovery lists no editors");
    discovery = { server, at: Date.now(), urls };
    return urls;
  }

  /** The editor for one file: the browser posts `accessToken` to `url` in an iframe. */
  app.get<{ Params: { hash: string }; Querystring: { path?: string; session?: string; lang?: string } }>(
    "/api/projects/:hash/collabora",
    async (request, reply) => {
      const principal = await deps.principalFor(request);
      if (!principal) return reply.code(401).send({ error: "unauthorized" });
      const server = deps.collaboraUrl();
      if (!server) return reply.code(404).send({ error: "No Collabora server is set." });
      const project = await deps.project(request.params.hash, principal.userId);
      if (!project) return reply.code(404).send({ error: "project not found" });
      const session = request.query.session || null;
      const tree = await deps.tree(project, session);
      if (!tree) return reply.code(404).send({ error: "session not found" });
      const path = request.query.path ?? "";
      if (!path) return reply.code(400).send({ error: "a path is required" });
      try {
        deps.resolve(tree, path);
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "invalid path" });
      }

      const ext = path.split(".").pop()?.toLowerCase() ?? "";
      let urls: Map<string, string>;
      try {
        urls = await urlsFor(server);
      } catch (error) {
        deps.log.warn({ err: error }, "could not read Collabora's discovery");
        return reply.code(502).send({ error: `Could not reach the Collabora server at ${server}.` });
      }
      const urlsrc = urls.get(ext);
      if (!urlsrc) return reply.code(415).send({ error: `Collabora cannot open .${ext} files.` });

      const file: WopiFile = { h: request.params.hash, s: session, f: path };
      const wopiSrc = `${deps.hostOrigin}/api/wopi/files/${fileId(file)}`;
      const { token, expires } = deps.tokens.sign({ ...file, u: principal.userId });
      return { url: editorUrl(urlsrc, wopiSrc, request.query.lang), accessToken: token, accessTokenTtl: expires };
    },
  );

  /** A WOPI call's file, checked against its token and the person's access now. */
  async function authorize(
    request: FastifyRequest<{ Params: { id: string }; Querystring: { access_token?: string } }>,
    reply: FastifyReply,
  ) {
    const header = request.headers.authorization;
    const token = request.query.access_token ?? (header?.startsWith("Bearer ") ? header.slice(7) : undefined);
    const claims = token ? deps.tokens.verify(token) : null;
    const file = parseFileId(request.params.id);
    if (!claims || !file || claims.h !== file.h || claims.s !== file.s || claims.f !== file.f) {
      await reply.code(401).send();
      return null;
    }
    const project = await deps.project(file.h, claims.u);
    const tree = project ? await deps.tree(project, file.s) : null;
    if (!project || !tree) {
      await reply.code(404).send();
      return null;
    }
    return { claims, file, project, tree };
  }

  app.register(async (scope) => {
    // Collabora sends the document with whatever type it likes.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: deps.bodyLimit }, (_request, body, done) =>
      done(null, body),
    );

    // CheckFileInfo.
    scope.get<{ Params: { id: string }; Querystring: { access_token?: string } }>(
      "/api/wopi/files/:id",
      async (request, reply) => {
        const access = await authorize(request, reply);
        if (!access) return reply;
        const { claims, file, project, tree } = access;
        let info;
        try {
          info = await stat(deps.resolve(tree, file.f));
        } catch {
          return reply.code(404).send();
        }
        if (!info.isFile()) return reply.code(404).send();
        const bytes = await deps.readBytes(tree, file.f);
        return {
          BaseFileName: file.f.split("/").pop(),
          Size: info.size,
          OwnerId: project.id,
          UserId: claims.u,
          UserFriendlyName: await deps.displayName(claims.u),
          Version: bytes ? contentVersion(bytes) : String(info.mtimeMs),
          LastModifiedTime: info.mtime.toISOString(),
          UserCanWrite: project.canWrite,
          ReadOnly: !project.canWrite,
          SupportsUpdate: project.canWrite,
          SupportsLocks: false,
          UserCanNotWriteRelative: true,
          UserCanRename: false,
          DisablePrint: false,
          HidePrintOption: false,
          HideSaveOption: false,
          HideExportOption: false,
          PostMessageOrigin: deps.webOrigin,
          EnableOwnerTermination: false,
        };
      },
    );

    // GetFile.
    scope.get<{ Params: { id: string }; Querystring: { access_token?: string } }>(
      "/api/wopi/files/:id/contents",
      async (request, reply) => {
        const access = await authorize(request, reply);
        if (!access) return reply;
        const bytes = await deps.readBytes(access.tree, access.file.f);
        if (!bytes) return reply.code(404).send();
        return reply.header("content-type", "application/octet-stream").header("x-wopi-itemversion", contentVersion(bytes)).send(bytes);
      },
    );

    // PutFile.
    scope.post<{ Params: { id: string }; Querystring: { access_token?: string } }>(
      "/api/wopi/files/:id/contents",
      async (request, reply) => {
        const access = await authorize(request, reply);
        if (!access) return reply;
        const { claims, file, project, tree } = access;
        if (!project.canWrite) return reply.code(401).send();
        if (!Buffer.isBuffer(request.body)) return reply.code(400).send();
        const refusal = await deps.overQuota(project.id);
        if (refusal) return reply.code(507).send({ error: refusal });

        let absolute: string;
        try {
          absolute = deps.resolve(tree, file.f);
        } catch {
          return reply.code(404).send();
        }
        // Collabora names the version it opened; a file changed on disk since
        // (the agent, a terminal) is a conflict it shows, not one it overwrites.
        const opened = header(request, "x-cool-wopi-timestamp") ?? header(request, "x-lool-wopi-timestamp");
        if (opened) {
          const now = await stat(absolute).catch(() => null);
          if (now && now.mtime.toISOString() !== opened) {
            return reply.code(409).send({ COOLStatusCode: 1010, LOOLStatusCode: 1010 });
          }
        }
        try {
          const change = await deps.writeBytes(tree, file.f, request.body);
          await deps.saved(tree, project.id, file.f, change, claims.u);
        } catch (error) {
          if (error instanceof StaleWriteError) return reply.code(409).send({ COOLStatusCode: 1010 });
          deps.log.warn({ err: error }, "could not save a Collabora document");
          return reply.code(500).send();
        }
        const after = await stat(absolute);
        return reply
          .header("x-wopi-itemversion", contentVersion(request.body))
          .send({ LastModifiedTime: after.mtime.toISOString() });
      },
    );

    // Locks and the rest: not supported, as CheckFileInfo says.
    scope.post<{ Params: { id: string }; Querystring: { access_token?: string } }>(
      "/api/wopi/files/:id",
      async (request, reply) => {
        const access = await authorize(request, reply);
        if (!access) return reply;
        return reply.code(501).send();
      },
    );
  });
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}
