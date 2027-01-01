import { randomUUID } from "node:crypto";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { SESSION_BRANCH_PREFIX } from "@ucch/protocol";
import type { Principal } from "./auth.js";
import { accountCovers, gitAuthFor, type GitAuthSource } from "./git-auth.js";
import { runGit, safeRepoUrl } from "./git-exec.js";
import { redactToken } from "./github.js";

/**
 * The cloud's half of "Import to cloud" from UCCH Native: receives a local
 * project's history as a git bundle, pushes it to a repository of one of the
 * person's git accounts, and clones it as a project. The push never forces,
 * so a repository that already has other history refuses it.
 *
 * Kept in memory: a restart loses an import under way, and the desktop then
 * uploads again. The files are temporary and always removed.
 */

/** Every branch and tag but the ones UCCH keeps sessions on, which are never pushed. */
export const IMPORTED_REFS = ["refs/heads/*:refs/heads/*", `^refs/heads/${SESSION_BRANCH_PREFIX}*`, "refs/tags/*:refs/tags/*"];
export const IMPORT_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_PER_USER = 3;
const IDLE_MS = 60 * 60_000;
const GIT_MS = 20 * 60_000;

type Stage = "uploading" | "pushing" | "pushed" | "cloning" | "done";

interface Import {
  id: string;
  userId: string;
  workspaceId: string;
  accountId: string;
  url: string;
  branch: string;
  dir: string;
  size: number;
  received: number;
  /** One chunk at a time, in order. */
  writing: boolean;
  stage: Stage;
  error: string | null;
  project: { id: string; hash: string } | null;
  touched: number;
}

export interface ProjectImportDeps {
  principal(request: FastifyRequest): Promise<Principal | null>;
  /** Where bundles wait; emptied at start. */
  root: string;
  maxBytes: number;
  sources(userId: string): Promise<GitAuthSource[]>;
  canCreate(workspaceId: string, userId: string): Promise<boolean>;
  /** Why the workspace takes no more data, or null. */
  quotaRefusal(workspaceId: string): Promise<string | null>;
  /** Creates the project; its clone starts on its own. */
  create(principal: Principal, input: { workspaceId: string; name: string; repoUrl?: string; branch?: string; gitAccountId?: string; sessionBranches?: boolean; syncTarget?: boolean }): Promise<{ id: string; hash: string } | { error: string }>;
  /** Resolves once the project's clone has ended: whether its files are there. */
  cloned(projectId: string): Promise<boolean>;
  now?: () => number;
}

const Start = z.object({
  workspaceId: z.string().uuid(),
  accountId: z.string().min(1).max(100),
  url: z.string().url().max(2000),
  branch: z.string().min(1).max(250).regex(/^(?!-)[^\s~^:?*[\\\x00-\x1f\x7f]+$/),
  size: z.number().int().positive(),
});

export async function registerProjectImports(app: FastifyInstance, deps: ProjectImportDeps): Promise<void> {
  const imports = new Map<string, Import>();
  const now = deps.now ?? Date.now;
  await rm(deps.root, { recursive: true, force: true });

  const drop = async (item: Import) => {
    imports.delete(item.id);
    await rm(item.dir, { recursive: true, force: true });
  };
  const sweep = () => {
    for (const item of imports.values()) {
      if (item.stage !== "pushing" && item.stage !== "cloning" && now() - item.touched > IDLE_MS) void drop(item).catch((error: unknown) => app.log.error({ err: error }, "project import: could not remove its files"));
    }
  };
  const timer = setInterval(sweep, 5 * 60_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await rm(deps.root, { recursive: true, force: true });
  });

  /** The signed-in person themselves: not an API key, nor a device still waiting for approval. */
  const person = async (request: FastifyRequest, reply: FastifyReply): Promise<Principal | null> => {
    const principal = await deps.principal(request);
    if (principal && !principal.pending && !principal.apiKey && principal.scopes.includes("write")) return principal;
    void reply.code(principal ? 403 : 401).send({ error: principal ? "forbidden" : "unauthorized" });
    return null;
  };
  const own = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply): Promise<{ item: Import; principal: Principal } | null> => {
    const principal = await person(request, reply);
    if (!principal) return null;
    const item = imports.get(request.params.id);
    if (!item || item.userId !== principal.userId) {
      void reply.code(404).send({ error: "That import is no longer there. Start it again." });
      return null;
    }
    item.touched = now();
    return { item, principal };
  };
  const view = (item: Import) => ({ id: item.id, stage: item.stage, received: item.received, error: item.error, project: item.project });

  /** Also how the desktop learns that this server can import at all. */
  app.get("/api/project-imports", async (request, reply) => ((await person(request, reply)) ? { maxBytes: deps.maxBytes } : reply));

  // A sync target starts empty. The device keeps its checkout and its Git history.
  app.post("/api/project-imports/sync-target", async (request, reply) => {
    const principal = await person(request, reply);
    if (!principal) return reply;
    const parsed = z.object({ workspaceId: z.string().uuid(), name: z.string().trim().min(1).max(100) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid sync target" });
    const { workspaceId, name } = parsed.data;
    if (!principal.scopes.includes("exec") || !(await deps.canCreate(workspaceId, principal.userId))) {
      return reply.code(403).send({ error: "You cannot sync to this workspace." });
    }
    const refusal = await deps.quotaRefusal(workspaceId);
    if (refusal) return reply.code(413).send({ error: refusal });
    const project = await deps.create(principal, { workspaceId, name, sessionBranches: false, syncTarget: true });
    if ("error" in project) return reply.code(400).send(project);
    if (!(await deps.cloned(project.id))) return reply.code(409).send({ error: "The cloud project could not be initialized." });
    return project;
  });

  app.post("/api/project-imports", async (request, reply) => {
    const principal = await person(request, reply);
    if (!principal) return reply;
    const parsed = Start.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "That import is not valid." });
    const { workspaceId, accountId, branch, size } = parsed.data;
    if (!(await deps.canCreate(workspaceId, principal.userId))) return reply.code(403).send({ error: "You cannot create projects in this workspace." });
    const refusal = await deps.quotaRefusal(workspaceId);
    if (refusal) return reply.code(413).send({ error: refusal });
    if (size > deps.maxBytes) return reply.code(413).send({ error: `This project's history is too large to import (over ${Math.floor(deps.maxBytes / 1024 ** 2)} MB).` });
    const source = (await deps.sources(principal.userId)).find((s) => s.id === accountId);
    let url: string;
    try {
      url = safeRepoUrl(parsed.data.url);
    } catch {
      return reply.code(400).send({ error: "That repository address is not valid." });
    }
    if (!source || !accountCovers(source.baseUrl, url)) return reply.code(400).send({ error: "That repository is not on the chosen git account." });
    sweep();
    if ([...imports.values()].filter((i) => i.userId === principal.userId).length >= MAX_PER_USER) {
      return reply.code(429).send({ error: "Too many imports at once. Finish or cancel one first." });
    }
    const id = randomUUID();
    const dir = join(deps.root, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, "history.bundle"), "", { mode: 0o600 });
    const item: Import = { id, userId: principal.userId, workspaceId, accountId, url, branch, dir, size, received: 0, writing: false, stage: "uploading", error: null, project: null, touched: now() };
    imports.set(id, item);
    return reply.code(201).send({ ...view(item), chunkBytes: IMPORT_CHUNK_BYTES });
  });

  app.get<{ Params: { id: string } }>("/api/project-imports/:id", async (request, reply) => {
    const found = await own(request, reply);
    return found ? view(found.item) : reply;
  });

  app.put<{ Params: { id: string }; Querystring: { offset?: string } }>("/api/project-imports/:id/bundle", { bodyLimit: IMPORT_CHUNK_BYTES + 1024 }, async (request, reply) => {
    const found = await own(request, reply);
    if (!found) return reply;
    const { item } = found;
    const body = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0) return reply.code(400).send({ error: "Send the file as application/octet-stream." });
    if (item.stage !== "uploading" || item.writing || Number(request.query.offset) !== item.received) {
      return reply.code(409).send({ error: "That part was not expected.", received: item.received });
    }
    if (item.received + body.length > item.size) return reply.code(413).send({ error: "More was sent than announced." });
    item.writing = true;
    try {
      await appendFile(join(item.dir, "history.bundle"), body);
      item.received += body.length;
    } finally {
      item.writing = false;
    }
    return view(item);
  });

  async function push(item: Import): Promise<void> {
    const auth = gitAuthFor(item.url, await deps.sources(item.userId), item.accountId);
    const repo = join(item.dir, "repo.git");
    try {
      // Bare: nothing of the project is checked out or run here.
      await rm(repo, { recursive: true, force: true });
      await runGit(["init", "--quiet", "--bare", repo], item.dir, GIT_MS);
      await runGit(["fetch", "--quiet", "--no-auto-gc", join(item.dir, "history.bundle"), ...IMPORTED_REFS], repo, GIT_MS);
      await runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${item.branch}`], repo, GIT_MS);
      // The project's branch first and alone: a host makes the first one it is given the default.
      await runGit(["push", item.url, `refs/heads/${item.branch}:refs/heads/${item.branch}`], repo, GIT_MS, { auth });
      await runGit(["push", item.url, ...IMPORTED_REFS], repo, GIT_MS, { auth });
      item.stage = "pushed";
      await rm(item.dir, { recursive: true, force: true });
    } catch (error) {
      item.stage = "uploading";
      item.error = `The repository did not accept the push: ${redactToken(error instanceof Error ? error.message : String(error), auth?.token ?? null).slice(0, 1500)}`;
    }
  }

  // Both long steps answer at once and are followed by the GET above: a proxy would cut a request this long.
  app.post<{ Params: { id: string } }>("/api/project-imports/:id/push", async (request, reply) => {
    const found = await own(request, reply);
    if (!found) return reply;
    const { item } = found;
    if (item.stage === "uploading") {
      if (item.received !== item.size) return reply.code(409).send({ error: "The upload is not complete.", received: item.received });
      item.stage = "pushing";
      item.error = null;
      void push(item);
    }
    return reply.code(202).send(view(item));
  });

  app.post<{ Params: { id: string } }>("/api/project-imports/:id/project", async (request, reply) => {
    const found = await own(request, reply);
    if (!found) return reply;
    const { item, principal } = found;
    const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "A project name is required." });
    if (item.stage === "pushed") {
      item.stage = "cloning";
      item.error = null;
      const created = await deps
        .create(principal, {
          workspaceId: item.workspaceId,
          name: parsed.data.name,
          repoUrl: item.url,
          branch: item.branch,
          // The sign-in stands in for an account and has no row to name.
          ...(z.string().uuid().safeParse(item.accountId).success ? { gitAccountId: item.accountId } : {}),
        })
        .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
      if ("error" in created) {
        item.stage = "pushed";
        item.error = created.error;
        return reply.code(409).send({ error: created.error });
      }
      item.project = created;
      void deps.cloned(created.id).then(
        (ok) => {
          if (!ok) item.error = "The project was created, but cloning it failed. Open it in the cloud to see why.";
          item.stage = "done";
        },
        () => {
          item.error = "The project was created, but its clone could not be followed.";
          item.stage = "done";
        },
      );
    } else if (item.stage !== "cloning" && item.stage !== "done") {
      return reply.code(409).send({ error: "The repository has not been pushed yet." });
    }
    return reply.code(202).send(view(item));
  });

  app.delete<{ Params: { id: string } }>("/api/project-imports/:id", async (request, reply) => {
    const found = await own(request, reply);
    if (!found) return reply;
    if (found.item.stage === "pushing" || found.item.stage === "cloning") return reply.code(409).send({ error: "It is working. Wait for this step to end." });
    await drop(found.item);
    return { ok: true };
  });
}
