import { createHash, randomBytes } from "node:crypto";
import { join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { createReadStream, createWriteStream, lstat, mkdir, readdir, rm } from "@ucch/workspace-fs/fs";
import { WITHOUT_SHARED_AGENT_FILES } from "../agent-shared-files.js";
import { runGit, type GitRunOptions } from "../git-exec.js";

/**
 * Moving commits between two repositories that may be on different servers.
 *
 * Git makes a bundle inside the source's `.git`, the bundle is streamed
 * through main to the other repository's `.git`, and git fetches it there.
 * No remote is involved: unfinished work is never published, and a project
 * with no remote moves like any other.
 *
 * Every folder here is named by its path on main, and the routed file system
 * and `runGit` find which server it is on. Paths handed to git are relative
 * to the folder it runs in, so they mean the same on either.
 */

/** A big repository over a slow line: minutes, not the minute other git calls get. */
export const TRANSFER_TIMEOUT_MS = 30 * 60_000;
const SPOOL = "ucch-transfer";

export interface CommitAuthor {
  name: string;
  email: string;
}

const SNAPSHOT_AUTHOR: CommitAuthor = { name: "UCCH", email: "ucch@localhost" };

export const git = (dir: string, argv: string[], options: GitRunOptions = {}, timeoutMs = 60_000) =>
  runGit(["-c", "core.hooksPath=/dev/null", ...argv], dir, timeoutMs, options);

/**
 * Whether a session's folder is a clone of its own rather than a worktree
 * of the project's repository: its `.git` is a folder, not a file. Throws
 * when the server it is on is offline, which is not the same as "no".
 */
export async function isClone(tree: string): Promise<boolean> {
  try {
    return (await lstat(join(tree, ".git"))).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function hasCommit(dir: string, sha: string): Promise<boolean> {
  return git(dir, ["cat-file", "-e", `${sha}^{commit}`], { read: true }).then(
    () => true,
    () => false,
  );
}

/**
 * Puts `sha`, and all it is made of, into another repository as `ref`.
 * `known` are commits the target may already have: what they reach is left
 * out of the bundle when it does.
 */
export async function sendCommit(input: { from: string; to: string; sha: string; ref: string; known?: readonly string[] }): Promise<void> {
  const { from, to, sha, ref } = input;
  if (await hasCommit(to, sha)) {
    await git(to, ["update-ref", ref, sha]);
    return;
  }
  const have: string[] = [];
  for (const known of input.known ?? []) if ((await hasCommit(from, known)) && (await hasCommit(to, known))) have.push(known);
  const id = randomBytes(8).toString("hex");
  // Inside git's own folder, which a bare repository is and a checkout has.
  const spoolOf = async (dir: string) => ((await lstat(join(dir, ".git")).catch(() => null)) ? `.git/${SPOOL}` : SPOOL);
  const [out, into] = await Promise.all([spoolOf(from), spoolOf(to)]);
  const sending = `${out}/${id}.bundle`;
  const received = `${into}/${id}.bundle`;
  // A bundle carries refs, not bare commits.
  const carrier = `refs/ucch/transfer/${id}`;
  try {
    await mkdir(join(from, out), { recursive: true });
    await mkdir(join(to, into), { recursive: true });
    await git(from, ["update-ref", carrier, sha]);
    await git(from, ["bundle", "create", "--quiet", sending, carrier, ...have.map((h) => `^${h}`)], {}, TRANSFER_TIMEOUT_MS);
    await pipeline(createReadStream(join(from, sending)), createWriteStream(join(to, received)));
    // `+`: a session's branch is the session's, amended commits and all.
    await git(to, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", received, `+${carrier}:${ref}`], {}, TRANSFER_TIMEOUT_MS);
  } finally {
    await Promise.allSettled([
      rm(join(from, sending), { force: true }),
      rm(join(to, received), { force: true }),
      git(from, ["update-ref", "-d", carrier]),
    ]);
  }
}

/**
 * A folder's work as one commit, uncommitted and untracked files included:
 * HEAD itself when there is nothing uncommitted, else a commit on top of it
 * that no branch points at. Made with an index of its own, so the folder's
 * index, branch and files are untouched. Ignored files are left out, and so
 * are the project's shared `.agent` files, which every session gets anyway.
 */
export async function snapshotCommit(dir: string, message: string, author: CommitAuthor = SNAPSHOT_AUTHOR): Promise<string> {
  const head = (await git(dir, ["rev-parse", "HEAD"], { read: true })).trim();
  const index = `.ucch-index-${randomBytes(6).toString("hex")}`;
  const env = { GIT_INDEX_FILE: join(dir, index) };
  try {
    await git(dir, ["read-tree", "HEAD"], { env });
    await git(dir, ["add", "-A", "--", ...WITHOUT_SHARED_AGENT_FILES, ":(exclude,glob).ucch-index-*"], { env }, 5 * 60_000);
    const tree = (await git(dir, ["write-tree"], { env })).trim();
    if (tree === (await git(dir, ["rev-parse", "HEAD^{tree}"], { read: true })).trim()) return head;
    return (await git(dir, ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit-tree", tree, "-p", head, "-m", message])).trim();
  } finally {
    await rm(join(dir, index), { force: true }).catch(() => {});
    await rm(join(dir, `${index}.lock`), { force: true }).catch(() => {});
  }
}

const KEPT_REFS = "refs/ucch/kept";
/** Base branches a kept repository remembers the last commit of; what they share is stored once. */
const KEPT_MAX = 20;

/**
 * Brings `sha` to a clone by way of the commits its server kept from earlier
 * clones, so only what is new crosses the network. False when that did not
 * work: the kept repository is thrown away, and the clone gets everything.
 */
async function fetchThroughKept(input: { from: string; tree: string; sha: string; baseBranch: string; kept: string }): Promise<boolean> {
  const { from, tree, sha, baseBranch, kept } = input;
  try {
    if (!(await lstat(join(kept, "HEAD")).catch(() => null))) {
      await mkdir(kept, { recursive: true });
      await git(kept, ["init", "--quiet", "--bare"]);
    }
    const listed = await git(kept, ["for-each-ref", "--sort=-committerdate", "--format=%(objectname) %(refname)", KEPT_REFS], { read: true });
    const refs = listed.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
    // One name per base branch, whatever characters are in it.
    const ref = `${KEPT_REFS}/${createHash("sha256").update(baseBranch).digest("hex").slice(0, 16)}`;
    await sendCommit({ from, to: kept, sha, ref, known: refs.map(([known]) => known) });
    for (const [, old] of refs.slice(KEPT_MAX)) if (old !== ref) await git(kept, ["update-ref", "-d", old]);
    // Named from where the clone is: the same words on main and on any server.
    await git(tree, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", relative(tree, kept), `+${ref}:${CLONE_BASE_REF}`], {}, TRANSFER_TIMEOUT_MS);
    return true;
  } catch {
    await rm(kept, { recursive: true, force: true }).catch(() => {});
    return false;
  }
}

/**
 * What a clone of this folder goes without: the names git ignores in it,
 * folders as one name each. `.env` is why a task that worked here can fail there.
 */
export async function ignoredNames(dir: string, max = 20): Promise<{ names: string[]; more: number }> {
  const text = await git(dir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { read: true });
  // The project's shared `.agent` files are put in every session's folder.
  const names = text.split("\0").filter((n) => n && !n.startsWith(".agent/"));
  // The short, shallow ones first: a setting at the top matters more than a cache deep down.
  names.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return { names: names.slice(0, max), more: Math.max(0, names.length - max) };
}

/** Where a clone remembers the commit it started from. */
export const CLONE_BASE_REF = "refs/ucch/base";

/**
 * Makes a session's folder as a clone of its own: `branch`, checked out at
 * `sha`, with `baseBranch` beside it for "commits since". `origin` is the
 * project's, so pushes and pull requests work from it as from anywhere
 * (`remoteOf` when `from` is only where the commits are).
 * A clone that fails part-way is removed.
 */
export async function createClone(input: { from: string; tree: string; sha: string; branch: string; baseBranch: string; kept?: string | null; remoteOf?: string }): Promise<void> {
  const { from, tree, sha, branch, baseBranch, kept } = input;
  // Never over something: the folder is the session's work, if it exists.
  const there = await readdir(tree).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  if (there.length) throw new Error("the session's folder already exists on its server");
  // In one call: the folder above it, named alone, is on the project's server.
  await mkdir(tree, { recursive: true });
  try {
    await git(tree, ["init", "--quiet", "-b", branch]);
    if (!kept || !(await fetchThroughKept({ from, tree, sha, baseBranch, kept }))) await sendCommit({ from, to: tree, sha, ref: CLONE_BASE_REF });
    await git(tree, ["update-ref", `refs/heads/${baseBranch}`, sha]);
    const config = async (key: string) =>
      (await git(input.remoteOf ?? from, ["config", "--get", key], { okExitCodes: [0, 1], read: true }).catch(() => "")).trim();
    const origin = await config("remote.origin.url");
    if (origin) await git(tree, ["remote", "add", "origin", origin]);
    for (const key of ["user.name", "user.email"]) {
      const value = await config(key);
      if (value) await git(tree, ["config", key, value]);
    }
    await git(tree, ["reset", "--hard", "--quiet", sha], {}, TRANSFER_TIMEOUT_MS);
  } catch (error) {
    await rm(tree, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Brings a clone's branch into another repository, as the branch of the same name. Returns its commit. */
export async function bringBranch(input: { tree: string; to: string; branch: string }): Promise<string> {
  const { tree, to, branch } = input;
  const sha = (await git(tree, ["rev-parse", "--verify", `refs/heads/${branch}`], { read: true })).trim();
  const base = (await git(tree, ["rev-parse", "--verify", "--quiet", CLONE_BASE_REF], { okExitCodes: [0, 1], read: true })).trim();
  await sendCommit({ from: tree, to, sha, ref: `refs/heads/${branch}`, known: base ? [base] : [] });
  return sha;
}
