import { createHash, randomUUID } from "node:crypto";
import { access, lstat, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { isSecretPath } from "./files.js";
import { runGit, safeRepoUrl } from "./git-exec.js";
import { scrub } from "./git-routes.js";
import { prepareFolder } from "./native-folders.js";

/**
 * This computer's half of "Import to cloud": says what an import would do,
 * commits, bundles the history for the cloud to push, and in the end points
 * `origin` at the new repository. The history is kept; only the remote
 * changes. The desktop shell carries the bundle to the cloud, so no git
 * credential is ever on this side (cloud-import.ts).
 */

const GIT_MS = 10 * 60_000;
/** Sessions' own branches stay here: they are UCCH's, not the project's. */
const SESSION_BRANCHES = "ucch/*";
const LISTED = 300;

export interface ImportCheck {
  isRepo: boolean;
  /** Where `origin` points now, without credentials; null when there is none. */
  remote: string | null;
  branch: string;
  hasCommits: boolean;
  /** Files the import would commit, the possible secrets first. At most 300; `total` counts them all. */
  files: { path: string; secret: boolean }[];
  total: number;
  secrets: number;
  /** Branches of sessions not settled yet: they are not imported. */
  sessionBranches: number;
  /** Worth knowing, not in the way. */
  warnings: string[];
  /** Why it cannot be imported as it is. */
  problems: string[];
  /** What `files` was made from: preparing with another one is refused, so nothing unseen is committed. */
  fingerprint: string;
}

const exists = (path: string) => access(path).then(() => true, () => false);

/** Every path `git add -A` would take, as git itself sees it, whether or not the folder is a repository yet. */
async function pending(path: string, isRepo: boolean, scratch: string): Promise<string[]> {
  if (isRepo) {
    const out = await runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], path, GIT_MS, { read: true });
    return out.split("\0").filter(Boolean);
  }
  const probe = join(scratch, `probe-${randomUUID()}`);
  try {
    await runGit(["init", "--quiet", "--bare", probe], scratch, GIT_MS);
    const out = await runGit([`--git-dir=${probe}`, `--work-tree=${path}`, "ls-files", "--others", "--exclude-standard", "-z"], path, GIT_MS, { read: true });
    return out.split("\0").filter((p) => p && !p.startsWith(".ucch/worktrees/")).map((p) => `?? ${p}`);
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

export async function checkImport(path: string, scratch: string): Promise<ImportCheck> {
  await mkdir(scratch, { recursive: true });
  const isRepo = await lstat(join(path, ".git")).then(() => true, () => false);
  const problems: string[] = [];
  const warnings: string[] = [];
  const git = (args: string[], ok?: number[]) => runGit(args, path, GIT_MS, { read: true, ...(ok ? { okExitCodes: ok } : {}) }).then((s) => s.trim());

  let remote: string | null = null;
  let branch = "main";
  let hasCommits = false;
  let sessionBranches = 0;
  if (isRepo) {
    remote = (await git(["remote", "get-url", "origin"], [0, 2, 128])) || null;
    branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1]);
    hasCommits = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1, 128])) !== "";
    sessionBranches = (await git(["for-each-ref", "--format=%(refname)", "refs/heads/ucch/"])).split("\n").filter(Boolean).length;
    const gitDir = resolve(path, await git(["rev-parse", "--absolute-git-dir"]));
    if (!branch) problems.push("No branch is checked out. Check one out first.");
    else if (branch.startsWith("ucch/")) problems.push("A session's branch is checked out. Check out the project's own branch first.");
    const unfinished = await Promise.all(["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].map((f) => exists(join(gitDir, f))));
    if (unfinished.some(Boolean)) problems.push("A merge or rebase is unfinished. Finish or abort it first.");
    if ((await git(["rev-parse", "--is-shallow-repository"])) === "true") problems.push("Only part of the history is here. Run git fetch --unshallow first.");
  }

  const entries = await pending(path, isRepo, scratch);
  const tracked = isRepo ? (await runGit(["ls-files", "-z", "--", ".gitattributes", "**/.gitattributes"], path, GIT_MS, { read: true })).split("\0") : [];
  const attributes = new Set([...tracked, ...entries.map((e) => e.slice(3))].filter((p) => p === ".gitattributes" || p.endsWith("/.gitattributes")));
  for (const file of attributes) {
    if (/filter=lfs/.test(await readFile(join(path, file), "utf8").catch(() => ""))) {
      problems.push("This project uses Git LFS, which the import does not support yet.");
      break;
    }
  }
  const files = entries.map((entry) => {
    const file = entry.slice(3);
    // A deleted secret is not one being added.
    return { path: file, secret: !entry.slice(0, 2).includes("D") && isSecretPath(file) };
  });
  // Git lists a repository inside this one as a folder: it would be committed as an empty link.
  const nested = entries.filter((e) => e.startsWith("??") && e.endsWith("/")).map((e) => e.slice(3));
  if (nested.length) problems.push(`Another Git repository is inside this one: ${nested.slice(0, 3).join(", ")}. Move or ignore it first.`);
  if (!hasCommits && files.length === 0) problems.push("The folder has no files to import.");
  if (files.some((f) => /(^|\/)(node_modules|\.venv|vendor|target)\//.test(f.path))) {
    warnings.push("Installed packages or build output are not ignored and would be committed. Add them to .gitignore first.");
  }
  if (sessionBranches) warnings.push(`${sessionBranches} session branch${sessionBranches === 1 ? " is" : "es are"} not imported. Settle a session first to include its work.`);

  return {
    isRepo,
    remote: remote && scrub(remote),
    branch,
    hasCommits,
    files: [...files].sort((a, b) => Number(b.secret) - Number(a.secret)).slice(0, LISTED),
    total: files.length,
    secrets: files.filter((f) => f.secret).length,
    sessionBranches,
    warnings,
    problems,
    fingerprint: createHash("sha256").update(JSON.stringify([remote, branch, entries])).digest("hex"),
  };
}

export class ImportRefused extends Error {}

/** Commits everything pending and writes the branches and tags to one file. */
export async function prepareImport(
  path: string,
  scratch: string,
  input: { fingerprint: string; replaceRemote: boolean; includeSecrets: boolean; author: { name: string; email: string } },
): Promise<{ file: string; size: number; branch: string; head: string }> {
  const check = await checkImport(path, scratch);
  if (check.problems.length) throw new ImportRefused(check.problems[0]);
  if (check.fingerprint !== input.fingerprint) throw new ImportRefused("The project changed since it was checked. Check it again.");
  if (check.remote && !input.replaceRemote) throw new ImportRefused("Confirm replacing the current remote first.");
  if (check.secrets && !input.includeSecrets) throw new ImportRefused("Confirm the files that look like secrets first.");
  const git = (args: string[], ok?: number[]) => runGit(args, path, GIT_MS, ok ? { okExitCodes: ok } : {});
  // Starts the repository on `main`, and keeps sessions' worktrees out of it.
  if (!check.isRepo) await prepareFolder(path, true);
  if (check.total || !check.hasCommits) {
    await git(["add", "--all"]);
    await git([
      // The project's own hooks and signing are for its people's commits.
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
      "-c", `user.name=${input.author.name}`, "-c", `user.email=${input.author.email}`,
      "commit", "--quiet", "--allow-empty", "-m", "Import to UCCH",
    ]);
  }
  const file = join(scratch, `${randomUUID()}.bundle`);
  await git(["bundle", "create", "--quiet", file, `--exclude=${SESSION_BRANCHES}`, "--branches", "--tags"]);
  return { file, size: (await stat(file)).size, branch: check.branch, head: (await git(["rev-parse", "HEAD"])).trim() };
}

/** Points `origin` at the new repository. The old remote and what was known of its branches are forgotten. */
export async function finishImport(path: string, url: string): Promise<void> {
  const clean = safeRepoUrl(url);
  const git = (args: string[], ok?: number[]) => runGit(args, path, GIT_MS, ok ? { okExitCodes: ok } : {});
  if ((await git(["remote", "get-url", "origin"], [0, 2, 128])).trim() !== clean) {
    await git(["remote", "remove", "origin"], [0, 2, 128]);
    await git(["remote", "add", "origin", clean]);
  }
  const branch = (await git(["symbolic-ref", "--short", "HEAD"])).trim();
  await git(["config", `branch.${branch}.remote`, "origin"]);
  await git(["config", `branch.${branch}.merge`, `refs/heads/${branch}`]);
}

const Prepare = z.object({ fingerprint: z.string().length(64), replaceRemote: z.boolean(), includeSecrets: z.boolean() });

export interface NativeImportDeps {
  scratch: string;
  /** The local project's folder; null when there is none, `distro` when it runs in WSL. */
  folder(hash: string): Promise<{ id: string; path: string; distro: string | null } | null>;
  /** Whether a session of it is working. */
  busy(projectId: string): Promise<boolean>;
  author(projectId: string): Promise<{ name: string; email: string }>;
  remoteChanged(projectId: string, url: string): Promise<void>;
}

/** Registered only in UCCH Native, whose server answers nobody but the app itself. */
export function registerNativeImport(app: FastifyInstance, deps: NativeImportDeps): void {
  const run = async <T>(hash: string, reply: FastifyReply, work: (folder: { id: string; path: string }) => Promise<T>) => {
    const folder = await deps.folder(hash);
    if (!folder) return reply.code(404).send({ error: "This project is not on this computer." });
    try {
      if (folder.distro) throw new ImportRefused("Projects that run in WSL cannot be imported yet.");
      return await work(folder);
    } catch (error) {
      return reply.code(error instanceof ImportRefused ? 409 : 500).send({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  const BUSY = "A session is still working in this project. Wait for it or stop it first.";

  app.get<{ Params: { hash: string } }>("/api/native/import/:hash", (request, reply) =>
    run(request.params.hash, reply, async ({ id, path }) => {
      const check = await checkImport(path, join(deps.scratch, id));
      return (await deps.busy(id)) ? { ...check, problems: [BUSY, ...check.problems] } : check;
    }),
  );
  app.post<{ Params: { hash: string } }>("/api/native/import/:hash/prepare", (request, reply) =>
    run(request.params.hash, reply, async ({ id, path }) => {
      const body = Prepare.safeParse(request.body);
      if (!body.success) throw new ImportRefused("Check the project first.");
      if (await deps.busy(id)) throw new ImportRefused(BUSY);
      // Left by an import that never finished.
      await rm(join(deps.scratch, id), { recursive: true, force: true });
      return prepareImport(path, join(deps.scratch, id), { ...body.data, author: await deps.author(id) });
    }),
  );
  app.post<{ Params: { hash: string } }>("/api/native/import/:hash/finish", (request, reply) =>
    run(request.params.hash, reply, async ({ id, path }) => {
      const body = z.object({ url: z.string().url().max(2000) }).safeParse(request.body);
      if (!body.success) throw new ImportRefused("A repository address is required.");
      await finishImport(path, body.data.url);
      await deps.remoteChanged(id, body.data.url);
      await rm(join(deps.scratch, id), { recursive: true, force: true });
      return { ok: true };
    }),
  );
}
