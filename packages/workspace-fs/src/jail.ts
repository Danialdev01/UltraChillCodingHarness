import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { NodeCallError } from "@ucch/node-link";

/**
 * The node's path jail (plan10 B3): every path a node is asked to touch is
 * relative to its workspace root, and must stay inside it both lexically and
 * after following symlinks. Main is trusted, but a cloned repository is not:
 * `dir -> /etc` is a valid file in a git tree, and writing `dir/x` through it
 * would land outside.
 */

function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** The absolute path a relative one names, refused when it leaves `root` lexically. */
export function lexicalJail(root: string, rel: string): string {
  if (isAbsolute(rel) || rel.includes("\0")) throw new NodeCallError("EJAIL", `not a relative path: ${rel}`);
  const absolute = resolve(root, rel);
  if (!inside(root, absolute)) throw new NodeCallError("EJAIL", `outside the workspace root: ${rel}`);
  return absolute;
}

/**
 * The absolute path for `rel`, refused when it or the deepest existing
 * ancestor really lives outside `root`.
 *
 * `follow: false` is for operations on a link itself (lstat, rm, rename):
 * only the parent directory has to be real and inside, so a link to `/etc`
 * can be deleted but not read through.
 */
export async function jail(root: string, rel: string, options: { follow?: boolean } = {}): Promise<string> {
  const absolute = lexicalJail(root, rel);
  const realRoot = await realpath(root).catch(() => root);
  let probe = options.follow === false ? dirname(absolute) : absolute;
  for (;;) {
    const real = await realpath(probe).catch(() => null);
    if (real !== null) {
      if (!inside(realRoot, real)) throw new NodeCallError("EJAIL", `resolves outside the workspace root: ${rel}`);
      return absolute;
    }
    // A dangling link: writing through it would create its target, wherever that is.
    if (await lstat(probe).then(() => true, () => false)) throw new NodeCallError("EJAIL", `dangling link: ${rel}`);
    const parent = dirname(probe);
    if (parent === probe || !inside(root, parent)) return absolute;
    probe = parent;
  }
}
