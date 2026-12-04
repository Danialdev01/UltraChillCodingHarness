/**
 * Pull requests on the project's host (`/api/projects/{hash}/git/pulls`):
 * GitHub's and Gitea's pull requests, GitLab's merge requests, one shape.
 */

import { GitApiError } from "./git-api"
import { projectApiUrl, type ProjectTarget } from "./project-target"

export type PullState = "open" | "closed" | "merged"
export type PullListState = "open" | "closed" | "all"
export type PullMergeMethod = "merge" | "squash" | "rebase"
export type PullReviewEvent = "approve" | "request_changes" | "comment"
export type GitProvider = "github" | "gitlab" | "gitea"

export interface PullSummary {
  number: number
  title: string
  state: PullState
  draft: boolean
  author: string | null
  head: string
  base: string
  url: string
  createdAt: string | null
  updatedAt: string | null
}

export interface PullFile {
  path: string
  previousPath: string | null
  status: "added" | "modified" | "removed" | "renamed"
  additions: number
  deletions: number
  patch: string | null
}

export interface PullDetail extends PullSummary {
  body: string
  mergeable: boolean | null
  headSha: string | null
  files: PullFile[]
  filesTruncated: boolean
}

export interface PullComment {
  id: string
  author: string | null
  body: string
  createdAt: string | null
  path: string | null
  line: number | null
}

export interface PullList {
  provider: GitProvider
  repo: string
  pulls: PullSummary[]
}

/** A refusal that says why the project has no pull requests to show. */
export class PullsUnavailableError extends GitApiError {
  constructor(
    message: string,
    status: number,
    readonly reason: "no-remote" | "no-account",
  ) {
    super(message, status)
    this.name = "PullsUnavailableError"
  }
}

async function call<T>(hash: ProjectTarget, path: string, fallback: string, init?: { method: string; body?: unknown }): Promise<T> {
  const response = await fetch(projectApiUrl(hash, `git/${path}`), {
    credentials: "include",
    ...(init
      ? { method: init.method, headers: { "content-type": "application/json" }, body: JSON.stringify(init.body ?? {}) }
      : {}),
  })
  const body = (await response.json().catch(() => ({}))) as { error?: string; noRemote?: boolean; noAccount?: boolean }
  if (!response.ok) {
    const message = body.error ?? fallback
    if (body.noRemote) throw new PullsUnavailableError(message, response.status, "no-remote")
    if (body.noAccount) throw new PullsUnavailableError(message, response.status, "no-account")
    throw new GitApiError(message, response.status)
  }
  return body as T
}

export const pullsKey = (hash: ProjectTarget, state: PullListState) => ["pulls", String(hash), state] as const

export const fetchPulls = (hash: ProjectTarget, state: PullListState = "open") =>
  call<PullList>(hash, `pulls?state=${state}`, "Could not list pull requests.")

export const fetchPull = async (hash: ProjectTarget, number: number) =>
  (await call<{ pull: PullDetail }>(hash, `pulls/${number}`, `Could not read #${number}.`)).pull

export const fetchPullComments = async (hash: ProjectTarget, number: number) =>
  (await call<{ comments: PullComment[] }>(hash, `pulls/${number}/comments`, "Could not read the comments.")).comments

export const commentOnPull = (hash: ProjectTarget, number: number, body: string, at?: { path: string; line: number }) =>
  call<{ ok: true }>(hash, `pulls/${number}/comments`, "Could not post the comment.", { method: "POST", body: { body, ...at } })

export const reviewPull = (hash: ProjectTarget, number: number, event: PullReviewEvent, body: string) =>
  call<{ ok: true }>(hash, `pulls/${number}/reviews`, "Could not send the review.", { method: "POST", body: { event, body } })

export const mergePull = async (hash: ProjectTarget, number: number, method: PullMergeMethod) =>
  (await call<{ pull: PullDetail }>(hash, `pulls/${number}/merge`, `Could not merge #${number}.`, { method: "POST", body: { method } })).pull

export const setPullState = async (hash: ProjectTarget, number: number, state: "open" | "closed") =>
  (await call<{ pull: PullDetail }>(hash, `pulls/${number}/state`, `Could not change #${number}.`, { method: "POST", body: { state } })).pull

export const createPull = async (
  hash: ProjectTarget,
  input: { head: string; base: string; title: string; body: string; draft: boolean },
) => (await call<{ pull: PullSummary }>(hash, "pulls", "Could not open the pull request.", { method: "POST", body: input })).pull

/** What a host calls them. */
export const pullNoun = (provider: GitProvider | null | undefined) => (provider === "gitlab" ? "merge request" : "pull request")

/** The prompt that asks the session's agent to review a pull request. */
export function pullReviewPrompt(pull: PullSummary): string {
  return [
    `Review pull request #${pull.number} (${pull.head} → ${pull.base}).`,
    "Fetch its head branch, read the changes against the base, and report bugs, risks and missing tests with file and line references.",
    "Do not push, merge or comment on the host; tell me what you found.",
  ].join(" ")
}
