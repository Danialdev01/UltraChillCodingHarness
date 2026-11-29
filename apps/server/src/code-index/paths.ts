import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Keeps every path in an answer inside one project's checkout (plan7 §5.5):
 * a path CBM gives -- repository-relative, or absolute from a snippet -- is
 * resolved against the project's root, symlinks included, and dropped when
 * it lands anywhere else. What is kept is repository-relative, which is
 * also the path in the session's own worktree.
 */
export class PathGuard {
  readonly root: string;
  readonly #realRoot: string;

  constructor(root: string) {
    this.root = resolve(root);
    this.#realRoot = safeRealpath(this.root) ?? this.root;
  }

  /** The repository-relative path, or null when it is empty or leaves the root. */
  relative(path: string | null | undefined): string | null {
    if (!path || typeof path !== "string" || path.includes("\u0000")) return null;
    const roots = [this.root, this.#realRoot];
    const absolute = resolve(isAbsolute(path) ? path : join(this.root, path));
    const base = roots.find((root) => absolute === root || absolute.startsWith(root + sep));
    if (!base) return null;
    // A symlink inside the checkout that points out of it is outside too.
    const real = realOfNearest(absolute);
    if (real !== this.#realRoot && !real.startsWith(this.#realRoot + sep)) return null;
    const rel = relative(base, absolute);
    return rel === "" ? "." : rel.split(sep).join("/");
  }

  /** A path an agent gave (repository-relative), checked the same way. */
  input(path: string): string | null {
    if (isAbsolute(path)) return this.relative(path);
    const cleaned = path.replace(/^\.\/+/, "").replace(/\/+$/, "");
    return this.relative(cleaned || ".");
  }
}

/**
 * The real path of `path`, or of its nearest existing ancestor with the
 * rest appended: a file that does not exist (deleted since it was indexed)
 * under a symlinked folder still resolves through the link.
 */
function realOfNearest(path: string): string {
  let current = path;
  const rest: string[] = [];
  for (;;) {
    const real = safeRealpath(current);
    if (real) return rest.length ? join(real, ...rest.reverse()) : real;
    const parent = dirname(current);
    if (parent === current) return path;
    rest.push(basename(current));
    current = parent;
  }
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
