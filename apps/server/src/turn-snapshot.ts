import { createHash } from "node:crypto";
import { exists, isRemotePath, mkdir, readFile, readdir, rm, stat, writeFile } from "@ucch/workspace-fs/fs";
import { join, resolve } from "node:path";
import { capFileDiffs, diffFromPatch, type FileDiff } from "@ucch/protocol";
import { runGit } from "./git-exec.js";
import { worktreeIdOf } from "./trees.js";

/**
 * What a turn changed in its tree, whoever wrote it: `sed`, a formatter and
 * a code generator leave no diff of their own.
 *
 * The tree is written into a git directory of its own before the turn and
 * after it, and the two compared. Never the project's `.git`: its index,
 * refs and objects stay as they are, and since none of the repository's
 * config is read, neither is any filter or hook an agent could have written
 * there. The index is kept between turns, so only changed files are read.
 *
 * The sessions of a project hold nearly the same files, so what a shadow's
 * first snapshot writes goes into a store they share (`base-*`, read through
 * git's alternates): a new session writes only what no other had, which is
 * most of the time a first snapshot takes, and of the disk a shadow does.
 */
export class TurnSnapshots {
  /** One git at a time per shadow: they share an index. */
  readonly #queues = new Map<string, Promise<unknown>>();
  /** When each project's folder was last tidied. */
  readonly #tidied = new Map<string, number>();

  constructor(
    private readonly workspaceRoot: string,
    private readonly timeouts = { before: 5_000, after: 10_000, ahead: 60_000 },
    private readonly maxShared = 200_000,
  ) {}

  /** Where a project's shadows are, removed with the project. */
  static dirOf(workspaceRoot: string, projectId: string): string {
    return join(workspaceRoot, ".snapshots", projectId);
  }

  /**
   * The tree as it stands, or null when it is not a git checkout. A turn
   * waits for it, so its time includes the one ahead of it in line.
   */
  async capture(projectId: string, tree: string): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the snapshot of ${tree} took over ${this.timeouts.before} ms`)), this.timeouts.before);
    });
    const made = this.#capture(projectId, tree, this.timeouts.before);
    return Promise.race([made, late]).finally(() => clearTimeout(timer));
  }

  /** Reads the tree before a turn asks, so that one has only the changes since to read. Nobody waits for it. */
  async ahead(projectId: string, tree: string): Promise<void> {
    await this.#capture(projectId, tree, this.timeouts.ahead);
  }

  async #capture(projectId: string, tree: string, timeoutMs: number): Promise<string | null> {
    if (!(await exists(join(tree, ".git")))) return null;
    const dir = this.shadowDir(projectId, tree);
    const made = await this.#queued(dir, async () => {
      const shared = await this.#prepare(projectId, dir, tree);
      return this.#write(dir, tree, timeoutMs, shared);
    });
    this.#tidy(projectId);
    return made;
  }

  /** What changed since `before`. */
  async changes(projectId: string, tree: string, before: string): Promise<{ files: FileDiff[]; omitted: number; tree: string }> {
    const dir = this.shadowDir(projectId, tree);
    return this.#queued(dir, async () => {
      const after = await this.#write(dir, tree, this.timeouts.after);
      if (after === before) return { files: [], omitted: 0, tree: after };
      const git = (argv: string[]) => runGit(argv, tree, this.timeouts.after, { env: shadowEnv(dir, tree) });
      const names = parseNames(await git(["diff", "-M", "--name-status", "-z", before, after]));
      // Too much to hold: the files are still named.
      const patches = await git(["diff", "-M", "-U3", "--no-color", "--no-ext-diff", "--no-textconv", before, after])
        .then((out) => out.split(/^(?=diff --git )/m).filter((part) => part.startsWith("diff --git ")))
        .catch(() => null);
      const whole = patches?.length === names.length ? patches : null;
      return {
        ...capFileDiffs(
          names.map((name, i) => (whole ? diffFromPatch(name, whole[i]!) : { ...diffFromPatch(name, ""), truncated: true })),
        ),
        tree: after,
      };
    });
  }

  shadowDir(projectId: string, tree: string): string {
    // A session's is named by it, so both are on the server the session is on.
    const session = worktreeIdOf(this.workspaceRoot, { projectId, tree });
    if (session) return join(TurnSnapshots.dirOf(this.workspaceRoot, projectId), session);
    return join(TurnSnapshots.dirOf(this.workspaceRoot, projectId), createHash("sha256").update(tree).digest("hex").slice(0, 16));
  }

  async #queued<T>(dir: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.#queues.get(dir) ?? Promise.resolve()).then(run, run);
    const settled = turn.catch(() => {});
    this.#queues.set(dir, settled);
    try {
      return await turn;
    } finally {
      if (this.#queues.get(dir) === settled) this.#queues.delete(dir);
    }
  }

  /** Makes the shadow ready to write to. The shared store, when its first snapshot is to go there. */
  async #prepare(projectId: string, dir: string, tree: string): Promise<string | null> {
    // A session on another server has its shadow there, and this store is here.
    const local = !(await isRemotePath(dir));
    const linked = await this.#sharedOf(dir);
    const broken = linked !== null && !(local && (await exists(linked)));
    if (broken || (await this.#oversized(dir))) await rm(dir, { recursive: true, force: true });
    if (!(await exists(join(dir, "HEAD")))) {
      await mkdir(dir, { recursive: true });
      // From inside it: the one folder sure to be on the same server.
      await runGit(["init", "--bare", "--quiet", dir], dir, this.timeouts.after);
      await writeFile(join(dir, "ucch-tree"), tree);
      if (local) {
        const root = TurnSnapshots.dirOf(this.workspaceRoot, projectId);
        // In line with the tidying, which deletes a store nothing names.
        await this.#queued(root, async () => {
          const store = await this.#shared(root);
          await mkdir(join(dir, "objects", "info"), { recursive: true });
          // Relative, so it holds when the project's folder moves.
          await writeFile(join(dir, ALTERNATES), `${join("..", "..", store, "objects")}\n`);
        });
      }
    }
    const own = await runGit(["rev-parse", "--git-path", "info/exclude"], tree, this.timeouts.after, { read: true })
      .then((path) => readFile(resolve(tree, path.trim()), "utf8"))
      .catch(() => "");
    await mkdir(join(dir, "info"), { recursive: true });
    await writeFile(join(dir, "info", "exclude"), `${own}\n${ALWAYS_EXCLUDED.join("\n")}\n`);
    return (await exists(join(dir, "index"))) ? null : this.#sharedOf(dir);
  }

  /** The object folder a shadow shares, or null when it has all of its own. */
  async #sharedOf(dir: string): Promise<string | null> {
    const named = await readFile(join(dir, ALTERNATES), "utf8").catch(() => "");
    return named.trim() ? resolve(dir, "objects", named.trim()) : null;
  }

  /** The name of the store new shadows share: the newest, or another once that one is full. */
  async #shared(root: string): Promise<string> {
    const newest = (await readdir(root)).filter((name) => SHARED.test(name)).sort().at(-1);
    if (newest && (await looseObjects(join(root, newest))) <= this.maxShared) return newest;
    const name = `base-${Date.now()}`;
    await mkdir(join(root, name, "objects"), { recursive: true });
    return name;
  }

  /** Deletes what the project's gone sessions left. Beside the turn, and not at each one. */
  #tidy(projectId: string): void {
    if (Date.now() - (this.#tidied.get(projectId) ?? -Infinity) < TIDY_EVERY_MS) return;
    this.#tidied.set(projectId, Date.now());
    const root = TurnSnapshots.dirOf(this.workspaceRoot, projectId);
    void this.#queued(root, async () => {
      const names = await readdir(root);
      const used = new Set<string>();
      for (const name of names.filter((name) => !SHARED.test(name))) {
        const dir = join(root, name);
        // A session's shadow goes once its worktree has.
        const of = await readFile(join(dir, "ucch-tree"), "utf8").catch(() => null);
        if (of !== null && !(await exists(of))) await rm(dir, { recursive: true, force: true });
        else used.add((await this.#sharedOf(dir)) ?? "");
      }
      const stores = names.filter((name) => SHARED.test(name)).sort();
      // The newest is the next session's, whoever uses it now.
      for (const name of stores.slice(0, -1)) {
        if (!used.has(join(root, name, "objects"))) await rm(join(root, name), { recursive: true, force: true });
      }
    }).catch(() => {});
  }

  async #oversized(dir: string): Promise<boolean> {
    const count = await looseObjects(dir);
    if (count === 0) return false;
    const index = await stat(join(dir, "index")).catch(() => null);
    const tracked = index ? index.size / 100 : 0;
    return count > 50_000 + tracked * 4;
  }

  async #write(dir: string, tree: string, timeoutMs: number, shared: string | null = null): Promise<string> {
    const env = { ...shadowEnv(dir, tree), ...(shared ? { GIT_OBJECT_DIRECTORY: shared } : {}) };
    // Every later session reads these: a power cut must not leave one half written.
    const safely = shared ? ["-c", "core.fsync=loose-object", "-c", "core.fsyncMethod=batch"] : [];
    // Left by a git that ran out of time; nothing else writes here.
    await rm(join(dir, "index.lock"), { force: true });
    await runGit([...safely, "add", "-A", "--ignore-errors", "--", "."], tree, timeoutMs, { env, okExitCodes: [0, 1] });
    return (await runGit([...safely, "write-tree"], tree, timeoutMs, { env })).trim();
  }
}

const ALTERNATES = join("objects", "info", "alternates");
const SHARED = /^base-\d+$/;
const TIDY_EVERY_MS = 10 * 60_000;

/** About how many loose objects a git directory has. They spread evenly over 256 folders: one tells of the rest. */
async function looseObjects(dir: string): Promise<number> {
  const folders = await readdir(join(dir, "objects")).catch(() => [] as string[]);
  const sample = folders.find((name) => /^[0-9a-f]{2}$/.test(name));
  return sample ? (await readdir(join(dir, "objects", sample))).length * 256 : 0;
}

/** Not worth comparing where a project forgot to ignore them, or not the log's to keep. */
const ALWAYS_EXCLUDED = ["node_modules/", ".venv/", "__pycache__/", ".next/", ".env", ".env.*", "!.env.example"];

function shadowEnv(dir: string, tree: string): Record<string, string> {
  return { GIT_DIR: dir, GIT_WORK_TREE: tree };
}

/** `--name-status -z`: a status, then the path, or both paths of a rename. */
function parseNames(out: string): { path: string; oldPath?: string; change: FileDiff["change"] }[] {
  const fields = out.split("\0");
  const names: { path: string; oldPath?: string; change: FileDiff["change"] }[] = [];
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++]!;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = fields[i++]!;
      names.push({ path: fields[i++]!, oldPath, change: "modified" });
    } else names.push({ path: fields[i++]!, change: status === "A" ? "added" : status === "D" ? "deleted" : "modified" });
  }
  return names;
}
