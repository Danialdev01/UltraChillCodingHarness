import { join, relative } from "node:path";
import { exists, lstat, mkdir, rm } from "@ucch/workspace-fs/fs";
import { CLONE_BASE_REF, TRANSFER_TIMEOUT_MS, createClone, git, hasCommit, isClone, sendCommit, snapshotCommit } from "./repo-transfer.js";

/**
 * A session's work, taken from one folder and put into another that may be
 * on a different server or a different computer (plan17 D8): its commits,
 * and what is uncommitted as one commit no branch points at, which is
 * uncommitted again on arrival.
 *
 * Nothing here changes the folder the work is read from.
 */

/** Work that cannot be moved as it is; the message says what to do about it. */
export class CannotMoveError extends Error {}

export interface SessionWork {
  /** Where the session's branch is. */
  head: string;
  /** `head` with everything uncommitted on top; `head` itself when there is nothing. */
  snapshot: string;
  /** Where the branch left its base: what "commits since" counts from. */
  start: string;
  /** What this folder knew of the session's branch at origin, and what it follows. */
  pushed: string | null;
  upstream: { remote: string; merge: string } | null;
}

const line = async (dir: string, argv: string[]) => (await git(dir, argv, { okExitCodes: [0, 1, 128], read: true })).trim();

/** The files another repository keeps inside this one: folders git records as one commit and does not carry. */
async function repositoriesIn(tree: string, commit: string): Promise<string[]> {
  // The modes alone first: the names of a large tree are megabytes.
  const modes = await git(tree, ["ls-tree", "-r", "--format=%(objectmode)", commit], { read: true }).catch(() => "160000");
  if (!modes.includes("160000")) return [];
  const listed = await git(tree, ["ls-tree", "-r", "-z", commit], { read: true });
  const paths = listed.split("\0").filter((l) => l.startsWith("160000 ")).map((l) => l.slice(l.indexOf("\t") + 1));
  const filled: string[] = [];
  for (const path of paths) if (await exists(join(tree, path, ".git"))) filled.push(path);
  return filled;
}

/** The clean and smudge programs this repository runs on files, as Git LFS does: what it commits is not what is in the folder. */
async function filtersIn(tree: string, commit: string): Promise<string[]> {
  const configured = await git(tree, ["config", "--get-regexp", "^filter\\..*\\.(clean|process)$"], { okExitCodes: [0, 1], read: true });
  const names = new Set(configured.split("\n").flatMap((l) => /^filter\.(.+)\.(?:clean|process) /.exec(l)?.[1] ?? []));
  if (!names.size) return [];
  const used = await git(tree, ["grep", "-h", "-E", "filter=", commit, "--", ".gitattributes", ":(glob)**/.gitattributes"], { okExitCodes: [0, 1], read: true });
  return [...names].filter((name) => new RegExp(`filter=${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`, "m").test(used));
}

/**
 * Reads a session's work, or throws `CannotMoveError`: whatever would not
 * arrive whole is refused rather than left behind in silence. `shared`: the
 * folder stays in use as it is, so its other branches and stashes are not
 * the session's to take along.
 */
export async function readWork(tree: string, branch: string, baseBranch: string, options: { shared?: boolean } = {}): Promise<SessionWork> {
  const on = await line(tree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (on !== branch) throw new CannotMoveError(`Its folder is on ${on ? `the branch ${on}` : "no branch"}, not on ${branch}. Finish what is under way there and switch back to ${branch}.`);
  for (const [ref, what] of [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]] as const) {
    if (await line(tree, ["rev-parse", "--verify", "--quiet", ref])) throw new CannotMoveError(`A ${what} is not finished in its folder. Finish or abort it first.`);
  }
  if ((await line(tree, ["ls-files", "--unmerged"])) !== "") throw new CannotMoveError("Its folder has files with conflicts. Resolve them first.");
  if ((await line(tree, ["config", "--get", "--bool", "core.sparseCheckout"])) === "true") throw new CannotMoveError("Its folder is a sparse checkout, which cannot be moved.");

  const head = (await git(tree, ["rev-parse", "HEAD"], { read: true })).trim();
  if (!options.shared && (await isClone(tree))) {
    // A worktree shares these with the project; a clone's are nowhere else.
    if (await line(tree, ["rev-parse", "--verify", "--quiet", "refs/stash"])) throw new CannotMoveError("Its folder has stashed changes. Apply or drop them first.");
    if (await line(tree, ["rev-list", "--max-count=1", "--branches", "--not", "HEAD", ...((await line(tree, ["rev-parse", "--verify", "--quiet", CLONE_BASE_REF])) ? [CLONE_BASE_REF] : []), "--remotes"])) {
      const others = (await line(tree, ["for-each-ref", "--format=%(refname:short)", "--no-merged=HEAD", "refs/heads"])).split("\n").filter(Boolean).slice(0, 5);
      throw new CannotMoveError(`Its folder has commits that are on no other server${others.length ? `, on ${others.join(", ")}` : ""}. Push or merge them first.`);
    }
  }
  const snapshot = await snapshotCommit(tree, `Uncommitted work of ${branch}`);
  const nested = await repositoriesIn(tree, snapshot);
  if (nested.length) throw new CannotMoveError(`Its folder holds other repositories (${nested.slice(0, 3).join(", ")}), such as submodules, whose files would stay behind.`);
  const filters = await filtersIn(tree, snapshot);
  if (filters.length) throw new CannotMoveError(`Its repository keeps files outside its commits (${filters.join(", ")}), which would stay behind. Push them and use a new session on the other server.`);

  const base = (await line(tree, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseBranch}^{commit}`])) || (await line(tree, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`]));
  const start = (base && (await line(tree, ["merge-base", base, head]))) || head;
  const remote = await line(tree, ["config", "--get", `branch.${branch}.remote`]);
  const merge = await line(tree, ["config", "--get", `branch.${branch}.merge`]);
  return { head, snapshot, start, pushed: (await line(tree, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])) || null, upstream: remote && merge ? { remote, merge } : null };
}

/** The files a folder holds, as one id: equal when nothing changed. */
export async function contentOf(tree: string): Promise<string> {
  const snapshot = await snapshotCommit(tree, "check");
  return (await git(tree, ["rev-parse", `${snapshot}^{tree}`], { read: true })).trim();
}

/** Bytes a session's repository takes; an upper bound of what is sent. */
export async function repositoryBytes(tree: string): Promise<number> {
  const text = await git(tree, ["count-objects", "-v"], { read: true }).catch(() => "");
  const of = (key: string) => Number(new RegExp(`^${key}: (\\d+)$`, "m").exec(text)?.[1] ?? 0);
  return (of("size") + of("size-pack")) * 1024;
}

export const movingRef = (threadId: string) => `refs/ucch/move/${threadId}`;

/** Sends a commit of the session to a bare repository that is where the session goes; a damaged one is made anew. */
export async function sendToStore(input: { from: string; store: string; sha: string; ref: string }): Promise<void> {
  const send = async () => {
    if (!(await lstat(join(input.store, "HEAD")).catch(() => null))) {
      await mkdir(input.store, { recursive: true });
      await git(input.store, ["init", "--quiet", "--bare"]);
    }
    const listed = await git(input.store, ["for-each-ref", "--format=%(objectname)"], { read: true });
    await sendCommit({ from: input.from, to: input.store, sha: input.sha, ref: input.ref, known: listed.split("\n").filter(Boolean).slice(0, 40) });
  };
  try {
    await send();
  } catch {
    await rm(input.store, { recursive: true, force: true });
    await send();
  }
}

/** Makes the working files `snapshot` and the branch `head`: what was uncommitted is so again, all of it unstaged. */
async function unpack(tree: string, work: Pick<SessionWork, "head" | "snapshot">): Promise<void> {
  await git(tree, ["reset", "--hard", "--quiet", work.snapshot], {}, TRANSFER_TIMEOUT_MS);
  if (work.snapshot !== work.head) await git(tree, ["reset", "--mixed", "--quiet", work.head], { okExitCodes: [0, 1] }, TRANSFER_TIMEOUT_MS);
}

async function restoreRemote(dir: string, branch: string, work: SessionWork): Promise<void> {
  if (work.pushed && (await hasCommit(dir, work.pushed))) await git(dir, ["update-ref", `refs/remotes/origin/${branch}`, work.pushed]);
  if (work.upstream) {
    await git(dir, ["config", `branch.${branch}.remote`, work.upstream.remote]);
    await git(dir, ["config", `branch.${branch}.merge`, work.upstream.merge]);
  }
}

/**
 * The session's folder as a clone of its own, from a repository beside it
 * that holds its commits as `ref`. `remoteOf` is where the project's origin
 * and author are read.
 */
export async function placeAsClone(input: { store: string; ref: string; tree: string; branch: string; baseBranch: string; remoteOf: string; work: SessionWork }): Promise<void> {
  const { store, ref, tree, branch, baseBranch, remoteOf, work } = input;
  await mkdir(tree, { recursive: true });
  await git(tree, ["init", "--quiet", "-b", branch]);
  await git(tree, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", relative(tree, store), `+${ref}:refs/ucch/moved`], {}, TRANSFER_TIMEOUT_MS);
  const config = async (key: string) => (await git(remoteOf, ["config", "--get", key], { okExitCodes: [0, 1], read: true }).catch(() => "")).trim();
  const origin = await config("remote.origin.url");
  if (origin) await git(tree, ["remote", "add", "origin", origin]);
  for (const key of ["user.name", "user.email"]) {
    const value = await config(key);
    if (value) await git(tree, ["config", key, value]);
  }
  await unpack(tree, work);
  await git(tree, ["update-ref", CLONE_BASE_REF, work.start]);
  if (baseBranch !== branch) await git(tree, ["update-ref", `refs/heads/${baseBranch}`, work.start]);
  await git(tree, ["update-ref", "-d", "refs/ucch/moved"]);
  await restoreRemote(tree, branch, work);
}

/** The session's folder as a worktree of its project's repository, which already holds its commits. */
export async function placeAsWorktree(input: { repo: string; tree: string; branch: string; work: SessionWork }): Promise<void> {
  const { repo, tree, branch, work } = input;
  await git(repo, ["worktree", "prune"]);
  await mkdir(join(tree, ".."), { recursive: true });
  // The branch may be there from before the session left: it is the session's.
  await git(repo, ["worktree", "add", "--quiet", "-B", branch, "--", tree, work.head], {}, TRANSFER_TIMEOUT_MS);
  await unpack(tree, work);
  await restoreRemote(repo, branch, work);
}

/**
 * The session's folder on another computer or server, from the inbox its
 * commits were put in: a clone of its own like any received work, with what
 * was uncommitted uncommitted again.
 */
export async function placeReceived(input: { from: string; repo: string; tree: string; branch: string; baseBranch: string; work: Pick<SessionWork, "head" | "snapshot" | "start"> }): Promise<void> {
  const { from, repo, tree, branch, baseBranch, work } = input;
  await rm(tree, { recursive: true, force: true });
  await createClone({ from, tree, sha: work.snapshot, branch, baseBranch, remoteOf: repo });
  // What was announced must be the history that arrived, not any commit that is here.
  for (const [older, newer] of [[work.start, work.head], [work.head, work.snapshot]] as const) await git(tree, ["merge-base", "--is-ancestor", older, newer], { read: true });
  await unpack(tree, work);
  await git(tree, ["update-ref", CLONE_BASE_REF, work.start]);
  if (baseBranch !== branch) await git(tree, ["update-ref", `refs/heads/${baseBranch}`, work.start]);
}

/** Checks a folder just made against the work it was made from. */
export async function verifyPlaced(tree: string, branch: string, work: Pick<SessionWork, "head" | "snapshot">): Promise<void> {
  const head = (await git(tree, ["rev-parse", "HEAD"], { read: true })).trim();
  const on = await line(tree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const wanted = (await git(tree, ["rev-parse", `${work.snapshot}^{tree}`], { read: true })).trim();
  if (head !== work.head || on !== branch || (await contentOf(tree)) !== wanted) throw new Error("The copy does not match the original; nothing was switched. Try again.");
}

/** Leaves a worktree on no branch: git refuses to touch a branch that is checked out somewhere, and this copy is done with. */
export async function letGoOfBranch(tree: string): Promise<void> {
  if (!(await isClone(tree))) await git(tree, ["checkout", "--quiet", "--detach"], {}, TRANSFER_TIMEOUT_MS);
}
