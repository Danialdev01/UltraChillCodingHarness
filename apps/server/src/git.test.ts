import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathError } from "./files.js";
import { GitError, runGit } from "./git-exec.js";
import { SESSION_BRANCH_PREFIX, isReservedBranchName, isSessionBranch, sessionBranch } from "@ucch/protocol";
import { GitRefError, GitService, parseForEachRef, parseLog, parseNameStatusZ, parseStatusV2 } from "./git.js";

const PROJECT = "44444444-4444-4444-4444-444444444444";
const AUTHOR = { name: "Test", email: "test@example.com" };
const IDENTITY = ["-c", `user.name=${AUTHOR.name}`, "-c", `user.email=${AUTHOR.email}`];

let root: string;
let dir: string;
let git: GitService;

const sh = (argv: string[], cwd = dir) => runGit([...IDENTITY, ...argv], cwd, 20_000);

async function write(path: string, content: string, cwd = dir) {
  await mkdir(join(cwd, path, ".."), { recursive: true });
  await writeFile(join(cwd, path), content, "utf8");
}

async function commitAll(message: string, cwd = dir) {
  await sh(["add", "-A"], cwd);
  await sh(["commit", "--no-verify", "-q", "-m", message], cwd);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-git-"));
  dir = join(root, PROJECT);
  await mkdir(dir, { recursive: true });
  await sh(["init", "-q", "-b", "main"]);
  git = new GitService(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("parseStatusV2", () => {
  it("reads the branch header and every entry kind", () => {
    const raw = [
      "# branch.oid abc",
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 aaa bbb src/a.ts",
      "1 A. N... 000000 100644 100644 000 ccc new file.ts",
      "2 R. N... 100644 100644 100644 ddd ddd R100 renamed.ts\0old.ts",
      "u UU N... 100644 100644 100644 100644 eee fff ggg conflict.ts",
      "? notes.txt",
      "! ignored.log",
    ].join("\0");
    const parsed = parseStatusV2(raw + "\0");
    expect(parsed).toMatchObject({ branch: "main", upstream: "origin/main", ahead: 2, behind: 1, detached: false, unborn: false });
    expect(parsed.files).toEqual([
      { path: "src/a.ts", index: ".", worktree: "M", untracked: false, conflicted: false },
      { path: "new file.ts", index: "A", worktree: ".", untracked: false, conflicted: false },
      { path: "renamed.ts", origPath: "old.ts", index: "R", worktree: ".", untracked: false, conflicted: false },
      { path: "conflict.ts", index: "U", worktree: "U", untracked: false, conflicted: true, conflictKind: "UU" },
      { path: "notes.txt", index: ".", worktree: ".", untracked: true, conflicted: false },
    ]);
  });

  it("recognises a detached HEAD and an unborn branch", () => {
    expect(parseStatusV2("# branch.oid (initial)\0# branch.head main\0")).toMatchObject({ unborn: true, branch: "main" });
    expect(parseStatusV2("# branch.oid abc\0# branch.head (detached)\0")).toMatchObject({ detached: true, branch: null });
  });
});

describe("parseLog", () => {
  it("splits records and keeps a multi-line body", () => {
    const out = "aaa\0a\0p1 p2\0Ann\0ann@x\0" + "2025-01-01T00:00:00+00:00\0Subject\0line one\n\nline two\n\x1e\n" +
      "bbb\0b\0\0Bob\0bob@x\x002025-01-02T00:00:00+00:00\0Second\0\x1e\n";
    const commits = parseLog(out);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toMatchObject({ sha: "aaa", parents: ["p1", "p2"], authorName: "Ann", subject: "Subject", body: "line one\n\nline two" });
    expect(commits[1]).toMatchObject({ sha: "bbb", parents: [], body: "" });
  });
});

describe("parseForEachRef", () => {
  it("separates local and remote branches and drops origin/HEAD", () => {
    const out = [
      "refs/heads/main\0abc\0origin/main\x002025-01-01T00:00:00+00:00\0*",
      "refs/heads/feature\0def\0\x002025-01-02T00:00:00+00:00\0 ",
      "refs/remotes/origin/HEAD\0abc\0\x002025-01-01T00:00:00+00:00\0 ",
      "refs/remotes/origin/main\0abc\0\x002025-01-01T00:00:00+00:00\0 ",
    ].join("\n");
    const list = parseForEachRef(out);
    expect(list.current).toBe("main");
    expect(list.local.map((b) => b.name)).toEqual(["main", "feature"]);
    expect(list.local[0]).toMatchObject({ upstream: "origin/main", current: true });
    expect(list.local[1]).toMatchObject({ upstream: null, current: false });
    expect(list.remote.map((b) => b.name)).toEqual(["origin/main"]);
    expect(list.currentIsSession).toBe(false);
  });

  it("leaves sessions' ucch/* branches out, local and on any remote, but keeps the current one named", () => {
    const out = [
      "refs/heads/ucch/4288wdwogh82\0aaa\0\x002025-01-03T00:00:00+00:00\0*",
      "refs/heads/production\0bbb\0origin/production\x002025-01-02T00:00:00+00:00\0 ",
      "refs/heads/feature/ucch-ui\0ccc\0\x002025-01-02T00:00:00+00:00\0 ",
      "refs/remotes/origin/HEAD\0bbb\0\x002025-01-01T00:00:00+00:00\0 ",
      "refs/remotes/origin/production\0bbb\0\x002025-01-01T00:00:00+00:00\0 ",
      "refs/remotes/origin/ucch/ksst6fsvyto1\0ddd\0\x002025-01-01T00:00:00+00:00\0 ",
      "refs/remotes/upstream/ucch/jz7xxeaptrmv\0eee\0\x002025-01-01T00:00:00+00:00\0 ",
      "refs/remotes/upstream/develop\0fff\0\x002025-01-01T00:00:00+00:00\0 ",
    ].join("\n");
    const list = parseForEachRef(out);
    expect(list.current).toBe("ucch/4288wdwogh82");
    expect(list.currentIsSession).toBe(true);
    // `feature/ucch-ui` only has ucch in it; the prefix is `ucch/` at the start.
    expect(list.local.map((b) => b.name)).toEqual(["production", "feature/ucch-ui"]);
    expect(list.remote.map((b) => b.name)).toEqual(["origin/production", "upstream/develop"]);
  });
});

describe("isSessionBranch", () => {
  it("knows a session's branch by its prefix, locally and on a remote", () => {
    expect(SESSION_BRANCH_PREFIX).toBe("ucch/");
    expect(sessionBranch("abc")).toBe("ucch/abc");
    expect(isSessionBranch(sessionBranch("abc"))).toBe(true);
    expect(isSessionBranch("main")).toBe(false);
    expect(isSessionBranch("feature/ucch/x")).toBe(false);
    expect(isSessionBranch("origin/ucch/abc", true)).toBe(true);
    expect(isSessionBranch("origin/main", true)).toBe(false);
    // A local branch whose name only looks like a remote one is not a session's.
    expect(isSessionBranch("origin/ucch/abc")).toBe(false);
    expect(isReservedBranchName("ucch")).toBe(true);
    expect(isReservedBranchName("ucch/x")).toBe(true);
    expect(isReservedBranchName("ucchy")).toBe(false);
  });
});

describe("parseNameStatusZ", () => {
  it("reads renames as two paths", () => {
    expect(parseNameStatusZ("M\0a.ts\0R090\0old.ts\0new.ts\0D\0gone.ts\0")).toEqual([
      { path: "a.ts", status: "M" },
      { path: "new.ts", origPath: "old.ts", status: "R" },
      { path: "gone.ts", status: "D" },
    ]);
  });
});

describe("status", () => {
  it("describes an empty repository", async () => {
    const status = await git.status(PROJECT);
    expect(status).toMatchObject({ branch: "main", unborn: true, files: [], hasRemote: false, mergeInProgress: false });
  });

  it("lists staged, unstaged and untracked changes", async () => {
    await write("a.ts", "one\n");
    await commitAll("init");
    await write("a.ts", "two\n");
    await write("b.ts", "new\n");
    await write("c.ts", "staged\n");
    await sh(["add", "c.ts"]);
    const { files } = await git.status(PROJECT);
    expect(files).toHaveLength(3);
    expect(files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "a.ts", index: ".", worktree: "M" }),
        expect.objectContaining({ path: "b.ts", untracked: true }),
        expect.objectContaining({ path: "c.ts", index: "A", worktree: "." }),
      ]),
    );
  });
});

describe("status as a read", () => {
  it("leaves the index as it found it, even with stale stat data", async () => {
    await write("a.ts", "one\n");
    await commitAll("init");
    // The same content, a later mtime: a plain `git status` refreshes the
    // index's stat data and writes `.git/index` back.
    await utimes(join(dir, "a.ts"), new Date(), new Date(Date.now() + 60_000));
    const before = (await stat(join(dir, ".git", "index"))).mtimeMs;
    const { files } = await git.status(PROJECT);
    expect(files).toEqual([]);
    expect((await stat(join(dir, ".git", "index"))).mtimeMs).toBe(before);
  });
});

describe("stage, unstage, discard", () => {
  beforeEach(async () => {
    await write("a.ts", "one\n");
    await commitAll("init");
    await write("a.ts", "two\n");
    await write("b.ts", "new\n");
  });

  it("stages and unstages named paths", async () => {
    await git.stage(PROJECT, ["a.ts"]);
    let { files } = await git.status(PROJECT);
    expect(files.find((f) => f.path === "a.ts")).toMatchObject({ index: "M", worktree: "." });
    await git.unstage(PROJECT, ["a.ts"]);
    ({ files } = await git.status(PROJECT));
    expect(files.find((f) => f.path === "a.ts")).toMatchObject({ index: ".", worktree: "M" });
  });

  it("stages everything with `all`", async () => {
    await git.stage(PROJECT, "all");
    const { files } = await git.status(PROJECT);
    expect(files.every((f) => f.index !== "." && f.worktree === ".")).toBe(true);
  });

  it("unstages before the first commit", async () => {
    const fresh = join(root, "fresh");
    await mkdir(fresh);
    await sh(["init", "-q", "-b", "main"], fresh);
    await write("x.ts", "x\n", fresh);
    const service = new GitService(root);
    await service.stage("fresh", "all");
    expect((await service.status("fresh")).files[0]).toMatchObject({ index: "A" });
    await service.unstage("fresh", ["x.ts"]);
    expect((await service.status("fresh")).files[0]).toMatchObject({ untracked: true });
  });

  it("discards tracked changes and deletes untracked files", async () => {
    const changed = await git.discard(PROJECT, ["a.ts", "b.ts"]);
    expect(changed).toEqual(
      expect.arrayContaining([
        { path: "a.ts", change: "modified" },
        { path: "b.ts", change: "deleted" },
      ]),
    );
    expect(await readFile(join(dir, "a.ts"), "utf8")).toBe("one\n");
    await expect(readFile(join(dir, "b.ts"))).rejects.toThrow();
    expect((await git.status(PROJECT)).files).toEqual([]);
  });

  it("refuses a path outside the project", async () => {
    await expect(git.stage(PROJECT, ["../escape"])).rejects.toThrow(PathError);
    await expect(git.diff(PROJECT, "/etc/passwd", "worktree")).rejects.toThrow(PathError);
  });
});

describe("diff", () => {
  it("shows a working-tree patch, a staged patch and an untracked file", async () => {
    await write("a.ts", "one\n");
    await commitAll("init");
    await write("a.ts", "two\n");
    await write("b.ts", "new\n");
    const worktree = await git.diff(PROJECT, "a.ts", "worktree");
    expect(worktree).toMatchObject({ conflict: false, binary: false });
    expect(worktree.conflict === false && worktree.patch).toContain("-one\n+two");
    await git.stage(PROJECT, ["a.ts"]);
    const index = await git.diff(PROJECT, "a.ts", "index");
    expect(index.conflict === false && index.patch).toContain("+two");
    const untracked = await git.diff(PROJECT, "b.ts", "untracked");
    expect(untracked.conflict === false && untracked.patch).toContain("+new");
  });

  it("flags a binary file", async () => {
    await write("a.bin", "x");
    await commitAll("init");
    await writeFile(join(dir, "a.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    const diff = await git.diff(PROJECT, "a.bin", "worktree");
    expect(diff).toMatchObject({ conflict: false, binary: true, patch: "" });
  });
});

describe("headContent", () => {
  it("reads a file as HEAD has it, whatever the working copy now says", async () => {
    await write("src/a.ts", "one\ntwo\n");
    await commitAll("init");
    await write("src/a.ts", "changed\n");
    expect(await git.headContent(PROJECT, "src/a.ts")).toBe("one\ntwo\n");
  });

  it("keeps an empty file apart from a missing one", async () => {
    await write("empty.ts", "");
    await commitAll("init");
    expect(await git.headContent(PROJECT, "empty.ts")).toBe("");
    await write("new.ts", "fresh\n");
    expect(await git.headContent(PROJECT, "new.ts")).toBeNull();
  });

  it("answers null before the first commit and for a binary file", async () => {
    await write("a.ts", "x\n");
    expect(await git.headContent(PROJECT, "a.ts")).toBeNull();
    await writeFile(join(dir, "a.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    await commitAll("init");
    expect(await git.headContent(PROJECT, "a.bin")).toBeNull();
  });

  it("refuses a path outside the workspace", async () => {
    await expect(git.headContent(PROJECT, "../etc/passwd")).rejects.toBeInstanceOf(PathError);
  });
});

describe("commit and log", () => {
  it("returns an empty page before the first commit", async () => {
    expect(await git.log(PROJECT)).toEqual({ commits: [], hasMore: false, isShallow: false });
  });

  it("commits staged changes under the given identity and lists them", async () => {
    await write("a.ts", "one\n");
    await git.stage(PROJECT, "all");
    const { sha, branch } = await git.commit(PROJECT, { summary: "Add a", description: "Why not.\n" }, AUTHOR);
    expect(branch).toBe("main");
    const page = await git.log(PROJECT, { limit: 10 });
    expect(page.commits).toHaveLength(1);
    expect(page.commits[0]).toMatchObject({ sha, subject: "Add a", body: "Why not.", authorName: "Test", authorEmail: "test@example.com" });
    const detail = await git.show(PROJECT, sha);
    expect(detail.files).toEqual([{ path: "a.ts", status: "A" }]);
    const diff = await git.commitDiff(PROJECT, sha, "a.ts");
    expect(diff.conflict === false && diff.patch).toContain("+one");
  });

  it("pages with hasMore", async () => {
    for (let i = 0; i < 3; i++) {
      await write("a.ts", `${i}\n`);
      await commitAll(`c${i}`);
    }
    const first = await git.log(PROJECT, { limit: 2 });
    expect(first.commits.map((c) => c.subject)).toEqual(["c2", "c1"]);
    expect(first.hasMore).toBe(true);
    const second = await git.log(PROJECT, { skip: 2, limit: 2 });
    expect(second.commits.map((c) => c.subject)).toEqual(["c0"]);
    expect(second.hasMore).toBe(false);
  });

  it("fails with nothing to commit", async () => {
    await write("a.ts", "one\n");
    await commitAll("init");
    await expect(git.commit(PROJECT, { summary: "empty" }, AUTHOR)).rejects.toThrow(GitError);
  });

  it("rejects a malformed sha", async () => {
    await expect(git.show(PROJECT, "--output=x")).rejects.toThrow(GitRefError);
  });
});

describe("branches", () => {
  beforeEach(async () => {
    await write("a.ts", "one\n");
    await commitAll("init");
  });

  it("creates, lists and switches branches, reporting changed paths", async () => {
    await git.createBranch(PROJECT, "feature");
    await write("f.ts", "feature\n");
    await commitAll("feature work");
    let list = await git.branches(PROJECT);
    expect(list.current).toBe("feature");
    expect(list.local.map((b) => b.name).sort()).toEqual(["feature", "main"]);

    const changed = await git.checkout(PROJECT, "main");
    expect(changed).toEqual([{ path: "f.ts", change: "deleted" }]);
    list = await git.branches(PROJECT);
    expect(list.current).toBe("main");
  });

  it("refuses a branch name that looks like an option", async () => {
    await expect(git.createBranch(PROJECT, "--force")).rejects.toThrow(GitRefError);
    await expect(git.checkout(PROJECT, "a..b")).rejects.toThrow(GitRefError);
  });

  it("refuses to create a branch under the sessions' reserved ucch/ prefix", async () => {
    await expect(git.createBranch(PROJECT, "ucch/test")).rejects.toThrow(/reserved for UCCH session branches/);
    await expect(git.createBranch(PROJECT, "ucch")).rejects.toThrow(/reserved for UCCH session branches/);
    expect((await git.branches(PROJECT)).current).toBe("main");
  });

  it("lists a repository with a non-main default and session worktrees without the sessions' branches", async () => {
    await sh(["branch", "-m", "main", "production"]);
    await sh(["branch", "develop"]);
    await sh(["branch", "ucch/aaaaaaaaaaaa"]);
    await sh(["branch", "ucch/bbbbbbbbbbbb"]);
    const list = await git.branches(PROJECT);
    expect(list.current).toBe("production");
    expect(list.currentIsSession).toBe(false);
    expect(list.local.map((b) => b.name).sort()).toEqual(["develop", "production"]);
  });
});

describe("conflicts", () => {
  beforeEach(async () => {
    await write("a.ts", "base\n");
    await commitAll("init");
    await sh(["switch", "-q", "-c", "other"]);
    await write("a.ts", "theirs\n");
    await commitAll("theirs");
    await sh(["switch", "-q", "main"]);
    await write("a.ts", "ours\n");
    await commitAll("ours");
    await runGit([...IDENTITY, "merge", "other"], dir, 20_000, { okExitCodes: [0, 1] });
  });

  it("reports the merge and the conflicted file with its markers", async () => {
    const status = await git.status(PROJECT);
    expect(status.mergeInProgress).toBe(true);
    expect(status.files).toEqual([expect.objectContaining({ path: "a.ts", conflicted: true, conflictKind: "UU" })]);
    const diff = await git.diff(PROJECT, "a.ts", "worktree");
    expect(diff.conflict).toBe(true);
    expect(diff.conflict && diff.content).toContain("<<<<<<<");
  });

  it("resolves with theirs and lets the merge commit", async () => {
    await git.resolve(PROJECT, "a.ts", "theirs");
    expect(await readFile(join(dir, "a.ts"), "utf8")).toBe("theirs\n");
    const status = await git.status(PROJECT);
    expect(status.files.some((f) => f.conflicted)).toBe(false);
    expect(status.files[0]).toMatchObject({ path: "a.ts", index: "M" });
    await git.commit(PROJECT, { summary: "merge" }, AUTHOR);
    expect((await git.status(PROJECT)).mergeInProgress).toBe(false);
  });

  it("resolves with ours", async () => {
    await git.resolve(PROJECT, "a.ts", "ours");
    expect(await readFile(join(dir, "a.ts"), "utf8")).toBe("ours\n");
  });

  it("shows a merge commit against its first parent", async () => {
    await git.resolve(PROJECT, "a.ts", "theirs");
    const { sha } = await git.commit(PROJECT, { summary: "merge" }, AUTHOR);
    const detail = await git.show(PROJECT, sha);
    expect(detail.commit.parents).toHaveLength(2);
    expect(detail.files).toEqual([{ path: "a.ts", status: "M" }]);
    const diff = await git.commitDiff(PROJECT, sha, "a.ts");
    expect(diff.conflict === false && diff.patch).toContain("-ours\n+theirs");
  });

  it("aborts the merge", async () => {
    const changed = await git.abortMerge(PROJECT);
    expect(changed).toEqual([{ path: "a.ts", change: "modified" }]);
    const status = await git.status(PROJECT);
    expect(status.mergeInProgress).toBe(false);
    expect(status.files).toEqual([]);
    expect(await readFile(join(dir, "a.ts"), "utf8")).toBe("ours\n");
  });
});

describe("with a remote", () => {
  let bare: string;
  const CLONE = "55555555-5555-5555-5555-555555555555";
  let clone: string;

  beforeEach(async () => {
    // A bare origin seeded from the working repo, then a shallow clone of it
    // the way `CloneReactor` makes one.
    await write("a.ts", "one\n");
    await commitAll("init");
    await write("a.ts", "two\n");
    await commitAll("second");
    bare = join(root, "origin.git");
    await runGit(["clone", "-q", "--bare", dir, bare], root, 20_000);
    clone = join(root, CLONE);
    await runGit(["clone", "-q", "--depth", "1", "--", `file://${bare}`, clone], root, 20_000);
  });

  it("knows the upstream, shallowness and last fetch", async () => {
    const status = await git.status(CLONE);
    expect(status).toMatchObject({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, isShallow: true, hasRemote: true });
    expect((await git.log(CLONE)).commits).toHaveLength(1);
    await git.fetch(CLONE, null, { unshallow: true });
    const after = await git.status(CLONE);
    expect(after.isShallow).toBe(false);
    expect(after.lastFetchedAt).not.toBeNull();
    expect((await git.log(CLONE)).commits).toHaveLength(2);
  });

  it("counts ahead, pushes, and publishes a new branch", async () => {
    await write("b.ts", "b\n", clone);
    await commitAll("local", clone);
    expect((await git.status(CLONE)).ahead).toBe(1);
    const pushed = await git.push(CLONE, null);
    expect(pushed.branch).toBe("main");
    expect((await git.status(CLONE)).ahead).toBe(0);

    await git.createBranch(CLONE, "topic");
    expect((await git.status(CLONE)).upstream).toBeNull();
    await git.push(CLONE, null);
    expect((await git.status(CLONE)).upstream).toBe("origin/topic");
    const remote = (await git.branches(CLONE)).remote.map((b) => b.name);
    expect(remote).toContain("origin/topic");
  });

  it("counts behind and pulls", async () => {
    await write("c.ts", "c\n");
    await commitAll("upstream");
    await sh(["push", "-q", bare, "main"]);
    await git.fetch(CLONE, null);
    expect((await git.status(CLONE)).behind).toBe(1);
    const result = await git.pull(CLONE, null, AUTHOR);
    expect(result.conflicts).toBe(false);
    expect(result.changed).toEqual([{ path: "c.ts", change: "added" }]);
    expect((await git.status(CLONE)).behind).toBe(0);
  });

  it("pulls into the selected session worktree while preserving the project checkout", async () => {
    const tree = join(root, ".worktrees", CLONE, "session-one");
    await mkdir(join(tree, ".."), { recursive: true });
    await sh(["worktree", "add", "-b", "ucch/session-one", tree, "origin/main"], clone);
    await sh(["branch", "--set-upstream-to=origin/main", "ucch/session-one"], tree);
    await write("session-update.ts", "from origin\n");
    await commitAll("upstream update");
    await sh(["push", "-q", bare, "main"]);
    const target = { projectId: CLONE, tree };
    expect((await git.pull(target, null, AUTHOR)).conflicts).toBe(false);
    expect(await readFile(join(tree, "session-update.ts"), "utf8")).toBe("from origin\n");
    await expect(stat(join(clone, "session-update.ts"))).rejects.toThrow();
    expect((await git.status(target)).behind).toBe(0);
    expect((await git.status(CLONE)).behind).toBe(1);
  });

  it("reports a conflicting pull as conflicts rather than failing", async () => {
    await write("a.ts", "upstream\n");
    await commitAll("upstream");
    await sh(["push", "-q", bare, "main"]);
    await write("a.ts", "local\n", clone);
    await commitAll("local", clone);
    const result = await git.pull(CLONE, null, AUTHOR);
    expect(result.conflicts).toBe(true);
    expect(result.changed).toContainEqual({ path: "a.ts", change: "modified" });
    const status = await git.status(CLONE);
    expect(status.mergeInProgress).toBe(true);
    expect(status.files[0]).toMatchObject({ path: "a.ts", conflicted: true });
  });

  it("surfaces a pull blocked by local edits instead of reporting success", async () => {
    await write("a.ts", "upstream\n");
    await commitAll("upstream");
    await sh(["push", "-q", bare, "main"]);
    await write("a.ts", "unsaved local work\n", clone);
    await expect(git.pull(CLONE, null, AUTHOR)).rejects.toThrow(/would be overwritten/);
    expect(await readFile(join(clone, "a.ts"), "utf8")).toBe("unsaved local work\n");
    expect((await git.status(CLONE)).mergeInProgress).toBe(false);
  });

  it("merges diverged branches without an editor even with pull.ff=only configured", async () => {
    await write("remote.ts", "remote\n");
    await commitAll("remote");
    await sh(["push", "-q", bare, "main"]);
    await write("local.ts", "local\n", clone);
    await commitAll("local", clone);
    await sh(["config", "pull.ff", "only"], clone);
    expect((await git.pull(CLONE, null, AUTHOR)).conflicts).toBe(false);
    expect(await readFile(join(clone, "remote.ts"), "utf8")).toBe("remote\n");
    expect(await readFile(join(clone, "local.ts"), "utf8")).toBe("local\n");
    expect((await git.status(CLONE)).behind).toBe(0);
  });

  it("checks out a remote branch as a tracking local one", async () => {
    await sh(["switch", "-q", "-c", "remote-only"]);
    await write("r.ts", "r\n");
    await commitAll("remote branch");
    await sh(["push", "-q", bare, "remote-only"]);
    await git.fetch(CLONE, null);
    const changed = await git.checkout(CLONE, "origin/remote-only", true);
    expect(changed).toEqual([{ path: "r.ts", change: "added" }]);
    expect((await git.status(CLONE))).toMatchObject({ branch: "remote-only", upstream: "origin/remote-only" });
  });
});

describe("connectRemote", () => {
  let bare: string;

  beforeEach(async () => {
    // A repository started here, with its own history, about to be pointed
    // at a remote that was started elsewhere.
    await write("local.ts", "local\n");
    await commitAll("started here");
    bare = join(root, "origin.git");
    await runGit(["init", "-q", "--bare", "-b", "main", bare], root, 20_000);
  });

  async function seedRemote(files: Record<string, string>, branch = "main") {
    const seed = join(root, "seed");
    await runGit(["clone", "-q", bare, seed], root, 20_000);
    await sh(["switch", "-q", "-C", branch], seed);
    for (const [path, content] of Object.entries(files)) await write(path, content, seed);
    await commitAll("started there", seed);
    await sh(["push", "-q", "origin", `HEAD:${branch}`], seed);
    await sh(["symbolic-ref", "HEAD", `refs/heads/${branch}`], bare);
    await rm(seed, { recursive: true, force: true });
  }

  it("adds origin and leaves an empty remote to the push", async () => {
    const result = await git.connectRemote(PROJECT, `file://${bare}`, null, AUTHOR);
    expect(result).toEqual({ mergedFrom: null, conflicts: false, changed: [] });
    expect(await git.remoteUrl(PROJECT)).toBe(`file://${bare}`);
    expect(await git.status(PROJECT)).toMatchObject({ hasRemote: true, upstream: null, branch: "main" });
    const pushed = await git.push(PROJECT, null);
    expect(pushed.branch).toBe("main");
    expect((await git.status(PROJECT)).upstream).toBe("origin/main");
  });

  it("merges the remote's same-named branch and tracks it", async () => {
    await seedRemote({ "README.md": "hello\n" });
    const result = await git.connectRemote(PROJECT, `file://${bare}`, null, AUTHOR);
    expect(result.mergedFrom).toBe("origin/main");
    expect(result.conflicts).toBe(false);
    expect(result.changed).toEqual([{ path: "README.md", change: "added" }]);
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("hello\n");
    expect(await git.status(PROJECT)).toMatchObject({ upstream: "origin/main", ahead: 2, behind: 0, mergeInProgress: false });
  });

  it("merges the remote's default branch when ours is not there", async () => {
    await seedRemote({ "README.md": "hello\n" }, "master");
    const result = await git.connectRemote(PROJECT, `file://${bare}`, null, AUTHOR);
    expect(result.mergedFrom).toBe("origin/master");
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("hello\n");
    // Not tracked: a push publishes `main` beside `master`.
    expect((await git.status(PROJECT)).upstream).toBeNull();
  });

  it("leaves a conflicting merge for the resolver", async () => {
    await seedRemote({ "local.ts": "theirs\n" });
    const result = await git.connectRemote(PROJECT, `file://${bare}`, null, AUTHOR);
    expect(result.mergedFrom).toBe("origin/main");
    expect(result.conflicts).toBe(true);
    const status = await git.status(PROJECT);
    expect(status.mergeInProgress).toBe(true);
    expect(status.files[0]).toMatchObject({ path: "local.ts", conflicted: true });
    await git.resolve(PROJECT, "local.ts", "ours");
    await git.commit(PROJECT, { summary: "merge" }, AUTHOR);
    expect((await git.status(PROJECT)).mergeInProgress).toBe(false);
  });

  it("takes the remote away again when it cannot be fetched", async () => {
    await expect(git.connectRemote(PROJECT, `file://${root}/nowhere.git`, null, AUTHOR)).rejects.toThrow(GitError);
    expect(await git.remoteUrl(PROJECT)).toBeNull();
    expect((await git.status(PROJECT)).hasRemote).toBe(false);
  });

  it("refuses a second origin and a transport git would run", async () => {
    await expect(git.connectRemote(PROJECT, "ext::sh -c whoami", null, AUTHOR)).rejects.toThrow(/transport/);
    await git.connectRemote(PROJECT, `file://${bare}`, null, AUTHOR);
    await expect(git.connectRemote(PROJECT, `file://${bare}`, null, AUTHOR)).rejects.toThrow(/already exists/);
  });
});

describe("setRemoteUrl and removeRemote", () => {
  beforeEach(async () => {
    await write("a.txt", "a\n");
    await commitAll("first");
  });

  it("moves origin without touching the history", async () => {
    await sh(["remote", "add", "origin", "https://example.com/old.git"]);
    const head = (await sh(["rev-parse", "HEAD"])).trim();
    await git.setRemoteUrl(PROJECT, "https://example.com/new.git");
    expect(await git.remoteUrl(PROJECT)).toBe("https://example.com/new.git");
    expect((await sh(["rev-parse", "HEAD"])).trim()).toBe(head);
  });

  it("refuses a transport it does not allow", async () => {
    await sh(["remote", "add", "origin", "https://example.com/old.git"]);
    await expect(git.setRemoteUrl(PROJECT, "ext::sh -c whoami")).rejects.toThrow(/transport/);
    expect(await git.remoteUrl(PROJECT)).toBe("https://example.com/old.git");
  });

  it("forgets origin and keeps the commits", async () => {
    await sh(["remote", "add", "origin", "https://example.com/old.git"]);
    await git.removeRemote(PROJECT);
    expect(await git.remoteUrl(PROJECT)).toBeNull();
    expect((await git.status(PROJECT)).hasRemote).toBe(false);
    expect((await sh(["log", "--format=%s"])).trim()).toBe("first");
  });

  it("cannot move or remove a remote that is not there", async () => {
    await expect(git.setRemoteUrl(PROJECT, "https://example.com/new.git")).rejects.toThrow(GitError);
    await expect(git.removeRemote(PROJECT)).rejects.toThrow(GitError);
  });
});

describe("merge", () => {
  beforeEach(async () => {
    await write("a.ts", "one\n");
    await commitAll("init");
    await sh(["switch", "-q", "-c", "feature"]);
    await write("f.ts", "feature\n");
    await commitAll("feature work");
    await sh(["switch", "-q", "main"]);
  });

  it("merges a branch in with a merge commit, reporting the paths it brought", async () => {
    const result = await git.merge(PROJECT, "feature", AUTHOR);
    expect(result).toEqual({ conflicts: false, changed: [{ path: "f.ts", change: "added" }] });
    const parents = (await sh(["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(" ");
    expect(parents).toHaveLength(3);
  });

  it("squashes a branch into one ordinary commit", async () => {
    await git.merge(PROJECT, "feature", AUTHOR, { squash: true });
    expect((await sh(["log", "-1", "--format=%s"])).trim()).toBe("Squashed merge of feature");
    expect((await sh(["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(" ")).toHaveLength(2);
    expect((await git.status(PROJECT)).files).toEqual([]);
  });

  it("leaves a conflict for the resolver", async () => {
    await write("f.ts", "main's own\n");
    await commitAll("clash");
    const result = await git.merge(PROJECT, "feature", AUTHOR);
    expect(result.conflicts).toBe(true);
    expect((await git.status(PROJECT)).mergeInProgress).toBe(true);
  });

  it("refuses a name that reads as an option", async () => {
    await expect(git.merge(PROJECT, "--abort", AUTHOR)).rejects.toThrow(GitRefError);
  });
});

describe("GitService.changes", () => {
  it("counts committed, uncommitted and new lines since the branch left origin/main", async () => {
    await write("a.txt", "one\ntwo\nthree\n");
    await commitAll("base");
    // The base as a remote-tracking ref: what a clone's `origin/main` would be.
    await sh(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    await sh(["switch", "-q", "-c", "work"]);
    await write("a.txt", "one\n2\nthree\nfour\n");
    await commitAll("committed edit");
    await write("a.txt", "one\n2\nthree\nfour\nfive\n");
    await write("new/b.txt", "x\ny\n");
    expect(await git.changes(PROJECT)).toEqual({ base: "origin/main", added: 5, removed: 1, files: 2 });
  });

  it("falls back to uncommitted work against HEAD with no remote", async () => {
    await write("a.txt", "one\n");
    await commitAll("base");
    await write("a.txt", "uno\n");
    expect(await git.changes(PROJECT)).toEqual({ base: "HEAD", added: 1, removed: 1, files: 1 });
  });
});

describe("GitService.commitPreview", () => {
  it("describes over 600 staged files whose whole diff is more than git's output may be", async () => {
    const body = `${"x".repeat(99)}\n`.repeat(140);
    await mkdir(join(dir, "src"));
    await Promise.all(
      Array.from({ length: 615 }, (_, i) => writeFile(join(dir, "src", `f${String(i).padStart(3, "0")}.txt`), body)),
    );
    await sh(["add", "-A"]);
    const preview = await git.commitPreview(PROJECT);
    expect(preview).toMatchObject({ staged: true, truncated: true, untracked: [] });
    expect(preview.patch).toContain("diff --git a/src/f000.txt b/src/f000.txt");
    expect(preview.patch.length).toBe(60_000);
    const lines = preview.stat.split("\n");
    expect(lines).toHaveLength(301);
    expect(lines[0]).toBe("src/f000.txt | +140 -0");
    expect(lines.at(-1)).toBe("615 files changed, +86100 -0 (only the first 300 are listed)");
  });

  it("leaves one huge file out of the patch, and still names it", async () => {
    await write("huge.txt", `${"x".repeat(99)}\n`.repeat(90_000));
    await write("small.txt", "one\n");
    await sh(["add", "-A"]);
    const preview = await git.commitPreview(PROJECT);
    expect(preview.truncated).toBe(true);
    expect(preview.stat).toBe("huge.txt | +90000 -0\nsmall.txt | +1 -0\n2 files changed, +90001 -0");
    expect(preview.patch).toContain("b/small.txt");
    expect(preview.patch).not.toContain("huge.txt");
  });

  it("goes on with the file list when even the chosen patch is too large", async () => {
    await write("app.min.js", "x".repeat(9 * 1024 * 1024));
    await sh(["add", "-A"]);
    const preview = await git.commitPreview(PROJECT);
    expect(preview).toMatchObject({ staged: true, patch: "", truncated: true });
    expect(preview.stat).toContain("app.min.js | +1 -0");
  });

  it("takes the smallest files first, up to the budget of changed lines", async () => {
    for (let i = 0; i < 5; i++) await write(`a${i}.txt`, "line\n".repeat(500));
    await write("exactly.txt", "line\n".repeat(499));
    await write("over.txt", "line\n".repeat(501));
    await write("z.txt", "one\n");
    await sh(["add", "-A"]);
    const { patch, truncated } = await git.commitPreview(PROJECT);
    expect([...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1])).toEqual([
      "a0.txt",
      "a1.txt",
      "a2.txt",
      "exactly.txt",
      "z.txt",
    ]);
    expect(truncated).toBe(true);
  });

  it("shows the start of the smallest text file when every one is over the limits", async () => {
    await writeFile(join(dir, "logo.png"), Buffer.from([0, 1, 2, 0, 255]));
    await write("bigger.txt", "line\n".repeat(900));
    await write("only.txt", `${"y".repeat(199)}\n`.repeat(501));
    await sh(["add", "-A"]);
    const { patch, truncated } = await git.commitPreview(PROJECT);
    expect(patch).toMatch(/^diff --git a\/only\.txt b\/only\.txt\n/);
    expect(patch).toHaveLength(60_000);
    expect(patch).not.toContain("bigger.txt");
    expect(truncated).toBe(true);
  });

  it("keeps the small files' patches when a minified giant beside them cannot be read", async () => {
    await write("app.min.js", "x".repeat(9 * 1024 * 1024));
    await write("a.txt", "one\n");
    await write("z.txt", "two\nthree\n");
    await sh(["add", "-A"]);
    const { patch, stat, truncated } = await git.commitPreview(PROJECT);
    expect(patch).toContain("b/a.txt");
    expect(patch).toContain("+two\n+three\n");
    expect(patch).not.toContain("app.min.js");
    expect(stat).toContain("app.min.js | +1 -0");
    expect(truncated).toBe(true);
  });

  it("gives one long line no more than a third of the patch when there are other files", async () => {
    await write("app.min.js", "x".repeat(200_000));
    await write("b.min.js", "x".repeat(200_000));
    await write("c.min.js", "x".repeat(200_000));
    await write("z.txt", "small\n");
    await sh(["add", "-A"]);
    const { patch, truncated } = await git.commitPreview(PROJECT);
    expect(patch.length).toBeLessThanOrEqual(60_000);
    expect(patch).toContain("+small\n");
    expect(patch).toMatch(/^diff --git a\/app\.min\.js/m);
    expect(patch).toMatch(/^diff --git a\/b\.min\.js/m);
    expect(/x+/.exec(patch.replaceAll("index", ""))![0].length).toBeLessThanOrEqual(20_000);
    expect(truncated).toBe(true);
  });

  it("does not cut a long file when everything fits", async () => {
    await write("long.txt", "x".repeat(40_000));
    await write("z.txt", "small\n");
    await sh(["add", "-A"]);
    const { patch, truncated } = await git.commitPreview(PROJECT);
    expect(patch).toContain("x".repeat(40_000));
    expect(patch).toContain("+small\n");
    expect(truncated).toBe(false);
  });

  it("names binary files without a patch", async () => {
    await writeFile(join(dir, "logo.png"), Buffer.from([0, 1, 2, 0, 255]));
    await sh(["add", "-A"]);
    expect(await git.commitPreview(PROJECT)).toEqual({
      staged: true,
      stat: "logo.png | binary\n1 file changed, +0 -0",
      patch: "",
      truncated: true,
      untracked: [],
    });
  });

  it("shows a rename as a rename", async () => {
    await write("old.txt", "one\ntwo\nthree\nfour\nfive\n");
    await write("other.txt", "x\n");
    await commitAll("base");
    await sh(["mv", "old.txt", "new.txt"]);
    await write("new.txt", "one\ntwo\nthree\nfour\n5\n");
    await write("other.txt", "y\n");
    await sh(["add", "-A"]);
    const preview = await git.commitPreview(PROJECT);
    expect(preview.stat).toBe("old.txt => new.txt | +1 -1\nother.txt | +1 -1\n2 files changed, +2 -2");
    expect(preview.patch).toContain("rename from old.txt\nrename to new.txt");
    expect(preview.patch).toContain("b/other.txt");
    expect(preview.truncated).toBe(false);
  });

  it("reads file names as names, not as patterns", async () => {
    await write(":(top)a[1].txt", "odd\n");
    // What the name above would match, were it a pattern.
    await write("a1.txt", "line\n".repeat(501));
    await write("*", "star\n");
    await sh(["add", "-A"]);
    const { patch, stat, truncated } = await git.commitPreview(PROJECT);
    expect(stat).toContain(":(top)a[1].txt | +1 -0");
    expect(patch).toContain("+odd");
    expect(patch).toContain("+star");
    expect(patch).not.toContain("a1.txt");
    expect(truncated).toBe(true);
  });

  it("keeps a name with a line break on one line of the list", async () => {
    await write("two\nlines.txt", "one\n");
    await sh(["add", "-A"]);
    expect((await git.commitPreview(PROJECT)).stat).toBe('"two\\nlines.txt" | +1 -0\n1 file changed, +1 -0');
  });

  it("gives every uncommitted change and the untracked names when nothing is staged", async () => {
    await write("a.txt", "one\n");
    await commitAll("base");
    await write("a.txt", "two\n");
    await write("new.txt", "fresh\n");
    const preview = await git.commitPreview(PROJECT);
    expect(preview).toMatchObject({ staged: false, truncated: false, untracked: ["new.txt"] });
    expect(preview.stat).toBe("a.txt | +1 -1\n1 file changed, +1 -1");
    expect(preview.patch).toContain("-one\n+two\n");
  });

  it("lists a conflicted file once", async () => {
    await write("a.txt", "base\n");
    await commitAll("base");
    await sh(["switch", "-q", "-c", "side"]);
    await write("a.txt", "side\n");
    await commitAll("side");
    await sh(["switch", "-q", "main"]);
    await write("a.txt", "main\n");
    await commitAll("main");
    await runGit([...IDENTITY, "merge", "side"], dir, 20_000, { okExitCodes: [0, 1] });
    expect((await git.commitPreview(PROJECT)).stat).toMatch(/^a\.txt \| .*\n1 file changed, /);
  });

  it("is empty when nothing changed, in a repository with no commits too", async () => {
    const nothing = { staged: false, stat: "", patch: "", truncated: false, untracked: [] };
    expect(await git.commitPreview(PROJECT)).toEqual(nothing);
    await sh(["commit", "-q", "--allow-empty", "-m", "base"]);
    expect(await git.commitPreview(PROJECT)).toEqual(nothing);
  });

  it("passes on git's own reason when the changes cannot be listed", async () => {
    await rm(join(dir, ".git"), { recursive: true });
    await expect(git.commitPreview(PROJECT)).rejects.toThrow(/not a git repository/);
  });
});
