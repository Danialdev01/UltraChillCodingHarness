import { lstat, realpath } from "node:fs/promises";
import { NodeCallError } from "@ucch/node-link";
import { isInside, pathApi, windowsPathProblem, type PathPlatform } from "./winpath.js";

/**
 * The node's path jail (plan10 B3): every path a node is asked to touch is
 * relative to its workspace root, and must stay inside it both lexically and
 * after following symlinks. Main is trusted, but a cloned repository is not:
 * `dir -> /etc` is a valid file in a git tree, and writing `dir/x` through it
 * would land outside.
 *
 * On Windows (a native node, plan14 §5) paths are read with `path.win32`,
 * the root is compared case-insensitively, and drive letters, UNC and
 * device paths, streams and device names are refused (`winpath.ts`).
 * Elsewhere it is POSIX, exactly as before.
 */

/** The absolute path a relative one names, refused when it leaves `root` lexically. */
export function lexicalJail(root: string, rel: string, platform: PathPlatform = process.platform): string {
  const api = pathApi(platform);
  if (api.isAbsolute(rel) || rel.includes("\0")) throw new NodeCallError("EJAIL", `not a relative path: ${rel}`);
  if (platform === "win32") {
    const problem = windowsPathProblem(rel);
    if (problem) throw new NodeCallError("EJAIL", `not a plain relative path (${problem}): ${rel}`);
  }
  const absolute = api.resolve(root, rel);
  // Windows: `C:/x` and `c:\x\` name one folder. POSIX compares the root as given, as it always has.
  const base = platform === "win32" ? api.resolve(root) : root;
  if (!isInside(base, absolute, platform)) throw new NodeCallError("EJAIL", `outside the workspace root: ${rel}`);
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
  const platform = process.platform;
  const { dirname, resolve } = pathApi(platform);
  const inside = (r: string, p: string) => isInside(r, p, platform);
  const absolute = lexicalJail(root, rel, platform);
  const base = platform === "win32" ? resolve(root) : root;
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
    if (parent === probe || !inside(base, parent)) return absolute;
    probe = parent;
  }
}
