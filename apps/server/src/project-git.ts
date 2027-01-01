import { mkdir, readFile, rm, stat } from "@ucch/workspace-fs/fs";
import { dirname, join } from "node:path";
import { SHARED_AGENT_PATHS, WITHOUT_SHARED_AGENT_FILES, withSharedAgentFilesAside } from "./agent-shared-files.js";
import type { GitAuth } from "./git-auth.js";
import { isReservedBranchName, isSessionBranch } from "@ucch/protocol";
import { GitError, runGit, type GitRunOptions } from "./git-exec.js";
import { GitRefError, parseNameStatusZ, RESERVED_PREFIX, type GitAuthor, type GitChangedPath } from "./git.js";
import { bringBranch, CLONE_BASE_REF, createClone, ignoredNames, isClone, sendCommit, snapshotCommit } from "./nodes/repo-transfer.js";
import { projectRoot, sessionTree, sessionTreesOf } from "./trees.js";

const TIMEOUT_MS = 60_000;

/** A settle that was refused before anything changed; the route answers 409. */
export class SettleRefusedError extends Error {}

/** A session's work and the branch it belongs on. */
export interface SessionWork {
  projectId: string;
  /** The session's hash: names its worktree folder and goes in the commit trailer. */
  hash: string;
  /** The session's worktree, or null for one that has none (nothing to merge). */
  tree: string | null;
  /** `ucch/{hash}`. UCCH's own: never pushed, never shown. */
  branch: string;
  /** The branch the work is for: the one picked when the session was made. */
  baseBranch: string;
  title: string;
  author: GitAuthor;
  /** For origin, when it applies. */
  auth: GitAuth | null;
}

export interface SettleInput extends SessionWork {
  deleteBranch: boolean;
  autoPush: boolean;
}

export interface LandInput extends SessionWork {
  autoPush: boolean;
  /** Also brings the base up to origin's when nothing of the session's is waiting. */
  update?: boolean;
  /** Files an agent was asked to resolve, and has finished with. */
  resolved?: readonly string[];
  /** Why the folder must be left alone, asked again once the lock is held; null when it is free. */
  busy?(): Promise<string | null>;
}

/** Why work did not reach its base. Nothing was changed but the session's own branch. */
export interface MergeFailure {
  state: "failed";
  /** `conflict`: both sides changed the same lines. `overlap`: the base's folder has uncommitted edits to the same files. */
  reason: "conflict" | "overlap";
  baseBranch: string;
  /** The files concerned. */
  conflicts: string[];
  error: string;
}

export type SettleOutcome =
  | {
      state: "settled";
      baseBranch: string;
      /** Where the base is now; the merge itself when there was one. */
      mergeCommitSha: string;
      /** Whether the base was pushed (auto-push on); `pushError` when that failed. */
      pushed: boolean;
      pushError: string | null;
      /** Cleanup after the merge that went wrong; the merge itself stands. */
      cleanupError: string | null;
    }
  | MergeFailure;

export interface Landed {
  state: "landed";
  baseBranch: string;
  /** Whether anything of the session's was merged. */
  merged: boolean;
  commitSha: string;
  /** How many files the merge changed. */
  files: number;
  /** What changed in the folder that has the base checked out, when that is the project's own. */
  checkoutChanged: GitChangedPath[];
  /** What changed in the session's folder. */
  treeChanged: GitChangedPath[];
  pushed: boolean;
  pushError: string | null;
  /** The session's folder could not be brought up to the base; the merge itself stands. */
  treeError: string | null;
}

export type LandOutcome = Landed | MergeFailure;

/** What a session has that its base does not, and how the base stands with origin. */
export interface LandingState {
  /** Uncommitted edits, or commits of its own. */
  waiting: boolean;
  /** The base has moved on from where the session's folder is. */
  outdated: boolean;
  /** A merge in the session's folder still has to be finished. */
  merging: boolean;
  hasRemote: boolean;
  /** Whether origin has the base branch. */
  published: boolean;
  ahead: number;
  behind: number;
}

type Merged = { state: "merged"; merged: boolean; before: string; sha: string; changed: GitChangedPath[]; checkout: string | null };

/**
 * Every git operation that touches a project's *repository* -- its refs, its
 * worktree list, its base branch -- rather than one working tree's index.
 *
 * Each call names the project, and the repository is resolved from it
 * (`projectRoot`) and passed as `-C` as well as the cwd: nothing here
 * depends on the server's own working directory, and nothing can reach
 * another project's repository or the server's own. `runGit` rebuilds the
 * environment from scratch, so an inherited `GIT_DIR` or `GIT_WORK_TREE`
 * cannot redirect a command either.
 *
 * Operations that change the repository's refs or worktree list run one at
 * a time per project (`withLock`): two sessions settling at once would
 * otherwise race for the base branch, and `worktree add`/`prune` for
 * `.git/worktrees`. Different projects never wait on each other.
 *
 * Repository hooks are switched off (`core.hooksPath=/dev/null`): a hook is
 * the repository's own code, and the server has no business running it.
 */
export class ProjectGit {
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(
    readonly workspaceRoot: string,
    private readonly timeoutMs = TIMEOUT_MS,
    /** Whether a session's folder is on another server than the project's: a clone, not a worktree. */
    private readonly elsewhere: (projectId: string, hash: string) => Promise<boolean> = async () => false,
    /** Where that server keeps the project's commits for its next clone; null: nowhere. */
    private readonly kept: (projectId: string, hash: string) => Promise<string | null> = async () => null,
  ) {}

  /** A session's own folder, whether or not it is there. */
  treeOf(projectId: string, hash: string): string {
    return sessionTree(this.workspaceRoot, projectId, hash);
  }

  repo(projectId: string): string {
    return projectRoot(this.workspaceRoot, projectId);
  }

  /** Runs git against one directory of the project: its checkout, or a worktree of it. */
  async #run(dir: string, argv: string[], options: GitRunOptions = {}): Promise<string> {
    return runGit(["-C", dir, "-c", "core.hooksPath=/dev/null", ...argv], dir, this.timeoutMs, options);
  }

  /** `#run` bound to one tree, for `withSharedAgentFilesAside`. */
  #runner(dir: string) {
    return (argv: string[], options?: GitRunOptions) => this.#run(dir, argv, options);
  }

  git(projectId: string, argv: string[], options: GitRunOptions = {}): Promise<string> {
    return this.#run(this.repo(projectId), argv, options);
  }

  /** Runs `work` after anything else holding this project's lock. */
  withLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(projectId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.#locks.set(projectId, next);
    next
      .finally(() => {
        if (this.#locks.get(projectId) === next) this.#locks.delete(projectId);
      })
      .catch(() => {});
    return next;
  }

  // ---- base branch ------------------------------------------------------

  /**
   * The branch new sessions should fork from: origin's default branch
   * (`origin/HEAD`), else what `remote show origin` says it is, else the
   * branch the checkout is on. Null for a repository with none of these.
   */
  async detectBaseBranch(projectId: string): Promise<string | null> {
    const head = await this.git(projectId, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
      okExitCodes: [0, 1, 128],
      read: true,
    }).catch(() => "");
    if (head.trim().startsWith("origin/")) return head.trim().slice("origin/".length);

    if (await this.#hasOrigin(projectId)) {
      const shown = await this.git(projectId, ["remote", "show", "origin"], { read: true }).catch(() => "");
      const match = /HEAD branch:\s*(\S+)/.exec(shown);
      if (match && match[1] !== "(unknown)") return match[1]!;
    }

    const current = await this.git(projectId, ["branch", "--show-current"], { read: true }).catch(() => "");
    return current.trim() || null;
  }

  /** Where a branch exists: locally, only on origin, or not at all. */
  async branchExists(projectId: string, name: string): Promise<"local" | "remote" | null> {
    if (!(await this.#validBranchName(projectId, name))) return null;
    if (await this.#refExists(this.repo(projectId), `refs/heads/${name}`)) return "local";
    if (await this.#refExists(this.repo(projectId), `refs/remotes/origin/${name}`)) return "remote";
    return null;
  }

  /** The commit a branch is at, here or on origin; null when there is no such branch. */
  async commitOf(projectId: string, branch: string): Promise<string | null> {
    const where = await this.branchExists(projectId, branch);
    if (!where) return null;
    return (await this.git(projectId, ["rev-parse", "--verify", `${where === "local" ? "refs/heads" : "refs/remotes/origin"}/${branch}^{commit}`], { read: true })).trim();
  }

  async #validBranchName(projectId: string, name: string): Promise<boolean> {
    if (!name || name.startsWith("-")) return false;
    return this.git(projectId, ["check-ref-format", "--branch", name], { read: true }).then(
      () => true,
      () => false,
    );
  }

  async #refExists(dir: string, ref: string): Promise<boolean> {
    const out = await this.#run(dir, ["rev-parse", "--verify", "--quiet", ref], { okExitCodes: [0, 1], read: true });
    return out.trim().length > 0;
  }

  async #hasOrigin(projectId: string): Promise<boolean> {
    const remotes = await this.git(projectId, ["remote"], { read: true }).catch(() => "");
    return remotes.split("\n").some((r) => r.trim() === "origin");
  }

  // ---- worktrees --------------------------------------------------------

  /**
   * Gives a session its own checkout: `ucch/{hash}` forked from `baseBranch`,
   * at `.worktrees/{projectId}/{hash}`. A base that exists only on origin
   * is forked from `origin/{base}`.
   */
  addWorktree(projectId: string, hash: string, branch: string, baseBranch: string): Promise<string> {
    return this.withLock(projectId, async () => {
      const tree = sessionTree(this.workspaceRoot, projectId, hash);
      const where = await this.branchExists(projectId, baseBranch);
      const start = where === "remote" ? `origin/${baseBranch}` : baseBranch;
      if (await this.elsewhere(projectId, hash)) {
        await this.#clone(projectId, hash, tree, branch, baseBranch, start);
        return tree;
      }
      await mkdir(dirname(tree), { recursive: true });
      try {
        // `--` keeps a base branch from ever being read as an option.
        await this.git(projectId, ["worktree", "add", "-b", branch, "--", tree, start]);
      } catch (error) {
        // A half-made tree would be refused by the next attempt; clear it
        // and let git forget it.
        await rm(tree, { recursive: true, force: true }).catch(() => {});
        await this.git(projectId, ["worktree", "prune"]).catch(() => {});
        throw error;
      }
      return tree;
    });
  }

  /** A session's folder on another server, from a commit of the project's repository. */
  async #clone(projectId: string, hash: string, tree: string, branch: string, baseBranch: string, start: string): Promise<void> {
    const sha = (await this.git(projectId, ["rev-parse", "--verify", `${start}^{commit}`], { read: true })).trim();
    await createClone({ from: this.repo(projectId), tree, sha, branch, baseBranch, kept: await this.kept(projectId, hash) });
  }

  /**
   * The folder of a session that works for another machine: a clone of its
   * own, wherever it is, from the commits that came with the work.
   */
  cloneReceived(projectId: string, hash: string, branch: string, baseBranch: string, received: { from: string; sha: string }): Promise<void> {
    return this.withLock(projectId, async () => {
      await createClone({ from: received.from, tree: sessionTree(this.workspaceRoot, projectId, hash), sha: received.sha, branch, baseBranch, remoteOf: this.repo(projectId) });
    });
  }

  /** Commits what such a session has left uncommitted: where it started, where its branch is, and the files between. */
  sealReceived(projectId: string, hash: string, branch: string, title: string): Promise<{ base: string; head: string; files: string[] }> {
    return this.withLock(projectId, async () => {
      const tree = sessionTree(this.workspaceRoot, projectId, hash);
      await this.#commitLeftovers(tree, title, "Changes left uncommitted when the task finished", ["-c", "user.name=UCCH", "-c", "user.email=ucch@localhost"]);
      const base = (await this.#run(tree, ["rev-parse", "refs/ucch/base"], { read: true })).trim();
      const head = (await this.#run(tree, ["rev-parse", "--verify", `refs/heads/${branch}`], { read: true })).trim();
      const files = (await this.#run(tree, ["diff", "--name-only", "-z", base, head], { read: true })).split("\0").filter(Boolean);
      return { base, head, files };
    });
  }

  /** The repository a folder's commits are in: a clone's own, else the project's. */
  repositoryOf(projectId: string, tree: string): Promise<string> {
    return this.#repositoryOf(projectId, tree);
  }

  async #repositoryOf(projectId: string, tree: string): Promise<string> {
    return tree !== this.repo(projectId) && (await isClone(tree)) ? tree : this.repo(projectId);
  }

  /**
   * A subagent's folder on another server: a clone that starts from its
   * parent's work as it stands, uncommitted edits included. The parent's
   * folder is not changed.
   */
  cloneFrom(projectId: string, parentTree: string, hash: string, branch: string, baseBranch: string): Promise<void> {
    return this.withLock(projectId, async () => {
      const sha = await snapshotCommit(parentTree, `Work in progress handed to ${branch}`);
      await createClone({ from: await this.#repositoryOf(projectId, parentTree), tree: sessionTree(this.workspaceRoot, projectId, hash), sha, branch, baseBranch, kept: await this.kept(projectId, hash) });
    });
  }

  /** What a session on another server goes without, of those a folder has (`ignoredNames`). */
  ignoredIn(tree: string): Promise<{ names: string[]; more: number }> {
    return ignoredNames(tree);
  }

  /**
   * Commits what a clone has left uncommitted and brings its branch into
   * the repository `parentTree` works in. Says what came back: the commit it
   * started from, where the branch is now, and the files between them.
   */
  importClone(projectId: string, hash: string, branch: string, parentTree: string, title: string): Promise<{ base: string; head: string; files: string[] }> {
    return this.withLock(projectId, async () => {
      const tree = sessionTree(this.workspaceRoot, projectId, hash);
      await this.#commitLeftovers(tree, `Subagent: ${title}`, "Changes left uncommitted when the subagent finished", [
        "-c", "user.name=UCCH", "-c", "user.email=ucch@localhost",
      ]);
      const base = (await this.#run(tree, ["rev-parse", "refs/ucch/base"], { read: true })).trim();
      const head = await bringBranch({ tree, to: await this.#repositoryOf(projectId, parentTree), branch });
      const files = (await this.#run(tree, ["diff", "--name-only", base, head], { read: true })).split("\n").filter(Boolean);
      return { base, head, files };
    });
  }

  /** Commits whatever a folder has uncommitted, its copies of the project's shared files aside. */
  async #commitLeftovers(tree: string, subject: string, intro: string, who: string[]): Promise<void> {
    const dirty = await this.#dirty(tree);
    // A merge whose files all ended up as they were is still a merge to commit.
    if (!dirty && !(await this.#refExists(tree, "MERGE_HEAD"))) return;
    const files = dirty
      .split("\n")
      .map((line) => line.slice(3))
      .slice(0, 50);
    await this.#staged(tree);
    await this.#run(tree, [
      ...who,
      "commit",
      "--no-verify",
      "-m",
      subject,
      "-m",
      `${intro}:\n\n${files.map((f) => `- ${f}`).join("\n")}`,
    ]);
  }

  /** Stages everything, waiting out someone else staging in the same folder. */
  async #staged(tree: string): Promise<void> {
    for (let tries = 0; ; tries++) {
      try {
        await this.#run(tree, ["add", "-A", "--", ...WITHOUT_SHARED_AGENT_FILES]);
        return;
      } catch (error) {
        if (tries >= 5 || !(error instanceof GitError) || !/index\.lock/.test(error.stderr)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  }

  /**
   * Gives a settled session its checkout back, so it can run again: on its
   * own branch when settling kept it, else on a new one forked from the
   * base, where its merged work already is.
   */
  restoreWorktree(projectId: string, hash: string, branch: string, baseBranch: string): Promise<string> {
    return this.withLock(projectId, async () => {
      const tree = sessionTree(this.workspaceRoot, projectId, hash);
      await this.git(projectId, ["worktree", "prune"]).catch(() => {});
      if (await this.elsewhere(projectId, hash)) {
        const kept = (await this.branchExists(projectId, branch)) === "local";
        const start = kept ? branch : (await this.branchExists(projectId, baseBranch)) === "remote" ? `origin/${baseBranch}` : baseBranch;
        await this.#clone(projectId, hash, tree, branch, baseBranch, start);
        return tree;
      }
      await mkdir(dirname(tree), { recursive: true });
      try {
        if ((await this.branchExists(projectId, branch)) === "local") {
          await this.git(projectId, ["worktree", "add", "--", tree, branch]);
        } else {
          const start = (await this.branchExists(projectId, baseBranch)) === "remote" ? `origin/${baseBranch}` : baseBranch;
          await this.git(projectId, ["worktree", "add", "-b", branch, "--", tree, start]);
        }
      } catch (error) {
        await rm(tree, { recursive: true, force: true }).catch(() => {});
        await this.git(projectId, ["worktree", "prune"]).catch(() => {});
        throw error;
      }
      return tree;
    });
  }

  /**
   * Removes a session's worktree and, when asked, its branch. Never touches
   * any other branch.
   */
  removeWorktree(projectId: string, tree: string, branch: string | null): Promise<void> {
    return this.withLock(projectId, () => this.#removeWorktree(projectId, tree, branch));
  }

  async #removeWorktree(projectId: string, tree: string, branch: string | null): Promise<void> {
    // A clone is no worktree of the project's: the folder is all there is of it.
    if (!(await isClone(tree))) await this.git(projectId, ["worktree", "remove", "--force", "--", tree], { okExitCodes: [0, 128] });
    await rm(tree, { recursive: true, force: true });
    await this.git(projectId, ["worktree", "prune"]);
    if (branch) await this.git(projectId, ["branch", "-D", "--", branch], { okExitCodes: [0, 1] });
  }

  prune(projectId: string): Promise<void> {
    return this.withLock(projectId, async () => {
      await this.git(projectId, ["worktree", "prune"]);
    });
  }

  /** The worktree a branch is checked out in, if any. */
  async #checkedOutAt(projectId: string, branch: string): Promise<string | null> {
    const out = await this.git(projectId, ["worktree", "list", "--porcelain"], { read: true });
    let path: string | null = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line === `branch refs/heads/${branch}`) return path;
    }
    return null;
  }

  // ---- a session's work and its base --------------------------------------

  /**
   * Merges the session's work into its base branch and removes its worktree,
   * under the project's lock.
   *
   * With nothing to merge the base is not touched, whatever state its folder
   * is in. Otherwise a failure leaves the base, its folder, and the session's
   * worktree and branch as they were. Nothing here force-pushes or rewrites
   * the base's history.
   */
  settle(input: SettleInput): Promise<SettleOutcome> {
    return this.withLock(input.projectId, async () => {
      const merged = await this.#merge(input, {});
      if (merged.state === "failed") return merged;
      const outcome: SettleOutcome = { state: "settled", baseBranch: input.baseBranch, mergeCommitSha: merged.sha, pushed: false, pushError: null, cleanupError: null };
      // The merge stands whatever happens here.
      try {
        if (input.tree) {
          await this.#removeWorktree(input.projectId, input.tree, input.deleteBranch ? input.branch : null);
        } else if (input.deleteBranch) {
          await this.git(input.projectId, ["branch", "-D", "--", input.branch], { okExitCodes: [0, 1] });
        }
      } catch (error) {
        outcome.cleanupError = describe(error);
      }
      if (input.autoPush) Object.assign(outcome, await this.#autoPush(input, merged));
      return outcome;
    });
  }

  /**
   * Merges the session's work into its base branch and lets the session go
   * on from there: its folder is brought up to the base. Fails as `settle`
   * does, changing nothing but the session's own branch.
   */
  land(input: LandInput): Promise<LandOutcome> {
    return this.withLock(input.projectId, () => this.#land(input));
  }

  async #land(input: LandInput): Promise<LandOutcome> {
    const { projectId, baseBranch } = input;
    await this.#free(input);
    const merged = await this.#merge(input, input);
    if (merged.state === "failed") return merged;
    const outcome: Landed = {
      state: "landed",
      baseBranch,
      merged: merged.merged,
      commitSha: merged.sha,
      files: merged.merged ? merged.changed.length : 0,
      checkoutChanged: merged.checkout === this.repo(projectId) ? merged.changed : [],
      treeChanged: [],
      pushed: false,
      pushError: null,
      treeError: null,
    };
    try {
      outcome.treeChanged = await this.#moveTree(input, merged.sha, "forward");
    } catch (error) {
      outcome.treeError = describe(error);
    }
    if (input.autoPush) Object.assign(outcome, await this.#autoPush(input, merged));
    return outcome;
  }

  /** Refuses while an agent works in the folder, or when it was switched to a branch by hand. */
  async #free(input: LandInput): Promise<void> {
    const busy = await input.busy?.();
    if (busy) throw new SettleRefusedError(busy);
    if (!input.tree || !(await exists(input.tree))) throw new SettleRefusedError("the session's folder is not there");
    const on = (await this.#run(input.tree, ["branch", "--show-current"], { read: true })).trim();
    if (on !== input.branch) throw new SettleRefusedError(`the session's folder is on ${on || "no branch"}, which was switched to by hand`);
  }

  /**
   * The branch a session's work is for: its own choice, unless that is gone
   * or is another session's, and then the project's base as set now.
   */
  async baseFor(projectId: string, own: string | null, project: string): Promise<string> {
    return own && !isSessionBranch(own) && (await this.branchExists(projectId, own)) ? own : project;
  }

  /** What `land` would have to do. Reads only. */
  async landing(work: Pick<SessionWork, "projectId" | "tree" | "baseBranch">): Promise<LandingState> {
    const { projectId, tree, baseBranch } = work;
    const repo = this.repo(projectId);
    const remoteRef = `refs/remotes/origin/${baseBranch}`;
    const [hasRemote, local, published] = await Promise.all([this.#hasOrigin(projectId), this.#refExists(repo, `refs/heads/${baseBranch}`), this.#refExists(repo, remoteRef)]);
    let waiting = false;
    let merging = false;
    let outdated = false;
    if (tree && (await exists(tree))) {
      merging = await this.#refExists(tree, "MERGE_HEAD");
      waiting = merging || (await this.#dirty(tree)) !== "";
      if (!waiting) {
        // A clone has its base beside it, moved along with every landing.
        const base = (await this.#refExists(tree, `refs/heads/${baseBranch}`)) ? `refs/heads/${baseBranch}` : remoteRef;
        waiting = (await this.#refExists(tree, base)) && Number(await this.#run(tree, ["rev-list", "--count", `${base}..HEAD`], { read: true })) > 0;
        outdated = !waiting && local && (await this.#head(tree)) !== (await this.git(projectId, ["rev-parse", `refs/heads/${baseBranch}`], { read: true })).trim();
      }
    }
    let [ahead, behind] = [0, 0];
    if (local && published) {
      const counts = await this.#run(repo, ["rev-list", "--left-right", "--count", `refs/heads/${baseBranch}...${remoteRef}`], { read: true });
      [ahead, behind] = counts.trim().split(/\s+/).map(Number) as [number, number];
    }
    return { waiting, outdated, merging, hasRemote, published: published && hasRemote, ahead, behind };
  }

  /**
   * Keeps the session's work on a branch of its own that the person named,
   * and makes that the branch the session works for. The old base is not
   * touched. An unfinished merge in the session's folder is given up.
   */
  saveAs(input: LandInput, name: string): Promise<{ changed: GitChangedPath[]; pushed: boolean; pushError: string | null }> {
    return this.withLock(input.projectId, async () => {
      await this.#free(input);
      if (isReservedBranchName(name)) throw new GitRefError(RESERVED_PREFIX);
      if (!(await this.#validBranchName(input.projectId, name))) throw new GitRefError(`"${name}" is not a valid branch name`);
      if (await this.branchExists(input.projectId, name)) throw new GitRefError(`there is already a branch "${name}" -- pick another name`);
      const tree = input.tree!;
      const before = await this.#head(tree);
      if ((await this.#unresolved(tree, input.resolved)).length > 0) await this.#run(tree, ["merge", "--abort"]);
      const sha = await this.#collect(input);
      await this.git(input.projectId, ["branch", "--no-track", "--", name, sha]);
      if (await isClone(tree)) await this.#giveBase(input.projectId, tree, name, sha);
      const changed = await this.#changedBetween(tree, before, await this.#head(tree));
      return { changed, ...(input.autoPush ? await this.#push(input.projectId, name, input.auth) : { pushed: false, pushError: null }) };
    });
  }

  /**
   * Moves a session whose work has landed onto another branch: its folder
   * holds that branch's files from then on. What is waiting is landed first;
   * if that fails, the session stays where it is.
   */
  switchBase(input: LandInput, to: string): Promise<{ state: "switched"; landed: Landed; changed: GitChangedPath[] } | MergeFailure> {
    return this.withLock(input.projectId, async () => {
      if (isReservedBranchName(to)) throw new GitRefError(RESERVED_PREFIX);
      const where = await this.branchExists(input.projectId, to);
      if (!where) throw new GitRefError(`there is no branch "${to}" in this project, locally or on origin`);
      const landed = await this.#land(input);
      if (landed.state === "failed") return landed;
      if (landed.treeError) throw new SettleRefusedError(landed.treeError);
      if (where === "remote") await this.git(input.projectId, ["branch", "--", to, `origin/${to}`]);
      const sha = (await this.git(input.projectId, ["rev-parse", `refs/heads/${to}`], { read: true })).trim();
      return { state: "switched", landed, changed: await this.#moveTree({ ...input, baseBranch: to }, sha, "onto") };
    });
  }

  /**
   * Starts the merge that failed in the session's own folder, for its agent
   * to finish: the base's changes come in, and the files both sides changed
   * hold the conflict. Returns those files; none when it merged after all.
   */
  startResolving(input: LandInput): Promise<{ conflicts: string[]; changed: GitChangedPath[] }> {
    return this.withLock(input.projectId, async () => {
      await this.#free(input);
      const { projectId, baseBranch } = input;
      const tree = input.tree!;
      const open = await this.#unresolved(tree);
      if (open.length) return { conflicts: open, changed: [] };
      const before = await this.#head(tree);
      await this.#collect(input);
      await this.#fetchBase(input);
      const clone = await isClone(tree);
      let conflicts: string[] = [];
      for (const ref of [`refs/heads/${baseBranch}`, `refs/remotes/origin/${baseBranch}`]) {
        if (!(await this.#refExists(this.repo(projectId), ref))) continue;
        const sha = (await this.git(projectId, ["rev-parse", ref], { read: true })).trim();
        if (clone) await sendCommit({ from: this.repo(projectId), to: tree, sha, ref: "refs/ucch/incoming", known: [await this.#head(tree)] });
        conflicts = await withSharedAgentFilesAside(tree, this.#runner(tree), () => this.#mergeInto(tree, input.author, sha, `Merge ${baseBranch}`, "theirs"));
        if (conflicts.length) break;
      }
      const after = conflicts.length
        ? changedPaths(await this.#run(tree, ["diff", "HEAD", "--name-status", "--no-renames", "-z", "--"], { read: true }))
        : await this.#changedBetween(tree, before, await this.#head(tree));
      return { conflicts, changed: after };
    });
  }

  /** Pushes a branch the person knows. Never one of UCCH's own, and never forced. */
  pushBase(projectId: string, baseBranch: string, auth: GitAuth | null): Promise<string> {
    return this.withLock(projectId, async () => {
      if (isSessionBranch(baseBranch)) throw new GitRefError(RESERVED_PREFIX);
      await this.#pushRef(projectId, baseBranch, auth);
      return (await this.git(projectId, ["rev-parse", `refs/heads/${baseBranch}`], { read: true })).trim();
    });
  }

  async #pushRef(projectId: string, branch: string, auth: GitAuth | null): Promise<void> {
    await this.git(projectId, ["push", "--quiet", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`], { auth });
  }

  async #push(projectId: string, branch: string, auth: GitAuth | null): Promise<{ pushed: boolean; pushError: string | null }> {
    if (!(await this.#hasOrigin(projectId))) return { pushed: false, pushError: null };
    try {
      await this.#pushRef(projectId, branch, auth);
      return { pushed: true, pushError: null };
    } catch (error) {
      return { pushed: false, pushError: describe(error) };
    }
  }

  async #autoPush(input: SessionWork, merged: Merged): Promise<{ pushed: boolean; pushError: string | null }> {
    return merged.merged ? this.#push(input.projectId, input.baseBranch, input.auth) : { pushed: false, pushError: null };
  }

  /**
   * The one merge behind settling and landing. In order: what the session
   * left uncommitted becomes a commit; a session on another server sends its
   * commits here; the result is worked out away from the base's folder; and
   * only then does the base move, in one step, to a commit that contains
   * where it was. Edits in the base's folder that the merge does not touch
   * stay as they are, staged or not.
   */
  async #merge(input: SessionWork, options: { update?: boolean; resolved?: readonly string[] }): Promise<Merged | MergeFailure> {
    const { projectId, baseBranch } = input;
    const repo = this.repo(projectId);
    if (!(await this.#validBranchName(projectId, baseBranch))) {
      throw new SettleRefusedError(`"${baseBranch}" is not a valid base branch -- set one in Project Settings`);
    }
    if (input.tree && (await exists(input.tree))) {
      const open = await this.#unresolved(input.tree, options.resolved);
      if (open.length) return conflictIn(baseBranch, open);
    }
    const tip = await this.#collect(input);

    const localRef = `refs/heads/${baseBranch}`;
    const remoteRef = `refs/remotes/origin/${baseBranch}`;
    if (!options.update) {
      for (const ref of [localRef, remoteRef]) {
        if (!(await this.#refExists(repo, ref)) || !(await this.#isAncestor(projectId, tip, ref))) continue;
        const sha = (await this.git(projectId, ["rev-parse", ref], { read: true })).trim();
        return { state: "merged", merged: false, before: sha, sha, changed: [], checkout: null };
      }
    }

    const hasOrigin = await this.#fetchBase(input);
    const remote = hasOrigin && (await this.#refExists(repo, remoteRef)) ? (await this.git(projectId, ["rev-parse", remoteRef], { read: true })).trim() : null;
    if (!(await this.#refExists(repo, localRef))) {
      if (!remote) throw new SettleRefusedError(`the base branch ${baseBranch} does not exist -- pick another in Project Settings`);
      await this.git(projectId, ["branch", "--", baseBranch, `origin/${baseBranch}`]);
    }
    const local = (await this.git(projectId, ["rev-parse", localRef], { read: true })).trim();

    // What the base has to take in, each only if nothing else already has it.
    const contains = (sha: string, other: string) => this.#isAncestor(projectId, other, sha);
    let start = local;
    const incoming: { sha: string; message: string; from: string }[] = [];
    if (remote && !(await contains(local, remote))) {
      if (await contains(remote, local)) start = remote;
      else if (!(await contains(tip, remote))) incoming.push({ sha: remote, message: `Merge origin/${baseBranch}`, from: `origin/${baseBranch}` });
    }
    const merged = !(await contains(start, tip)) && !(incoming[0] && (await contains(incoming[0].sha, tip)));
    if (merged) incoming.push({ sha: tip, message: `Merge “${input.title}”`, from: "this session" });

    let next = start;
    if (incoming.length === 1 && (await contains(incoming[0]!.sha, start))) next = incoming[0]!.sha;
    else if (incoming.length) {
      const joined = await this.#join(input, start, incoming);
      if (typeof joined !== "string") return joined;
      next = joined;
    }
    const moved = await this.#advance(projectId, baseBranch, local, next);
    if (!Array.isArray(moved.changed)) return moved.changed;
    return { state: "merged", merged, before: local, sha: next, changed: moved.changed, checkout: moved.checkout };
  }

  /** The session's work as one commit in the project's repository: leftovers committed, and sent here from another server. */
  async #collect(input: SessionWork): Promise<string> {
    const { projectId, tree, branch } = input;
    const repo = this.repo(projectId);
    if (tree && (await exists(tree))) {
      if (await this.#refExists(tree, "REBASE_HEAD")) throw new SettleRefusedError("a rebase is in progress in the session's folder -- finish or abort it first");
      // Not its copies of the project's commands and variables: those are the
      // project's, kept in step with its checkout (`agent-shared-files.ts`).
      await this.#commitLeftovers(tree, input.title === "Untitled" ? "Session changes" : input.title, "Changed", identity(input.author));
      // The clone stays until its work has gone through.
      if (await isClone(tree)) await bringBranch({ tree, to: repo, branch });
    }
    if (!(await this.#refExists(repo, `refs/heads/${branch}`))) {
      throw new SettleRefusedError("the session's work could not be found in this project");
    }
    return (await this.git(projectId, ["rev-parse", `refs/heads/${branch}`], { read: true })).trim();
  }

  /** Reads the base from origin. Whether there is an origin. */
  async #fetchBase({ projectId, baseBranch, auth }: SessionWork): Promise<boolean> {
    if (!(await this.#hasOrigin(projectId))) return false;
    try {
      // Explicit: a single-branch clone's refspec would not map another base.
      await this.git(projectId, ["fetch", "--quiet", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`], { auth, okExitCodes: [0] });
    } catch (error) {
      // A base that origin does not have is a local-only branch; anything
      // else (offline, auth) means we cannot know whether we are current.
      if (!(error instanceof GitError && /couldn't find remote ref/i.test(error.stderr))) {
        throw new SettleRefusedError(`could not update ${baseBranch} from origin: ${describe(error)}`);
      }
    }
    return true;
  }

  /** `start` with each of `incoming` merged in, worked out in a folder of its own. */
  async #join(input: SessionWork, start: string, incoming: readonly { sha: string; message: string; from: string }[]): Promise<string | MergeFailure> {
    const { projectId, baseBranch } = input;
    const dir = join(sessionTreesOf(this.workspaceRoot, projectId), `.settle-${input.hash}`);
    // Left behind by a server that stopped half-way.
    await rm(dir, { recursive: true, force: true });
    await this.git(projectId, ["worktree", "prune"]);
    await mkdir(dirname(dir), { recursive: true });
    try {
      await this.git(projectId, ["worktree", "add", "--quiet", "--detach", "--", dir, start]);
      for (const { sha, message, from } of incoming) {
        // The project's own commands and variables: the base's version stands.
        const conflicts = await this.#mergeInto(dir, input.author, sha, message, "ours");
        if (conflicts.length) return conflictIn(baseBranch, conflicts, from);
      }
      return await this.#head(dir);
    } finally {
      await this.git(projectId, ["worktree", "remove", "--force", "--", dir], { okExitCodes: [0, 128] }).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await this.git(projectId, ["worktree", "prune"]).catch(() => {});
    }
  }

  /**
   * Merges a commit into what a folder has checked out. A conflict is left
   * in the folder, and its files returned. One in nothing but the project's
   * commands and variables is settled by `shared`: no branch owns those.
   */
  async #mergeInto(dir: string, author: GitAuthor, sha: string, message: string, shared: "ours" | "theirs"): Promise<string[]> {
    const who = identity(author);
    try {
      await this.#run(dir, [...who, "merge", "--no-verify", "--no-edit", "-m", message, "--", sha]);
      return [];
    } catch (error) {
      const conflicts = await this.#unmerged(dir);
      if (!conflicts.length) throw new SettleRefusedError(describe(error));
      const ours = conflicts.filter((path) => SHARED_AGENT_PATHS.includes(path));
      for (const path of ours) {
        // One side may have deleted it, and then there is no version to take.
        await this.#run(dir, ["checkout", `--${shared}`, "--", path]).catch(() => {});
        await this.#run(dir, ["add", "-A", "--", path]);
      }
      if (ours.length < conflicts.length) return conflicts.filter((path) => !ours.includes(path));
      await this.#run(dir, [...who, "commit", "--no-verify", "--no-edit"]);
      return [];
    }
  }

  /**
   * Moves a branch to a commit that contains it, along with the folder that
   * has it checked out. Git refuses the whole step when that folder has
   * uncommitted or ignored files in the way, and then nothing has moved.
   */
  async #advance(projectId: string, baseBranch: string, from: string, to: string): Promise<{ changed: GitChangedPath[] | MergeFailure; checkout: string | null }> {
    const dir = await this.#checkedOutAt(projectId, baseBranch);
    if (from === to) return { changed: [], checkout: dir };
    if (!dir) {
      await this.git(projectId, ["update-ref", `refs/heads/${baseBranch}`, to, from]);
      return { changed: await this.#changedBetween(this.repo(projectId), from, to), checkout: null };
    }
    if (await this.#refExists(dir, "MERGE_HEAD")) {
      throw new SettleRefusedError(`the project's own folder is in the middle of a merge on ${baseBranch} -- finish or abort it first`);
    }
    try {
      await withSharedAgentFilesAside(dir, this.#runner(dir), () => this.#run(dir, ["merge", "--ff-only", "--quiet", "--no-overwrite-ignore", to]));
    } catch (error) {
      const files = inTheWay(error);
      if (!files.length) throw new SettleRefusedError(`could not update ${baseBranch}: ${describe(error)}`);
      const named = files.length === 1 ? files[0]! : `${files.length} files`;
      return {
        changed: { state: "failed", reason: "overlap", baseBranch, conflicts: files, error: `the project's own folder has uncommitted edits to ${named} that this work changes too` },
        checkout: dir,
      };
    }
    return { changed: await this.#changedBetween(dir, from, to), checkout: dir };
  }

  /**
   * Brings a session's folder to a commit of its base. `forward` only ever
   * adds to what it has; `onto` leaves for another branch, once its own work
   * has landed.
   */
  async #moveTree(input: SessionWork, sha: string, how: "forward" | "onto"): Promise<GitChangedPath[]> {
    const { tree, projectId, branch } = input;
    if (!tree || !(await exists(tree))) return [];
    if (await isClone(tree)) await this.#giveBase(projectId, tree, input.baseBranch, sha);
    const before = await this.#head(tree);
    if (before === sha) return [];
    const argv = how === "forward" ? ["merge", "--ff-only", "--quiet", "--no-overwrite-ignore", sha] : ["checkout", "--quiet", "--no-overwrite-ignore", "-B", branch, sha];
    await withSharedAgentFilesAside(tree, this.#runner(tree), () => this.#run(tree, argv));
    return this.#changedBetween(tree, before, sha);
  }

  /** Tells a clone where its base is now, commits and all. */
  async #giveBase(projectId: string, tree: string, baseBranch: string, sha: string): Promise<void> {
    await sendCommit({ from: this.repo(projectId), to: tree, sha, ref: `refs/heads/${baseBranch}`, known: [await this.#head(tree)] });
    await this.#run(tree, ["update-ref", CLONE_BASE_REF, sha]);
  }

  /** Files of an unfinished merge that still have to be resolved. `resolved`: those an agent says it has done. */
  async #unresolved(tree: string, resolved?: readonly string[]): Promise<string[]> {
    const unmerged = await this.#unmerged(tree);
    if (!resolved) return unmerged;
    const open: string[] = [];
    for (const path of new Set([...unmerged, ...resolved])) {
      // Gone is an answer too; a binary file has no markers and is taken as it is.
      const text = await readFile(join(tree, path), "utf8").catch(() => "");
      if (/^(<{7} |>{7} )/m.test(text)) open.push(path);
    }
    return open;
  }

  async #unmerged(dir: string): Promise<string[]> {
    return (await this.#run(dir, ["diff", "--name-only", "--diff-filter=U", "-z"], { read: true })).split("\0").filter(Boolean);
  }

  async #head(dir: string): Promise<string> {
    return (await this.#run(dir, ["rev-parse", "HEAD"], { read: true })).trim();
  }

  async #changedBetween(dir: string, from: string, to: string): Promise<GitChangedPath[]> {
    return from === to ? [] : changedPaths(await this.#run(dir, ["diff", "--name-status", "--no-renames", "-z", from, to, "--"], { read: true }));
  }

  #dirty(tree: string): Promise<string> {
    return this.#run(tree, ["status", "--porcelain", "--", ...WITHOUT_SHARED_AGENT_FILES], { read: true }).then((out) => out.trim());
  }

  async #isAncestor(projectId: string, ancestor: string, of: string): Promise<boolean> {
    try {
      await this.git(projectId, ["merge-base", "--is-ancestor", ancestor, of], { read: true });
      return true;
    } catch (error) {
      if (error instanceof GitError && error.exitCode === 1) return false;
      throw error;
    }
  }
}

const identity = (author: GitAuthor) => ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`];

function conflictIn(baseBranch: string, conflicts: string[], from = "this session"): MergeFailure {
  const files = conflicts.length === 1 ? conflicts[0]! : `${conflicts.length} files`;
  return { state: "failed", reason: "conflict", baseBranch, conflicts, error: `${baseBranch} and ${from} both changed the same lines in ${files}` };
}

/** The most changed files announced one by one, as for any other git action. */
const MAX_CHANGED = 2_000;

const changedPaths = (out: string): GitChangedPath[] =>
  parseNameStatusZ(out)
    .slice(0, MAX_CHANGED)
    .map((f) => ({ path: f.path, change: f.status === "D" ? "deleted" : f.status === "A" ? "added" : "modified" }));

/** The files git names when it will not write over them. */
function inTheWay(error: unknown): string[] {
  if (!(error instanceof GitError) || !/would be (overwritten|lost|removed)/i.test(error.stderr)) return [];
  return error.stderr
    .split("\n")
    .filter((line) => /^(\t| {2})\S/.test(line))
    .map((line) => line.trim());
}

function describe(error: unknown): string {
  if (error instanceof GitError) return error.stderr.trim() || error.message;
  return error instanceof Error ? error.message : String(error);
}

const exists = (path: string) => stat(path).then(() => true, () => false);
