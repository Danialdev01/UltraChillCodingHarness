import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostExecutor } from "@ucch/agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkpointRuns, pruneCheckpoints, recordCheckpoint, snapshotCommit, treeFingerprint } from "./checkpoint.js";

/** Hidden-ref checkpoints (plan15 L1): the branch, the index and the work tree are never touched. */
describe("run checkpoints", () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim();
  const executor = () => new HostExecutor(repo);
  const RUN = "11111111-2222-4333-8444-555555555555";

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "ucch-checkpoint-"));
    git("init", "-q");
    await writeFile(join(repo, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it("keeps a dirty tree under refs/ucch/runs/<runId>/<index>, leaving branch, index and tree alone", async () => {
    await writeFile(join(repo, "a.txt"), "two\n");
    git("add", "a.txt");
    await writeFile(join(repo, "a.txt"), "three\n");
    const head = git("rev-parse", "HEAD");
    const branch = git("symbolic-ref", "HEAD");
    const status = git("status", "--porcelain");
    const staged = git("diff", "--cached");

    const sha = await recordCheckpoint(executor(), RUN, 2);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(sha).not.toBe(head);
    expect(git("rev-parse", `refs/ucch/runs/${RUN}/2`)).toBe(sha);
    expect(git("show", `${sha}:a.txt`)).toBe("three");

    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("symbolic-ref", "HEAD")).toBe(branch);
    expect(git("status", "--porcelain")).toBe(status);
    expect(git("diff", "--cached")).toBe(staged);
    expect(git("stash", "list")).toBe("");
  });

  it("checkpoints HEAD itself when the tree is clean", async () => {
    expect(await snapshotCommit(executor())).toBe(git("rev-parse", "HEAD"));
    expect(await recordCheckpoint(executor(), RUN, 1)).toBe(git("rev-parse", "HEAD"));
  });

  it("fingerprints the tree with untracked files, and only changes when the tree does", async () => {
    const first = await treeFingerprint(executor());
    expect(await treeFingerprint(executor())).toBe(first);
    await writeFile(join(repo, "new.txt"), "new\n");
    const second = await treeFingerprint(executor());
    expect(second).not.toBe(first);
    expect(git("status", "--porcelain")).toBe("?? new.txt");
    expect(git("diff", "--cached")).toBe("");
    // Ignored files are not the work.
    await writeFile(join(repo, ".gitignore"), "build/\n");
    const third = await treeFingerprint(executor());
    await execFileSync("mkdir", ["-p", join(repo, "build")]);
    await writeFile(join(repo, "build", "out.js"), "x");
    expect(await treeFingerprint(executor())).toBe(third);
  });

  it("prunes a run's refs and lists the runs that have some", async () => {
    await recordCheckpoint(executor(), RUN, 1);
    await writeFile(join(repo, "a.txt"), "two\n");
    await recordCheckpoint(executor(), RUN, 2);
    expect(await checkpointRuns(executor())).toEqual([RUN]);
    expect(await pruneCheckpoints(executor(), RUN)).toBe(2);
    expect(git("for-each-ref", "refs/ucch/")).toBe("");
    expect(await checkpointRuns(executor())).toEqual([]);
  });

  it("answers null outside a repository", async () => {
    const plain = await mkdtemp(join(tmpdir(), "ucch-checkpoint-plain-"));
    try {
      expect(await recordCheckpoint(new HostExecutor(plain), RUN, 1)).toBeNull();
      expect(await treeFingerprint(new HostExecutor(plain))).toBeNull();
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});
