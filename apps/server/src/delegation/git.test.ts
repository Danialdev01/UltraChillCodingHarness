import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClone, snapshotCommit } from "../nodes/repo-transfer.js";
import { setNativeFolder } from "../trees.js";
import { bundleHead, bundleOf, digestOf, inboxOf, MissingCommits, pieceOf, receive, rootsOf, takeResult, tipsOf, Upload } from "./git.js";

const run = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let root: string;
const project = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-delegated-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function commit(dir: string, name: string, text: string): Promise<string> {
  await writeFile(join(dir, name), text);
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", name);
  return run(dir, "rev-parse", "HEAD");
}

/** Two copies of one repository: the laptop's, and the server's project. */
async function pair() {
  const laptop = join(root, "laptop");
  const ws = join(root, "ws");
  const repo = join(ws, project);
  await mkdir(laptop);
  await mkdir(ws);
  run(laptop, "init", "-qb", "main");
  await commit(laptop, "big.txt", "x".repeat(200_000) + Math.random());
  run(root, "clone", "-q", laptop, repo);
  return { laptop, ws, repo };
}

describe("the commits of delegated work", () => {
  it("sends only what the other side lacks, uncommitted edits included, and leaves the project alone", async () => {
    const { laptop, ws, repo } = await pair();
    await commit(laptop, "a.txt", "one");
    await writeFile(join(laptop, "a.txt"), "edited, not committed");
    const sha = await snapshotCommit(laptop, "work in progress");
    const before = run(repo, "for-each-ref");

    const file = join(root, "out.bundle");
    const made = await bundleOf({ repo: laptop, sha, have: await tipsOf(repo, inboxOf(ws, project)), file });
    expect(made!.bytes).toBeLessThan(5_000);
    const got = await receive({ workspaceRoot: ws, projectId: project, id, file, sha });
    expect(run(got.from, "show", `${sha}:a.txt`)).toBe("edited, not committed");
    expect(run(repo, "for-each-ref")).toBe(before);
    expect(run(repo, "status", "--porcelain")).toBe("");

    // A session is a clone that stands by itself.
    const tree = join(ws, ".worktrees", project, "abc");
    await createClone({ from: got.from, tree, sha, branch: "ucch/abc", baseBranch: "main", remoteOf: repo });
    expect(await readFile(join(tree, "a.txt"), "utf8")).toBe("edited, not committed");
    expect(run(tree, "remote", "get-url", "origin")).toBe(laptop);
    await rm(got.from, { recursive: true, force: true });
    run(tree, "fsck");

    // Its result comes back as one branch.
    const head = await commit(tree, "b.txt", "made there");
    const back = join(root, "back.bundle");
    await bundleOf({ repo: tree, sha: head, have: [sha], file: back });
    await takeResult({ repo: laptop, file: back, sha: head, branch: "ucch/result" });
    expect(run(laptop, "rev-parse", "ucch/result")).toBe(head);
    expect(run(laptop, "for-each-ref", "refs/ucch")).toBe("");
    expect(await readFile(join(laptop, "a.txt"), "utf8")).toBe("edited, not committed");
  });

  it("sends nothing when the other side has it all, and less the second time", async () => {
    const { laptop, ws, repo } = await pair();
    const inbox = inboxOf(ws, project);
    const head = run(laptop, "rev-parse", "HEAD");
    expect(await bundleOf({ repo: laptop, sha: head, have: await tipsOf(repo, inbox), file: join(root, "none") })).toBeNull();
    await receive({ workspaceRoot: ws, projectId: project, id, file: null, sha: head });

    const one = await commit(laptop, "more.txt", "y".repeat(100_000) + Math.random());
    const first = join(root, "1.bundle");
    await bundleOf({ repo: laptop, sha: one, have: await tipsOf(repo, inbox), file: first });
    await receive({ workspaceRoot: ws, projectId: project, id, file: first, sha: one });
    const two = await commit(laptop, "tiny.txt", "z");
    const second = await bundleOf({ repo: laptop, sha: two, have: await tipsOf(repo, inbox), file: join(root, "2.bundle") });
    expect((await bundleHead(join(root, "2.bundle"))).needs).toContain(one);
    expect(second!.bytes).toBeLessThan(2_000);
  });

  it("asks for everything when what a bundle builds on is not here", async () => {
    const { laptop, ws, repo } = await pair();
    const hidden = await commit(laptop, "a.txt", "one");
    const sha = await commit(laptop, "b.txt", "two");
    const file = join(root, "part.bundle");
    await bundleOf({ repo: laptop, sha, have: [hidden], file });
    await expect(receive({ workspaceRoot: ws, projectId: project, id, file, sha })).rejects.toBeInstanceOf(MissingCommits);
    await bundleOf({ repo: laptop, sha, have: [], file });
    await receive({ workspaceRoot: ws, projectId: project, id, file, sha });
    expect(run(repo, "status", "--porcelain")).toBe("");
  });

  it("refuses a bundle that is not what was announced, or carries more than one ref", async () => {
    const { laptop, ws } = await pair();
    const sha = await commit(laptop, "a.txt", "one");
    const file = join(root, "x.bundle");
    await bundleOf({ repo: laptop, sha, have: [], file });
    await expect(takeResult({ repo: join(ws, project), file, sha: "0".repeat(40), branch: "ucch/x" })).rejects.toThrow(/announced/);
    run(laptop, "branch", "other");
    run(laptop, "bundle", "create", "-q", file, "main", "other");
    await expect(takeResult({ repo: join(ws, project), file, sha, branch: "ucch/x" })).rejects.toThrow(/announced/);
    await writeFile(file, "not a bundle\n\n");
    await expect(takeResult({ repo: join(ws, project), file, sha, branch: "ucch/x" })).rejects.toThrow(/not a git bundle/);
  });

  it("keeps a person's own folder out of it: the inbox is in UCCH's", async () => {
    const { laptop, ws } = await pair();
    const own = "33333333-3333-4333-8333-333333333333";
    setNativeFolder(ws, own, { path: laptop, distro: null });
    try {
      const sha = run(laptop, "rev-parse", "HEAD");
      const { from } = await receive({ workspaceRoot: ws, projectId: own, id, file: null, sha });
      expect(from.startsWith(join(ws, ".delegated"))).toBe(true);
      expect(run(laptop, "for-each-ref", "refs/ucch")).toBe("");
      await expect(stat(join(laptop, ".git", "ucch-delegated.git"))).rejects.toThrow();
      expect(await rootsOf(laptop)).toEqual([sha]);
    } finally {
      setNativeFolder(ws, own, null);
    }
  });

  it("goes on with an upload where it stopped, and starts again when the file changed", async () => {
    const source = join(root, "source");
    await writeFile(source, Buffer.from("0123456789"));
    const { bytes, sha256 } = await digestOf(source);
    const upload = new Upload(join(root, "in", "part"));
    const piece = (offset: number, data: string, sha = sha256) => upload.write({ offset, total: bytes, sha256: sha, data: Buffer.from(data) });
    expect(await piece(0, "0123")).toBe(4);
    expect(await piece(0, "0123")).toBe(4); // The answer was lost.
    expect(await piece(8, "89")).toBe(4); // A gap.
    expect(await upload.done(bytes, sha256)).toBeNull();
    expect(await new Upload(join(root, "in", "part")).at(sha256)).toBe(4);
    expect(await piece(4, "456789")).toBe(10);
    expect(await upload.done(bytes, sha256)).not.toBeNull();
    expect(await piece(0, "abcd", "f".repeat(64))).toBe(4);
    expect(await upload.done(4, "f".repeat(64))).toBeNull();
    expect(await upload.at("f".repeat(64))).toBe(0);
    expect((await pieceOf(source, 8, 100)).toString()).toBe("89");
  });
});
