import { isAbsolute, join, relative, sep } from "node:path";

/**
 * Where a project's files are on disk.
 *
 * The project's own checkout is `WORKSPACE_ROOT/{projectId}`. A project
 * session -- a thread created with a base branch -- works in a git worktree
 * of it at `WORKSPACE_ROOT/.worktrees/{projectId}/{threadHash}`: beside the
 * project rather than inside it, so it never shows in the project's own
 * `git status`, the way `.uploads` stays out of every tree.
 *
 * A Native project instead uses the selected directory and keeps its
 * worktrees inside .ucch/worktrees. Its mapping is restored from PGlite.
 *
 * Every id here is a uuid or a hash from the database, never caller text, so
 * none of these can climb out of the root.
 */
type NativeFolder = { path: string; distro: string | null };
const folders = new Map<string, Map<string, NativeFolder>>();

export function setNativeFolder(root: string, id: string, folder: NativeFolder | null): void {
  if (!folder) {
    folders.get(root)?.delete(id);
    return;
  }
  if (!isAbsolute(folder.path)) throw new Error("Expected an absolute native folder");
  if (!folders.has(root)) folders.set(root, new Map());
  folders.get(root)!.set(id, folder);
}

export function nativeFolder(root: string, id: string) {
  return folders.get(root)?.get(id);
}

/**
 * Sessions of a Native project that work for another machine (plan17 D5):
 * their folders are kept in UCCH's own data folder, never in the owner's.
 */
const apart = new Map<string, Set<string>>();

export function setSessionApart(root: string, hash: string, on: boolean): void {
  if (!on) {
    apart.get(root)?.delete(hash);
    return;
  }
  if (!apart.has(root)) apart.set(root, new Set());
  apart.get(root)!.add(hash);
}

function nativeOwner(root: string, path: string) {
  let match: string | undefined;
  let length = -1;
  for (const [id, folder] of folders.get(root) ?? []) {
    const rel = relative(folder.path, path);
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || folder.path.length <= length) continue;
    match = id;
    length = folder.path.length;
  }
  return match;
}

export function projectRoot(workspaceRoot: string, projectId: string): string {
  return nativeFolder(workspaceRoot, projectId)?.path ?? join(workspaceRoot, projectId);
}

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The project a folder belongs to: its checkout, a session worktree of it,
 * or anywhere inside either. Null for anything else -- the root itself, a
 * path outside it, a folder that is not named by a project id.
 */
export function projectIdOfPath(workspaceRoot: string, path: string): string | null {
  const idNative = nativeOwner(workspaceRoot, path);
  if (idNative) return idNative;
  const rel = relative(workspaceRoot, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  const id = parts[0] === ".worktrees" ? parts[1] : parts[0];
  return id && PROJECT_ID.test(id) ? id : null;
}

/** Every session worktree a project has, removed with the project. */
export function sessionTreesOf(workspaceRoot: string, projectId: string): string {
  const folder = nativeFolder(workspaceRoot, projectId);
  if (folder) return join(folder.path, ".ucch", "worktrees");
  return join(workspaceRoot, ".worktrees", projectId);
}

export function sessionTree(workspaceRoot: string, projectId: string, threadHash: string): string {
  if (apart.get(workspaceRoot)?.has(threadHash)) return join(workspaceRoot, ".worktrees", projectId, threadHash);
  return join(sessionTreesOf(workspaceRoot, projectId), threadHash);
}

/**
 * What the file and git services work on: a project's checkout by its id, or
 * a session's worktree already resolved through `treeFor`.
 */
export type TreeTarget = string | { projectId: string; tree: string };

/** The project a target belongs to, for the events and checks keyed by it. */
export function projectOf(target: TreeTarget): string {
  return typeof target === "string" ? target : target.projectId;
}

/**
 * The session whose worktree a target is, by its hash, for `file.changed`'s
 * `worktreeId`; undefined for the project's checkout -- which a session
 * whose worktree is not ready yet also works in.
 */
export function worktreeIdOf(workspaceRoot: string, target: TreeTarget): string | undefined {
  if (typeof target === "string") return undefined;
  const own = relative(join(workspaceRoot, ".worktrees", target.projectId), target.tree);
  if (apart.get(workspaceRoot)?.has(own)) return own;
  const hash = relative(sessionTreesOf(workspaceRoot, target.projectId), target.tree);
  return hash && !hash.startsWith("..") && !hash.includes(sep) ? hash : undefined;
}

/** The parts of a thread row that decide which folder it works in. */
export interface TreeThread {
  projectId: string;
  hash: string;
  worktreeState: string | null;
  /** Set when it works in another thread's worktree: that one's hash. */
  treeHash?: string | null;
}

/**
 * The hash naming a thread's worktree folder: its own, or the one it was
 * handed off into (`threads.tree_hash`). Also the `worktreeId` its file
 * changes are told under, so every thread in one folder hears them.
 */
export function treeHashOf(thread: Pick<TreeThread, "hash" | "treeHash">): string {
  return thread.treeHash ?? thread.hash;
}

/**
 * The folder a thread works in: its worktree once that exists, the
 * project's checkout for every thread without one.
 */
export function treeFor(workspaceRoot: string, projectId: string, thread?: TreeThread | null): string {
  if (thread && thread.projectId === projectId && thread.worktreeState === "ready") {
    return sessionTree(workspaceRoot, projectId, treeHashOf(thread));
  }
  return projectRoot(workspaceRoot, projectId);
}

/**
 * What a path under the workspace root belongs to, for routing it to the node
 * that holds it (plan10 C6):
 *
 * - `project`: a checkout `{id}/…`, a session worktree `.worktrees/{id}/…`,
 *   an upload `.uploads/{id}/…`, or its turn snapshots `.snapshots/{id}/…`;
 * - `workspace`: a built-in resource store `.resources/{workspaceId}/…`;
 * - `kbase`: a knowledge base's originals and text `.knowledge/{baseId}/…`.
 *
 * Null for everything that stays on main: the root itself, the knowledge
 * upload staging area, the resource index cache, the trash and anything
 * outside the root.
 */
export type PathOwner = {
  kind: "project" | "workspace" | "kbase";
  id: string;
  /**
   * In a session's worktree or its turn snapshots: the hash naming the
   * folder. A session may be on another server than its project.
   */
  session?: string;
};

/** How `generateHash` names a session: what tells its folders from anything else beside them. */
const SESSION_HASH = /^[a-z0-9]{12}$/;

export function ownerOfPath(workspaceRoot: string, path: string): PathOwner | null {
  const idNative = nativeOwner(workspaceRoot, path);
  if (idNative) return { kind: "project", id: idNative };
  const rel = relative(workspaceRoot, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  const [first, second] = parts;
  if (first && PROJECT_ID.test(first)) return { kind: "project", id: first };
  if ((first === ".worktrees" || first === ".uploads" || first === ".snapshots") && second && PROJECT_ID.test(second)) {
    const hash = parts[2];
    return { kind: "project", id: second, ...(first !== ".uploads" && hash && SESSION_HASH.test(hash) ? { session: hash } : {}) };
  }
  if (first === ".resources" && second && PROJECT_ID.test(second)) return { kind: "workspace", id: second };
  if (first === ".knowledge" && second && PROJECT_ID.test(second)) return { kind: "kbase", id: second };
  return null;
}

/** The path relative to the root, with `/` separators: how a path travels to a node. */
export function relativeToRoot(workspaceRoot: string, path: string): string | null {
  const rel = relative(workspaceRoot, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}
