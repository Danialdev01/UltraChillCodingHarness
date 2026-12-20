import type { Executor } from "@ucch/agent";
import { runCheckpointRef } from "@ucch/protocol";

/**
 * Checkpoints without commits (plan15 L1). UCCH never commits for the
 * person: a session's work tree is kept under a hidden ref instead, and the
 * branch, the index and the work tree are left exactly as they were.
 */

const SHA = /^[0-9a-f]{40,64}$/;
const GIT_MS = 30_000;

async function git(executor: Executor, args: string[], env?: Record<string, string>): Promise<{ ok: boolean; out: string }> {
  try {
    const argv = env ? ["env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), "git", ...args] : ["git", ...args];
    const result = await executor.exec(argv, { timeoutMs: GIT_MS });
    return { ok: result.exitCode === 0, out: result.stdout.trim() };
  } catch {
    return { ok: false, out: "" };
  }
}

/**
 * The work tree as a commit, touching nothing: `git stash create` makes the
 * commit a stash would, without storing it or cleaning the tree. A clean
 * tree gives nothing, and HEAD is the checkpoint. Null outside a repository.
 */
export async function snapshotCommit(executor: Executor): Promise<string | null> {
  const stash = await git(executor, ["stash", "create", "ucch run checkpoint"]);
  if (stash.ok && SHA.test(stash.out)) return stash.out;
  const head = await git(executor, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  return head.ok && SHA.test(head.out) ? head.out : null;
}

/** Keeps a session's checkpoint under `refs/ucch/runs/<runId>/<index>`: the Git view can diff or restore it. */
export async function recordCheckpoint(executor: Executor, runId: string, index: number): Promise<string | null> {
  const sha = await snapshotCommit(executor);
  if (!sha) return null;
  const ref = await git(executor, ["update-ref", runCheckpointRef(runId, index), sha]);
  return ref.ok ? sha : null;
}

/**
 * The work tree's content as one id, untracked files included (ignored ones
 * not): the no-progress guard's diff. Written through a throwaway index, so
 * the person's own index is never touched. Null outside a repository.
 */
export async function treeFingerprint(executor: Executor): Promise<string | null> {
  const dir = await git(executor, ["rev-parse", "--absolute-git-dir"]);
  if (!dir.ok || !dir.out) return null;
  const index = `${dir.out}/ucch-run-index-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const env = { GIT_INDEX_FILE: index };
  try {
    // A copy of the real index as the start: only changed files are hashed again.
    await executor.exec(["cp", "-f", `${dir.out}/index`, index], { timeoutMs: GIT_MS }).catch(() => {});
    const added = await git(executor, ["add", "-A", "--", "."], env);
    if (!added.ok) return null;
    const tree = await git(executor, ["write-tree"], env);
    return tree.ok && SHA.test(tree.out) ? tree.out : null;
  } finally {
    await executor.exec(["rm", "-f", index], { timeoutMs: GIT_MS }).catch(() => {});
  }
}

/** Deletes a run's hidden refs: when it is deleted, or 30 days after it ended. Returns how many went. */
export async function pruneCheckpoints(executor: Executor, runId: string): Promise<number> {
  const listed = await git(executor, ["for-each-ref", "--format=%(refname)", `refs/ucch/runs/${runId}/`]);
  if (!listed.ok) return 0;
  let pruned = 0;
  for (const ref of listed.out.split("\n").filter(Boolean)) {
    if ((await git(executor, ["update-ref", "-d", ref])).ok) pruned++;
  }
  return pruned;
}

/** The run ids that have hidden refs in this repository: for pruning those whose run is gone. */
export async function checkpointRuns(executor: Executor): Promise<string[]> {
  const listed = await git(executor, ["for-each-ref", "--format=%(refname)", "refs/ucch/runs/"]);
  if (!listed.ok) return [];
  const ids = new Set<string>();
  for (const ref of listed.out.split("\n")) {
    const id = /^refs\/ucch\/runs\/([^/]+)\//.exec(ref)?.[1];
    if (id) ids.add(id);
  }
  return [...ids];
}
