import { readdir, lstat } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import type { GitService } from "./git.js";
import { projectRoot, sessionTreesOf } from "./trees.js";

export interface DeletionTree {
  session: string | null;
  changes: number;
  canCommit: boolean;
  /** Its server is offline, so what it holds is not known: deleted only when that is accepted. */
  offline?: true;
}

/** Include orphaned worktrees too: deleting a thread must not hide its files. */
export async function projectDeletionCheck(root: string, projectId: string, git: GitService, elsewhere: readonly string[] = []): Promise<{ trees: DeletionTree[] }> {
  const dirs: { session: string | null; tree: string }[] = [{ session: null, tree: projectRoot(root, projectId) }];
  const entries = await readdir(sessionTreesOf(root, projectId), { withFileTypes: true }).catch((error) => {
    // Offline: the checkout below says so for all of them.
    if (error.code === "ENOENT" || isOffline(error)) return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isDirectory()) dirs.push({ session: entry.name, tree: join(sessionTreesOf(root, projectId), entry.name) });
  }
  // Sessions on other servers are not in that listing.
  for (const session of elsewhere) {
    if (!dirs.some((d) => d.session === session)) dirs.push({ session, tree: join(sessionTreesOf(root, projectId), session) });
  }
  const trees: DeletionTree[] = [];
  for (const dir of dirs) {
    try {
      await inspect(dir);
    } catch (error) {
      if (!isOffline(error)) throw error;
      trees.push({ session: dir.session, changes: 1, canCommit: false, offline: true });
    }
  }
  return { trees };

  async function inspect(dir: { session: string | null; tree: string }): Promise<void> {
    const info = await lstat(dir.tree).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error("Cannot inspect a linked project directory");
    const target = { projectId, tree: dir.tree };
    const canCommit = await git.isRepo(target);
    const changes = canCommit
      ? (await git.status(target)).files.length
      : (await readdir(dir.tree)).length;
    if (changes) trees.push({ session: dir.session, changes, canCommit });
  }
}

function isOffline(error: unknown): boolean {
  const { code, nodeCode } = error as { code?: string; nodeCode?: string };
  return code === "ENODE_DOWN" || nodeCode === "ENODE_DOWN";
}
