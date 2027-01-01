import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGit } from "./git-exec.js";
import { ProjectGit, type LandInput, type SettleInput } from "./project-git.js";
import { projectRoot, sessionTree } from "./trees.js";

// Real git in temp directories throughout: nothing here is mocked.

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AUTHOR = { name: "Test", email: "test@example.com" };
const IDENTITY = ["-c", `user.name=${AUTHOR.name}`, "-c", `user.email=${AUTHOR.email}`];

let root: string;
let git: ProjectGit;

const sh = (cwd: string, ...argv: string[]) => runGit([...IDENTITY, ...argv], cwd, 20_000);
const out = async (cwd: string, ...argv: string[]) => (await sh(cwd, ...argv)).trim();
const exists = (path: string) => stat(path).then(() => true, () => false);

/** A bare origin whose default branch is `branch`, with one commit holding `files`. */
async function makeOrigin(name: string, branch: string, files: Record<string, string> = { "README.md": `${name}\n` }) {
  const origin = join(root, "origins", `${name}.git`);
  const seed = join(root, "seeds", name);
  await mkdir(seed, { recursive: true });
  await sh(root, "init", "-q", "--bare", "-b", branch, origin);
  await sh(seed, "init", "-q", "-b", branch);
  for (const [path, body] of Object.entries(files)) await writeFile(join(seed, path), body);
  await sh(seed, "add", "-A");
  await sh(seed, "commit", "-q", "--no-verify", "-m", `${name}: initial`);
  await sh(seed, "remote", "add", "origin", origin);
  await sh(seed, "push", "-q", "origin", branch);
  return origin;
}

/** Clones an origin as a project's checkout, the way `ProjectCloner` lays it out. */
async function cloneProject(projectId: string, origin: string) {
  const repo = projectRoot(root, projectId);
  await sh(root, "clone", "-q", origin, repo);
  return repo;
}

async function edit(dir: string, path: string, body: string, message?: string) {
  await writeFile(join(dir, path), body);
  if (message) {
    await sh(dir, "add", "-A");
    await sh(dir, "commit", "-q", "--no-verify", "-m", message);
  }
}

function settleInput(projectId: string, hash: string, baseBranch: string, overrides: Partial<SettleInput> = {}): SettleInput {
  return {
    projectId,
    hash,
    tree: sessionTree(root, projectId, hash),
    branch: `ucch/${hash}`,
    baseBranch,
    title: `Session ${hash}`,
    author: AUTHOR,
    auth: null,
    deleteBranch: true,
    autoPush: false,
    ...overrides,
  };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ucch-project-git-")));
  git = new ProjectGit(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("per-project isolation", () => {
  it("gives each project's sessions worktrees of that project's own repository", async () => {
    const originA = await makeOrigin("alpha", "main");
    const originB = await makeOrigin("beta", "main");
    const repoA = await cloneProject(A, originA);
    const repoB = await cloneProject(B, originB);

    const treeA = await git.addWorktree(A, "sessiona0001", "ucch/sessiona0001", "main");
    const treeB = await git.addWorktree(B, "sessionb0001", "ucch/sessionb0001", "main");

    const common = async (tree: string) => resolve(tree, await out(tree, "rev-parse", "--git-common-dir"));
    expect(await common(treeA)).toBe(join(repoA, ".git"));
    expect(await common(treeB)).toBe(join(repoB, ".git"));
    expect(await out(treeA, "remote", "get-url", "origin")).toBe(originA);
    expect(await out(treeB, "remote", "get-url", "origin")).toBe(originB);
    // Neither repository knows the other's session.
    expect(await out(repoA, "branch", "--list", "--format=%(refname:short)", "ucch/*")).toBe("ucch/sessiona0001");
    expect(await out(repoB, "branch", "--list", "--format=%(refname:short)", "ucch/*")).toBe("ucch/sessionb0001");
    expect(await out(repoA, "worktree", "list")).not.toContain("sessionb0001");
  });
});

describe("a project whose default branch is production", () => {
  it("forks sessions from production and settles them into it, with no main anywhere", async () => {
    const origin = await makeOrigin("prod", "production");
    const repo = await cloneProject(A, origin);

    const base = await git.detectBaseBranch(A);
    expect(base).toBe("production");

    const tree = await git.addWorktree(A, "prodsess0001", "ucch/prodsess0001", base!);
    expect(await out(tree, "rev-parse", "HEAD")).toBe(await out(repo, "rev-parse", "production"));
    await edit(tree, "feature.txt", "feature\n", "add feature");

    const result = await git.settle(settleInput(A, "prodsess0001", base!));
    expect(result).toMatchObject({ state: "settled", baseBranch: "production" });
    expect(await out(repo, "show", "production:feature.txt")).toBe("feature");
    // Nothing else had moved production, so it takes the session's commits as they are.
    expect((await out(repo, "log", "-1", "--format=%P", "production")).split(" ")).toHaveLength(1);
    expect(await out(repo, "branch", "--list", "main")).toBe("");
    expect(await exists(tree)).toBe(false);
  });
});

describe("changing the base branch", () => {
  it("forks a new session from the new base and settles into it; an older session keeps where it came from", async () => {
    const repo = await cloneProject(A, await makeOrigin("rel", "main"));
    const older = await git.addWorktree(A, "oldsession01", "ucch/oldsession01", "main");
    const mainSha = await out(repo, "rev-parse", "main");

    await sh(repo, "branch", "release");
    await edit(repo, "release.txt", "rel\n");
    await sh(repo, "checkout", "-q", "release");
    await sh(repo, "add", "-A");
    await sh(repo, "commit", "-q", "--no-verify", "-m", "release only");
    await sh(repo, "checkout", "-q", "main");
    expect(await git.branchExists(A, "release")).toBe("local");

    const newer = await git.addWorktree(A, "newsession01", "ucch/newsession01", "release");
    expect(await out(newer, "rev-parse", "HEAD")).toBe(await out(repo, "rev-parse", "release"));
    expect(await out(older, "rev-parse", "HEAD")).toBe(mainSha);

    // Settling either now goes to release, which is not checked out: the
    // merge happens in a temporary worktree that is gone afterwards.
    await edit(older, "old.txt", "old\n");
    const result = await git.settle(settleInput(A, "oldsession01", "release"));
    expect(result).toMatchObject({ state: "settled", baseBranch: "release" });
    expect(await out(repo, "show", "release:old.txt")).toBe("old");
    expect(await out(repo, "rev-parse", "main")).toBe(mainSha);
    expect(await out(repo, "worktree", "list")).not.toContain(".settle-");
  });

  it("knows a branch that exists only on origin, and refuses one that does not exist", async () => {
    const origin = await makeOrigin("remote-only", "main");
    const seed = join(root, "seeds", "remote-only");
    await sh(seed, "push", "-q", "origin", "main:staging");
    await cloneProject(A, origin);
    expect(await git.branchExists(A, "staging")).toBe("remote");
    expect(await git.branchExists(A, "nope")).toBeNull();
    expect(await git.branchExists(A, "--upload-pack=evil")).toBeNull();

    const tree = await git.addWorktree(A, "stagsess0001", "ucch/stagsess0001", "staging");
    await edit(tree, "s.txt", "s\n");
    expect(await git.settle(settleInput(A, "stagsess0001", "staging"))).toMatchObject({ state: "settled" });
  });
});

const landInput = (hash: string, overrides: Partial<LandInput> = {}): LandInput => {
  const { deleteBranch: _, ...work } = settleInput(A, hash, "main");
  return { ...work, ...overrides };
};
const head = (dir: string, ref = "HEAD") => out(dir, "rev-parse", ref);

describe("merging beside uncommitted work in the project's folder", () => {
  it("settles a session with nothing to merge whatever is uncommitted there, without asking origin", async () => {
    const repo = await cloneProject(A, await makeOrigin("empty", "main"));
    const tree = await git.addWorktree(A, "emptysess001", "ucch/emptysess001", "main");
    await edit(repo, "README.md", "edited in the checkout\n");
    await sh(repo, "remote", "set-url", "origin", join(root, "gone.git"));

    expect(await git.settle(settleInput(A, "emptysess001", "main"))).toMatchObject({ state: "settled", mergeCommitSha: await head(repo) });
    expect(await exists(tree)).toBe(false);
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("edited in the checkout\n");
  });

  it("merges when other files are uncommitted, and leaves those as they were, staged or not", async () => {
    const repo = await cloneProject(A, await makeOrigin("dirty", "main", { "README.md": "r\n", "b.txt": "b\n" }));
    const tree = await git.addWorktree(A, "dirtysess001", "ucch/dirtysess001", "main");
    await edit(tree, "x.txt", "x\n", "x");
    await edit(repo, "README.md", "unstaged\n");
    await edit(repo, "b.txt", "staged\n");
    await sh(repo, "add", "b.txt");
    await edit(repo, "new.txt", "untracked\n");

    expect(await git.settle(settleInput(A, "dirtysess001", "main"))).toMatchObject({ state: "settled" });
    expect(await out(repo, "show", "main:x.txt")).toBe("x");
    expect((await sh(repo, "status", "--porcelain")).trimEnd().split("\n").sort()).toEqual([" M README.md", "?? new.txt", "M  b.txt"]);
  });

  it.each([
    ["an edited file", "README.md"],
    ["an untracked file", "ünt racked.txt"],
  ])("stops at %s the work changes too, names it, and changes nothing", async (_, path) => {
    const repo = await cloneProject(A, await makeOrigin("overlap", "main"));
    const tree = await git.addWorktree(A, "overlapses01", "ucch/overlapses01", "main");
    await edit(tree, path, "the session's\n");
    await edit(tree, "other.txt", "o\n");
    await edit(repo, path, "the checkout's\n");
    const before = await head(repo);

    expect(await git.settle(settleInput(A, "overlapses01", "main"))).toMatchObject({ state: "failed", reason: "overlap", conflicts: [path] });
    expect(await head(repo)).toBe(before);
    expect(await readFile(join(repo, path), "utf8")).toBe("the checkout's\n");
    expect(await exists(join(repo, "other.txt"))).toBe(false);
    expect(await exists(tree)).toBe(true);
  });

  it("does not write over an ignored file", async () => {
    const repo = await cloneProject(A, await makeOrigin("ignored", "main", { ".gitignore": ".env\n" }));
    const tree = await git.addWorktree(A, "ignoredses01", "ucch/ignoredses01", "main");
    await edit(tree, ".env", "the session's\n");
    await sh(tree, "add", "-f", ".env");
    await edit(repo, ".env", "secret\n");
    expect(await git.settle(settleInput(A, "ignoredses01", "main"))).toMatchObject({ state: "failed", reason: "overlap", conflicts: [".env"] });
    expect(await readFile(join(repo, ".env"), "utf8")).toBe("secret\n");
  });

  it("moves a base nobody has checked out", async () => {
    const repo = await cloneProject(A, await makeOrigin("away", "main"));
    await sh(repo, "switch", "-q", "-c", "elsewhere");
    await edit(repo, "README.md", "uncommitted elsewhere\n");
    const tree = await git.addWorktree(A, "awaysession1", "ucch/awaysession1", "main");
    await edit(tree, "README.md", "the session's\n");
    expect(await git.settle(settleInput(A, "awaysession1", "main"))).toMatchObject({ state: "settled" });
    expect(await out(repo, "show", "main:README.md")).toBe("the session's");
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("uncommitted elsewhere\n");
  });

  it("joins a base that moved both here and on origin", async () => {
    const origin = await makeOrigin("diverged", "main");
    const repo = await cloneProject(A, origin);
    const seed = join(root, "seeds", "diverged");
    await edit(seed, "remote.txt", "r\n", "remote moved");
    await sh(seed, "push", "-q", "origin", "main");
    await edit(repo, "local.txt", "l\n", "local moved");
    const tree = await git.addWorktree(A, "divsession01", "ucch/divsession01", "main");
    await edit(tree, "s.txt", "s\n", "s");

    expect(await git.settle(settleInput(A, "divsession01", "main"))).toMatchObject({ state: "settled" });
    for (const file of ["remote.txt", "local.txt", "s.txt"]) expect(await exists(join(repo, file))).toBe(true);
    expect(await out(repo, "log", "--format=%an %s%b", "main")).not.toContain("ucch/");
    expect(await out(repo, "worktree", "list")).not.toContain(".settle");
  });

  it("says so when the base here and on origin conflict, and moves neither", async () => {
    const origin = await makeOrigin("divconf", "main");
    const repo = await cloneProject(A, origin);
    const seed = join(root, "seeds", "divconf");
    await edit(seed, "README.md", "remote\n", "remote moved");
    await sh(seed, "push", "-q", "origin", "main");
    await edit(repo, "README.md", "local\n", "local moved");
    const tree = await git.addWorktree(A, "divconfses01", "ucch/divconfses01", "main");
    await edit(tree, "s.txt", "s\n");
    const before = await head(repo);
    const failed = await git.settle(settleInput(A, "divconfses01", "main"));
    expect(failed).toMatchObject({ state: "failed", reason: "conflict", conflicts: ["README.md"] });
    expect((failed as { error: string }).error).toContain("origin/main");
    expect(await head(repo)).toBe(before);
  });

  it("carries on after a server stopped half-way through a merge", async () => {
    const repo = await cloneProject(A, await makeOrigin("crash", "main"));
    const tree = await git.addWorktree(A, "crashsession", "ucch/crashsession", "main");
    await edit(tree, "s.txt", "s\n");
    await edit(repo, "m.txt", "m\n", "main moved");
    // What a killed merge leaves: its folder, still registered.
    await sh(repo, "worktree", "add", "-q", "--detach", join(root, ".worktrees", A, ".settle-crashsession"), "main");
    expect(await git.land(landInput("crashsession"))).toMatchObject({ state: "landed", merged: true, files: 1 });
    expect(await out(repo, "worktree", "list")).not.toContain(".settle");
  });
});

describe("landing a session that goes on", () => {
  const start = async (name: string, hash: string) => {
    const origin = await makeOrigin(name, "main");
    const repo = await cloneProject(A, origin);
    const tree = await git.addWorktree(A, hash, `ucch/${hash}`, "main");
    return { origin, repo, tree };
  };

  it("lands straight on the base, keeps the folder, and lands again", async () => {
    const { repo, tree } = await start("land", "landsession1");
    await edit(tree, "one.txt", "1\n");
    expect(await git.landing(landInput("landsession1"))).toMatchObject({ waiting: true, merging: false, ahead: 0 });
    const first = await git.land(landInput("landsession1"));
    expect(first).toMatchObject({ state: "landed", merged: true, files: 1, checkoutChanged: [{ path: "one.txt", change: "added" }], pushed: false, treeError: null });
    expect(await out(repo, "log", "-1", "--format=%s", "main")).toBe("Session landsession1");
    expect(await out(repo, "rev-list", "--merges", "--count", "main")).toBe("0");
    expect(await git.landing(landInput("landsession1"))).toEqual({ waiting: false, outdated: false, merging: false, hasRemote: true, published: true, ahead: 1, behind: 0 });

    expect(await git.land(landInput("landsession1"))).toMatchObject({ state: "landed", merged: false, files: 0 });
    await edit(repo, "main.txt", "m\n", "main moved");
    await edit(tree, "two.txt", "2\n");
    expect(await git.land(landInput("landsession1"))).toMatchObject({ state: "landed", merged: true, treeChanged: [{ path: "main.txt", change: "added" }] });
    expect(await head(tree)).toBe(await head(repo, "main"));
    expect(await out(tree, "branch", "--show-current")).toBe("ucch/landsession1");
  });

  it("looks again once it holds the lock, and leaves a busy folder alone", async () => {
    const { tree } = await start("busy", "busysession1");
    await edit(tree, "one.txt", "1\n");
    await expect(git.land(landInput("busysession1", { busy: async () => "the agent is working" }))).rejects.toThrow("the agent is working");
    expect(await out(tree, "status", "--porcelain")).toBe("?? one.txt");
  });

  it("brings the base and the session up to origin when asked to", async () => {
    const { repo, tree } = await start("pull", "pullsession1");
    const seed = join(root, "seeds", "pull");
    await edit(seed, "theirs.txt", "t\n", "theirs");
    await sh(seed, "push", "-q", "origin", "main");
    expect(await git.land(landInput("pullsession1"))).toMatchObject({ merged: false, treeChanged: [] });
    expect(await git.land(landInput("pullsession1", { update: true }))).toMatchObject({ merged: false, treeChanged: [{ path: "theirs.txt", change: "added" }] });
    expect(await exists(join(repo, "theirs.txt"))).toBe(true);
    expect(await exists(join(tree, "theirs.txt"))).toBe(true);
  });

  it("pushes only the base, and never a branch of UCCH's", async () => {
    const { origin, tree } = await start("push", "pushsession1");
    await edit(tree, "one.txt", "1\n");
    expect(await git.land(landInput("pushsession1", { autoPush: true }))).toMatchObject({ pushed: true });
    await edit(tree, "two.txt", "2\n");
    await git.land(landInput("pushsession1"));
    await git.pushBase(A, "main", null);
    await expect(git.pushBase(A, "ucch/pushsession1", null)).rejects.toThrow(/reserved/);
    expect(await git.landing(landInput("pushsession1"))).toMatchObject({ ahead: 0, behind: 0 });
    expect(await out(origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  });

  it("starts a failed merge in the session's folder, and lands it once its agent has resolved it", async () => {
    const { repo, tree } = await start("fix", "fixsession01");
    await edit(tree, "README.md", "the session's\n");
    await edit(repo, "README.md", "the base's\n", "main moved");
    expect(await git.land(landInput("fixsession01"))).toMatchObject({ state: "failed", reason: "conflict", conflicts: ["README.md"] });
    expect(await out(tree, "status", "--porcelain")).toBe("");

    expect(await git.startResolving(landInput("fixsession01"))).toMatchObject({ conflicts: ["README.md"] });
    expect(await git.landing(landInput("fixsession01"))).toMatchObject({ merging: true, waiting: true });
    // Staged with its markers still in it is not resolved.
    await sh(tree, "add", "-A");
    expect(await git.land(landInput("fixsession01", { resolved: ["README.md"] }))).toMatchObject({ state: "failed", conflicts: ["README.md"] });
    await edit(tree, "README.md", "both\n");
    expect(await git.land(landInput("fixsession01", { resolved: ["README.md"] }))).toMatchObject({ state: "landed", merged: true });
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("both\n");
  });

  it("does not take an open conflict for resolved when nobody was asked to resolve it", async () => {
    const { repo, tree } = await start("open", "opensession1");
    await edit(tree, "README.md", "the session's\n");
    await edit(repo, "README.md", "the base's\n", "main moved");
    await git.startResolving(landInput("opensession1"));
    expect(await git.land(landInput("opensession1"))).toMatchObject({ state: "failed", conflicts: ["README.md"] });
    expect(await out(repo, "log", "-1", "--format=%s", "main")).toBe("main moved");
  });

  it("saves work that will not merge as a branch with a name, leaving the base alone", async () => {
    const { repo, tree } = await start("save", "savesession1");
    await edit(tree, "README.md", "the session's\n");
    await edit(repo, "README.md", "the base's\n", "main moved");
    await git.startResolving(landInput("savesession1"));
    for (const taken of ["main", "ucch/mine", "no good"]) await expect(git.saveAs(landInput("savesession1"), taken)).rejects.toThrow();
    await git.saveAs(landInput("savesession1"), "my-work");
    expect(await out(repo, "show", "my-work:README.md")).toBe("the session's");
    expect(await out(repo, "log", "-1", "--format=%s", "main")).toBe("main moved");
    // It works for that branch from then on.
    await edit(tree, "more.txt", "m\n");
    expect(await git.land(landInput("savesession1", { baseBranch: "my-work" }))).toMatchObject({ state: "landed", merged: true });
    expect(await out(repo, "show", "my-work:more.txt")).toBe("m");
  });

  it("moves to another branch once its work has landed, and stays when it cannot", async () => {
    const { repo, tree } = await start("switch", "switchsess01");
    await sh(repo, "branch", "other");
    await edit(tree, "one.txt", "1\n");
    expect(await git.switchBase(landInput("switchsess01"), "other")).toMatchObject({ state: "switched", landed: { merged: true } });
    expect(await out(repo, "show", "main:one.txt")).toBe("1");
    expect(await exists(join(tree, "one.txt"))).toBe(false);
    expect(await out(tree, "branch", "--show-current")).toBe("ucch/switchsess01");

    await edit(tree, "README.md", "the session's\n");
    await sh(repo, "switch", "-q", "other");
    await edit(repo, "README.md", "other's\n", "other moved");
    expect(await git.switchBase(landInput("switchsess01", { baseBranch: "other" }), "main")).toMatchObject({ state: "failed" });
    expect(await readFile(join(tree, "README.md"), "utf8")).toBe("the session's\n");
  });
});

describe("a session whose folder is a clone on another server", () => {
  beforeEach(() => {
    git = new ProjectGit(root, undefined, async () => true);
  });

  const hash = "farsession01";
  const start = async () => {
    const repo = await cloneProject(A, await makeOrigin("far", "main"));
    return { repo, tree: await git.addWorktree(A, hash, `ucch/${hash}`, "main") };
  };

  it("lands, goes on from the base, and lands what its agent resolved", async () => {
    const { repo, tree } = await start();
    expect((await stat(join(tree, ".git"))).isDirectory()).toBe(true);
    expect(await git.landing(landInput(hash))).toMatchObject({ waiting: false });
    await edit(tree, "one.txt", "1\n");
    await edit(repo, "main.txt", "m\n", "main moved");
    expect(await git.land(landInput(hash))).toMatchObject({ state: "landed", merged: true });
    expect(await readFile(join(tree, "main.txt"), "utf8")).toBe("m\n");
    expect(await git.landing(landInput(hash))).toMatchObject({ waiting: false });

    await edit(tree, "README.md", "over there\n");
    await edit(repo, "README.md", "over here\n", "main moved again");
    expect(await git.land(landInput(hash))).toMatchObject({ state: "failed", reason: "conflict" });
    expect(await git.startResolving(landInput(hash))).toMatchObject({ conflicts: ["README.md"] });
    await edit(tree, "README.md", "both\n");
    expect(await git.land(landInput(hash, { resolved: ["README.md"] }))).toMatchObject({ state: "landed", merged: true });
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("both\n");
  });

  it("switches to a branch only the project has, and saves its work as another", async () => {
    const { repo, tree } = await start();
    await sh(repo, "branch", "other");
    await edit(repo, "main.txt", "m\n", "main moved");
    await edit(tree, "one.txt", "1\n");
    expect(await git.switchBase(landInput(hash), "other")).toMatchObject({ state: "switched" });
    expect(await git.landing(landInput(hash, { baseBranch: "other" }))).toMatchObject({ waiting: false });
    await edit(tree, "two.txt", "2\n");
    await git.saveAs(landInput(hash, { baseBranch: "other" }), "named");
    expect(await out(repo, "show", "named:two.txt")).toBe("2");
    expect(await git.landing(landInput(hash, { baseBranch: "named" }))).toMatchObject({ waiting: false });
  });
});

describe("concurrency", () => {
  it("settles two sessions of one project at once, one after the other under the project's lock", async () => {
    const repo = await cloneProject(A, await makeOrigin("conc", "main"));
    const one = await git.addWorktree(A, "concurrent01", "ucch/concurrent01", "main");
    const two = await git.addWorktree(A, "concurrent02", "ucch/concurrent02", "main");
    await edit(one, "one.txt", "1\n");
    await edit(two, "two.txt", "2\n");

    const results = await Promise.all([
      git.settle(settleInput(A, "concurrent01", "main")),
      git.settle(settleInput(A, "concurrent02", "main")),
    ]);
    expect(results.map((r) => r.state)).toEqual(["settled", "settled"]);
    expect(await out(repo, "show", "main:one.txt")).toBe("1");
    expect(await out(repo, "show", "main:two.txt")).toBe("2");
    expect((await out(repo, "rev-list", "--merges", "--count", "main"))).toBe("1"); // the first needed no merge commit
    expect(await out(repo, "worktree", "list")).not.toContain("concurrent");
  });

  it("creates worktrees for several sessions at once without tripping over .git's locks", async () => {
    const repo = await cloneProject(A, await makeOrigin("many", "main"));
    const hashes = ["manysess0001", "manysess0002", "manysess0003", "manysess0004"];
    await Promise.all(hashes.map((h) => git.addWorktree(A, h, `ucch/${h}`, "main")));
    expect((await out(repo, "branch", "--list", "ucch/*")).split("\n")).toHaveLength(4);
  });
});

describe("the server's own repository", () => {
  let cwd: string;
  let gitDir: string | undefined;

  beforeEach(() => {
    cwd = process.cwd();
    gitDir = process.env.GIT_DIR;
  });

  afterEach(() => {
    process.chdir(cwd);
    if (gitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = gitDir;
  });

  it("is never touched, even from inside it with GIT_DIR pointing at it", async () => {
    // A stand-in for UCCH's own checkout: the process runs in it, and an
    // inherited GIT_DIR names it.
    const own = join(root, "ucch-itself");
    await mkdir(own, { recursive: true });
    await sh(own, "init", "-q", "-b", "main");
    await edit(own, "server.ts", "// ucch\n", "ucch: initial");
    const snapshot = async () => ({
      refs: await out(own, "for-each-ref", "--format=%(refname) %(objectname)"),
      worktrees: await out(own, "worktree", "list", "--porcelain"),
      reflog: await out(own, "reflog", "--all"),
      status: await out(own, "status", "--porcelain"),
    });
    const before = await snapshot();

    process.chdir(own);
    process.env.GIT_DIR = join(own, ".git");

    const repo = await cloneProject(A, await makeOrigin("iso", "main"));
    const tree = await git.addWorktree(A, "isosession01", "ucch/isosession01", "main");
    await edit(tree, "work.txt", "work\n");
    expect(await git.settle(settleInput(A, "isosession01", "main"))).toMatchObject({ state: "settled" });
    expect(await out(repo, "show", "main:work.txt")).toBe("work");

    delete process.env.GIT_DIR;
    expect(await snapshot()).toEqual(before);
  });
});

describe("restoring a settled session's worktree", () => {
  it("forks a new branch from the base its work was merged into, when settling deleted the branch", async () => {
    const origin = await makeOrigin("gamma", "main");
    const repo = await cloneProject(A, origin);
    const tree = await git.addWorktree(A, "sessiong0001", "ucch/sessiong0001", "main");
    await edit(tree, "trip.md", "MRT Putrajaya\n", "plan the trip");
    const settled = await git.settle(settleInput(A, "sessiong0001", "main"));
    expect(settled.state).toBe("settled");
    expect(await exists(tree)).toBe(false);

    const restored = await git.restoreWorktree(A, "sessiong0001", "ucch/sessiong0001", "main");
    expect(restored).toBe(tree);
    expect(await out(tree, "branch", "--show-current")).toBe("ucch/sessiong0001");
    // The merged work is there to carry on from.
    expect(await exists(join(tree, "trip.md"))).toBe(true);
    expect(await out(repo, "worktree", "list")).toContain("sessiong0001");
  });

  it("checks out the session's own branch when settling kept it", async () => {
    const origin = await makeOrigin("delta", "main");
    await cloneProject(A, origin);
    const tree = await git.addWorktree(A, "sessiond0001", "ucch/sessiond0001", "main");
    await edit(tree, "notes.md", "kept\n", "keep the branch");
    const settled = await git.settle(settleInput(A, "sessiond0001", "main", { deleteBranch: false }));
    expect(settled.state).toBe("settled");

    await git.restoreWorktree(A, "sessiond0001", "ucch/sessiond0001", "main");
    expect(await out(tree, "branch", "--show-current")).toBe("ucch/sessiond0001");
    expect(await exists(join(tree, "notes.md"))).toBe(true);
  });
});

describe("the project's commands and variables, copied into a session", () => {
  const agentFile = (dir: string, name: string) => join(dir, ".agent", name);
  const put = async (dir: string, name: string, body: string) => {
    await mkdir(join(dir, ".agent"), { recursive: true });
    await writeFile(agentFile(dir, name), body);
  };

  it("settles without committing the session's copies, while the checkout's stay uncommitted", async () => {
    const repo = await cloneProject(A, await makeOrigin("shared", "main"));
    const tree = await git.addWorktree(A, "sharedsess01", "ucch/sharedsess01", "main");
    for (const dir of [repo, tree]) {
      await put(dir, "commands.json", '{"commands":[]}\n');
      await put(dir, "env.val", "vault\n");
    }
    await edit(tree, "feature.txt", "feature\n");

    expect(await git.settle(settleInput(A, "sharedsess01", "main"))).toMatchObject({ state: "settled" });
    expect(await out(repo, "show", "main:feature.txt")).toBe("feature");
    expect(await out(repo, "ls-tree", "-r", "--name-only", "main", "--", ".agent")).toBe("");
    expect(await readFile(agentFile(repo, "env.val"), "utf8")).toBe("vault\n");
  });

  it("settles a session whose agent committed them, keeping the checkout's live versions", async () => {
    const repo = await cloneProject(A, await makeOrigin("shared2", "main"));
    const tree = await git.addWorktree(A, "sharedsess02", "ucch/sharedsess02", "main");
    await put(tree, "commands.json", "session's\n");
    await edit(tree, "feature.txt", "feature\n", "agent committed everything");
    await put(repo, "commands.json", "live\n");
    // Modified after a commit is not "uncommitted changes" that block a settle either.
    await put(repo, "env.val", "v1\n");
    await sh(repo, "add", "-A");
    await sh(repo, "commit", "-q", "--no-verify", "-m", "vault");
    await put(repo, "env.val", "v2\n");

    const settled = await git.settle(settleInput(A, "sharedsess02", "main"));
    expect(settled, JSON.stringify(settled)).toMatchObject({ state: "settled" });
    expect(await out(repo, "show", "main:feature.txt")).toBe("feature");
    expect(await readFile(agentFile(repo, "commands.json"), "utf8")).toBe("live\n");
    expect(await readFile(agentFile(repo, "env.val"), "utf8")).toBe("v2\n");
  });
});
