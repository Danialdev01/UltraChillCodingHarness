import { join, sep } from "node:path";
import { lstat, readdir, realpath, rm, rmdir } from "@ucch/workspace-fs/fs";

/**
 * What a session left in the tree it worked in, for when it is deleted:
 * what the browser tools saved (`.agent/session/{shots,videos,designs}/…`,
 * a `motion/<capture>/` folder) and the folders its attachments were copied
 * into (`.agent/session/attachments/<id8>/`). The older homes of both --
 * `.agent/browser/`, `.agent/attachments/`, the top-level `.attachments/` --
 * are matched too, for sessions from before the move. Found in the session's
 * own events -- the tool results that name a file, the messages that name an
 * attachment or its upload id -- so another session's files in the same tree
 * are never touched.
 */

const MEDIA =
  /\.agent\/(session|browser)\/((?:shots|videos|designs)\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:png|jpe?g|webp|webm|json|html)|motion\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)/g;
const ATTACHMENT = /(\.agent\/session\/attachments|\.agent\/attachments|(?<![\w/])\.attachments)\/([0-9a-f]{8})\//g;
// Quotes escaped once more when the manifest sits inside a message's text.
const UPLOAD_ID = /\\?"uploadId\\?"\s*:\s*\\?"([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Where an upload's copy may be, by the first eight characters of its id: now, and before. */
const ATTACHMENT_HOMES = [".agent/session/attachments", ".agent/attachments", ".attachments"];

/** The workspace-relative paths the texts (event payloads, as JSON) name. */
export function sessionArtifactPaths(texts: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const raw of texts) {
    // Escaped slashes, as JSON may write them.
    const text = raw.replace(/\\\//g, "/");
    for (const match of text.matchAll(MEDIA)) {
      // A motion capture is a folder of frames; the path names one of them.
      const rel = match[2]!.startsWith("motion/") ? match[2]!.split("/").slice(0, 2).join("/") : match[2]!;
      found.add(`.agent/${match[1]}/${rel}`);
    }
    for (const match of text.matchAll(ATTACHMENT)) found.add(`${match[1]}/${match[2]}`);
    for (const match of text.matchAll(UPLOAD_ID)) {
      for (const home of ATTACHMENT_HOMES) found.add(`${home}/${match[1]}`);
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
