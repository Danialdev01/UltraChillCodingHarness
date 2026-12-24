import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "../apps/server/node_modules/fastify/fastify.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudImports, type ImportInput, type ImportState } from "../apps/desktop/src/cloud-import.js";
import type { CloudFetch } from "../apps/desktop/src/cloud-session.js";
import { registerNativeImport, type ImportCheck } from "../apps/server/src/native-import.js";
import { registerProjectImports } from "../apps/server/src/project-import-routes.js";

// Accounts are on http(s) hosts only; here a folder stands in for one.
vi.mock("../apps/server/src/git-auth.js", async (original) => {
  const real = await original<typeof import("../apps/server/src/git-auth.js")>();
  return { ...real, accountCovers: (base: string, url: string) => (base.startsWith("file:") ? url.startsWith(`${base}/`) : real.accountCovers(base, url)) };
});

/** The whole import, with real repositories: both servers' routes and the shell between them. */

const HASH = "abcdef123456";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "22222222-2222-4222-8222-222222222222";

let dir: string;
let project: string;
let host: string;
let cloud: FastifyInstance;
let local: FastifyInstance;
let requests: string[];
/** Answers instead of the cloud when it returns something. */
let intercept: (method: string, path: string) => { status: number; body: unknown } | "drop" | null;
let imports: CloudImports;
let userId: string;
let busy: boolean;
let created: { name: string; repoUrl?: string; branch?: string; gitAccountId?: string }[];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Ada", "-c", "user.email=ada@example.org", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const over = (app: () => FastifyInstance, note: boolean): CloudFetch => async (path, init = {}) => {
  const method = init.method ?? "GET";
  if (note) {
    requests.push(`${method} ${path}`);
    const instead = intercept(method, path);
    if (instead === "drop") throw new Error("net::ERR_CONNECTION_RESET");
    if (instead) return { ok: instead.status < 400, status: instead.status, json: async () => instead.body };
  }
  const reply = await app().inject({ method: method as "GET", url: path, headers: init.headers ?? {}, ...(init.body !== undefined ? { payload: init.body } : {}) });
  return { ok: reply.statusCode < 400, status: reply.statusCode, json: async () => reply.json() };
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "import-"));
  project = join(dir, "project");
  host = join(dir, "host");
  await Promise.all([mkdir(project), mkdir(host)]);
  requests = [];
  intercept = () => null;
  userId = "ada";
  busy = false;
  created = [];

  local = Fastify();
  registerNativeImport(local, {
    scratch: join(dir, "scratch"),
    folder: async (hash) => (hash === HASH ? { id: "p1", path: project, distro: null } : null),
    busy: async () => busy,
    author: async () => ({ name: "Ada", email: "ada@example.org" }),
    remoteChanged: async () => {},
  });

  cloud = Fastify();
  cloud.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_r, body, done) => done(null, body));
  await registerProjectImports(cloud, {
    principal: async () => ({ userId, scopes: ["read", "write", "exec"] }) as never,
    root: join(dir, "imports"),
    maxBytes: 50 * 1024 ** 2,
    sources: async () => [{ id: ACCOUNT, provider: "gitea", baseUrl: `file://${host}`, login: "ada", token: () => null }],
    canCreate: async (workspace) => workspace === WORKSPACE,
    quotaRefusal: async () => null,
    create: async (_principal, input) => {
      created.push(input);
      return { id: "c1", hash: "cloudproject" };
    },
    cloned: async () => true,
  });
  cloud.post<{ Body: { name: string } }>("/api/git/accounts/:id/repos", async (request, reply) => {
    const path = join(host, `${request.body.name}.git`);
    try {
      git(host, "init", "--bare", "--quiet", "-b", "main", path);
      if (request.body.name === "taken") throw new Error();
    } catch {
      return reply.code(422).send({ error: "Gitea refused it. The name may be taken or not allowed there." });
    }
    return { repo: { cloneUrl: `file://${path}` } };
  });
  cloud.get("/api/bootstrap", async () => ({ workspaces: [{ id: WORKSPACE, hash: "workspace123", name: "Mine", permissions: ["project.create"] }] }));
  cloud.post("/api/projects/:hash/env/project-key", async (_request, reply) => reply.code(201).send({}));

  imports = new CloudImports({
    cloud: over(() => cloud, true),
    local: over(() => local, false),
    read: async (file, offset, length) => (await readFile(file)).subarray(offset, offset + length),
    wait: () => new Promise((done) => setTimeout(done, 10)),
  });
});

afterEach(async () => {
  await Promise.all([cloud.close(), local.close()]);
  await rm(dir, { recursive: true, force: true });
});

const check = () => imports.check(HASH) as Promise<ImportCheck>;

async function run(change: Partial<ImportInput> = {}): Promise<ImportState> {
  const { fingerprint } = await check();
  imports.start(HASH, { accountId: ACCOUNT, owner: "ada", repo: "app", private: true, workspaceId: WORKSPACE, name: "App", projectKey: "", fingerprint, replaceRemote: false, includeSecrets: false, ...change });
  await expect.poll(() => imports.state(HASH)?.running, { timeout: 20_000, interval: 20 }).toBe(false);
  return imports.state(HASH)!;
}

const pushed = (repo: string, ...args: string[]) => git(join(host, `${repo}.git`), ...args);

async function withHistory() {
  git(project, "init", "--quiet", "-b", "trunk");
  await writeFile(join(project, "a.txt"), "one");
  git(project, "add", "-A");
  git(project, "commit", "--quiet", "-m", "first");
  git(project, "tag", "v1");
  git(project, "branch", "feature");
  git(project, "branch", "ucch/session-1");
  git(project, "remote", "add", "origin", "https://ada:s3cret@old.example/x.git");
  await writeFile(join(project, "b.txt"), "two");
}

describe("import to cloud", { timeout: 60_000 }, () => {
  it("starts a repository for a folder without one, leaving out what is ignored", async () => {
    await writeFile(join(project, "a.txt"), "one");
    await writeFile(join(project, "skip.log"), "x");
    await writeFile(join(project, ".gitignore"), "*.log\n");
    const seen = await check();
    expect(seen).toMatchObject({ isRepo: false, remote: null, branch: "main", total: 2, problems: [] });

    const state = await run({ projectKey: "correct horse" });
    expect(state).toMatchObject({ step: "done", error: null, notes: [] });
    expect(pushed("app", "ls-tree", "-r", "--name-only", "main").split("\n")).toEqual([".gitignore", "a.txt"]);
    expect(git(project, "remote", "get-url", "origin")).toBe(state.repoUrl);
    expect(git(project, "status", "--porcelain")).toBe("");
    expect(created).toEqual([{ workspaceId: WORKSPACE, name: "App", repoUrl: state.repoUrl, branch: "main", gitAccountId: ACCOUNT }]);
    expect(requests).toContain("POST /api/projects/cloudproject/env/project-key");
    expect(imports.projectPath(HASH)).toBe("/workspace123/p/cloudproject");
  });

  it("keeps the history and replaces the remote only once that is confirmed", async () => {
    await withHistory();
    const seen = await check();
    expect(seen).toMatchObject({ isRepo: true, branch: "trunk", hasCommits: true, total: 1, sessionBranches: 1 });
    expect(seen.remote).toContain("old.example/x.git");
    expect(JSON.stringify(seen)).not.toContain("s3cret");

    expect(await run()).toMatchObject({ step: "commit", error: expect.stringContaining("remote") });
    expect(git(project, "log", "--format=%s")).toBe("first");
    expect(git(project, "remote", "get-url", "origin")).toContain("old.example");

    // Trying again goes on with the repository already made.
    const state = await run({ replaceRemote: true, repo: "ignored" });
    expect(state).toMatchObject({ step: "done", error: null });
    expect(requests.filter((r) => r.endsWith("/repos"))).toHaveLength(1);
    expect(pushed("app", "for-each-ref", "--format=%(refname)").split("\n")).toEqual(["refs/heads/feature", "refs/heads/trunk", "refs/tags/v1"]);
    expect(pushed("app", "log", "--format=%s", "trunk").split("\n")).toEqual(["Import to UCCH", "first"]);
    expect(git(project, "remote", "get-url", "origin")).toBe(state.repoUrl);
  });

  it("changes nothing when the repository name is taken", async () => {
    await withHistory();
    expect(await run({ repo: "taken", replaceRemote: true })).toMatchObject({ step: "repo", nameTaken: true, repoUrl: null });
    expect(git(project, "log", "--format=%s")).toBe("first");
    expect(git(project, "status", "--porcelain")).toBe("?? b.txt");
    expect(git(project, "remote", "get-url", "origin")).toContain("old.example");
    expect(await run({ repo: "other", replaceRemote: true })).toMatchObject({ step: "done", error: null });
  });

  it("commits files that look like secrets only when told to", async () => {
    await writeFile(join(project, ".env"), "KEY=1");
    await writeFile(join(project, "a.txt"), "one");
    const seen = await check();
    expect(seen).toMatchObject({ total: 2, secrets: 1 });
    expect(seen.files[0]).toEqual({ path: ".env", secret: true });
    expect(await run()).toMatchObject({ step: "commit", error: expect.stringContaining("secrets") });
    expect(await run({ includeSecrets: true })).toMatchObject({ step: "done" });
  });

  it("refuses to commit what was not shown", async () => {
    await writeFile(join(project, "a.txt"), "one");
    const { fingerprint } = await check();
    await writeFile(join(project, "late.txt"), "two");
    expect(await run({ fingerprint })).toMatchObject({ step: "commit", error: expect.stringContaining("changed since") });
  });

  it("stops for a working session, an unfinished merge, LFS and a nested repository", async () => {
    await withHistory();
    busy = true;
    await writeFile(join(project, ".git", "MERGE_HEAD"), "x");
    await writeFile(join(project, ".gitattributes"), "*.psd filter=lfs\n");
    await mkdir(join(project, "inner"));
    git(join(project, "inner"), "init", "--quiet");
    const { problems } = await check();
    for (const word of ["session", "merge", "LFS", "inner"]) expect(problems.join("\n")).toContain(word);
  });

  it("reports a refused push without forcing, and pushes on the next try", async () => {
    await withHistory();
    const hook = join(host, "app.git", "hooks", "pre-receive");
    intercept = (method, path) => {
      if (method === "POST" && path.endsWith("/push") && !requests.includes("hooked")) {
        requests.push("hooked");
        execFileSync("sh", ["-c", `printf '#!/bin/sh\\necho file too large >&2\\nexit 1\\n' > "$0"; chmod +x "$0"`, hook]);
      }
      return null;
    };
    const failed = await run({ replaceRemote: true });
    expect(failed).toMatchObject({ step: "push" });
    expect(failed.error).toContain("file too large");
    expect(git(project, "remote", "get-url", "origin")).toContain("old.example");

    await rm(hook);
    expect(await run({ replaceRemote: true })).toMatchObject({ step: "done", error: null });
    expect(requests.filter((r) => r === "POST /api/project-imports")).toHaveLength(1);
    expect(git(project, "log", "--format=%s").split("\n")).toHaveLength(2);
  });

  it("goes on after a dropped connection, and uploads again when the cloud lost it", async () => {
    await withHistory();
    let drop = true;
    intercept = (_method, path) => (drop && path.includes("/bundle") ? "drop" : null);
    expect(await run({ replaceRemote: true })).toMatchObject({ step: "upload" });
    drop = false;
    let lost = true;
    intercept = (_method, path) => (lost && path.endsWith("/push") ? { status: 404, body: { error: "gone" } } : null);
    expect(await run({ replaceRemote: true })).toMatchObject({ step: "upload", error: "gone" });
    lost = false;
    expect(await run({ replaceRemote: true })).toMatchObject({ step: "done", error: null });
    expect(requests.filter((r) => r.endsWith("/repos"))).toHaveLength(1);
  });

  it("offers nothing on a cloud server that cannot import", async () => {
    intercept = () => ({ status: 404, body: null });
    expect(await imports.options()).toBeNull();
  });
});

describe("the cloud's import routes", () => {
  it("provisions a sync target only in an authorized workspace", async () => {
    const provision = (workspaceId: string) => cloud.inject({ method: "POST", url: "/api/project-imports/sync-target", payload: { workspaceId, name: "Local" } });
    expect((await provision(ACCOUNT)).statusCode).toBe(403);
    expect((await provision(WORKSPACE)).json()).toEqual({ id: "c1", hash: "cloudproject" });
    expect(created).toEqual([{ workspaceId: WORKSPACE, name: "Local", sessionBranches: false, syncTarget: true }]);
  });

  const start = (body: object = {}) =>
    cloud.inject({ method: "POST", url: "/api/project-imports", payload: { workspaceId: WORKSPACE, accountId: ACCOUNT, url: `file://${host}/app.git`, branch: "main", size: 4, ...body } });
  const put = (id: string, offset: number, bytes: string) =>
    cloud.inject({ method: "PUT", url: `/api/project-imports/${id}/bundle?offset=${offset}`, headers: { "content-type": "application/octet-stream" }, payload: Buffer.from(bytes) });

  it("takes only repositories of the account, workspaces of the person, and plain branch names", async () => {
    expect((await start({ url: "https://elsewhere.example/x.git" })).statusCode).toBe(400);
    expect((await start({ url: "ext::sh -c id" })).statusCode).toBe(400);
    expect((await start({ branch: "--upload-pack=x" })).statusCode).toBe(400);
    expect((await start({ workspaceId: ACCOUNT })).statusCode).toBe(403);
    expect((await start({ size: 51 * 1024 ** 2 })).statusCode).toBe(413);
  });

  it("takes parts in order, no more than announced, from the person who started it", async () => {
    const { id } = (await start()).json() as { id: string };
    expect((await put(id, 2, "ab")).statusCode).toBe(409);
    expect((await put(id, 0, "ab")).json()).toMatchObject({ received: 2 });
    expect((await cloud.inject({ method: "POST", url: `/api/project-imports/${id}/push` })).statusCode).toBe(409);
    expect((await put(id, 2, "abcdef")).statusCode).toBe(413);
    userId = "eve";
    expect((await put(id, 2, "ab")).statusCode).toBe(404);
    expect((await cloud.inject({ method: "GET", url: `/api/project-imports/${id}` })).statusCode).toBe(404);
  });
});
