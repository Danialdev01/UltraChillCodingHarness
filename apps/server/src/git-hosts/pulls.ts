/**
 * Pull requests (GitHub, Gitea) and merge requests (GitLab), as one shape.
 *
 * The git view lists them, opens one with its files and conversation, and
 * comments, reviews, merges, closes or opens one; the composer's `#` picker
 * and the chat's `#123` hover read the same summaries. A repository is named
 * by its full path on the host (`owner/name`, `group/sub/name`), read from
 * the project's `origin` (`repoOfRemote`).
 */

import type { GitProvider } from "@ucch/protocol";
import { GitHostError, rec, str, type FetchLike } from "./types.js";

export type PullState = "open" | "closed" | "merged";
export type PullListState = "open" | "closed" | "all";
export type PullMergeMethod = "merge" | "squash" | "rebase";
export type PullReviewEvent = "approve" | "request_changes" | "comment";

export interface PullSummary {
  number: number;
  title: string;
  state: PullState;
  draft: boolean;
  author: string | null;
  /** The branch the changes are on, and the one they go into. */
  head: string;
  base: string;
  url: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface PullFile {
  path: string;
  previousPath: string | null;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  /** The file's hunks, from its first `@@`; null when the host shows none (binary, too large). */
  patch: string | null;
}

export interface PullDetail extends PullSummary {
  body: string;
  /** Null while the host is still working it out. */
  mergeable: boolean | null;
  headSha: string | null;
  files: PullFile[];
  /** More files than were read. */
  filesTruncated: boolean;
}

export interface PullComment {
  id: string;
  author: string | null;
  body: string;
  createdAt: string | null;
  /** A comment on a line of the diff; null for the conversation. */
  path: string | null;
  line: number | null;
}

export interface PullCreate {
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface PullContext {
  provider: GitProvider;
  /** The account's server, `https://host[/path]`. */
  baseUrl: string;
  token: string;
  fetch: FetchLike;
  /** The repository's full path on that server. */
  repo: string;
}

/** How many of a pull request's files are read. */
const MAX_FILES = 300;
/** How many list entries one page shows. */
const LIST_LIMIT = 50;

/** Where the host's API lives for an account at `baseUrl`. */
export function apiBaseOf(provider: GitProvider, baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (provider === "github") {
    const host = new URL(base).host;
    return host === "github.com" || host === "www.github.com" ? "https://api.github.com" : `${base}/api/v3`;
  }
  return provider === "gitlab" ? `${base}/api/v4` : `${base}/api/v1`;
}

/**
 * The repository an `origin` URL names on the account's server, or null when
 * it is on another server. `git@host:owner/name.git` is read as its HTTPS
 * twin, which is the same repository.
 */
export function repoOfRemote(baseUrl: string, remoteUrl: string): string | null {
  let url: URL;
  let base: URL;
  try {
    const scp = /^[\w.-]+@([^:/]+):(?!\/)(.+)$/.exec(remoteUrl.trim());
    url = new URL(scp ? `https://${scp[1]}/${scp[2]}` : remoteUrl.trim());
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  const host = (u: URL) => u.hostname.replace(/^www\./, "").toLowerCase();
  if (host(url) !== host(base)) return null;
  if (url.protocol !== "ssh:" && url.protocol !== "git:" && url.port !== base.port) return null;
  const prefix = base.pathname.replace(/\/+$/, "");
  let path = decodeURIComponent(url.pathname);
  if (prefix) {
    if (!path.startsWith(`${prefix}/`)) return null;
    path = path.slice(prefix.length);
  }
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  const parts = path.split("/");
  if (parts.length < 2 || parts.some((part) => !part || part === "." || part === "..")) return null;
  return path;
}

// ---- transport --------------------------------------------------------------

const LABEL: Record<GitProvider, string> = { github: "GitHub", gitlab: "GitLab", gitea: "Gitea" };

function authorization(ctx: PullContext): string {
  if (ctx.provider === "gitea") return `token ${ctx.token}`;
  return `Bearer ${ctx.token}`;
}

/** The host's own short reason for a refusal, when it gave one as JSON. */
async function reasonOf(response: Response): Promise<string | null> {
  if (!(response.headers.get("content-type") ?? "").includes("json")) return null;
  const body = rec(await response.json().catch(() => null));
  const errors = Array.isArray(body.errors) ? body.errors : [];
  const nested = errors.map((e) => str(rec(e).message) ?? (typeof e === "string" ? e : null)).find(Boolean);
  const message = nested ?? str(body.message) ?? (Array.isArray(body.message) ? str(body.message[0]) : null) ?? str(body.error);
  if (!message) return null;
  // One line, short: the host's words, not a page of it.
  return message.replace(/\s+/g, " ").trim().slice(0, 200);
}

async function request(
  ctx: PullContext,
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  options: { body?: unknown; accept?: string; text?: boolean } = {},
): Promise<{ body: unknown; headers: Headers }> {
  const label = LABEL[ctx.provider];
  let response: Response;
  try {
    response = await ctx.fetch(`${apiBaseOf(ctx.provider, ctx.baseUrl)}${path}`, {
      method,
      headers: {
        accept: options.accept ?? (ctx.provider === "github" ? "application/vnd.github+json" : "application/json"),
        authorization: authorization(ctx),
        "user-agent": "ucch",
        ...(ctx.provider === "github" ? { "x-github-api-version": "2022-11-28" } : {}),
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch (error) {
    throw new GitHostError(`Could not reach ${label}: ${error instanceof Error ? error.message : String(error)}`, 502);
  }
  if (response.ok) {
    if (response.status === 204) return { body: null, headers: response.headers };
    try {
      return { body: options.text ? await response.text() : await response.json(), headers: response.headers };
    } catch {
      throw new GitHostError(`That address did not answer like ${label}. Check the server URL.`, 502);
    }
  }
  const { status } = response;
  const reason = status >= 400 && status < 500 && status !== 401 ? await reasonOf(response) : null;
  void response.body?.cancel().catch(() => {});
  if (status === 401) throw new GitHostError(`${label} rejected the token. Check it in Settings → Git Provider.`, 401);
  if (status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
    throw new GitHostError(`${label}'s rate limit is exhausted. Try again shortly.`, 429);
  }
  if (status === 403) throw new GitHostError(reason ? `${label} refused: ${reason}` : `The token is not allowed to do this on ${label}. Check its scopes.`, 403);
  if (status === 404) throw new GitHostError(`${label} has no such pull request, or the token cannot see it.`, 404);
  if (status === 429) throw new GitHostError(`${label}'s rate limit is exhausted. Try again shortly.`, 429);
  if (status >= 400 && status < 500) throw new GitHostError(reason ? `${label} refused: ${reason}` : `${label} refused it (${status}).`, 409);
  throw new GitHostError(`${label} answered ${status}.`, 502);
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const login = (value: unknown): string | null => str(rec(value).login) ?? str(rec(value).username);

function ghRepo(repo: string): string {
  const [owner, name, ...rest] = repo.split("/");
  if (!owner || !name || rest.length > 0) throw new GitHostError("not a repository name", 400);
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}
const glRepo = (repo: string) => `/projects/${encodeURIComponent(repo)}`;

/** A unified diff of many files, cut into each file's hunks. */
export function splitDiff(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  const chunks = diff.split(/^(?=diff --git )/m);
  for (const chunk of chunks) {
    if (!chunk.startsWith("diff --git ")) continue;
    const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(chunk)?.[1];
    const minus = /^--- (?:a\/)?(.+)$/m.exec(chunk)?.[1];
    const header = /^diff --git a\/(.+) b\/(.+)$/m.exec(chunk);
    const path = plus && plus !== "/dev/null" ? plus : minus && minus !== "/dev/null" ? minus : header?.[2];
    if (!path) continue;
    const at = chunk.indexOf("\n@@");
    out.set(path.trim(), at === -1 ? "" : chunk.slice(at + 1));
  }
  return out;
}

// ---- GitHub and Gitea ---------------------------------------------------------

function ghState(r: Record<string, unknown>): PullState {
  if (r.merged === true || str(r.merged_at)) return "merged";
  return r.state === "closed" ? "closed" : "open";
}

function ghSummary(value: unknown): PullSummary {
  const r = rec(value);
  return {
    number: num(r.number),
    title: str(r.title) ?? "(untitled)",
    state: ghState(r),
    draft: r.draft === true,
    author: login(r.user),
    head: str(rec(r.head).ref) ?? "",
    base: str(rec(r.base).ref) ?? "",
    url: str(r.html_url) ?? "",
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
  };
}

function ghFileStatus(status: string | null): PullFile["status"] {
  if (status === "added") return "added";
  if (status === "removed" || status === "deleted") return "removed";
  if (status === "renamed") return "renamed";
  return "modified";
}

async function ghFiles(ctx: PullContext, path: string): Promise<{ files: PullFile[]; truncated: boolean }> {
  const files: PullFile[] = [];
  const perPage = ctx.provider === "gitea" ? 50 : 100;
  let truncated = false;
  for (let page = 1; files.length < MAX_FILES; page++) {
    const query = ctx.provider === "gitea" ? `limit=${perPage}&page=${page}` : `per_page=${perPage}&page=${page}`;
    const { body } = await request(ctx, "GET", `${path}/files?${query}`);
    if (!Array.isArray(body)) break;
    for (const entry of body) {
      const f = rec(entry);
      const name = str(f.filename);
      if (!name) continue;
      files.push({
        path: name,
        previousPath: str(f.previous_filename),
        status: ghFileStatus(str(f.status)),
        additions: num(f.additions),
        deletions: num(f.deletions),
        patch: str(f.patch),
      });
    }
    if (body.length < perPage) break;
    if (files.length >= MAX_FILES) truncated = true;
  }
  // Gitea lists files without their hunks: they come from the whole diff.
  if (ctx.provider === "gitea" && files.length > 0) {
    const { body } = await request(ctx, "GET", `${path}.diff`, { accept: "text/plain", text: true }).catch(() => ({ body: "" }));
    const hunks = splitDiff(typeof body === "string" ? body : "");
    for (const file of files) file.patch = hunks.get(file.path) ?? null;
  }
  return { files: files.slice(0, MAX_FILES), truncated };
}

const githubLike = {
  async list(ctx: PullContext, state: PullListState): Promise<PullSummary[]> {
    const query = ctx.provider === "gitea"
      ? `state=${state}&sort=recentupdate&limit=${LIST_LIMIT}`
      : `state=${state}&sort=updated&direction=desc&per_page=${LIST_LIMIT}`;
    const { body } = await request(ctx, "GET", `${ghRepo(ctx.repo)}/pulls?${query}`);
    return Array.isArray(body) ? body.map(ghSummary).filter((pull) => pull.number > 0) : [];
  },

  async get(ctx: PullContext, number: number): Promise<PullDetail> {
    const path = `${ghRepo(ctx.repo)}/pulls/${number}`;
    const [{ body }, { files, truncated }] = await Promise.all([request(ctx, "GET", path), ghFiles(ctx, path)]);
    const r = rec(body);
    return {
      ...ghSummary(body),
      body: str(r.body) ?? "",
      mergeable: typeof r.mergeable === "boolean" ? r.mergeable : null,
      headSha: str(rec(r.head).sha),
      files,
      filesTruncated: truncated,
    };
  },

  async comments(ctx: PullContext, number: number): Promise<PullComment[]> {
    const repo = ghRepo(ctx.repo);
    const page = ctx.provider === "gitea" ? "limit=50" : "per_page=100";
    const [conversation, inline] = await Promise.all([
      request(ctx, "GET", `${repo}/issues/${number}/comments?${page}`),
      // Gitea keeps line comments inside reviews; GitHub lists them here.
      ctx.provider === "github" ? request(ctx, "GET", `${repo}/pulls/${number}/comments?${page}`) : Promise.resolve({ body: [] }),
    ]);
    const toComment = (value: unknown, onLine: boolean): PullComment => {
      const c = rec(value);
      return {
        id: String(c.id ?? ""),
        author: login(c.user),
        body: str(c.body) ?? "",
        createdAt: str(c.created_at),
        path: onLine ? str(c.path) : null,
        line: onLine ? (typeof c.line === "number" ? c.line : typeof c.original_line === "number" ? c.original_line : null) : null,
      };
    };
    const all = [
      ...(Array.isArray(conversation.body) ? conversation.body.map((c) => toComment(c, false)) : []),
      ...(Array.isArray(inline.body) ? inline.body.map((c) => toComment(c, true)) : []),
    ];
    return all.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  },

  async comment(ctx: PullContext, number: number, body: string, at: { path: string; line: number; commit: string } | null): Promise<void> {
    const repo = ghRepo(ctx.repo);
    if (at && ctx.provider === "github") {
      await request(ctx, "POST", `${repo}/pulls/${number}/comments`, {
        body: { body, commit_id: at.commit, path: at.path, line: at.line, side: "RIGHT" },
      });
      return;
    }
    if (at && ctx.provider === "gitea") {
      await request(ctx, "POST", `${repo}/pulls/${number}/reviews`, {
        body: { event: "COMMENT", body: "", commit_id: at.commit, comments: [{ path: at.path, body, new_position: at.line }] },
      });
      return;
    }
    await request(ctx, "POST", `${repo}/issues/${number}/comments`, { body: { body } });
  },

  async review(ctx: PullContext, number: number, event: PullReviewEvent, body: string): Promise<void> {
    const names = ctx.provider === "gitea"
      ? { approve: "APPROVED", request_changes: "REQUEST_CHANGES", comment: "COMMENT" }
      : { approve: "APPROVE", request_changes: "REQUEST_CHANGES", comment: "COMMENT" };
    await request(ctx, "POST", `${ghRepo(ctx.repo)}/pulls/${number}/reviews`, { body: { event: names[event], body } });
  },

  async merge(ctx: PullContext, number: number, method: PullMergeMethod): Promise<void> {
    const path = `${ghRepo(ctx.repo)}/pulls/${number}/merge`;
    if (ctx.provider === "gitea") await request(ctx, "POST", path, { body: { Do: method } });
    else await request(ctx, "PUT", path, { body: { merge_method: method } });
  },

  async setState(ctx: PullContext, number: number, state: "open" | "closed"): Promise<void> {
    await request(ctx, "PATCH", `${ghRepo(ctx.repo)}/pulls/${number}`, { body: { state } });
  },

  async create(ctx: PullContext, input: PullCreate): Promise<PullSummary> {
    const { body } = await request(ctx, "POST", `${ghRepo(ctx.repo)}/pulls`, {
      body: {
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body,
        ...(ctx.provider === "github" ? { draft: input.draft } : {}),
      },
    });
    return ghSummary(body);
  },
};

// ---- GitLab -------------------------------------------------------------------

function glSummary(value: unknown): PullSummary {
  const r = rec(value);
  const state = str(r.state);
  return {
    number: num(r.iid),
    title: str(r.title) ?? "(untitled)",
    state: state === "merged" ? "merged" : state === "closed" ? "closed" : "open",
    draft: r.draft === true || r.work_in_progress === true,
    author: login(r.author),
    head: str(r.source_branch) ?? "",
    base: str(r.target_branch) ?? "",
    url: str(r.web_url) ?? "",
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
  };
}

function glFile(value: unknown): PullFile {
  const d = rec(value);
  const patch = str(d.diff);
  let additions = 0;
  let deletions = 0;
  for (const line of (patch ?? "").split("\n")) {
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  const status: PullFile["status"] = d.new_file === true ? "added" : d.deleted_file === true ? "removed" : d.renamed_file === true ? "renamed" : "modified";
  return {
    path: str(d.new_path) ?? str(d.old_path) ?? "",
    previousPath: d.renamed_file === true ? str(d.old_path) : null,
    status,
    additions,
    deletions,
    patch,
  };
}

const gitlab = {
  async list(ctx: PullContext, state: PullListState): Promise<PullSummary[]> {
    // GitLab keeps merged apart from closed; "closed" here means both.
    const wanted = state === "open" ? "opened" : "all";
    const { body } = await request(ctx, "GET", `${glRepo(ctx.repo)}/merge_requests?state=${wanted}&order_by=updated_at&sort=desc&per_page=${LIST_LIMIT}`);
    const all = Array.isArray(body) ? body.map(glSummary).filter((pull) => pull.number > 0) : [];
    return state === "closed" ? all.filter((pull) => pull.state !== "open") : all;
  },

  async get(ctx: PullContext, number: number): Promise<PullDetail> {
    const path = `${glRepo(ctx.repo)}/merge_requests/${number}`;
    const { body } = await request(ctx, "GET", path);
    const files: PullFile[] = [];
    let truncated = false;
    try {
      for (let page = 1; files.length < MAX_FILES; page++) {
        const { body: diffs } = await request(ctx, "GET", `${path}/diffs?per_page=100&page=${page}`);
        if (!Array.isArray(diffs)) break;
        files.push(...diffs.map(glFile));
        if (diffs.length < 100) break;
        if (files.length >= MAX_FILES) truncated = true;
      }
    } catch (error) {
      // Before GitLab 15.7 there is only `/changes`, all at once.
      if (!(error instanceof GitHostError) || error.status !== 404) throw error;
      const { body: changes } = await request(ctx, "GET", `${path}/changes`);
      const list = rec(changes).changes;
      if (Array.isArray(list)) files.push(...list.slice(0, MAX_FILES).map(glFile));
      truncated = Array.isArray(list) && list.length > MAX_FILES;
    }
    const r = rec(body);
    const status = str(r.detailed_merge_status) ?? str(r.merge_status);
    return {
      ...glSummary(body),
      body: str(r.description) ?? "",
      mergeable: status === "mergeable" || status === "can_be_merged" ? true : status === "checking" || status === "unchecked" || !status ? null : false,
      headSha: str(r.sha),
      files: files.slice(0, MAX_FILES),
      filesTruncated: truncated,
    };
  },

  async comments(ctx: PullContext, number: number): Promise<PullComment[]> {
    const { body } = await request(ctx, "GET", `${glRepo(ctx.repo)}/merge_requests/${number}/notes?sort=asc&order_by=created_at&per_page=100`);
    if (!Array.isArray(body)) return [];
    return body
      .map(rec)
      .filter((n) => n.system !== true)
      .map((n) => {
        const position = rec(n.position);
        return {
          id: String(n.id ?? ""),
          author: login(n.author),
          body: str(n.body) ?? "",
          createdAt: str(n.created_at),
          path: str(position.new_path),
          line: typeof position.new_line === "number" ? position.new_line : null,
        };
      });
  },

  async comment(ctx: PullContext, number: number, body: string, at: { path: string; line: number; commit: string } | null): Promise<void> {
    // A positioned discussion needs the base, start and head shas of the
    // version; the line is named in the text instead.
    const text = at ? `\`${at.path}\` line ${at.line}:\n\n${body}` : body;
    await request(ctx, "POST", `${glRepo(ctx.repo)}/merge_requests/${number}/notes`, { body: { body: text } });
  },

  async review(ctx: PullContext, number: number, event: PullReviewEvent, body: string): Promise<void> {
    const path = `${glRepo(ctx.repo)}/merge_requests/${number}`;
    if (event === "approve") await request(ctx, "POST", `${path}/approve`, { body: {} });
    const text = event === "request_changes" ? `**Changes requested**${body ? `\n\n${body}` : ""}` : body;
    if (text.trim()) await request(ctx, "POST", `${path}/notes`, { body: { body: text } });
  },

  async merge(ctx: PullContext, number: number, method: PullMergeMethod): Promise<void> {
    const path = `${glRepo(ctx.repo)}/merge_requests/${number}`;
    if (method === "rebase") {
      throw new GitHostError("GitLab rebases a merge request on its own page; merge or squash it here.", 400);
    }
    await request(ctx, "PUT", `${path}/merge`, { body: { squash: method === "squash" } });
  },

  async setState(ctx: PullContext, number: number, state: "open" | "closed"): Promise<void> {
    await request(ctx, "PUT", `${glRepo(ctx.repo)}/merge_requests/${number}`, {
      body: { state_event: state === "closed" ? "close" : "reopen" },
    });
  },

  async create(ctx: PullContext, input: PullCreate): Promise<PullSummary> {
    const { body } = await request(ctx, "POST", `${glRepo(ctx.repo)}/merge_requests`, {
      body: {
        source_branch: input.head,
        target_branch: input.base,
        title: input.draft ? `Draft: ${input.title}` : input.title,
        description: input.body,
      },
    });
    return glSummary(body);
  },
};

export type PullHost = typeof githubLike;

export function pullHost(provider: GitProvider): PullHost {
  return provider === "gitlab" ? gitlab : githubLike;
}
