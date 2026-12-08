import { join, sep } from "node:path";
import { lstat, readdir, realpath, rm, rmdir } from "@ucch/workspace-fs/fs";

/**
 * What a session left in the tree it worked in, for when it is deleted: the
 * browser screenshots it took (`.agent/browser/shots/*.png`) and the folders
 * its attachments were copied into (`.agent/attachments/<id8>/`, or the old
 * top-level `.attachments/<id8>/`). Found in its own events -- the tool
 * results that name a shot, the messages that name an attachment or its
 * upload id -- so another session's files in the same tree are never touched.
 */

const SHOT = /\.agent\/browser\/shots\/([A-Za-z0-9_.-]+\.png)/g;
const ATTACHMENT = /(\.agent\/attachments|(?<![\w/])\.attachments)\/([0-9a-f]{8})\//g;
// Quotes escaped once more when the manifest sits inside a message's text.
const UPLOAD_ID = /\\?"uploadId\\?"\s*:\s*\\?"([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** The workspace-relative paths the texts (event payloads, as JSON) name. */
export function sessionArtifactPaths(texts: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const raw of texts) {
    // Escaped slashes, as JSON may write them.
    const text = raw.replace(/\\\//g, "/");
    for (const match of text.matchAll(SHOT)) {
      if (!match[1]!.startsWith(".")) found.add(`.agent/browser/shots/${match[1]}`);
    }
    for (const match of text.matchAll(ATTACHMENT)) found.add(`${match[1]}/${match[2]}`);
    for (const match of text.matchAll(UPLOAD_ID)) {
      found.add(`.agent/attachments/${match[1]}`);
      found.add(`.attachments/${match[1]}`);
    }
  }
  return [...found].sort();
}

/**
 * Removes those paths from `tree`, never through a link that leads out of
 * it, then the shots and attachments folders if that left them empty.
 * Errors are the caller's to log; a missing path is not one.
 */
export async function removeSessionArtifacts(tree: string, paths: readonly string[]): Promise<number> {
  if (paths.length === 0) return 0;
  const root = await realpath(tree).catch(() => null);
  if (!root) return 0;
  let removed = 0;
  const parents = new Set<string>();
  for (const rel of paths) {
    const full = join(tree, rel);
    const parent = join(full, "..");
    const real = await realpath(parent).catch(() => null);
    // The folder must really be inside the tree: `.agent` could be a link.
    if (!real || (real !== root && !real.startsWith(root + sep))) continue;
    if (!(await lstat(full).catch(() => null))) continue;
    await rm(full, { recursive: true, force: true });
    parents.add(parent);
    removed++;
  }
  for (const parent of parents) {
    const left = await readdir(parent).catch(() => null);
    // `.gitignore` alone is the harness's own marker: the folder is empty.
    if (left && left.every((name) => name === ".gitignore")) {
      await rm(parent, { recursive: true, force: true }).catch(() => {});
    } else if (left?.length === 0) {
      await rmdir(parent).catch(() => {});
    }
  }
  return removed;
}
