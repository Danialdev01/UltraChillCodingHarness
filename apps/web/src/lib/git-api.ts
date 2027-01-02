import type {
  GitBranchList,
  GitCommitDetail,
  GitCommitResult,
  GitConnectResult,
  GitDiff,
  GitDiffScope,
  GitLanding,
  GitLandingResult,
  GitLogPage,
  GitRemoteInfo,
  GitResolveStrategy,
  GitChanges, GitStatus,
  GitSyncResult,
} from "@ucch/protocol"

import { projectApiUrl, type ProjectTarget } from "./project-target"

/**
 * The project's repository, over the API.
 *
 * Thin calls to `/api/projects/{hash}/git/...`. Every mutation answers with
 * the fresh status, so the view swaps its state for the response rather than
 * asking again. Nothing is cached here.
 */

/** A failure the server explained, with the parts the view acts on. */
export class GitApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The project directory is not a repository at all. */
    readonly notRepo = false,
    /** The remote wants credentials the account has not given. */
    readonly needsToken = false,
  ) {
    super(message)
    this.name = "GitApiError"
  }
}

async function fail(response: Response, fallback: string): Promise<never> {
  const body = (await response.json().catch(() => ({}))) as {
    error?: string
    notRepo?: boolean
    needsToken?: boolean
  }
  throw new GitApiError(body.error ?? fallback, response.status, body.notRepo ?? false, body.needsToken ?? false)
}

async function get<T>(hash: ProjectTarget, path: string, fallback: string): Promise<T> {
  const response = await fetch(projectApiUrl(hash, `git/${path}`), { credentials: "include" })
  if (!response.ok) await fail(response, fallback)
  return (await response.json()) as T
}

async function post<T>(hash: ProjectTarget, path: string, body: unknown, fallback: string): Promise<T> {
  const response = await fetch(projectApiUrl(hash, `git/${path}`), {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body ?? {}),
  })
  if (!response.ok) await fail(response, fallback)
  return (await response.json()) as T
}

async function send<T>(hash: ProjectTarget, path: string, method: "PUT" | "DELETE", body: unknown, fallback: string): Promise<T> {
  const response = await fetch(projectApiUrl(hash, `git/${path}`), {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    credentials: "include",
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) await fail(response, fallback)
  return (await response.json()) as T
}

type Paths = string[] | "all"
const pathsBody = (paths: Paths) => (paths === "all" ? { all: true } : { paths })

export const fetchGitStatus = (hash: ProjectTarget) => get<GitStatus>(hash, "status", "Could not read the repository.")

/** Lines added and removed since the branch left its base: the session card's branch row. */
export const fetchGitChanges = (hash: ProjectTarget) => get<GitChanges>(hash, "changes", "Could not count the changes.")

/** Where a session's work goes, and what is still waiting. Only for a session with a folder of its own. */
export const fetchGitLanding = (hash: ProjectTarget) => get<GitLanding>(hash, "landing", "Could not read what is waiting to be merged.")

/** Merges a session's work into its branch, or has it merged when its agent finishes. `update`: also take in origin's. */
export const gitLand = (hash: ProjectTarget, update = false) => post<GitLandingResult>(hash, "landing", { update }, "Could not merge the session's work.")

/** A person merges the blocked work of a session that works for the Orchestrator. */
export const gitLandStaff = (hash: ProjectTarget) => post<GitLandingResult>(hash, "landing", { byPerson: true }, "Could not merge the session's work.")

/** Moves a session to another branch; `create` keeps its work on a new one instead. */
export const gitLandingBranch = (hash: ProjectTarget, name: string, create = false) =>
  post<GitLandingResult>(hash, "landing/branch", { name, create }, create ? "Could not create the branch." : "Could not switch branches.")

/** Has the session's agent resolve what would not merge. */
export const gitLandingFix = (hash: ProjectTarget, session?: string) => post<GitLandingResult>(hash, "landing/fix", { session }, "Could not ask the agent.")

/** Pushes the branch a session works for. */
export const gitLandingPush = (hash: ProjectTarget) => post<GitLandingResult>(hash, "landing/push", {}, "Could not push to origin.")

export const fetchGitDiff = (hash: ProjectTarget, path: string, scope: GitDiffScope) =>
  get<GitDiff>(hash, `diff?path=${encodeURIComponent(path)}&scope=${scope}`, "Could not read the diff.")

/** A file as HEAD has it; `content` is null when HEAD holds no text for it. */
export const fetchGitHeadContent = (hash: ProjectTarget, path: string) =>
  get<{ content: string | null }>(hash, `head-content?path=${encodeURIComponent(path)}`, "Could not read the file at HEAD.")

export const fetchGitLog = (hash: ProjectTarget, skip = 0, limit = 50) =>
  get<GitLogPage>(hash, `log?skip=${skip}&limit=${limit}`, "Could not read the history.")

export const fetchGitCommit = (hash: ProjectTarget, sha: string) =>
  get<GitCommitDetail>(hash, `commits/${sha}`, "Could not read the commit.")

export const fetchGitCommitDiff = (hash: ProjectTarget, sha: string, path: string) =>
  get<GitDiff>(hash, `commits/${sha}/diff?path=${encodeURIComponent(path)}`, "Could not read the diff.")

export const fetchGitBranches = (hash: ProjectTarget) => get<GitBranchList>(hash, "branches", "Could not list branches.")

export const gitStage = (hash: ProjectTarget, paths: Paths) =>
  post<GitStatus>(hash, "stage", pathsBody(paths), "Could not stage the changes.")

export const gitUnstage = (hash: ProjectTarget, paths: Paths) =>
  post<GitStatus>(hash, "unstage", pathsBody(paths), "Could not unstage the changes.")

export const gitDiscard = (hash: ProjectTarget, paths: Paths) =>
  post<GitStatus>(hash, "discard", pathsBody(paths), "Could not discard the changes.")

export const gitCommit = (hash: ProjectTarget, summary: string, description?: string) =>
  post<GitCommitResult>(hash, "commit", { summary, description }, "Could not commit.")

/**
 * A commit message drafted from the changes by the summary agent (Settings →
 * Preferences): from the staged changes, or every change when none are staged.
 */
export const gitCommitMessage = (hash: ProjectTarget) =>
  post<{ summary: string; description: string; staged: boolean }>(
    hash,
    "commit-message",
    {},
    "Could not write a commit message.",
  )

export const gitCheckout = (hash: ProjectTarget, branch: string, remote = false) =>
  post<GitStatus>(hash, "checkout", { branch, remote }, "Could not switch branches.")

export const gitCreateBranch = (hash: ProjectTarget, name: string) =>
  post<GitStatus>(hash, "branches", { name }, "Could not create the branch.")

export const gitFetch = (hash: ProjectTarget, unshallow = false) =>
  post<GitStatus>(hash, "fetch", { unshallow }, "Could not fetch from origin.")

export const gitPull = (hash: ProjectTarget) => post<GitSyncResult>(hash, "pull", {}, "Could not pull from origin.")

export const gitPush = (hash: ProjectTarget) => post<GitStatus>(hash, "push", {}, "Could not push to origin.")

export const gitConnectRemote = (hash: ProjectTarget, url: string) =>
  post<GitConnectResult>(hash, "remote", { url }, "Could not connect the repository.")

export const fetchGitRemote = (hash: ProjectTarget) =>
  get<GitRemoteInfo>(hash, "remote", "Could not read the remote.")

export const gitSetRemote = (hash: ProjectTarget, url: string) =>
  send<GitRemoteInfo>(hash, "remote", "PUT", { url }, "Could not change the remote.")

export const gitRemoveRemote = (hash: ProjectTarget) =>
  send<GitRemoteInfo>(hash, "remote", "DELETE", undefined, "Could not remove the remote.")

export const gitResolve = (hash: ProjectTarget, path: string, strategy: GitResolveStrategy) =>
  post<GitStatus>(hash, "resolve", { path, strategy }, "Could not resolve the file.")

export const gitAbortMerge = (hash: ProjectTarget) => post<GitStatus>(hash, "merge/abort", {}, "Could not abort the merge.")

export const gitMerge = (hash: ProjectTarget, branch: string, squash = false) =>
  post<GitSyncResult>(hash, "merge", { branch, squash }, `Could not merge ${branch}.`)
