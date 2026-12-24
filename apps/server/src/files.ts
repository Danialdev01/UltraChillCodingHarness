import { windowsPathProblem } from "@ucch/workspace-fs";
import { createHash } from "node:crypto";
import { parseRange, streamRange, type ByteRange } from "./http-range.js";
import { constants, lstat as routedLstat, realpath as routedRealpath } from "@ucch/workspace-fs/fs";

/** Confinement looks where the files are: on the workspace's node when it has one (plan10 C6). */
const ROUTED_FS = { realpath: (path: string) => routedRealpath(path), lstat: (path: string) => routedLstat(path) };
import type { ReadStream } from "node:fs";
import {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "@ucch/workspace-fs/fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertRealpathInside, isGitInternalPath } from "@ucch/agent";
import { normalizeWorkspacePath } from "@ucch/protocol";
import { projectRoot, type TreeTarget } from "./trees.js";

/**
 * The project's files, as the browser is allowed to see them.
 *
 * The same workspace directory the agent's `HostExecutor` runs in, reached
 * from the other side: the person editing in the browser and the model
 * editing through a tool are both confined to `WORKSPACE_ROOT/{projectId}`,
 * by the same normalisation, so neither can reach a path the other could not.
 *
 * Nothing here trusts the caller's path. `resolve()` is the only way in, and
 * every method goes through it.
 */

/** A directory is `{ name, children }`; a file is `{ name }`. */
export interface FileNode {
  name: string;
  children?: FileNode[];
}

/** Never listed. A checkout's `.git` alone is thousands of entries. */
const HIDDEN = new Set([".git"]);

/**
 * Listed as an empty folder rather than walked.
 *
 * These are large, machine-generated, and not what anyone opened a file tree
 * to read. They stay visible -- a missing `node_modules` reads as a broken
 * install -- but their contents are not worth the walk or the payload.
 */
const UNWALKED = new Set(["node_modules", ".next", "dist", "build", "vendor", ".venv", "target"]);

/** Entries walked before the tree stops growing. */
const MAX_ENTRIES = 5_000;

/** Bytes served for one file. Past this the editor would not cope either. */
const MAX_READ_BYTES = 1024 * 1024;

/** Bytes accepted for one file. */
const MAX_WRITE_BYTES = 5 * 1024 * 1024;

/**
 * Bytes served for one previewed image or PDF.
 *
 * Larger than the editor's own cap because a photograph legitimately is: the
 * text limit exists so a bundle does not reach CodeMirror, and this one so a
 * video someone renamed does not reach the browser whole. A video under its
 * own name, and any download, is not held to it: those are only streamed.
 */
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;

export type RawReadResult =
  /** Opened, not read: the route pipes it, so a 16 MB PDF is never one buffer. */
  | { kind: "file"; stream: ReadStream; size: number; range: ByteRange | null }
  | { kind: "too_large"; size: number }
  | { kind: "missing" }
  | { kind: "directory" };

export type ReadResult =
  /** `version` names these exact bytes, for a save that must not overwrite another. */
  | { kind: "text"; content: string; version: string }
  | { kind: "binary" }
  | { kind: "too_large"; size: number }
  | { kind: "missing" }
  | { kind: "directory" };

export class WorkspaceFiles {
  constructor(private readonly workspaceRoot: string) {}

  /** The project's own directory, created if a clone has not made it yet. */
  async ensureRoot(projectId: TreeTarget): Promise<string> {
    const root = this.root(projectId);
    await mkdir(root, { recursive: true });
    return root;
  }

  root(projectId: TreeTarget): string {
    return typeof projectId === "string" ? resolve(projectRoot(this.workspaceRoot, projectId)) : resolve(projectId.tree);
  }

  /**
   * A caller's path, as an absolute one inside the project.
   *
   * Absolute input is refused rather than reinterpreted, `..` cannot climb
   * out, and the result is checked against the root a second time -- the
   * normalisation has already refused traversal, and this refuses anything
   * that got past it however it managed to.
   *
   * The check is lexical, so a symlink inside the tree pointing out of it
   * still resolves outward when the filesystem follows it. Every method
   * that touches the filesystem also runs `#refuseEscapingSymlink`, which
   * follows links -- including in the parents of a path not created yet.
   *
   * The repository's `.git` is refused too: its config and hooks are
   * commands the server's own git calls would run.
   */
  resolve(projectId: TreeTarget, path: string): string {
    if (isAbsolute(path)) throw new PathError(`path must be relative: ${path}`);
    if (process.platform === "win32") {
      const problem = windowsPathProblem(path);
      if (problem) throw new PathError("Invalid Windows path containing " + problem);
      path = path.replaceAll("\\", "/");
    }
    const normalized = normalizeWorkspacePath(path);
    if (normalized === null) throw new PathError(`path escapes the workspace: ${path}`);
    if (isGitInternalPath(normalized)) throw new PathError(`the .git directory cannot be edited: ${path}`);

    const root = this.root(projectId);
    const absolute = resolve(root, normalized);
    if (absolute !== root && !absolute.startsWith(root + sep)) {
      throw new PathError(`path escapes the workspace: ${path}`);
    }
    return absolute;
  }

  /** The whole tree, folders first, capped so one enormous repository cannot hang the panel. */
  async tree(projectId: TreeTarget): Promise<{ tree: FileNode[]; truncated: boolean }> {
    const root = await this.ensureRoot(projectId);
    const budget = { left: MAX_ENTRIES };
    const tree = await walk(root, budget);
    return { tree, truncated: budget.left <= 0 };
  }

  async read(projectId: TreeTarget, path: string): Promise<ReadResult> {
    const absolute = this.resolve(projectId, path);

    let info;
    try {
      info = await stat(absolute);
    } catch {
      return { kind: "missing" };
    }
    if (info.isDirectory()) return { kind: "directory" };
    if (info.size > MAX_READ_BYTES) return { kind: "too_large", size: info.size };
    await this.#refuseEscapingSymlink(projectId, absolute);

    const buffer = await readFile(absolute);
    // A NUL byte in the first block is the practical test for "this is not
    // text": handing an image to a text editor produces mojibake going in and
    // a corrupted file coming out.
    if (buffer.subarray(0, 8000).includes(0)) return { kind: "binary" };
    return { kind: "text", content: buffer.toString("utf8"), version: contentVersion(buffer) };
  }

  /**
   * A file's bytes, unchanged, for the image and PDF preview.
   *
   * Deliberately separate from `read`, which decides text-or-binary by
   * looking for a NUL byte and hands back a string. That decision is right
   * for an editor and wrong here: the whole point is to serve the bytes as
   * they are. Everything else is the same -- the path is resolved through
   * the workspace rules and a symlink out of the tree is refused -- so this
   * can reach no file the editor could not.
   */
  async readBytes(projectId: TreeTarget, path: string): Promise<RawReadResult> {
    const result = await this.readBytesRanged(projectId, path, undefined);
    // Without a Range header nothing is unsatisfiable.
    return result.kind === "unsatisfiable" ? { kind: "missing" } : result;
  }

  /**
   * `readBytes` for the request's `Range` header (plan10 F3). `maxBytes` is
   * for a caller that only streams, and so can take a file of any size.
   */
  async readBytesRanged(
    projectId: TreeTarget,
    path: string,
    rangeHeader: string | undefined,
    maxBytes: number = MAX_PREVIEW_BYTES,
  ): Promise<RawReadResult | { kind: "unsatisfiable"; size: number }> {
    const absolute = this.resolve(projectId, path);

    let info;
    try {
      info = await stat(absolute);
    } catch {
      return { kind: "missing" };
    }
    if (info.isDirectory()) return { kind: "directory" };
    if (info.size > maxBytes) return { kind: "too_large", size: info.size };
    await this.#refuseEscapingSymlink(projectId, absolute);

    const range = parseRange(rangeHeader, info.size);
    if (range === "unsatisfiable") return { kind: "unsatisfiable", size: info.size };
    const handle = await open(absolute, "r");
    return { kind: "file", stream: handle.createReadStream(streamRange(range)), size: info.size, range };
  }

  /** `read`, for someone a secret must not be shown to: one is `missing`. */
  async readPublic(projectId: TreeTarget, path: string): Promise<ReadResult> {
    return (await this.#isSecret(projectId, path)) ? { kind: "missing" } : this.read(projectId, path);
  }

  /** `readBytes`, likewise. */
  async readBytesPublic(
    projectId: TreeTarget,
    path: string,
    rangeHeader?: string,
    maxBytes?: number,
  ): Promise<RawReadResult | { kind: "unsatisfiable"; size: number }> {
    return (await this.#isSecret(projectId, path)) ? { kind: "missing" } : this.readBytesRanged(projectId, path, rangeHeader, maxBytes);
  }

  /**
   * The files inside a folder, as workspace paths, walked the way the tree
   * is: no `.git`, generated folders (`node_modules`) not entered, symlinks
   * listed but never followed. Null when the path is not a folder. With
   * `hideSecrets`, a secret is left out, for someone it must not be shown to.
   */
  async filesUnder(
    projectId: TreeTarget,
    folder: string,
    { hideSecrets = false }: { hideSecrets?: boolean } = {},
  ): Promise<{ folder: string; paths: string[]; truncated: boolean } | null> {
    const absolute = this.resolve(projectId, folder);
    const normalized = normalizeWorkspacePath(folder)!;
    let info;
    try {
      info = await stat(absolute);
    } catch {
      return null;
    }
    if (!info.isDirectory()) return null;
    await this.#refuseEscapingSymlink(projectId, absolute);

    const budget = { left: MAX_ENTRIES };
    const paths: string[] = [];
    const flatten = (nodes: readonly FileNode[], parent: string) => {
      for (const node of nodes) {
        const path = `${parent}/${node.name}`;
        if (node.children) flatten(node.children, path);
        else if (!hideSecrets || !isSecretPath(path)) paths.push(path);
      }
    };
    flatten(await walk(absolute, budget), normalized);
    if (hideSecrets) {
      // A link named innocently can still point at a secret.
      const checked = await Promise.all(
        paths.map(async (p) => ((await this.#isSecret(projectId, p).catch(() => true)) ? null : p)),
      );
      return { folder: normalized, paths: checked.filter((p): p is string => p !== null), truncated: budget.left <= 0 };
    }
    return { folder: normalized, paths, truncated: budget.left <= 0 };
  }

  /** Whether a path names a secret, by its own name or as a link to one. */
  async #isSecret(projectId: TreeTarget, path: string): Promise<boolean> {
    if (isSecretPath(path)) return true;
    const absolute = this.resolve(projectId, path);
    try {
      const [root, real] = await Promise.all([realpath(this.root(projectId)), realpath(absolute)]);
      return real !== root && isSecretPath(relative(root, real));
    } catch {
      // Not there: the read says so.
      return false;
    }
  }

  /**
   * Creates or overwrites a file. Returns what happened, for the event.
   *
   * With `ifVersion`, only over the exact bytes that version names: a file
   * saved, rewritten by the agent, or deleted since the editor opened it is
   * a `StaleWriteError` carrying what is there now, never a silent
   * overwrite. Writes to one path are taken one at a time so two saves
   * cannot both pass the check.
   */
  async write(
    projectId: TreeTarget,
    path: string,
    content: string,
    ifVersion?: string,
  ): Promise<"added" | "modified"> {
    if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
      throw new PathError("file is too large to save");
    }
    const absolute = this.resolve(projectId, path);
    return this.#serially(absolute, async () => {
      await this.#refuseEscapingSymlink(projectId, absolute);
      const existed = await exists(absolute);
      if (ifVersion !== undefined) {
        const current = existed ? await readFile(absolute) : null;
        if (!current || contentVersion(current) !== ifVersion) {
          throw new StaleWriteError(
            current ? current.toString("utf8") : null,
            current ? contentVersion(current) : null,
          );
        }
      }
      return this.#writeFile(absolute, existed, content);
    });
  }

  /**
   * Creates or overwrites a file with raw bytes: a Word or Excel document
   * saved from the editor, which is a zip and never text. Held to the same
   * rules as `write` -- the version check, one write per path at a time, no
   * symlink out of the tree -- and capped at what the editor could open.
   *
   * A stale version throws a `StaleWriteError` whose content is null when
   * the file is gone and empty otherwise: what is there now is binary, and
   * the caller rereads the bytes itself rather than taking them as text.
   */
  async writeBytes(
    projectId: TreeTarget,
    path: string,
    bytes: Buffer,
    ifVersion?: string,
  ): Promise<"added" | "modified"> {
    if (bytes.byteLength > MAX_PREVIEW_BYTES) throw new PathError("file is too large to save");
    const absolute = this.resolve(projectId, path);
    return this.#serially(absolute, async () => {
      await this.#refuseEscapingSymlink(projectId, absolute);
      const existed = await exists(absolute);
      if (ifVersion !== undefined) {
        const current = existed ? await readFile(absolute) : null;
        if (!current || contentVersion(current) !== ifVersion) {
          throw new StaleWriteError(current ? "" : null, current ? contentVersion(current) : null);
        }
      }
      return this.#writeFile(absolute, existed, bytes);
    });
  }

  #locks = new Map<string, Promise<unknown>>();

  async #serially<T>(key: string, run: () => Promise<T>): Promise<T> {
    const before = this.#locks.get(key) ?? Promise.resolve();
    const next = before.catch(() => {}).then(run);
    this.#locks.set(key, next);
    try {
      return await next;
    } finally {
      if (this.#locks.get(key) === next) this.#locks.delete(key);
    }
  }

  async #writeFile(absolute: string, existed: boolean, content: string | Buffer): Promise<"added" | "modified"> {
    // A file saved into a folder that is not there yet means to create it,
    // the same way the agent's `write_file` tool does.
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
    return existed ? "modified" : "added";
  }

  /** Creates an empty file or a directory. Refuses to clobber either. */
  async create(projectId: TreeTarget, path: string, kind: "file" | "directory"): Promise<void> {
    const absolute = this.resolve(projectId, path);
    await this.#refuseEscapingSymlink(projectId, absolute);
    if (await exists(absolute)) throw new ConflictError(`${path} already exists`);

    if (kind === "directory") {
      await mkdir(absolute, { recursive: true });
      return;
    }
    await mkdir(dirname(absolute), { recursive: true });
    // `wx` rather than a plain write: two tabs creating the same file at once
    // should produce one file and one error, not a silent overwrite.
    await writeFile(absolute, "", { encoding: "utf8", flag: "wx" });
  }

  /**
   * Writes bytes to a file that must not exist yet -- a copy brought in from
   * the workspace's Resources. Parents are created; a clash is a
   * `ConflictError`, so the caller can pick another name rather than
   * overwrite someone's file.
   */
  async createBytes(projectId: TreeTarget, path: string, bytes: Buffer): Promise<void> {
    const absolute = this.resolve(projectId, path);
    await this.#refuseEscapingSymlink(projectId, absolute);
    await mkdir(dirname(absolute), { recursive: true });
    // Checked again now the parents exist: one of them may have been a link.
    await this.#refuseEscapingSymlink(projectId, absolute);
    try {
      await writeFile(absolute, bytes, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ConflictError(`${path} already exists`);
      throw error;
    }
  }

  /** Whether anything is at a path, without following it anywhere. */
  async has(projectId: TreeTarget, path: string): Promise<boolean> {
    return exists(this.resolve(projectId, path));
  }

  /** Removes a file, or a directory and everything under it. */
  async remove(projectId: TreeTarget, path: string): Promise<boolean> {
    const absolute = this.resolve(projectId, path);
    // The project root itself is not a thing the file tree may delete: that
    // is what deleting the project is for.
    if (absolute === this.root(projectId)) throw new PathError("the project root cannot be deleted");
    if (!(await exists(absolute))) return false;

    await this.#refuseEscapingSymlink(projectId, absolute);
    await rm(absolute, { recursive: true, force: true });
    return true;
  }

  /**
   * Moves a file or directory, keeping its contents. Reports a source that
   * was not there, and refuses to clobber whatever is at the destination.
   */
  async move(projectId: TreeTarget, from: string, to: string): Promise<boolean> {
    const source = this.resolve(projectId, from);
    const destination = this.resolve(projectId, to);
    if (source === this.root(projectId)) throw new PathError("the project root cannot be moved");
    // A directory cannot end up inside itself: `rename` would refuse, but
    // with an error that says nothing about why.
    if (destination === source || destination.startsWith(source + sep)) {
      throw new PathError(`${from} cannot be moved into itself`);
    }
    if (!(await exists(source))) return false;

    await this.#refuseEscapingSymlink(projectId, source);
    await this.#refuseEscapingSymlink(projectId, destination);
    if (await exists(destination)) throw new ConflictError(`${to} already exists`);

    await mkdir(dirname(destination), { recursive: true });
    await rename(source, destination);
    return true;
  }

  /**
   * Refuses a path that only *lexically* sits inside the workspace.
   *
   * `resolve()` cannot see a symlink; this can. A path that does not exist
   * yet is judged by its deepest existing parent, which is where a write
   * would follow a link. A link planted by the agent -- or by a repository that was
   * cloned with one -- must not become a way to read or overwrite the host's
   * files through the editor.
   */
  async #refuseEscapingSymlink(projectId: TreeTarget, absolute: string): Promise<void> {
    await assertRealpathInside(this.root(projectId), absolute, () => new PathError("path escapes the workspace"), ROUTED_FS);
  }
}

/** A refused path. Reported as 400, never as a server error. */
export class PathError extends Error {}

/**
 * A file name that holds credentials rather than code.
 *
 * The owner's own editor shows these -- they are the project's, and the
 * server writes `.env` there itself -- but a public site must not: the slug
 * is the only grant, and a database password is not part of what was shared.
 * Matched on every segment, so it holds in any folder and under any spelling
 * of the path.
 */
const SECRET_FILE = /^(\.env(\..*)?|env\.val|\.npmrc|\.pypirc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx))$/i;

export function isSecretPath(path: string): boolean {
  // As the filesystem will read it: `.env/.` and `x/../.env` are `.env`. A
  // path that climbs out is refused elsewhere, and secret here.
  const normalized = normalizeWorkspacePath(path.replaceAll("\\", "/"));
  if (normalized === null) return !/^[./\\]*$/.test(path);
  const segments = normalized.split("/");
  if (segments.slice(0, -1).some((segment) => SECRET_DIRECTORY.test(segment) || isSecretName(segment))) return true;
  const name = segments.at(-1)!;
  return SECRET_DIRECTORY.test(name) || isSecretName(name);
}

/** Folders that hold credentials whatever the files in them are called. */
const SECRET_DIRECTORY = /^(\.ssh|\.aws|\.gnupg)$/i;

function isSecretName(name: string): boolean {
  // `.env.example` is meant to be read; it is the template, not the secret.
  if (/^\.env\.(example|sample|template)$/i.test(name)) return false;
  return SECRET_FILE.test(name);
}

/** The tree without any file `isSecretPath` refuses, for a public reader. */
export function withoutSecrets(nodes: FileNode[]): FileNode[] {
  return nodes
    .filter((node) => !isSecretPath(node.name))
    .map((node) => (node.children ? { ...node, children: withoutSecrets(node.children) } : node));
}

/** The target is already there. Reported as 409. */
export class ConflictError extends Error {}

/** A save made against a version of the file that is no longer there. */
export class StaleWriteError extends Error {
  constructor(
    /** The file as it is now, or null when it has been deleted. */
    readonly content: string | null,
    readonly version: string | null,
  ) {
    super("the file was changed elsewhere");
  }
}

/** Names a file's exact bytes. Not a security boundary: a cheap equality check. */
export function contentVersion(bytes: Buffer | string): string {
  return createHash("sha1").update(bytes).digest("hex").slice(0, 16);
}

/**
 * Folders listed at once. Enough to keep the disk (and an overlay or network
 * filesystem's round trips) busy without one big tree swamping libuv's pool.
 */
const WALK_CONCURRENCY = 32;

/**
 * The tree under `dir`, breadth first, with folders listed in parallel.
 *
 * Breadth first so that when the budget runs out it is the deepest entries
 * that go missing, not whole top-level folders: a depth-first walk spent all
 * of it in the first few folders and left the rest of the project off the
 * tree entirely. Each level is listed in parallel batches, then the budget is
 * handed out in tree order, so what is kept does not depend on which listing
 * came back first.
 */
async function walk(dir: string, budget: { left: number }): Promise<FileNode[]> {
  const top: FileNode[] = [];
  let level: { dir: string; into: FileNode[] }[] = [{ dir, into: top }];

  while (level.length > 0 && budget.left > 0) {
    const next: typeof level = [];
    for (let start = 0; start < level.length && budget.left > 0; start += WALK_CONCURRENCY) {
      const batch = level.slice(start, start + WALK_CONCURRENCY);
      const listed = await Promise.all(batch.map((folder) => listFolder(folder.dir)));
      batch.forEach((folder, i) => {
        for (const entry of listed[i]!) {
          if (budget.left <= 0) return;
          if (HIDDEN.has(entry.name) || (entry.name === "worktrees" && folder.dir === join(dir, ".ucch"))) continue;
          budget.left--;

          // A symlink is listed as a file whatever it points at, and never
          // walked: following one out of the tree is exactly what must not
          // happen, and a cycle inside it would not terminate.
          if (entry.isDirectory() && !entry.isSymbolicLink()) {
            const node: FileNode = { name: entry.name, children: [] };
            folder.into.push(node);
            if (!UNWALKED.has(entry.name)) next.push({ dir: join(folder.dir, entry.name), into: node.children! });
          } else {
            folder.into.push({ name: entry.name });
          }
        }
      });
    }
    level = next;
  }
  return top;
}

/** A folder's entries, folders first; none when it cannot be read. */
async function listFolder(dir: string) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort(byFolderThenName);
  } catch {
    return [];
  }
}

function byFolderThenName(a: { name: string; isDirectory(): boolean }, b: { name: string; isDirectory(): boolean }): number {
  if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
  return a.name.localeCompare(b.name);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
