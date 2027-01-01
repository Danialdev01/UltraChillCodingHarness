import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { runGit } from "./git-exec.js";
import { GitService } from "./git.js";
import { ProjectGit } from "./project-git.js";
import { registerSessionLandingRoutes } from "./session-landing-routes.js";
import { SessionLanding } from "./session-landing.js";
import type { SessionRecord } from "./session-lifecycle.js";
import { projectRoot, sessionTree } from "./trees.js";
import type { ProjectSummary } from "./workspaces.js";

// Real git in a temporary folder; only the database and the agent are stood in for.

const PROJECT = "77777777-7777-4777-8777-777777777777";
const THREAD = "88888888-8888-4888-8888-888888888888";
const HASH = "landsession1";
const AUTHOR = { name: "Test", email: "test@example.com" };
const sh = (cwd: string, ...argv: string[]) => runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", ...argv], cwd, 20_000);

let root: string;
let repo: string;
let tree: string;
let session: SessionRecord;
let busy: string | null;
let writer: boolean;
let announced: DomainEvent[];
let app: FastifyInstance;
let landing: SessionLanding;
const ask = vi.fn(async (..._args: unknown[]): Promise<string | null> => null);
const pushed = vi.fn(async (..._args: unknown[]) => {});

const url = `/api/projects/h/git/landing`;
const post = (path = "", payload: object = {}) => app.inject({ method: "POST", url: `${url}${path}?session=${HASH}`, payload });
const get = () => app.inject({ method: "GET", url: `${url}?session=${HASH}` });
const ended = (event: Partial<DomainEvent> = {}) =>
  landing.heard(PROJECT, { type: "agent.turn_completed", threadId: THREAD, turnId: THREAD, stopReason: "end_turn", ...event } as DomainEvent);
const main = () => sh(repo, "log", "-1", "--format=%s", "main").then((o) => o.trim());

async function conflict() {
  await writeFile(join(tree, "a.txt"), "the session's\n");
  await writeFile(join(repo, "a.txt"), "the base's\n");
  await sh(repo, "commit", "-qam", "main moved");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-landing-"));
  repo = projectRoot(root, PROJECT);
  tree = sessionTree(root, PROJECT, HASH);
  await mkdir(repo, { recursive: true });
  await sh(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a\n");
  await sh(repo, "add", "-A");
  await sh(repo, "commit", "-qm", "init");
  const projectGit = new ProjectGit(root);
  await projectGit.addWorktree(PROJECT, HASH, `ucch/${HASH}`, "main");
  session = { id: THREAD, projectId: PROJECT, hash: HASH, title: "Add a page", status: "idle", branch: `ucch/${HASH}`, baseBranch: "main", worktreeState: "ready" };
  busy = null;
  writer = true;
  announced = [];
  ask.mockReset().mockResolvedValue(null);
  pushed.mockClear();
  const git = new GitService(root);
  landing = new SessionLanding({
    projectGit,
    workspaceRoot: root,
    projectSettings: async () => ({ baseBranch: "main", autoPushBase: false, deleteBranchOnSettle: true }),
    credentials: async () => ({ auth: null, author: AUTHOR }),
    session: async () => session,
    busy: async () => busy,
    cached: (_session, read) => read(),
    setBase: async (_session, baseBranch) => void (session = { ...session, baseBranch }),
    ask,
    announce: async (_project, events) => void announced.push(...events),
    changed: () => {},
    onError: (error) => {
      throw error;
    },
    afterTurnMs: 0,
  });
  app = Fastify();
  registerSessionLandingRoutes(app, {
    landing,
    projectFor: async () => ({ id: PROJECT }) as ProjectSummary,
    canWrite: () => writer,
    sessionFor: async (_project, hash) => (hash === HASH ? session : null),
    userFor: async () => "someone",
    fresh: (of) => git.status({ projectId: PROJECT, tree: sessionTree(root, PROJECT, of.hash) }),
    push: pushed,
  });
  await app.ready();
});

afterEach(async () => {
  landing.dispose();
  await app.close();
  await rm(root, { recursive: true, force: true });
});

describe("a session's work and the branch it is for", () => {
  it("names the branch, not UCCH's own, and reading it merges nothing", async () => {
    await writeFile(join(tree, "b.txt"), "b\n");
    const state = (await get()).json();
    expect(state).toMatchObject({ branch: "main", waiting: true, busy: false, pending: false, last: null });
    expect(JSON.stringify(state)).not.toContain("ucch/");
    expect(await main()).toBe("init");
  });

  it("merges, and tells the project what moved", async () => {
    await writeFile(join(tree, "b.txt"), "b\n");
    const { landing: after, status } = (await post()).json();
    expect(after).toMatchObject({ waiting: false, last: { state: "landed", files: 1, pushed: false } });
    expect(status.files).toEqual([]);
    expect(await main()).toBe("Add a page");
    expect(announced).toEqual([
      expect.objectContaining({ type: "git.committed", branch: "main", message: "Add a page" }),
      { type: "file.changed", projectId: PROJECT, path: "b.txt", change: "added" },
    ]);
  });

  it("does nothing for someone who may only read, and refuses what has no folder of its own", async () => {
    await writeFile(join(tree, "b.txt"), "b\n");
    writer = false;
    for (const path of ["", "/branch", "/fix", "/push"]) expect((await post(path, { name: "x" })).statusCode).toBe(403);
    expect((await get()).statusCode).toBe(200);
    writer = true;
    for (const other of [{ branch: null }, { parentThreadId: THREAD }, { hosted: true }, { worktreeState: "creating" }]) {
      const before = session;
      session = { ...session, ...other };
      expect((await post()).statusCode).toBe(409);
      session = before;
    }
    expect(await main()).toBe("init");
  });

  it("waits for an agent at work, and merges when its turn ends", async () => {
    await writeFile(join(tree, "b.txt"), "b\n");
    busy = "the agent is still working";
    expect((await post()).json().landing).toMatchObject({ busy: true, pending: true });
    expect(await main()).toBe("init");
    // Another turn took over at once: it waits on.
    ended();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await get()).json()).toMatchObject({ pending: true });
    busy = null;
    ended();
    await vi.waitFor(async () => expect(await main()).toBe("Add a page"), { timeout: 5_000 });
    expect((await get()).json()).toMatchObject({ pending: false, last: { state: "landed" } });
  });

  it("has the agent resolve a conflict, and merges what it made of it", async () => {
    await conflict();
    expect((await post()).json().landing).toMatchObject({ waiting: true, last: { state: "failed", reason: "conflict", files: ["a.txt"] } });
    expect((await post("/fix", { session: HASH })).json().landing).toMatchObject({ merging: true, fixing: true, last: null });
    expect(ask).toHaveBeenCalledWith(session, "someone", expect.stringContaining("- a.txt"));
    // Looking at the changes meanwhile does not take the markers for an answer.
    await post();
    expect(await main()).toBe("main moved");
    await writeFile(join(tree, "a.txt"), "both\n");
    ended();
    await vi.waitFor(async () => expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("both\n"), { timeout: 5_000 });
    await vi.waitFor(async () => expect((await get()).json()).toMatchObject({ waiting: false, merging: false, fixing: false }));
  });

  it("does not merge what an agent that was stopped left half resolved", async () => {
    await conflict();
    await post("/fix");
    ended({ type: "agent.turn_failed", error: "stopped" } as Partial<DomainEvent>);
    await vi.waitFor(async () => expect((await get()).json()).toMatchObject({ pending: false, last: { state: "failed", reason: "conflict" } }), { timeout: 5_000 });
    expect(await main()).toBe("main moved");
  });

  it("says why the agent could not be asked", async () => {
    await conflict();
    ask.mockResolvedValue("You reached a usage limit.");
    const answer = await post("/fix");
    expect([answer.statusCode, answer.json().error]).toEqual([409, "You reached a usage limit."]);
    expect((await get()).json()).toMatchObject({ fixing: false });
  });

  it("keeps the work on a branch the person names", async () => {
    await conflict();
    await post();
    expect((await post("/branch", { name: "main", create: true })).statusCode).toBe(400);
    expect((await post("/branch", { name: "ucch/x", create: true })).statusCode).toBe(400);
    expect((await post("/branch", { name: "new-page", create: true })).json().landing).toMatchObject({ branch: "new-page", waiting: false, last: null });
    expect((await sh(repo, "show", "new-page:a.txt")).trim()).toBe("the session's");
    expect(await main()).toBe("main moved");
  });

  it("moves to another branch, and pushes the one it is for", async () => {
    await sh(repo, "branch", "other");
    await writeFile(join(tree, "b.txt"), "b\n");
    expect((await post("/branch", { name: "other" })).json().landing).toMatchObject({ branch: "other" });
    expect(await main()).toBe("Add a page");
    await post("/push");
    expect(pushed).toHaveBeenCalledWith({ id: PROJECT }, "other");
  });
});
