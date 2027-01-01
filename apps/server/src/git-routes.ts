import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  GitCheckoutBody,
  GitCommitBody,
  GitCreateBranchBody,
  GitDiffScope,
  GitFetchBody,
  GitPathsBody,
  GitRemoteBody,
  GitResolveBody,
  isSessionBranch,
  type DomainEvent,
  type GitRemoteInfo,
  type GitStatus,
} from "@ucch/protocol";
import type { GitAuth, GitAuthFor } from "./git-auth.js";
import { PathError } from "./files.js";
import type { GitCache, GitRead } from "./git-cache.js";
import { GitError, RepoUrlError } from "./git-exec.js";
import { GitRefError, RESERVED_PREFIX, type GitAuthor, type GitChangedPath, type GitService, type GitTarget } from "./git.js";
import type { ProjectSummary } from "./workspaces.js";
import { GitHostError } from "./git-hosts/types.js";
import { pullHost, type PullContext } from "./git-hosts/pulls.js";

type ProjectRequest = { cookies: Record<string, string | undefined>; params: { hash: string }; query?: unknown };
type Headers = Record<string, string | string[] | undefined>;

/** Who the owner commits as, and what they authenticate to the remote with. */
export interface GitCredentials {
  /** The owner's credential for a URL; null when no account of theirs covers it. */
  authFor: GitAuthFor;
  author: GitAuthor;
}

export interface GitRouteDeps {
  /** The caller's project for `:hash`, or null -- the same gate every project route uses. */
  projectFor(request: ProjectRequest): Promise<ProjectSummary | null>;
  /**
   * The tree a request works on: the session's worktree for `?session=`,
   * the project's checkout without one, null for a session not in it.
   */
  treeFor(request: ProjectRequest, project: ProjectSummary): Promise<GitTarget | null>;
  git: GitService;
  /** The reads every viewer of a tree shares (`git-cache.ts`). */
  cache: GitCache;
  /** Resolved per request: a token is decrypted for the one push that needs it. */
  credentialsFor(projectId: string): Promise<GitCredentials>;
  /** The session hash of a session's worktree, for `file.changed`; undefined for the checkout. */
  worktreeIdOf?(tree: GitTarget): string | undefined;
  /** Tells the project's other open views something changed. Never throws. */
  announce(projectId: string, events: DomainEvent[]): Promise<void>;
  /** Records where the code now lives: on adding, moving or removing `origin`. */
  remoteChanged(projectId: string, url: string | null): Promise<void>;
  /**
   * The host account pull requests are read and written with for `origin`:
   * the caller's own when one covers it, else the project owner's. Null when
   * no connected account covers the remote.
   */
  pullContextFor?(request: ProjectRequest, project: ProjectSummary, remoteUrl: string): Promise<PullContext | null>;
  /**
   * The caller's summary agent answering a prompt once (Settings →
   * Preferences), in `cwd`. Absent, the commit-message route is off.
   */
  askSummaryAgent?(request: ProjectRequest, project: ProjectSummary, prompt: string, cwd: string): Promise<string>;
}

/** The prompt the summary agent gets: the change, then what to write. */
export function commitMessagePrompt(preview: {
  staged: boolean;
  stat: string;
  patch: string;
  truncated: boolean;
  untracked: string[];
}, branch: string | null): string {
  const parts = [
    "Write a git commit message for the change below.",
    "",
    "Answer with exactly this shape and nothing else -- no code fences, no preamble:",
    "SUMMARY: <one line, imperative mood, at most 72 characters, no trailing period>",
    "DESCRIPTION:",
    "<a short body: what changed and why, as a few plain sentences or '- ' bullets, wrapped at 72 characters. Leave it empty for a trivial change.>",
    "",
    "Follow the repository's apparent conventions (e.g. a `feat:`/`fix:` prefix) only if the diff makes them obvious.",
    "",
    `Branch: ${branch ?? "HEAD"}`,
    preview.staged ? "These are the staged changes." : "Nothing is staged; these are all uncommitted changes.",
    "",
    "<stat>",
    preview.stat || "(no tracked changes)",
    "</stat>",
  ];
  if (preview.truncated) {
    parts.push(
      "",
      "The diff below holds only part of the changes. Describe the whole commit: use the file list above for what the diff leaves out.",
    );
  }
  if (preview.untracked.length > 0) {
    parts.push("", "<untracked_files>", ...preview.untracked, "</untracked_files>");
  }
  parts.push("", "<diff>", preview.patch, preview.truncated ? "[diff cut short]" : "", "</diff>");
  return parts.join("\n");
}

/** The summary agent's answer as a summary line and a description. */
export function parseCommitMessage(text: string): { summary: string; description: string } {
  const clean = text.replace(/^```[a-z]*\n?|```\s*$/gim, "").trim();
  const summaryMatch = /^\s*\**SUMMARY\**\s*:\s*(.*)$/im.exec(clean);
  const descriptionMatch = /^\s*\**DESCRIPTION\**\s*:\s*([\s\S]*)$/im.exec(clean);
  let summary = summaryMatch?.[1]?.trim() ?? "";
  let description = descriptionMatch?.[1]?.trim() ?? "";
  if (!summaryMatch) {
    // No labels: the first line is the summary, the rest the body.
    const [first = "", ...rest] = clean.split("\n");
    summary = first.trim();
    description = rest.join("\n").trim();
  }
  summary = summary.replace(/^["'`]+|["'`]+$/g, "").replace(/\.$/, "").slice(0, 200);
  return { summary, description: description.slice(0, 5000) };
}

const Sha = z.string().regex(/^[0-9a-f]{4,40}$/);
const PullNumber = z.coerce.number().int().min(1).max(10_000_000);
const PullListQuery = z.object({ state: z.enum(["open", "closed", "all"]).default("open") });
const PullCommentBody = z.object({
  body: z.string().trim().min(1, "write a comment first").max(65_000),
  path: z.string().min(1).max(4096).optional(),
  line: z.number().int().min(1).optional(),
});
const PullReviewBody = z.object({
  event: z.enum(["approve", "request_changes", "comment"]),
  body: z.string().trim().max(65_000).default(""),
});
const PullMergeBody = z.object({ method: z.enum(["merge", "squash", "rebase"]).default("merge") });
const PullStateBody = z.object({ state: z.enum(["open", "closed"]) });
const PullCreateBody = z.object({
  head: z.string().min(1).max(255),
  base: z.string().min(1).max(255),
  title: z.string().trim().min(1, "a title is required").max(256),
  body: z.string().max(65_000).default(""),
  draft: z.boolean().default(false),
});
const GitMergeBody = z.object({ branch: z.string().min(1).max(255), squash: z.boolean().default(false) });
const DiffQuery = z.object({ path: z.string().min(1), scope: GitDiffScope.default("worktree") });
const CommitDiffQuery = z.object({ path: z.string().min(1) });
/** A page of the log when the view does not say. */
const LOG_PAGE = 50;
const LogQuery = z.object({
  skip: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(LOG_PAGE),
});

/** What git says when the failure is the user's situation rather than ours. */
const USER_FAULT =
  /CONFLICT|would be overwritten|non-fast-forward|nothing to commit|nothing added to commit|no upstream|not something we can merge|no tracking information|already exists|rejected|not a git repository|no such remote|does not have any commits|MERGE_HEAD|not currently on a branch|unmerged files|failed to push some refs/i;
/** GitHub refuses a push touching `.github/workflows/` from a token without the `workflow` scope. */
const WORKFLOW_SCOPE_FAULT = /without `?workflow`? scope|refusing to allow .* to create or update workflow/i;
const AUTH_FAULT = /Authentication failed|could not read Username|Permission denied|Invalid username or (token|password)|403/i;

/**
 * A project's repository, under `/api/projects/:hash/git`.
 *
 * Mutations answer with the fresh status so the view has nothing to fetch
 * afterwards, and every one that touches the working tree announces the
 * paths so the file tree and the editor hear about it the way they hear
 * about the agent's writes.
 *
 * The status, the branches, the first page of the log and whether the tree
 * is a repository at all are read through the cache every viewer shares,
 * with an `ETag`; every git action through here invalidates it.
 */
export function registerGitRoutes(app: FastifyInstance, deps: GitRouteDeps): void {
  const { projectFor, treeFor, git, cache, credentialsFor, worktreeIdOf, announce, remoteChanged } = deps;

  type Hash = { hash: string };
  type HashAndSha = { hash: string; sha: string };

  const notFound = { error: "project not found" };

  async function fileEvents(projectId: string, tree: GitTarget, changed: GitChangedPath[]): Promise<void> {
    if (changed.length === 0) return;
    const worktreeId = worktreeIdOf?.(tree);
    await announce(
      projectId,
      changed.map((c) => ({
        type: "file.changed" as const,
        projectId,
        path: c.path,
        change: c.change,
        ...(worktreeId ? { worktreeId } : {}),
      })),
    );
  }

  /** The owner's credential, but only for the host the repository actually lives on. */
  async function remoteCredentials(project: ProjectSummary): Promise<{ auth: GitAuth | null; author: GitAuthor }> {
    const [credentials, url] = await Promise.all([credentialsFor(project.id), git.remoteUrl(project.id)]);
    return { auth: url ? credentials.authFor(url) : null, author: credentials.author };
  }

  /**
   * A shared read: 304 to a viewer that already has its current version,
   * otherwise the kept answer, or one computed for everybody asking.
   */
  async function cached<T>(
    request: { headers: Headers },
    reply: FastifyReply,
    projectId: string,
    tree: GitTarget,
    read: GitRead,
    compute: () => Promise<T>,
  ): Promise<T | FastifyReply | undefined> {
    const current = cache.etag(git.dir(tree), read);
    if (current && request.headers["if-none-match"] === current) {
      return reply.header("etag", current).header("cache-control", "private, no-cache").code(304).send();
    }
    return attempt(reply, async () => {
      const { value, etag } = await cache.read(projectId, git.dir(tree), read, compute);
      void reply.header("etag", etag).header("cache-control", "private, no-cache");
      return value;
    });
  }

  function isRepo(projectId: string, tree: GitTarget): Promise<boolean> {
    return cache.read(projectId, git.dir(tree), "isRepo", () => git.isRepo(tree)).then((answer) => answer.value);
  }

  /**
   * After a git action: everything it may have changed is read again, the
   * status at once -- for this answer, and kept for every other viewer.
   */
  async function fresh(projectId: string, tree: GitTarget): Promise<GitStatus> {
    cache.invalidate(projectId);
    return (await cache.read(projectId, git.dir(tree), "status", () => git.status(tree))).value;
  }

  /** Runs a handler, turning git's refusals into the status they deserve. */
  async function attempt<T>(reply: FastifyReply, work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      failure(error, reply);
      return undefined;
    }
  }

  // ---- reading ------------------------------------------------------------

  app.get<{ Params: Hash }>("/api/projects/:hash/git/status", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!(await isRepo(project.id, tree))) return reply.code(409).send({ error: "not a git repository", notRepo: true });
    return cached(request, reply, project.id, tree, "status", () => git.status(tree));
  });

  // Lines added and removed since the branch left its base: the session card's branch row.
  app.get<{ Params: Hash }>("/api/projects/:hash/git/changes", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!(await isRepo(project.id, tree))) return reply.code(409).send({ error: "not a git repository", notRepo: true });
    return cached(request, reply, project.id, tree, "changes", () => git.changes(tree));
  });

  app.get<{ Params: Hash; Querystring: unknown }>("/api/projects/:hash/git/diff", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const query = DiffQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "path is required" });
    return attempt(reply, () => git.diff(tree, query.data.path, query.data.scope));
  });

  // A file as HEAD has it, for the editor's gutter of added, changed and
  // deleted lines. `content` is null when HEAD has no text for it.
  app.get<{ Params: Hash; Querystring: unknown }>("/api/projects/:hash/git/head-content", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const query = CommitDiffQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "path is required" });
    if (!(await isRepo(project.id, tree))) return reply.code(409).send({ error: "not a git repository", notRepo: true });
    return attempt(reply, async () => ({ content: await git.headContent(tree, query.data.path) }));
  });

  app.get<{ Params: Hash; Querystring: unknown }>("/api/projects/:hash/git/log", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const query = LogQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "bad paging" });
    // The first page as the view asks for it is shared; any other is read as asked.
    if (query.data.skip === 0 && query.data.limit === LOG_PAGE) {
      return cached(request, reply, project.id, tree, "log", () => git.log(tree, query.data));
    }
    return attempt(reply, () => git.log(tree, query.data));
  });

  app.get<{ Params: HashAndSha }>("/api/projects/:hash/git/commits/:sha", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const sha = Sha.safeParse(request.params.sha);
    if (!sha.success) return reply.code(400).send({ error: "not a commit id" });
    return attempt(reply, () => git.show(tree, sha.data));
  });

  app.get<{ Params: HashAndSha; Querystring: unknown }>(
    "/api/projects/:hash/git/commits/:sha/diff",
    async (request, reply) => {
      const project = await projectFor(request);
      if (!project) return reply.code(404).send(notFound);
      const tree = await treeFor(request, project);
      if (!tree) return reply.code(404).send({ error: "session not found" });
      const sha = Sha.safeParse(request.params.sha);
      const query = CommitDiffQuery.safeParse(request.query);
      if (!sha.success || !query.success) return reply.code(400).send({ error: "commit id and path are required" });
      return attempt(reply, () => git.commitDiff(tree, sha.data, query.data.path));
    },
  );

  app.get<{ Params: Hash }>("/api/projects/:hash/git/branches", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    return cached(request, reply, project.id, tree, "branches", () => git.branches(tree));
  });

  // ---- the index ----------------------------------------------------------

  for (const action of ["stage", "unstage"] as const) {
    app.post<{ Params: Hash; Body: unknown }>(`/api/projects/:hash/git/${action}`, async (request, reply) => {
      const project = await projectFor(request);
      if (!project) return reply.code(404).send(notFound);
      const tree = await treeFor(request, project);
      if (!tree) return reply.code(404).send({ error: "session not found" });
      const body = GitPathsBody.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: "paths or all is required" });
      const paths = "all" in body.data ? "all" : body.data.paths;
      return attempt(reply, async (): Promise<GitStatus> => {
        await git[action](tree, paths);
        return fresh(project.id, tree);
      });
    });
  }

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/discard", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitPathsBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "paths or all is required" });
    const paths = "all" in body.data ? "all" : body.data.paths;
    return attempt(reply, async (): Promise<GitStatus> => {
      const changed = await git.discard(tree, paths);
      await fileEvents(project.id, tree, changed);
      return fresh(project.id, tree);
    });
  });

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/commit", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitCommitBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a summary is required" });
    return attempt(reply, async () => {
      const { author } = await credentialsFor(project.id);
      const { sha, branch } = await git.commit(tree, body.data, author);
      await announce(project.id, [
        {
          type: "git.committed",
          projectId: project.id,
          threadId: null,
          commitSha: sha,
          branch: branch ?? "HEAD",
          message: body.data.summary,
        },
      ]);
      return { sha, branch, status: await fresh(project.id, tree) };
    });
  });

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/commit-message", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!deps.askSummaryAgent) return reply.code(501).send({ error: "the summary agent is not available on this server" });
    let preview: Awaited<ReturnType<GitService["commitPreview"]>>;
    try {
      preview = await git.commitPreview(tree);
    } catch (error) {
      // Not `attempt`: nothing here talks to a remote, so "Permission denied"
      // is about a file, and must not ask the person for a token.
      app.log.error({ err: error, projectId: project.id }, "could not read the changes for a commit message");
      return reply.code(409).send({ error: withoutFolders(scrub(error instanceof Error ? error.message : String(error))) });
    }
    if (!preview.stat && preview.untracked.length === 0) {
      return reply.code(409).send({ error: "there are no changes to describe" });
    }
    const status = await git.status(tree).catch(() => null);
    try {
      const answer = await deps.askSummaryAgent(request, project, commitMessagePrompt(preview, status?.branch ?? null), git.dir(tree));
      const message = parseCommitMessage(answer);
      if (!message.summary) return reply.code(502).send({ error: "the summary agent gave no summary" });
      return { ...message, staged: preview.staged };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // ---- branches -----------------------------------------------------------

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/checkout", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitCheckoutBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a branch is required" });
    return attempt(reply, async (): Promise<GitStatus> => {
      const changed = await git.checkout(tree, body.data.branch, body.data.remote ?? false);
      await fileEvents(project.id, tree, changed);
      return fresh(project.id, tree);
    });
  });

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/branches", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitCreateBranchBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a branch name is required" });
    return attempt(reply, async (): Promise<GitStatus> => {
      await git.createBranch(tree, body.data.name);
      return fresh(project.id, tree);
    });
  });

  // ---- the remote ---------------------------------------------------------

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/fetch", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitFetchBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    return attempt(reply, async (): Promise<GitStatus> => {
      const { auth } = await remoteCredentials(project);
      await git.fetch(tree, auth, body.data);
      return fresh(project.id, tree);
    });
  });

  app.post<{ Params: Hash }>("/api/projects/:hash/git/pull", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    return attempt(reply, async () => {
      const { auth, author } = await remoteCredentials(project);
      // Even a refused merge may have fetched new remote refs.
      const { conflicts, changed } = await git.pull(tree, auth, author).finally(() => cache.invalidate(project.id));
      await fileEvents(project.id, tree, changed);
      return { conflicts, status: await fresh(project.id, tree) };
    });
  });

  app.post<{ Params: Hash }>("/api/projects/:hash/git/push", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    return attempt(reply, async (): Promise<GitStatus> => {
      const { auth } = await remoteCredentials(project);
      const { branch, remoteSha } = await git.push(tree, auth);
      await announce(project.id, [{ type: "git.pushed", projectId: project.id, branch, remoteSha }]);
      return fresh(project.id, tree);
    });
  });

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/remote", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitRemoteBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a repository url is required" });
    return attempt(reply, async () => {
      const url = body.data.url;
      // The credential is judged against the URL being added, not the one on the
      // repository -- there is none yet.
      const credentials = await credentialsFor(project.id);
      const auth = credentials.authFor(url);
      const { mergedFrom, conflicts, changed } = await git.connectRemote(tree, url, auth, credentials.author);
      await remoteChanged(project.id, url);
      await fileEvents(project.id, tree, changed);
      return { mergedFrom, conflicts, status: await fresh(project.id, tree) };
    });
  });

  // Reading, moving and forgetting `origin`, for the manage page. Adding one
  // is the POST above, because it also fetches and joins the histories.
  async function remoteInfo(projectId: string, tree: GitTarget): Promise<GitRemoteInfo> {
    const [url, status] = await Promise.all([
      git.remoteUrl(tree),
      cache.read(projectId, git.dir(tree), "status", () => git.status(tree)).then((answer) => answer.value),
    ]);
    return { url: url ? scrub(url) : null, status };
  }

  app.get<{ Params: Hash }>("/api/projects/:hash/git/remote", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!(await isRepo(project.id, tree))) return reply.code(409).send({ error: "not a git repository", notRepo: true });
    return attempt(reply, () => remoteInfo(project.id, tree));
  });

  app.put<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/remote", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitRemoteBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a repository url is required" });
    return attempt(reply, async () => {
      await git.setRemoteUrl(tree, body.data.url);
      await remoteChanged(project.id, body.data.url);
      cache.invalidate(project.id);
      return remoteInfo(project.id, tree);
    });
  });

  app.delete<{ Params: Hash }>("/api/projects/:hash/git/remote", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    return attempt(reply, async () => {
      await git.removeRemote(tree);
      await remoteChanged(project.id, null);
      cache.invalidate(project.id);
      return remoteInfo(project.id, tree);
    });
  });

  // ---- conflicts ----------------------------------------------------------

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/resolve", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitResolveBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a path and strategy are required" });
    return attempt(reply, async (): Promise<GitStatus> => {
      await git.resolve(tree, body.data.path, body.data.strategy);
      await fileEvents(project.id, tree, [{ path: body.data.path, change: "modified" }]);
      return fresh(project.id, tree);
    });
  });

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/merge", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const body = GitMergeBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a branch to merge is required" });
    return attempt(reply, async () => {
      const { author } = await credentialsFor(project.id);
      const { conflicts, changed } = await git
        .merge(tree, body.data.branch, author, { squash: body.data.squash })
        .finally(() => cache.invalidate(project.id));
      await fileEvents(project.id, tree, changed);
      return { conflicts, status: await fresh(project.id, tree) };
    });
  });

  // ---- pull requests --------------------------------------------------------

  type PullParams = { hash: string; number: string };

  /**
   * The project, and the host context its `origin` is reached with, or the
   * refusal already sent: no remote, or no connected account covering it.
   */
  async function pullTarget(
    request: ProjectRequest,
    reply: FastifyReply,
  ): Promise<{ project: ProjectSummary; ctx: PullContext } | null> {
    const project = await projectFor(request);
    if (!project) {
      void reply.code(404).send(notFound);
      return null;
    }
    const url = await git.remoteUrl(project.id).catch(() => null);
    if (!url) {
      void reply.code(409).send({ error: "This project has no remote, so it has no pull requests.", noRemote: true });
      return null;
    }
    const ctx = await deps.pullContextFor?.(request, project, url);
    if (!ctx) {
      void reply.code(409).send({
        error: "No connected git account covers this project's remote. Add one in Settings → Git Provider.",
        noAccount: true,
      });
      return null;
    }
    return { project, ctx };
  }

  /** Runs a host call, turning its refusals into their status. */
  async function hosted<T>(reply: FastifyReply, work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof GitHostError) {
        void reply.code(error.status).send({ error: error.message });
        return undefined;
      }
      throw error;
    }
  }

  const pullNumber = (params: PullParams, reply: FastifyReply): number | null => {
    const parsed = PullNumber.safeParse(params.number);
    if (!parsed.success) {
      void reply.code(404).send({ error: "no such pull request" });
      return null;
    }
    return parsed.data;
  };

  app.get<{ Params: Hash; Querystring: unknown }>("/api/projects/:hash/git/pulls", async (request, reply) => {
    const query = PullListQuery.safeParse(request.query ?? {});
    if (!query.success) return reply.code(400).send({ error: "state is open, closed or all" });
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => ({
      provider: target.ctx.provider,
      repo: target.ctx.repo,
      pulls: await pullHost(target.ctx.provider).list(target.ctx, query.data.state),
    }));
  });

  app.post<{ Params: Hash; Body: unknown }>("/api/projects/:hash/git/pulls", async (request, reply) => {
    const body = PullCreateBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "head, base and title are required" });
    if (isSessionBranch(body.data.head) || isSessionBranch(body.data.base)) return reply.code(400).send({ error: RESERVED_PREFIX });
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => reply.code(201).send({ pull: await pullHost(target.ctx.provider).create(target.ctx, body.data) }));
  });

  app.get<{ Params: PullParams }>("/api/projects/:hash/git/pulls/:number", async (request, reply) => {
    const number = pullNumber(request.params, reply);
    if (number === null) return reply;
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => ({ pull: await pullHost(target.ctx.provider).get(target.ctx, number) }));
  });

  app.get<{ Params: PullParams }>("/api/projects/:hash/git/pulls/:number/comments", async (request, reply) => {
    const number = pullNumber(request.params, reply);
    if (number === null) return reply;
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => ({ comments: await pullHost(target.ctx.provider).comments(target.ctx, number) }));
  });

  app.post<{ Params: PullParams; Body: unknown }>("/api/projects/:hash/git/pulls/:number/comments", async (request, reply) => {
    const number = pullNumber(request.params, reply);
    if (number === null) return reply;
    const body = PullCommentBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "write a comment first" });
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => {
      const host = pullHost(target.ctx.provider);
      let at: { path: string; line: number; commit: string } | null = null;
      if (body.data.path && body.data.line) {
        // A line comment is pinned to the head the person was looking at.
        const pull = await host.get(target.ctx, number);
        if (!pull.headSha) throw new GitHostError("the pull request has no head commit to comment on", 409);
        at = { path: body.data.path, line: body.data.line, commit: pull.headSha };
      }
      await host.comment(target.ctx, number, body.data.body, at);
      return reply.code(201).send({ ok: true });
    });
  });

  app.post<{ Params: PullParams; Body: unknown }>("/api/projects/:hash/git/pulls/:number/reviews", async (request, reply) => {
    const number = pullNumber(request.params, reply);
    if (number === null) return reply;
    const body = PullReviewBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a review is approve, request_changes or comment" });
    if (body.data.event !== "approve" && !body.data.body) return reply.code(400).send({ error: "say what should change" });
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => {
      await pullHost(target.ctx.provider).review(target.ctx, number, body.data.event, body.data.body);
      return reply.code(201).send({ ok: true });
    });
  });

  app.post<{ Params: PullParams; Body: unknown }>("/api/projects/:hash/git/pulls/:number/merge", async (request, reply) => {
    const number = pullNumber(request.params, reply);
    if (number === null) return reply;
    const body = PullMergeBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "merge, squash or rebase" });
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => {
      const host = pullHost(target.ctx.provider);
      await host.merge(target.ctx, number, body.data.method);
      // The remote moved: the view's remote-tracking branches are stale.
      cache.invalidate(target.project.id);
      return { pull: await host.get(target.ctx, number) };
    });
  });

  app.post<{ Params: PullParams; Body: unknown }>("/api/projects/:hash/git/pulls/:number/state", async (request, reply) => {
    const number = pullNumber(request.params, reply);
    if (number === null) return reply;
    const body = PullStateBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "state is open or closed" });
    const target = await pullTarget(request, reply);
    if (!target) return reply;
    return hosted(reply, async () => {
      const host = pullHost(target.ctx.provider);
      await host.setState(target.ctx, number, body.data.state);
      return { pull: await host.get(target.ctx, number) };
    });
  });

  app.post<{ Params: Hash }>("/api/projects/:hash/git/merge/abort", async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send(notFound);
    const tree = await treeFor(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    return attempt(reply, async (): Promise<GitStatus> => {
      const changed = await git.abortMerge(tree);
      await fileEvents(project.id, tree, changed);
      return fresh(project.id, tree);
    });
  });
}

/**
 * Turns a refused path or ref into a 400, a situation git will not act on
 * into a 409, a remote that wants credentials into a 403, and the rest into
 * a 500 that still says what git said.
 */
function failure(error: unknown, reply: FastifyReply): void {
  if (error instanceof PathError || error instanceof GitRefError || error instanceof RepoUrlError) {
    void reply.code(400).send({ error: error.message });
    return;
  }
  if (error instanceof GitError) {
    const message = scrub(error.stderr.trim() || error.message);
    if (WORKFLOW_SCOPE_FAULT.test(message)) {
      void reply.code(403).send({
        error:
          "GitHub refused the push because it changes a file in .github/workflows and this token lacks the workflow scope. " +
          "Give the token the workflow scope (classic) or Workflows: Read and write (fine-grained), then replace it in Settings → Git Provider.",
        needsToken: true,
      });
      return;
    }
    if (AUTH_FAULT.test(message)) {
      void reply.code(403).send({ error: message, needsToken: true });
      return;
    }
    if (USER_FAULT.test(message)) {
      void reply.code(409).send({ error: message });
      return;
    }
    void reply.code(500).send({ error: message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  void reply.code(500).send({ error: scrub(message) });
}

/** A URL with embedded credentials, should git ever echo one, loses them. */
export function scrub(text: string): string {
  return text.replace(/\/\/[^/@\s]+@/g, "//");
}

/**
 * An absolute path in git's words, cut to its last name: where the server, or
 * a worker server, keeps its files is not the reader's to know.
 */
function withoutFolders(text: string): string {
  return text.replace(/(?<![\w:/.])\/(?:[^\s'"/]+\/)+/g, "");
}
