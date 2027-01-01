import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitCache } from "./git-cache.js";
import { GitError, runGit } from "./git-exec.js";
import { registerGitRoutes } from "./git-routes.js";
import { GitService } from "./git.js";
import type { ProjectSummary } from "./workspaces.js";

const PROJECT = "44444444-4444-4444-4444-444444444444";

let root: string;
let app: FastifyInstance;
let git: GitService;
let cache: GitCache;
const askSummaryAgent = vi.fn(async (..._args: unknown[]) => "SUMMARY: Add a file\nDESCRIPTION:\n");

beforeEach(async () => {
  askSummaryAgent.mockClear();
  root = await mkdtemp(join(tmpdir(), "ucch-git-routes-"));
  const dir = join(root, PROJECT);
  await mkdir(dir, { recursive: true });
  await runGit(["init", "-q", "-b", "main"], dir, 20_000);
  await writeFile(join(dir, "a.ts"), "one\n");
  git = new GitService(root);
  cache = new GitCache({ onInvalidated: () => {} });
  app = Fastify();
  registerGitRoutes(app, {
    projectFor: async () => ({ id: PROJECT }) as ProjectSummary,
    treeFor: async () => PROJECT,
    git,
    cache,
    credentialsFor: async () => ({ authFor: () => null, author: { name: "Test", email: "test@example.com" } }),
    announce: async () => {},
    remoteChanged: async () => {},
    askSummaryAgent,
  });
  await app.ready();
});

afterEach(async () => {
  cache.dispose();
  await app.close();
  await rm(root, { recursive: true, force: true });
});

describe("git reads through the shared cache", () => {
  it("returns a blocked pull's error and invalidates cached refs even on failure", async () => {
    await app.inject({ method: "GET", url: "/api/projects/h/git/status" });
    const status = vi.spyOn(git, "status");
    vi.spyOn(git, "pull").mockRejectedValue(new GitError(["pull"], 1, "Local changes would be overwritten by merge"));
    const response = await app.inject({ method: "POST", url: "/api/projects/h/git/pull", payload: {} });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toContain("would be overwritten");
    await app.inject({ method: "GET", url: "/api/projects/h/git/status" });
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("answers a viewer with the current version 304, without running git", async () => {
    const status = vi.spyOn(git, "status");
    const first = await app.inject({ method: "GET", url: "/api/projects/h/git/status" });
    expect(first.statusCode).toBe(200);
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^".+"$/);
    expect(first.headers["cache-control"]).toBe("private, no-cache");

    const again = await app.inject({ method: "GET", url: "/api/projects/h/git/status", headers: { "if-none-match": etag } });
    expect(again.statusCode).toBe(304);
    const other = await app.inject({ method: "GET", url: "/api/projects/h/git/status" });
    expect(other.json()).toEqual(first.json());
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("reads again after a git action, which answers with the new status", async () => {
    const first = await app.inject({ method: "GET", url: "/api/projects/h/git/status" });
    const staged = await app.inject({ method: "POST", url: "/api/projects/h/git/stage", payload: { all: true } });
    expect(staged.statusCode).toBe(200);
    expect(staged.json().files).toEqual([expect.objectContaining({ path: "a.ts", index: "A" })]);
    const after = await app.inject({
      method: "GET",
      url: "/api/projects/h/git/status",
      headers: { "if-none-match": first.headers.etag as string },
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual(staged.json());
  });

  it("shares the first page of the log as the view asks for it, and only that page", async () => {
    await runGit(["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], join(root, PROJECT), 20_000);
    const log = vi.spyOn(git, "log");
    await app.inject({ method: "GET", url: "/api/projects/h/git/log" });
    await app.inject({ method: "GET", url: "/api/projects/h/git/log?skip=0&limit=50" });
    await app.inject({ method: "GET", url: "/api/projects/h/git/log?skip=50" });
    expect(log).toHaveBeenCalledTimes(2);
  });
});

describe("sessions' own branches", () => {
  it("never become, or receive, a pull request", async () => {
    for (const [head, base] of [["ucch/abcdef123456", "main"], ["feature", "ucch/abcdef123456"]]) {
      const response = await app.inject({ method: "POST", url: "/api/projects/h/git/pulls", payload: { title: "x", body: "", head, base } });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatch(/reserved/);
    }
  });
});

describe("the commit message route", () => {
  const ask = () => app.inject({ method: "POST", url: "/api/projects/h/git/commit-message", payload: {} });

  it("answers with the summary agent's message", async () => {
    await runGit(["add", "-A"], join(root, PROJECT), 20_000);
    const response = await ask();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ summary: "Add a file", description: "", staged: true });
    expect(askSummaryAgent.mock.calls[0]![2]).toContain("a.ts | +1 -0");
  });

  it("answers 409 with git's own reason when git fails, and logs it", async () => {
    await writeFile(join(root, PROJECT, ".git", "index"), "this is not an index, but it is long enough to be read as one");
    const log = vi.spyOn(app.log, "error");
    const response = await ask();
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/index file corrupt|bad signature/);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(GitError) }), expect.any(String));
    expect(askSummaryAgent).not.toHaveBeenCalled();
  });

  it("keeps credentials and the server's folders out of the reason", async () => {
    vi.spyOn(git, "commitPreview").mockRejectedValue(
      new GitError(["diff"], 128, `fatal: Unable to read '${root}/${PROJECT}/.git/index' from https://me:secret@host.test/a/b.git`),
    );
    expect((await ask()).json().error).toBe("git diff failed: fatal: Unable to read 'index' from https://host.test/a/b.git");
  });
});
