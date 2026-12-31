import { isRemotePath } from "@ucch/workspace-fs";
import { databaseUrlOn } from "./nodes/dev-db.js";
import { access, mkdir, readFile, readdir, rm, writeFile } from "@ucch/workspace-fs/fs";
import { constants } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import type { Command, DomainEvent } from "@ucch/protocol";
import type { DbAdapter, DbTarget } from "./db-manager/index.js";
import {
  ensureDevDatabase,
  ensureGitignored,
  ensureProjectInfo,
  renderContext,
  writeDatabaseUrl,
  type DevDatabaseServers,
} from "./dev-database.js";
import { CREDENTIAL_HELPER, runGit, safeRepoUrl } from "./git-exec.js";
import type { GitAuth, GitAuthFor } from "./git-auth.js";
import { redactToken } from "./github.js";

export { CREDENTIAL_HELPER };
import { DrainableWorker } from "./worker.js";
import { frameworkWarning, type FrameworkService } from "./framework-profile.js";

type ProjectCreated = Extract<DomainEvent, { type: "project.created" }>;
type ProjectCloned = Extract<DomainEvent, { type: "project.cloned" }>;

/** A clone of a large repository is slow, but it is not slow for ever. */
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/**
 * What the owning account brings to a clone: who to commit as, and what to
 * authenticate with.
 *
 * Resolved per project rather than held, so a token is decrypted for the one
 * clone that needs it and the reactor keeps no credential of its own.
 */
export interface CloneCredentials {
  /** The owner's credential for a URL, for a private repository. */
  authFor?: GitAuthFor;
  /** The identity the first commit of an empty project is made under. */
  author?: { name: string; email: string };
}

export interface CloneOptions {
  /** Host directory the project workspaces live under. */
  workspaceRoot: string;
  timeoutMs?: number;
  /**
   * The owning account's credentials, looked up when a clone is about to run.
   *
   * Optional: without it a public repository still clones and an empty project
   * is still initialised, which is what keeps the reactor testable with no
   * database behind it.
   */
  credentials?: (event: ProjectCreated) => Promise<CloneCredentials>;
  /** The shared servers a project's development database is made on. */
  devDatabases?: DevDatabaseServers;
  /**
   * Saves the new database as a connection in the project's workspace, so the
   * Database view shows it. Optional for the same reason `credentials` is.
   */
  registerConnection?: (event: ProjectCreated, server: DbTarget, name: string) => Promise<void>;
  /** Overrides how a dev server is opened. For tests. */
  adapterFor?: (target: DbTarget, db: string | null) => DbAdapter;
  /** Sets a project up for the framework it was created with (plan3 §3.3). */
  frameworks?: FrameworkService;
  /** The profile's preview port, set when the project has none yet (plan3 §3.4). */
  setPreviewDefault?: (projectId: string, port: number | null, staticDir: string | null) => Promise<void>;
}

/**
 * Whether a checkout holds nothing yet but what a start writes: `.git`, the
 * README `git init` makes, `.agent/`, `.env`, `.gitignore`. A New Repo
 * project cloned from a repository GitHub just made looks the same. Only
 * such a folder gets a framework's starter.
 */
async function onlyStarterFiles(dir: string): Promise<boolean> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.every((name) => [".git", "README.md", ".agent", ".env", ".gitignore", "LICENSE", ".gitattributes"].includes(name));
}

/** Who an initial commit is attributed to when the account says nothing. */
const FALLBACK_AUTHOR = { name: "UltraChillCodingHarness", email: "harness@localhost" };

/**
 * The first file of a repository that was started rather than cloned.
 *
 * Something has to be committed -- `git init` alone leaves no HEAD to resolve,
 * and every later checkpoint is a diff against a commit that would not exist.
 * A README with the project's name is the smallest file that is also worth
 * keeping, and the agent rewrites it as soon as it is asked for anything.
 */
function readmeFor(name: string): string {
  return `# ${name}\n`;
}

/**
 * The reactor that puts a repository on disk.
 *
 * On `project.created` it clones the repository into
 * `WORKSPACE_ROOT/{projectId}`, detects the stack from marker files, and
 * emits `project.cloned` -- an event the protocol has carried since Phase 1
 * with nothing to produce it. Until this existed `WORKSPACE_ROOT` was
 * validated at boot and written by nobody, so the file tools had an empty
 * directory to look at.
 *
 * It lives here rather than in `packages/vcs`, which does not exist yet;
 * it moves there when that package is built.
 *
 * The work runs in a `DrainableWorker` for the same reason the orchestration
 * queue does: one clone at a time, and a test can await genuine completion
 * rather than sleeping and hoping.
 */
export class CloneReactor {
  readonly worker: DrainableWorker<ProjectCreated>;

  /**
   * @param append emits the resulting event -- injected rather than reached
   *   for, so the clone can be tested without a database behind it. Narrowed
   *   to what this reactor actually produces, so the caller can append it
   *   against the project without proving the event has a `projectId`.
   */
  constructor(
    private readonly append: (event: ProjectCloned) => Promise<void>,
    private readonly options: CloneOptions,
    onError: (error: unknown, event: ProjectCreated) => void = () => {},
  ) {
    this.worker = new DrainableWorker<ProjectCreated>(
      "clone",
      (event) => this.#clone(event),
      onError,
    );
  }

  /** Queues a clone for each project that was just created. */
  react(_command: Command, batch: readonly DomainEvent[]): void {
    for (const event of batch) {
      // One that lives on a person's computer has no folder here.
      if (event.type === "project.created" && !event.homeNodeId) this.worker.push(event);
    }
  }

  /** Resolves once every queued clone has finished. For tests and shutdown. */
  drain(): Promise<void> {
    return this.worker.drain();
  }

  async #clone(event: ProjectCreated): Promise<void> {
    const dest = join(this.options.workspaceRoot, event.projectId);
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    // Idempotent: a redelivered event, or a boot that replays one, must not
    // fail on a directory that is already a working tree. `git clone` refuses
    // a non-empty target, so the check has to happen before it runs.
    const alreadyCloned = await exists(join(dest, ".git"));

    // The project's settings, and its database if it asked for one. A failure
    // here is reported on the event and the project opens regardless.
    const server = event.database ? this.options.devDatabases?.[event.database.engine] : undefined;
    let databaseError: string | undefined;
    let scaffoldError: string | undefined;
    let settled = false;
    const settle = async () => {
      databaseError = event.database ? await this.#database(event, dest, server) : undefined;
      // The framework before the context: the starter is what the stack is
      // detected from, and the profile's section goes into index.md.
      let framework: string | undefined;
      if (event.framework && this.options.frameworks) {
        try {
          const result = await this.options.frameworks.setUp(event.projectId, dest, event.framework, {
            projectName: event.name,
            empty: await onlyStarterFiles(dest),
          });
          scaffoldError = result.scaffoldError;
          framework = result.section;
          await this.options.setPreviewDefault?.(event.projectId, result.previewPort, result.previewStaticDir).catch(() => {});
        } catch (error) {
          scaffoldError = `The framework profile could not be applied: ${describe(error)}`;
        }
      }
      const stack = await detectStack(dest);
      await ensureProjectInfo(dest, (description) =>
        renderContext({
          event,
          stack,
          ...(server ? { server } : {}),
          ...(description ? { description } : {}),
          ...(framework ? { framework } : {}),
        }),
      );
      settled = true;
    };

    if (!alreadyCloned) {
      // Looked up only when there is work to do, so a redelivered event
      // decrypts nothing. A resolver that fails is not the clone's problem
      // to report: a public repository does not need it.
      const credentials = this.options.credentials
        ? await this.options.credentials(event).catch(() => ({}) as CloneCredentials)
        : {};

      if (event.repoUrl === null) {
        // Settled before the first commit, so a started project opens on a
        // clean tree: the settings and the ignore rule are in the commit, and
        // `.env` is ignored by the time it is made.
        await this.#init(event, dest, credentials, timeoutMs, settle);
      } else {
        await this.#fetch(event, event.repoUrl, dest, credentials, timeoutMs);
      }
    }

    const headSha = (await runGit(["rev-parse", "HEAD"], dest, timeoutMs)).trim();
    // What the clone landed on, which is the project's base branch: the
    // asked-for one, or the remote's own default when that did not exist.
    const branch = (await runGit(["branch", "--show-current"], dest, timeoutMs).catch(() => "")).trim();
    // A cloned repository's are left uncommitted, for its people to review.
    if (!settled) await settle();
    const stack = await detectStack(dest);
    const warning = event.framework ? frameworkWarning(event.framework.id, stack) : undefined;

    await this.append({
      type: "project.cloned",
      projectId: event.projectId,
      headSha,
      stack,
      ...(branch ? { branch } : {}),
      ...(databaseError ? { databaseError } : {}),
      ...(scaffoldError ? { scaffoldError } : {}),
      ...(warning ? { frameworkWarning: warning } : {}),
    });
  }

  /**
   * Creates the project's development database and points the project at it.
   *
   * Returns what went wrong, or nothing. Each step is idempotent, so a
   * redelivered event repeats the whole thing harmlessly.
   */
  async #database(event: ProjectCreated, dest: string, server: DbTarget | undefined): Promise<string | undefined> {
    const database = event.database!;
    const label = database.engine === "mysql" ? "MySQL" : "PostgreSQL";
    if (!server) return `The ${label} development server is not configured, so no database was created.`;

    try {
      await ensureDevDatabase(server, database.name, this.options.adapterFor);
    } catch (error) {
      return `Could not create the ${label} database "${database.name}": ${describe(error)}`;
    }

    try {
      await writeDatabaseUrl(dest, databaseUrlOn(server, database.name, await isRemotePath(dest)));
      await ensureGitignored(dest, ".env");
    } catch (error) {
      return `The database was created, but DATABASE_URL could not be written to .env: ${describe(error)}`;
    }

    if (this.options.registerConnection) {
      try {
        await this.options.registerConnection(event, server, database.name);
      } catch (error) {
        return `The database was created, but it could not be added to the Database view: ${describe(error)}`;
      }
    }
    return undefined;
  }

  /** Clones a remote into an empty directory. */
  async #fetch(
    event: ProjectCreated,
    repoUrl: string,
    dest: string,
    credentials: CloneCredentials,
    timeoutMs: number,
  ): Promise<void> {
    const url = safeRepoUrl(repoUrl);
    // The URL stays clean and the credential travels out of band. Putting it on
    // the URL instead would write it into the clone's own `.git/config`, where
    // it would outlive the clone and be readable by the agent and by every
    // terminal opened in the project.
    const auth = credentials.authFor?.(url) ?? null;
    const clean = (error: unknown) => redactToken(describe(error), auth?.token ?? null);

    await mkdir(dest, { recursive: true });
    try {
      await runGit(
        ["clone", "--depth", "1", "--branch", event.defaultBranch, "--", url, dest],
        this.options.workspaceRoot,
        timeoutMs,
        { auth },
      );
    } catch (error) {
      // `defaultBranch` defaults to "main" when the creating command did
      // not name one, and plenty of repositories are still on "master".
      // Falling back to the remote's own HEAD turns the commonest possible
      // failure into a working tree; a genuinely broken URL still throws,
      // now carrying both messages.
      //
      // The target is cleared first: a clone that failed partway leaves
      // whatever it had written, and the retry would then refuse a
      // directory that is not empty.
      await rm(dest, { recursive: true, force: true });
      await mkdir(dest, { recursive: true });
      try {
        await runGit(
          ["clone", "--depth", "1", "--", url, dest],
          this.options.workspaceRoot,
          timeoutMs,
          { auth },
        );
      } catch (fallback) {
        throw new Error(
          `could not clone ${repoUrl}: ${clean(error)} (and without --branch: ${clean(fallback)})`,
        );
      }
    }
  }

  /**
   * Starts a repository that has no remote.
   *
   * The project is a git repository from this moment rather than from whenever
   * somebody remembers to run `git init` in the terminal: the checkpoint and
   * revert machinery is all diffs against commits, and a working tree with no
   * HEAD has nothing for them to be diffs against. It is also what makes the
   * project pushable later -- a remote is added to a history that already
   * exists, and the first push is the only new step.
   *
   * `-b` names the initial branch explicitly, so the project is on the branch
   * the dialog said it would be on rather than whatever this git's
   * `init.defaultBranch` happens to be.
   */
  async #init(
    event: ProjectCreated,
    dest: string,
    credentials: CloneCredentials,
    timeoutMs: number,
    /** Runs on the new repository just before its first commit. */
    beforeCommit: () => Promise<void>,
  ): Promise<void> {
    await mkdir(dest, { recursive: true });
    await runGit(["init", "-b", event.defaultBranch], dest, timeoutMs);

    // Never clobbered: an empty project is the usual case, but a directory
    // that already has files -- a retry, or a restore -- is committed as it
    // stands rather than having a README written over the top of it.
    const readme = join(dest, "README.md");
    if (!event.syncTarget && !(await exists(readme))) await writeFile(readme, readmeFor(event.name), "utf8");
    await beforeCommit();

    const author = credentials.author ?? FALLBACK_AUTHOR;
    await runGit(["add", "-A"], dest, timeoutMs);
    await runGit(
      [
        // Passed as config rather than set in the repository: the identity
        // belongs to this commit, and the agent's own commits resolve it the
        // same way rather than inheriting a name from here.
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "commit",
        ...(event.syncTarget ? ["--allow-empty"] : []),
        "--no-verify",
        "-m",
        `Initialise ${event.name}`,
      ],
      dest,
      timeoutMs,
    );
  }
}

/** An empty repository for the files a computer will sync, when a project that was only there has none here yet. */
export async function ensureSyncTarget(dest: string, branch: string): Promise<void> {
  if (await exists(join(dest, ".git"))) return;
  await mkdir(dest, { recursive: true });
  await runGit(["init", "-b", branch], dest, DEFAULT_TIMEOUT_MS);
  await runGit(
    ["-c", `user.name=${FALLBACK_AUTHOR.name}`, "-c", `user.email=${FALLBACK_AUTHOR.email}`, "commit", "--allow-empty", "--no-verify", "-m", "Start file sync"],
    dest,
    DEFAULT_TIMEOUT_MS,
  );
}

/**
 * The branches a remote offers, and which one it points HEAD at.
 *
 * `git ls-remote --symref` rather than GitHub's API: it is one call, it works
 * against GitLab and a self-hosted mirror exactly as well, and it needs no
 * token for a public repository. It reads the remote without cloning it, so
 * the dialog can offer real branches before anything is written to disk.
 *
 * The URL goes through the same whitelist a clone does, and the same
 * environment -- so a private repository fails fast on a refused prompt
 * rather than hanging, and `ext::` never reaches git.
 *
 * A credential, when the account has one for the host, is what makes a private
 * repository readable here rather than a refusal the person cannot act on --
 * and it is redacted out of any failure, because git quotes the URL it was
 * handed back at whoever asked.
 */
export async function listRemoteBranches(
  repoUrl: string,
  options: { auth?: GitAuth | null; timeoutMs?: number } = {},
): Promise<{ branches: string[]; defaultBranch: string | null }> {
  const url = safeRepoUrl(repoUrl);
  const auth = options.auth ?? null;
  // No `--heads`: it filters the reply down to `refs/heads/*` and drops the
  // `ref: refs/heads/... HEAD` line with it, which is the only thing that
  // says which branch the remote considers default. Tags and pull refs come
  // along instead, and the parser ignores them.
  try {
    const stdout = await runGit(
      ["ls-remote", "--symref", "--", url],
      process.cwd(),
      options.timeoutMs ?? 20_000,
      { auth },
    );
    return parseRemoteRefs(stdout);
  } catch (error) {
    throw new Error(redactToken(describe(error), auth?.token ?? null));
  }
}

/**
 * Reads `ls-remote --symref` output.
 *
 * Two shapes in one stream:
 *
 *     ref: refs/heads/main	HEAD
 *     9fceb02...	refs/heads/main
 *
 * The first names the default branch, the rest are the heads. Split on any
 * whitespace: git separates the columns with a tab, but not every server
 * does.
 */
export function parseRemoteRefs(stdout: string): {
  branches: string[];
  defaultBranch: string | null;
} {
  const branches: string[] = [];
  let defaultBranch: string | null = null;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("ref:")) {
      const [, ref] = trimmed.split(/\s+/);
      if (ref?.startsWith("refs/heads/")) defaultBranch = ref.slice("refs/heads/".length);
      continue;
    }

    const ref = trimmed.split(/\s+/)[1];
    if (ref?.startsWith("refs/heads/")) branches.push(ref.slice("refs/heads/".length));
  }

  // A remote whose HEAD is not among its heads would leave the dialog with a
  // default it cannot select.
  if (defaultBranch && !branches.includes(defaultBranch)) branches.unshift(defaultBranch);
  return { branches, defaultBranch: defaultBranch ?? branches[0] ?? null };
}

/**
 * Detects the project's stack from marker files in the repository root.
 *
 * Order is significance, not alphabet: a Next.js project has a
 * `package.json` too, so the framework markers are tested before the
 * language ones and `node` is what is left when none of them matches. A
 * `package.json` with no framework config of its own is read for the one
 * library that names it, React or Vue, before settling for `vite` or `node`.
 *
 * Run at clone and again every few turns (see `AgentService`), so the
 * sidebar's icon follows a project that grew into a framework.
 */
export async function detectStack(dir: string): Promise<string> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return "unknown";
  }
  const names = new Set(entries);
  const has = (pattern: RegExp) => entries.some((name) => pattern.test(name));

  if (names.has("artisan")) return "laravel";
  if (has(/^next\.config\./)) return "nextjs";
  if (has(/^nuxt\.config\./)) return "nuxt";
  if (has(/^astro\.config\./)) return "astro";
  if (has(/^svelte\.config\./)) return "svelte";
  if (names.has("angular.json")) return "angular";
  if (names.has("package.json")) {
    const deps = await packageDependencies(join(dir, "package.json"));
    if (deps.has("react")) return "react";
    if (deps.has("vue")) return "vue";
  }
  if (has(/^vite\.config\./)) return "vite";
  if (names.has("deno.json") || names.has("deno.jsonc")) return "deno";
  if (names.has("bun.lockb") || names.has("bun.lock")) return "bun";
  if (names.has("package.json")) return "node";
  if (names.has("manage.py")) return "django";
  if (names.has("pyproject.toml") || names.has("requirements.txt") || names.has("setup.py")) return "python";
  if (names.has("Cargo.toml")) return "rust";
  if (names.has("go.mod")) return "go";
  if (names.has("Gemfile")) return (await exists(join(dir, "config", "application.rb"))) ? "rails" : "ruby";
  if (names.has("build.gradle.kts") && (await exists(join(dir, "src", "main", "kotlin")))) return "kotlin";
  if (names.has("pom.xml") || has(/^build\.gradle(\.kts)?$/)) return "java";
  if (names.has("pubspec.yaml")) return "dart";
  if (names.has("mix.exs")) return "elixir";
  if (names.has("Package.swift")) return "swift";
  if (has(/\.(csproj|sln)$/)) return "dotnet";
  if (names.has("index.php")) return "php";
  return "static";
}

/** Every dependency `package.json` names; none for one that is missing or not JSON. */
async function packageDependencies(path: string): Promise<Set<string>> {
  try {
    const pkg = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const names = new Set<string>();
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = pkg[field];
      if (deps && typeof deps === "object") for (const name of Object.keys(deps)) names.add(name);
    }
    return names;
  } catch {
    return new Set();
  }
}

/**
 * Creates `WORKSPACE_ROOT` and proves it can be written to.
 *
 * Called at boot rather than at first clone: a workspace root that is
 * missing or read-only makes every project silently useless, and finding
 * that out when the server starts is far cheaper than finding it out from a
 * clone that failed an hour later.
 */
export async function ensureWorkspaceRoot(root: string): Promise<void> {
  try {
    await mkdir(root, { recursive: true });
  } catch (error) {
    throw new Error(`WORKSPACE_ROOT ${root} could not be created: ${describe(error)}`);
  }
  try {
    await access(root, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error(`WORKSPACE_ROOT ${root} is not writable by this process`);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
