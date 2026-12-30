import { access, readFile, stat } from "@ucch/workspace-fs/fs";
import { isAbsolute, join } from "node:path";
import {
  SESSION_BRANCH_PREFIX,
  isReservedBranchName,
  isSessionBranch,
  normalizeWorkspacePath,
  type GitBranch,
  type GitBranchList,
  type GitChange,
  type GitChanges,
  type GitCommit,
  type GitCommitDetail,
  type GitCommitFile,
  type GitDiff,
  type GitDiffScope,
  type GitFileStatus,
  type GitLogPage,
  type GitResolveStrategy,
  type GitStatus,
} from "@ucch/protocol";
import { withSharedAgentFilesAside } from "./agent-shared-files.js";
import { PathError } from "./files.js";
import type { GitAuth } from "./git-auth.js";
import { GitError, runGit, safeRepoUrl } from "./git-exec.js";

/** New files counted line by line, at most; more are counted as files only. */
const MAX_COUNTED_NEW_FILES = 400;
const MAX_COUNTED_FILE_BYTES = 2 * 1024 * 1024;
import { projectRoot, type TreeTarget } from "./trees.js";

/** The most changed files a status carries; a vendored tree can have far more. */
const MAX_STATUS_FILES = 2000;
/** The most of a patch the view is shown; a generated file's diff is not read anyway. */
const MAX_PATCH_BYTES = 1024 * 1024;
/** A file with more changed lines than this is named in a commit preview, not shown. */
const MAX_PREVIEW_FILE_LINES = 500;
/** The changed lines a commit preview shows in all: about what its patch has room for. */
const MAX_PREVIEW_LINES = 2000;
/** The most files a commit preview lists, and the most it asks git for the patch of. */
const MAX_PREVIEW_FILES = 300;
/** The most bytes of file names on that command's line, which the system limits. */
const MAX_PREVIEW_PATH_BYTES = 100_000;
/** The files read one at a time when their patches together are too much for git's output. */
const MAX_PREVIEW_RETRIES = 40;
/** The most paths a checkout or pull reports as changed. */
const MAX_CHANGED_PATHS = 500;
/** Talking to a remote is slower than anything local, and slow is not stuck. */
const REMOTE_TIMEOUT_MS = 120_000;

const SHA = /^[0-9a-f]{4,40}$/;

/** The commit fields `log` and `show` are asked for, NUL-separated, one record per RS. */
const LOG_FORMAT = "%H%x00%h%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b%x1e";

export interface GitAuthor {
  name: string;
  email: string;
}

/** What a working-tree mutation touched, for the `file.changed` announcements. */
export interface GitChangedPath {
  path: string;
  change: "added" | "modified" | "deleted";
}

/** The caller named a ref, sha, or branch git will not accept. Reported as 400. */
export class GitRefError extends Error {}

/**
 * A project's repository, as the Git view sees it.
 *
 * Everything shells out to git rather than reading `.git` by hand: the
 * porcelain formats are stable, and a status that disagrees with what `git`
 * in the terminal says would be worse than a slow one. Mutations on one
 * project are queued behind each other because git takes `index.lock` and
 * the agent may be committing at the same moment a person clicks "stage".
 */
/** A project's checkout by id, or one session's worktree of it. */
export type GitTarget = TreeTarget;

export class GitService {
  readonly #chains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly workspaceRoot: string,
    private readonly timeoutMs = 30_000,
  ) {}

  /**
   * The working tree a target names: a project's checkout by its id, or a
   * session's worktree, already resolved by the caller through `treeFor`.
   */
  dir(target: GitTarget): string {
    return typeof target === "string" ? projectRoot(this.workspaceRoot, target) : target.tree;
  }

  /** Whether the project directory is a repository at all. */
  async isRepo(projectId: GitTarget): Promise<boolean> {
    try {
      await runGit(["rev-parse", "--git-dir"], this.dir(projectId), this.timeoutMs, { read: true });
      return true;
    } catch {
      return false;
    }
  }

  /** Where `origin` points, or null when there is no remote. */
  async remoteUrl(projectId: GitTarget): Promise<string | null> {
    const out = await runGit(["remote", "get-url", "origin"], this.dir(projectId), this.timeoutMs, {
      okExitCodes: [0, 2, 128],
    });
    return out.trim() || null;
  }

  // ---- reading ----------------------------------------------------------

  async status(projectId: GitTarget): Promise<GitStatus> {
    const cwd = this.dir(projectId);
    const [raw, [gitDir, shallow], remotes] = await Promise.all([
      this.#git(cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], { read: true }),
      // One process for both: the git directory, then whether it is shallow.
      this.#git(cwd, ["rev-parse", "--absolute-git-dir", "--is-shallow-repository"], { read: true }).then((s) => {
        const [dir = "", isShallow = ""] = s.split("\n").map((line) => line.trim());
        return [dir, isShallow === "true"] as const;
      }),
      this.#git(cwd, ["remote"], { read: true }).then((s) => s.split("\n").filter(Boolean)),
    ]);
    const parsed = parseStatusV2(raw);
    const [fetchedAt, merging, rebasing] = await Promise.all([
      mtime(join(gitDir, "FETCH_HEAD")),
      exists(join(gitDir, "MERGE_HEAD")),
      exists(join(gitDir, "rebase-merge")).then((r) => r || exists(join(gitDir, "rebase-apply"))),
    ]);
    return {
      branch: parsed.detached ? null : parsed.branch,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      detached: parsed.detached,
      unborn: parsed.unborn,
      isShallow: shallow,
      mergeInProgress: merging,
      rebaseInProgress: rebasing,
      lastFetchedAt: fetchedAt,
      hasRemote: remotes.includes("origin"),
      files: parsed.files.slice(0, MAX_STATUS_FILES),
      truncated: parsed.files.length > MAX_STATUS_FILES,
    };
  }

  /**
   * How many commits HEAD has that `base` does not: what a session has
   * committed since it forked. 0 for an unborn branch or a base git no
   * longer knows, so a session is never held back by a ref it cannot read.
   */
  async commitsSince(projectId: GitTarget, base: string): Promise<number> {
    const cwd = this.dir(projectId);
    const out = await this.#git(cwd, ["rev-list", "--count", `${this.#refName(base)}..HEAD`, "--"], {
      okExitCodes: [0, 128],
    });
    const count = Number.parseInt(out.trim(), 10);
    return Number.isFinite(count) ? count : 0;
  }

  /**
   * Lines added and removed since the branch left its base (`GitChanges`):
   * the upstream, else `origin/HEAD`, `origin/main` or `origin/master`, else
   * just the uncommitted work against `HEAD`. Measured from the merge base,
   * so what the base gained since does not count. New files are counted
   * whole, up to a limit: a stray `node_modules` must not stall the card.
   */
  async changes(projectId: GitTarget): Promise<GitChanges> {
    const cwd = this.dir(projectId);
    const verify = async (ref: string) =>
      (await this.#git(cwd, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", ref], { okExitCodes: [0, 1, 128], read: true })).trim();
    let base = "HEAD";
    let label = "HEAD";
    for (const candidate of ["@{upstream}", "origin/HEAD", "origin/main", "origin/master"]) {
      const full = await verify(candidate).catch(() => "");
      if (!full) continue;
      const short = full.replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "");
      const mergeBase = (await this.#git(cwd, ["merge-base", "HEAD", full], { okExitCodes: [0, 1, 128], read: true }).catch(() => "")).trim();
      if (!mergeBase) continue;
      base = mergeBase;
      // `origin/HEAD` says which branch it stands for: "vs origin/main" reads better.
      const target =
        short === "origin/HEAD"
          ? (await this.#git(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { okExitCodes: [0, 1, 128], read: true }).catch(() => "")).trim()
          : "";
      label = target ? target.replace(/^refs\/remotes\//, "") : short;
      break;
    }
    const [numstat, untracked] = await Promise.all([
      this.#git(cwd, ["diff", "--numstat", "-z", "--no-renames", base, "--"], { okExitCodes: [0, 128], read: true }).catch(() => ""),
      this.#git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], { read: true }).catch(() => ""),
    ]);
    let added = 0;
    let removed = 0;
    let files = 0;
    for (const entry of numstat.split("\0")) {
      const match = /^(\d+|-)\t(\d+|-)\t/.exec(entry);
      if (!match) continue;
      files++;
      if (match[1] !== "-") added += Number(match[1]);
      if (match[2] !== "-") removed += Number(match[2]);
    }
    const fresh = untracked.split("\0").filter(Boolean);
    files += fresh.length;
    for (const path of fresh.slice(0, MAX_COUNTED_NEW_FILES)) {
      try {
        const info = await stat(join(cwd, path));
        if (!info.isFile() || info.size > MAX_COUNTED_FILE_BYTES) continue;
        const text = await readFile(join(cwd, path), "utf8");
        if (text.includes("\0")) continue;
        added += text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      } catch {
        // gone, or unreadable: not counted
      }
    }
    return { base: label, added, removed, files };
  }

  async diff(projectId: GitTarget, path: string, scope: GitDiffScope): Promise<GitDiff> {
    const cwd = this.dir(projectId);
    const rel = this.#path(path);
    if (scope === "untracked") {
      const patch = await this.#git(
        cwd,
        ["diff", "--no-index", "--no-color", "--no-ext-diff", "-U3", "--", "/dev/null", rel],
        { okExitCodes: [0, 1] },
      );
      return patchResult(patch);
    }
    if (scope === "worktree") {
      // A file mid-conflict has markers in the working copy; the diff against
      // the index is noise, and the resolver wants the copy itself.
      const conflicted = await this.#git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z", "--", rel], { read: true });
      if (conflicted.length > 0) {
        const content = await readFile(join(cwd, rel), "utf8");
        return {
          conflict: true,
          content: content.slice(0, MAX_PATCH_BYTES),
          truncated: content.length > MAX_PATCH_BYTES,
        };
      }
    }
    const args = ["diff", "--no-color", "--no-ext-diff", "-U3", "-M"];
    if (scope === "index") args.push("--cached");
    const patch = await this.#git(cwd, [...args, "--", rel], { read: true });
    return patchResult(patch);
  }

  /**
   * What the next commit would hold, for the summary agent to describe: the
   * staged changes, or every tracked change when nothing is staged yet.
   *
   * The files and their sizes are read first, and the patch of only the
   * smaller text files after that: the whole patch of a large commit is more
   * than `runGit` takes in. `stat` names the files, whether shown or not;
   * `truncated` says the patch does not hold every change.
   */
  async commitPreview(
    projectId: GitTarget,
    maxBytes = 60_000,
  ): Promise<{ staged: boolean; stat: string; patch: string; truncated: boolean; untracked: string[] }> {
    const cwd = this.dir(projectId);
    // Outside a repository `diff` answers with its usage text; this says what is wrong.
    await this.#git(cwd, ["rev-parse", "--git-dir"], { read: true });
    const base = ["diff", "--no-color", "--no-ext-diff", "-M"];
    let staged = true;
    let files = parseNumstatZ(await this.#git(cwd, [...base, "--cached", "--numstat", "-z"], { read: true }));
    if (files.length === 0) {
      staged = false;
      files = parseNumstatZ(await this.#git(cwd, [...base, "--numstat", "-z"], { read: true }));
    }
    const shown = previewFiles(files);
    const { patch, cut } = await this.#previewPatch(cwd, [...base, ...(staged ? ["--cached"] : []), "-U2"], shown, maxBytes);
    // New files git has not been told about yet: named, not read.
    const untracked = staged
      ? []
      : (await this.#git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], { read: true }))
          .split("\0")
          .filter(Boolean)
          .slice(0, 200);
    return {
      staged,
      stat: previewStat(files),
      patch,
      truncated: cut || shown.length < files.length,
      untracked,
    };
  }

  /** The patch of the chosen files in at most `maxBytes`; `cut` when that does not hold all of it. */
  async #previewPatch(
    cwd: string,
    diff: string[],
    files: NumstatFile[],
    maxBytes: number,
  ): Promise<{ patch: string; cut: boolean }> {
    if (files.length === 0) return { patch: "", cut: false };
    // Literal, as a name may hold `*` or start with `:`. A rename needs both
    // names, or git shows the new one as an added file.
    const read = (some: NumstatFile[], timeoutMs: number) =>
      this.#git(cwd, [...diff, "--", ...some.flatMap(previewPaths).map((path) => `:(top,literal)${path}`)], { read: true, timeoutMs });
    const deadline = Date.now() + this.timeoutMs;
    try {
      return fitPatch(await read(files, this.timeoutMs), maxBytes);
    } catch {
      // One minified line can be larger than git's output may be. Without that
      // file the others can still be read, and without any of them the list of
      // files is enough to write a message from.
    }
    let patch = "";
    if (files.length > 1) {
      let room = maxBytes;
      for (const file of files.slice(0, MAX_PREVIEW_RETRIES)) {
        const left = deadline - Date.now();
        if (room <= 0 || left <= 0) break;
        const one = await read([file], left).catch(() => "");
        patch += one;
        room -= Math.min(one.length, previewShare(maxBytes));
      }
    }
    return { patch: fitPatch(patch, maxBytes).patch, cut: true };
  }

  /**
   * A file's text as HEAD has it, for the editor's change markers: what the
   * buffer is compared against as it is typed. Null for a file HEAD does not
   * hold (untracked, new, or a branch with no commits yet), one too large to
   * compare line by line, or one that is not text.
   */
  async headContent(projectId: GitTarget, path: string): Promise<string | null> {
    const cwd = this.dir(projectId);
    const rel = this.#path(path);
    // `ls-tree -l` names the blob and its size without reading it, and
    // answers nothing (rather than failing) for a path HEAD does not have.
    const listed = await this.#git(cwd, ["ls-tree", "-l", "-z", "HEAD", "--", rel], {
      read: true,
      okExitCodes: [0, 128],
    });
    const entry = listed.split("\0").find(Boolean);
    const match = entry && /^\d+ blob ([0-9a-f]+)\s+(\d+)\t/.exec(entry);
    if (!match) return null;
    const [, blob, size] = match;
    if (Number(size) > MAX_PATCH_BYTES) return null;
    const content = await this.#git(cwd, ["cat-file", "blob", blob!], { read: true });
    return content.includes("\0") ? null : content;
  }

  async log(projectId: GitTarget, options: { skip?: number; limit?: number } = {}): Promise<GitLogPage> {
    const cwd = this.dir(projectId);
    const skip = Math.max(0, options.skip ?? 0);
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const shallow = (await this.#git(cwd, ["rev-parse", "--is-shallow-repository"], { read: true })).trim() === "true";
    let out: string;
    try {
      out = await this.#git(cwd, ["log", `--format=${LOG_FORMAT}`, `--skip=${skip}`, `-n${limit + 1}`], { read: true });
    } catch (error) {
      // A branch with no commits yet is not an error, it is an empty page.
      if (error instanceof GitError && /does not have any commits|bad default revision/i.test(error.stderr)) {
        return { commits: [], hasMore: false, isShallow: shallow };
      }
      throw error;
    }
    const commits = parseLog(out);
    return { commits: commits.slice(0, limit), hasMore: commits.length > limit, isShallow: shallow };
  }

  async show(projectId: GitTarget, sha: string): Promise<GitCommitDetail> {
    const cwd = this.dir(projectId);
    const ref = this.#sha(sha);
    const meta = await this.#git(cwd, ["show", "-s", `--format=${LOG_FORMAT}`, ref, "--"]);
    const [commit] = parseLog(meta);
    if (!commit) throw new GitRefError(`unknown commit: ${sha}`);
    const names = await this.#git(cwd, [
      "diff-tree",
      "-r",
      "-M",
      "-z",
      "--name-status",
      "--no-commit-id",
      ...revisionRange(commit),
      "--",
    ]);
    return { commit, files: parseNameStatusZ(names) };
  }

  async commitDiff(projectId: GitTarget, sha: string, path: string): Promise<GitDiff> {
    const cwd = this.dir(projectId);
    const ref = this.#sha(sha);
    const rel = this.#path(path);
    const [commit] = parseLog(await this.#git(cwd, ["show", "-s", `--format=${LOG_FORMAT}`, ref, "--"]));
    if (!commit) throw new GitRefError(`unknown commit: ${sha}`);
    const patch = await this.#git(cwd, [
      "diff-tree",
      "-p",
      "-M",
      "-U3",
      "--no-color",
      "--no-ext-diff",
      "--no-commit-id",
      ...revisionRange(commit),
      "--",
      rel,
    ]);
    return patchResult(patch);
  }

  async branches(projectId: GitTarget): Promise<GitBranchList> {
    const cwd = this.dir(projectId);
    const out = await this.#git(
      cwd,
      [
        "for-each-ref",
        "--format=%(refname)%00%(objectname:short)%00%(upstream:short)%00%(committerdate:iso-strict)%00%(HEAD)",
        "--sort=-committerdate",
        "refs/heads",
        "refs/remotes",
      ],
      { read: true },
    );
    return parseForEachRef(out);
  }

  // ---- the index and working tree ---------------------------------------

  stage(projectId: GitTarget, paths: string[] | "all"): Promise<void> {
    return this.#serial(projectId, async (cwd) => {
      if (paths === "all") await this.#git(cwd, ["add", "-A"]);
      else await this.#git(cwd, ["add", "-A", "--", ...this.#paths(paths)]);
    });
  }

  unstage(projectId: GitTarget, paths: string[] | "all"): Promise<void> {
    return this.#serial(projectId, async (cwd) => {
      const rel = paths === "all" ? [] : this.#paths(paths);
      if (await this.#hasHead(cwd)) {
        await this.#git(cwd, ["reset", "-q", "--", ...rel]);
      } else {
        // Nothing to reset the index back to before the first commit; the
        // entries themselves have to go.
        await this.#git(cwd, ["rm", "--cached", "-r", "-q", ...(rel.length ? ["--", ...rel] : ["--", "."])]);
      }
    });
  }

  /**
   * Throws away changes: tracked files go back to HEAD, untracked ones are
   * deleted. `all` means every changed file in the status.
   */
  discard(projectId: GitTarget, paths: string[] | "all"): Promise<GitChangedPath[]> {
    return this.#serial(projectId, async (cwd) => {
      const status = parseStatusV2(
        await this.#git(cwd, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]),
      );
      const wanted = paths === "all" ? null : new Set(this.#paths(paths));
      const files = status.files.filter((f) => !wanted || wanted.has(f.path));
      const untracked = files.filter((f) => f.untracked).map((f) => f.path);
      const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
      const hasHead = await this.#hasHead(cwd);
      if (tracked.length > 0) {
        if (hasHead) {
          await this.#git(cwd, ["restore", "--staged", "--worktree", "--source=HEAD", "--", ...tracked]);
        } else {
          await this.#git(cwd, ["rm", "--cached", "-r", "-q", "--", ...tracked]);
        }
      }
      if (untracked.length > 0) await this.#git(cwd, ["clean", "-f", "--", ...untracked]);
      // A file added since HEAD is gone once restored; `restore` deletes it.
      return files.map((f) => ({
        path: f.path,
        change: f.untracked || (f.index === "A" && hasHead) || !hasHead ? "deleted" : "modified",
      }));
    });
  }

  commit(
    projectId: GitTarget,
    message: { summary: string; description?: string },
    author: GitAuthor,
  ): Promise<{ sha: string; branch: string | null }> {
    return this.#serial(projectId, async (cwd) => {
      const args = [
        // Passed as config rather than set in the repository: the identity
        // belongs to this commit, and the agent's own commits resolve it the
        // same way rather than inheriting a name from here.
        ...identity(author),
        "commit",
        "--no-verify",
        "-m",
        message.summary,
      ];
      if (message.description?.trim()) args.push("-m", message.description.trim());
      await this.#git(cwd, args);
      const sha = (await this.#git(cwd, ["rev-parse", "HEAD"])).trim();
      const branch = (await this.#git(cwd, ["branch", "--show-current"])).trim() || null;
      return { sha, branch };
    });
  }

  // ---- branches ---------------------------------------------------------

  /**
   * Switches branches. A remote branch (`origin/x`) gets a local `x`
   * tracking it, or is simply switched to when `x` already exists.
   */
  checkout(projectId: GitTarget, branch: string, remote = false): Promise<GitChangedPath[]> {
    return this.#serial(projectId, (cwd) => withSharedAgentFilesAside(cwd, this.#runner(cwd), async () => {
      const before = await this.#head(cwd);
      if (remote) {
        const local = branch.replace(/^[^/]+\//, "");
        this.#branchName(local);
        // Another session's pushed branch: checking it out here would put
        // two sessions on one branch.
        if (isSessionBranch(local)) throw new GitRefError(RESERVED_PREFIX);
        const have = await this.#git(cwd, ["branch", "--list", "--", local]);
        if (have.trim()) await this.#git(cwd, ["switch", "--", local]);
        else await this.#git(cwd, ["switch", "--track", "-c", local, `${this.#refName(branch)}`]);
      } else {
        await this.#git(cwd, ["switch", "--", this.#branchName(branch)]);
      }
      return this.#changedBetween(cwd, before, await this.#head(cwd));
    }));
  }

  createBranch(projectId: GitTarget, name: string): Promise<void> {
    return this.#serial(projectId, async (cwd) => {
      if (isReservedBranchName(name)) throw new GitRefError(RESERVED_PREFIX);
      await this.#git(cwd, ["switch", "-c", this.#branchName(name)]);
    });
  }

  // ---- the remote -------------------------------------------------------

  fetch(projectId: GitTarget, auth: GitAuth | null, options: { unshallow?: boolean } = {}): Promise<void> {
    return this.#serial(projectId, async (cwd) => {
      await this.#widenRefspec(cwd);
      const args = ["fetch", "--prune", "origin"];
      if (options.unshallow) {
        const shallow = (await this.#git(cwd, ["rev-parse", "--is-shallow-repository"])).trim() === "true";
        if (shallow) args.push("--unshallow");
      }
      await this.#git(cwd, args, { auth, timeoutMs: REMOTE_TIMEOUT_MS });
    });
  }

  /**
   * Merges the upstream in. A conflict is an outcome, not a failure: git
   * exits 1, the tree holds the markers, and the caller shows the resolver.
   */
  pull(
    projectId: GitTarget,
    auth: GitAuth | null,
    author: GitAuthor,
  ): Promise<{ conflicts: boolean; changed: GitChangedPath[] }> {
    return this.#serial(projectId, (cwd) => withSharedAgentFilesAside(cwd, this.#runner(cwd), async () => {
      await this.#widenRefspec(cwd);
      const before = await this.#head(cwd);
      // A pull that has to merge writes a commit, and a commit needs a name.
      try {
        await this.#git(cwd, [...identity(author), "pull", "--no-rebase", "--ff", "--no-edit", "origin"], {
          auth,
          timeoutMs: REMOTE_TIMEOUT_MS,
        });
      } catch (error) {
        // Exit 1 also means a dirty tree, a refused fetch, etc. Only an
        // actual unmerged index is a conflict the resolver can handle.
        if (!(error instanceof GitError) || error.exitCode !== 1 || !(await this.#conflicted(cwd))) throw error;
      }
      const conflicts = await this.#conflicted(cwd);
      // During a conflicted merge HEAD stays put, but files have changed.
      const changed = conflicts
        ? parseNameStatusZ(await this.#git(cwd, ["diff", "HEAD", "--name-status", "-z", "--"]))
            .slice(0, MAX_CHANGED_PATHS)
            .map((f): GitChangedPath => ({ path: f.path, change: f.status === "D" ? "deleted" : f.status === "A" ? "added" : "modified" }))
        : await this.#changedBetween(cwd, before, await this.#head(cwd));
      return { conflicts, changed };
    }));
  }

  /**
   * Merges another branch -- local, or `origin/x` -- into the current one.
   * Like a pull, a conflict is an outcome: the tree holds the markers and the
   * view shows the resolver.
   */
  merge(
    projectId: GitTarget,
    branch: string,
    author: GitAuthor,
    options: { squash?: boolean } = {},
  ): Promise<{ conflicts: boolean; changed: GitChangedPath[] }> {
    return this.#serial(projectId, (cwd) => withSharedAgentFilesAside(cwd, this.#runner(cwd), async () => {
      const ref = this.#refName(branch);
      const before = await this.#head(cwd);
      if (!before) throw new GitRefError("this repository has no commits to merge into yet");
      const args = options.squash ? ["merge", "--squash", "--", ref] : ["merge", "--no-ff", "--no-edit", "--", ref];
      try {
        await this.#git(cwd, [...identity(author), ...args]);
        // A squash stages the result; it becomes one commit of its own.
        if (options.squash && (await this.#git(cwd, ["diff", "--cached", "--name-only"])).trim()) {
          await this.#git(cwd, [...identity(author), "commit", "--no-verify", "-m", `Squashed merge of ${branch}`]);
        }
      } catch (error) {
        if (!(error instanceof GitError) || error.exitCode !== 1 || !(await this.#conflicted(cwd))) throw error;
      }
      const conflicts = await this.#conflicted(cwd);
      const changed = conflicts
        ? parseNameStatusZ(await this.#git(cwd, ["diff", "HEAD", "--name-status", "-z", "--"]))
            .slice(0, MAX_CHANGED_PATHS)
            .map((f): GitChangedPath => ({ path: f.path, change: f.status === "D" ? "deleted" : f.status === "A" ? "added" : "modified" }))
        : await this.#changedBetween(cwd, before, await this.#head(cwd));
      return { conflicts, changed };
    }));
  }

  /** Pushes the current branch, publishing it when it has no upstream yet. */
  // TODO: decide whether Publish should push a session's own `ucch/*`
  // branch at all. It is how `origin/ucch/*` refs reach the remote (and every
  // other clone); branch lists hide them, but they still pile up on origin.
  push(projectId: GitTarget, auth: GitAuth | null): Promise<{ branch: string; remoteSha: string }> {
    return this.#serial(projectId, async (cwd) => {
      await this.#widenRefspec(cwd);
      const branch = (await this.#git(cwd, ["branch", "--show-current"])).trim();
      if (!branch) throw new GitRefError("cannot push a detached HEAD");
      const upstream = await this.#git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], {
        okExitCodes: [0, 128],
      });
      const args = upstream.trim() ? ["push", "origin", `HEAD:refs/heads/${branch}`] : ["push", "-u", "origin", branch];
      await this.#git(cwd, args, { auth, timeoutMs: REMOTE_TIMEOUT_MS });
      const remoteSha = (await this.#git(cwd, ["rev-parse", `refs/remotes/origin/${branch}`])).trim();
      return { branch, remoteSha };
    });
  }

  /**
   * Points `origin` at a repository and brings what is there in.
   *
   * The remote is added, fetched, and its branch merged into the current one
   * -- the same-named branch when it has one, the remote's default otherwise
   * -- so the two histories meet here, where conflicts can be resolved,
   * rather than in a push the remote refuses. `--allow-unrelated-histories`
   * because a project started here and a repository started on GitHub share
   * no commit, and that is the whole point of connecting them. An unborn
   * branch simply takes the remote's tree. A merge that conflicts is an
   * outcome, as in `pull`; a fetch that fails takes the remote away again so
   * a typo does not leave `origin` pointing at nothing.
   */
  connectRemote(
    projectId: GitTarget,
    url: string,
    auth: GitAuth | null,
    author: GitAuthor,
  ): Promise<{ mergedFrom: string | null; conflicts: boolean; changed: GitChangedPath[] }> {
    return this.#serial(projectId, async (cwd) => {
      const safe = safeRepoUrl(url);
      await this.#git(cwd, ["remote", "add", "origin", "--", safe]);
      try {
        await this.#git(cwd, ["fetch", "--prune", "origin"], { auth, timeoutMs: REMOTE_TIMEOUT_MS });
        // `origin/HEAD` is only written by a clone; asked for here so a
        // remote whose default branch is not ours can still be merged.
        await this.#git(cwd, ["remote", "set-head", "origin", "--auto"], { auth, timeoutMs: REMOTE_TIMEOUT_MS, okExitCodes: [0, 1, 128] });
      } catch (error) {
        await this.#git(cwd, ["remote", "remove", "origin"]).catch(() => {});
        throw error;
      }
      const branch = (await this.#git(cwd, ["branch", "--show-current"])).trim();
      if (!branch) return { mergedFrom: null, conflicts: false, changed: [] };
      const target = await this.#remoteBranchFor(cwd, branch);
      if (!target) return { mergedFrom: null, conflicts: false, changed: [] };
      const before = await this.#head(cwd);
      const out = await this.#git(
        cwd,
        [...identity(author), "merge", "--no-edit", "--allow-unrelated-histories", "--", target],
        { okExitCodes: [0, 1] },
      );
      const conflicts = /CONFLICT|Automatic merge failed/i.test(out) || (await this.#conflicted(cwd));
      // Tracking is set once the histories are joined, so the toolbar's push
      // and pull know where to go. A default branch under another name is
      // merged but not tracked: the push will publish ours beside it.
      if (target === `origin/${branch}`) {
        await this.#git(cwd, ["branch", `--set-upstream-to=${target}`, branch]);
      }
      const changed = await this.#changedBetween(cwd, before, await this.#head(cwd));
      return { mergedFrom: target, conflicts, changed };
    });
  }

  /**
   * Points an existing `origin` somewhere else. Nothing is fetched or
   * merged: the history stays as it is, and the next fetch or push is what
   * talks to the new address.
   */
  setRemoteUrl(projectId: GitTarget, url: string): Promise<void> {
    return this.#serial(projectId, async (cwd) => {
      await this.#git(cwd, ["remote", "set-url", "origin", "--", safeRepoUrl(url)]);
    });
  }

  /** Forgets `origin`, and with it every remote-tracking branch. Local commits stay. */
  removeRemote(projectId: GitTarget): Promise<void> {
    return this.#serial(projectId, async (cwd) => {
      await this.#git(cwd, ["remote", "remove", "origin"]);
    });
  }

  // ---- conflicts --------------------------------------------------------

  resolve(projectId: GitTarget, path: string, strategy: GitResolveStrategy): Promise<void> {
    return this.#serial(projectId, async (cwd) => {
      const rel = this.#path(path);
      if (strategy !== "mark") {
        await this.#git(cwd, ["checkout", `--${strategy}`, "--", rel]);
      }
      await this.#git(cwd, ["add", "--", rel]);
    });
  }

  abortMerge(projectId: GitTarget): Promise<GitChangedPath[]> {
    return this.#serial(projectId, async (cwd) => {
      const gitDir = (await this.#git(cwd, ["rev-parse", "--absolute-git-dir"])).trim();
      const changedBefore = parseStatusV2(
        await this.#git(cwd, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]),
      ).files.map((f) => f.path);
      if ((await exists(join(gitDir, "rebase-merge"))) || (await exists(join(gitDir, "rebase-apply")))) {
        await this.#git(cwd, ["rebase", "--abort"]);
      } else {
        await this.#git(cwd, ["merge", "--abort"]);
      }
      return changedBefore.slice(0, MAX_CHANGED_PATHS).map((path) => ({ path, change: "modified" as const }));
    });
  }

  // ---- internals --------------------------------------------------------

  /** `#git` bound to one tree, for `withSharedAgentFilesAside`. */
  #runner(cwd: string) {
    return (argv: string[], options?: { okExitCodes?: readonly number[]; read?: boolean }) => this.#git(cwd, argv, options);
  }

  #git(
    cwd: string,
    argv: string[],
    options: { auth?: GitAuth | null; okExitCodes?: readonly number[]; timeoutMs?: number; read?: boolean } = {},
  ): Promise<string> {
    return runGit(argv, cwd, options.timeoutMs ?? this.timeoutMs, {
      auth: options.auth,
      okExitCodes: options.okExitCodes,
      read: options.read,
    });
  }

  /** Runs one mutation after any other in flight for the same project. */
  #serial<T>(projectId: GitTarget, work: (cwd: string) => Promise<T>): Promise<T> {
    // Keyed by tree: each worktree has an index (and `index.lock`) of its own.
    const cwd = this.dir(projectId);
    const previous = this.#chains.get(cwd) ?? Promise.resolve();
    const next = previous.then(
      () => work(cwd),
      () => work(cwd),
    );
    this.#chains.set(cwd, next);
    next.finally(() => {
      if (this.#chains.get(cwd) === next) this.#chains.delete(cwd);
    }).catch(() => {});
    return next;
  }

  #path(path: string): string {
    if (isAbsolute(path)) throw new PathError(`path must be relative: ${path}`);
    const normalized = normalizeWorkspacePath(path);
    if (normalized === null || normalized === "") throw new PathError(`path escapes the workspace: ${path}`);
    return normalized;
  }

  #paths(paths: string[]): string[] {
    return paths.map((p) => this.#path(p));
  }

  #sha(sha: string): string {
    if (!SHA.test(sha)) throw new GitRefError(`not a commit id: ${sha}`);
    return sha;
  }

  /** A branch name git would accept, and one that cannot be read as an option. */
  #branchName(name: string): string {
    if (name.startsWith("-") || name.includes("\0") || !/^[^\s~^:?*[\\]+$/.test(name) || name.includes("..")) {
      throw new GitRefError(`not a valid branch name: ${name}`);
    }
    return name;
  }

  #refName(name: string): string {
    return this.#branchName(name);
  }

  /**
   * A `--depth 1` clone is also a single-branch clone: its fetch refspec
   * names the one branch, so no other branch of the remote ever appears and
   * a published branch gets no remote-tracking ref. Widened once, before
   * anything talks to the remote; a no-op on a repository that is already
   * fetching everything.
   */
  async #widenRefspec(cwd: string): Promise<void> {
    const current = await this.#git(cwd, ["config", "--get-all", "remote.origin.fetch"], { okExitCodes: [0, 1] });
    const wanted = "+refs/heads/*:refs/remotes/origin/*";
    if (!current.trim()) return; // no origin at all; the remote command will say so
    if (current.split("\n").includes(wanted)) return;
    await this.#git(cwd, ["config", "remote.origin.fetch", wanted]);
  }

  /** `origin/<branch>` when the remote has it, else the remote's default branch, else null. */
  async #remoteBranchFor(cwd: string, branch: string): Promise<string | null> {
    const same = await this.#git(cwd, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`], {
      okExitCodes: [0, 1],
    });
    if (same.trim()) return `origin/${branch}`;
    const head = await this.#git(cwd, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], { okExitCodes: [0, 1] });
    const name = head.trim().replace(/^refs\/remotes\//, "");
    return name || null;
  }

  async #hasHead(cwd: string): Promise<boolean> {
    const out = await this.#git(cwd, ["rev-parse", "--verify", "-q", "HEAD"], { okExitCodes: [0, 1] });
    return out.trim().length > 0;
  }

  async #head(cwd: string): Promise<string | null> {
    const out = await this.#git(cwd, ["rev-parse", "--verify", "-q", "HEAD"], { okExitCodes: [0, 1] });
    return out.trim() || null;
  }

  async #conflicted(cwd: string): Promise<boolean> {
    const out = await this.#git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]);
    return out.length > 0;
  }

  /** Every path that differs between two commits, as the tree changed. */
  async #changedBetween(cwd: string, before: string | null, after: string | null): Promise<GitChangedPath[]> {
    if (!before || !after || before === after) return [];
    const out = await this.#git(cwd, ["diff", "--name-status", "-z", "-M", before, after, "--"]);
    return parseNameStatusZ(out)
      .slice(0, MAX_CHANGED_PATHS)
      .map((f) => ({
        path: f.path,
        change: f.status === "A" ? "added" : f.status === "D" ? "deleted" : "modified",
      }));
  }
}

// ---- parsers ----------------------------------------------------------------

export interface ParsedStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  unborn: boolean;
  files: GitFileStatus[];
}

/**
 * Reads `git status --porcelain=v2 --branch -z`.
 *
 * Every record ends in NUL; a rename (`2`) has a second NUL-terminated field
 * carrying the original path, which is why records cannot simply be split on
 * NUL and read one at a time.
 */
export function parseStatusV2(raw: string): ParsedStatus {
  const result: ParsedStatus = {
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    detached: false,
    unborn: false,
    files: [],
  };
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]!;
    if (line === "") continue;
    if (line.startsWith("# ")) {
      const [key, ...rest] = line.slice(2).split(" ");
      const value = rest.join(" ");
      if (key === "branch.oid") result.unborn = value === "(initial)";
      else if (key === "branch.head") {
        if (value === "(detached)") result.detached = true;
        else result.branch = value;
      } else if (key === "branch.upstream") result.upstream = value;
      else if (key === "branch.ab") {
        const m = /\+(\d+) -(\d+)/.exec(value);
        if (m) {
          result.ahead = Number(m[1]);
          result.behind = Number(m[2]);
        }
      }
      continue;
    }
    const kind = line[0];
    if (kind === "?") {
      result.files.push({
        path: line.slice(2),
        index: ".",
        worktree: ".",
        untracked: true,
        conflicted: false,
      });
      continue;
    }
    if (kind === "!") continue;
    if (kind === "1") {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const fields = line.split(" ");
      const xy = fields[1] ?? "..";
      const path = fields.slice(8).join(" ");
      result.files.push({
        path,
        index: change(xy[0]),
        worktree: change(xy[1]),
        untracked: false,
        conflicted: false,
      });
      continue;
    }
    if (kind === "2") {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const fields = line.split(" ");
      const xy = fields[1] ?? "..";
      const path = fields.slice(9).join(" ");
      const origPath = parts[++i] ?? "";
      result.files.push({
        path,
        origPath,
        index: change(xy[0]),
        worktree: change(xy[1]),
        untracked: false,
        conflicted: false,
      });
      continue;
    }
    if (kind === "u") {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const fields = line.split(" ");
      const xy = fields[1] ?? "UU";
      const path = fields.slice(10).join(" ");
      result.files.push({
        path,
        index: "U",
        worktree: "U",
        untracked: false,
        conflicted: true,
        conflictKind: xy,
      });
    }
  }
  return result;
}

function change(letter: string | undefined): GitChange {
  switch (letter) {
    case "A":
    case "M":
    case "D":
    case "R":
    case "T":
    case "C":
    case "U":
      return letter;
    default:
      return ".";
  }
}

/** Reads the `LOG_FORMAT` records `log` and `show` print. */
export function parseLog(out: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of out.split("\x1e")) {
    const trimmed = record.replace(/^\n/, "");
    if (!trimmed.trim()) continue;
    const [sha, shortSha, parents, authorName, authorEmail, date, subject, ...rest] = trimmed.split("\0");
    if (!sha || !shortSha) continue;
    commits.push({
      sha,
      shortSha,
      parents: (parents ?? "").split(" ").filter(Boolean),
      authorName: authorName ?? "",
      authorEmail: authorEmail ?? "",
      date: date ?? "",
      subject: subject ?? "",
      body: rest.join("\0").replace(/\n+$/, ""),
    });
  }
  return commits;
}

/** Why a `ucch/` branch cannot be made or checked out by hand. */
export const RESERVED_PREFIX = `the "${SESSION_BRANCH_PREFIX}" prefix is reserved for UCCH session branches`;

/**
 * Reads `for-each-ref` over `refs/heads` and `refs/remotes`. Sessions'
 * branches -- `ucch/*` and `<remote>/ucch/*` -- are not the project's and
 * are dropped, as is `<remote>/HEAD`; `current` is kept whatever it is.
 */
export function parseForEachRef(out: string): GitBranchList {
  const local: GitBranch[] = [];
  const remote: GitBranch[] = [];
  let current: string | null = null;
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [refname, sha, upstream, date, head] = line.split("\0");
    if (!refname || !sha) continue;
    const isCurrent = head === "*";
    if (refname.startsWith("refs/heads/")) {
      const name = refname.slice("refs/heads/".length);
      if (isCurrent) current = name;
      if (isSessionBranch(name)) continue;
      local.push({ name, sha, upstream: upstream || null, date: date ?? "", current: isCurrent });
    } else if (refname.startsWith("refs/remotes/")) {
      const name = refname.slice("refs/remotes/".length);
      // `origin/HEAD` is a pointer at the default branch, not a branch.
      if (name.endsWith("/HEAD") || isSessionBranch(name, true)) continue;
      remote.push({ name, sha, upstream: null, date: date ?? "", current: false });
    }
  }
  return { current, currentIsSession: current !== null && isSessionBranch(current), local, remote };
}

/** Reads `--name-status -z`: a status, a path, and for renames the new path too. */
export function parseNameStatusZ(out: string): GitCommitFile[] {
  const parts = out.split("\0");
  const files: GitCommitFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i]!;
    if (!status) continue;
    const letter = change(status[0]);
    if (letter === "R" || letter === "C") {
      const origPath = parts[++i] ?? "";
      const path = parts[++i] ?? "";
      files.push({ path, origPath, status: letter });
    } else {
      files.push({ path: parts[++i] ?? "", status: letter });
    }
  }
  return files;
}

/** One file of `diff --numstat`: its changed lines, or null for a binary file. */
interface NumstatFile {
  path: string;
  origPath?: string;
  lines: { added: number; removed: number } | null;
}

/**
 * Reads `diff --numstat -z`: the two counts and the path, or for a rename an
 * empty path with the old and the new one as the next two fields. A
 * conflicted file can be listed twice; the entry with more lines is kept.
 */
function parseNumstatZ(out: string): NumstatFile[] {
  const files = new Map<string, NumstatFile>();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([^]*)$/.exec(parts[i]!);
    if (!match) continue;
    const lines = match[1] === "-" ? null : { added: Number(match[1]), removed: Number(match[2]) };
    const file: NumstatFile = match[3] ? { path: match[3], lines } : { origPath: parts[++i] ?? "", path: parts[++i] ?? "", lines };
    const seen = files.get(file.path);
    if (!seen || changedLines(file) > changedLines(seen)) files.set(file.path, file);
  }
  return [...files.values()];
}

/** A binary file has no lines to show, so it counts as larger than any other. */
function changedLines(file: NumstatFile): number {
  return file.lines ? file.lines.added + file.lines.removed : Infinity;
}

function previewPaths(file: NumstatFile): string[] {
  return file.origPath === undefined ? [file.path] : [file.origPath, file.path];
}

/**
 * The files whose patch a commit preview shows: the smallest first, so that
 * as many as possible fit. When none does, the smallest text file, whose
 * start still says more than its name.
 */
function previewFiles(files: NumstatFile[]): NumstatFile[] {
  const shown: NumstatFile[] = [];
  let lines = 0;
  let bytes = 0;
  const bySize = [...files].sort((a, b) => changedLines(a) - changedLines(b) || 0);
  for (const file of bySize) {
    lines += changedLines(file);
    bytes += Buffer.byteLength(previewPaths(file).join());
    if (changedLines(file) > MAX_PREVIEW_FILE_LINES || lines > MAX_PREVIEW_LINES) break;
    if (shown.length === MAX_PREVIEW_FILES || bytes > MAX_PREVIEW_PATH_BYTES) break;
    shown.push(file);
  }
  return shown.length > 0 ? shown : bySize.slice(0, 1).filter((file) => file.lines);
}

/** What one file may take of a patch that does not fit, when there are others. */
function previewShare(maxBytes: number): number {
  return Math.floor(maxBytes / 3);
}

/**
 * Cuts a patch of several files to `maxBytes`: the shortest files first and
 * none more than its share, so that one long line does not push out the rest.
 */
function fitPatch(patch: string, maxBytes: number): { patch: string; cut: boolean } {
  if (patch.length <= maxBytes) return { patch, cut: false };
  // Every line of a file's content starts with a space, `+` or `-`. Not `^`,
  // which also matches after a carriage return in the middle of such a line.
  const files = patch.split(/(?<=\n)(?=diff --(?:git|cc|combined) )/);
  if (files.length === 1) return { patch: patch.slice(0, maxBytes), cut: true };
  const share = previewShare(maxBytes);
  const fitted = files
    .sort((a, b) => a.length - b.length)
    .map((file) => (file.length > share ? `${file.slice(0, share - 1)}\n` : file));
  return { patch: fitted.join("").slice(0, maxBytes), cut: true };
}

/** The files of a commit preview, one a line with their sizes, and the totals last. */
function previewStat(files: NumstatFile[]): string {
  if (files.length === 0) return "";
  // A name with a line break in it would read as two files.
  // eslint-disable-next-line no-control-regex
  const name = (path: string) => (/[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path);
  const listed = files
    .slice(0, MAX_PREVIEW_FILES)
    .map((f) => `${previewPaths(f).map(name).join(" => ")} | ${f.lines ? `+${f.lines.added} -${f.lines.removed}` : "binary"}`);
  const added = files.reduce((sum, f) => sum + (f.lines?.added ?? 0), 0);
  const removed = files.reduce((sum, f) => sum + (f.lines?.removed ?? 0), 0);
  const cut = files.length > MAX_PREVIEW_FILES ? ` (only the first ${MAX_PREVIEW_FILES} are listed)` : "";
  return [...listed, `${files.length} ${files.length === 1 ? "file" : "files"} changed, +${added} -${removed}${cut}`].join("\n");
}

/**
 * What a commit is compared against: its first parent, or nothing for the
 * first commit. Spelled out because `diff-tree <merge>` on its own prints no
 * diff at all -- git wants to be told which side of a merge to look from,
 * and the first parent is the side every hosting UI shows.
 */
function revisionRange(commit: GitCommit): string[] {
  const parent = commit.parents[0];
  return parent ? [parent, commit.sha] : ["--root", commit.sha];
}

function identity(author: GitAuthor): string[] {
  return ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`];
}

function patchResult(patch: string): GitDiff {
  const binary = /^Binary files .* differ$/m.test(patch) || patch.includes("GIT binary patch");
  return {
    conflict: false,
    patch: binary ? "" : patch.slice(0, MAX_PATCH_BYTES),
    binary,
    truncated: !binary && patch.length > MAX_PATCH_BYTES,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function mtime(path: string): Promise<string | null> {
  try {
    return (await stat(path)).mtime.toISOString();
  } catch {
    return null;
  }
}
