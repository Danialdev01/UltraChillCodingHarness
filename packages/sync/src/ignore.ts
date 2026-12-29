/**
 * What two-way sync leaves out (plan14 Spec §3).
 *
 * The same rules as main's change journal (`@ucch/workspace-fs` `Journal`,
 * `DEFAULT_IGNORES`): a name is ignored at any depth when it is a default,
 * and a directory's `.ucchignore` names more of that directory's entries
 * (one per line, blank lines and `#` comments skipped, a trailing `/`
 * dropped). Sync adds the build outputs (`dist`, `target`, `build`).
 *
 * Two additions the journal does not have: a `.ucchignore` line with a `/`
 * inside is a path relative to that directory, and inside `.git` the index
 * and git's lock files are left out (each side refreshes its own index after
 * a pull), while the rest of `.git` -- objects, refs, config -- is synced.
 */

/** The journal's own defaults, kept equal to `DEFAULT_IGNORES` in `@ucch/workspace-fs`. */
export const JOURNAL_IGNORES = ["node_modules", ".next", ".turbo", ".cache", "__pycache__", ".venv", ".ucch-staging", ".DS_Store"] as const;

/** Never synced, at any depth: rebuildable, or ours. */
export const DEFAULT_SYNC_IGNORES: readonly string[] = [...JOURNAL_IGNORES, "dist", "target", "build"];

/** Per-device folders under a project root (session worktrees, plan14 §2): never synced. */
export const DEVICE_ONLY_PATHS: readonly string[] = [".ucch/worktrees"];

export const IGNORE_FILE = ".ucchignore";

/** A `.ucchignore` file's entries, as the journal reads them. */
export function parseUcchignore(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const entry = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * `.git/index`, and any `*.lock` file under a `.git` folder (`index.lock`,
 * `HEAD.lock`, `refs/heads/main.lock`, ...). Git refuses ref names ending in
 * `.lock`, so no real ref is caught; `Cargo.lock` and the like outside `.git`
 * are synced.
 */
export function isGitLocalFile(path: string): boolean {
  const parts = path.split("/");
  const git = parts.lastIndexOf(".git");
  if (git < 0 || git === parts.length - 1) return false;
  const inside = parts.slice(git + 1);
  const name = inside[inside.length - 1]!;
  if (name.endsWith(".lock")) return true;
  if (inside.length === 1) return name === "index";
  // A submodule's git dir: `.git/modules/<name...>/index`, not a ref or log called "index".
  return inside[0] === "modules" && name === "index" && !inside.includes("refs") && !inside.includes("logs");
}

/** A name as the least strict file system would match it: any case, trailing dots and spaces dropped, NTFS's short `.git`. */
function loose(name: string): string {
  const n = name.toLowerCase().replace(/[. ]+$/, "");
  return n === "git~1" ? ".git" : n;
}

/**
 * What a person's own computer never takes from main (plan17 Phase 1),
 * whatever main sends: a path that leaves the project, and the files inside
 * `.git` that make git run commands -- its config and hooks, and the pointers
 * (`commondir`, a `.git` *file*) that would lead git to another folder's.
 */
export function isUnsafeForDevice(path: string): boolean {
  if (!path || /\0/.test(path) || /^([\\/]|[A-Za-z]:)/.test(path)) return true;
  const parts = path.split(/[\\/]/);
  if (parts.some((p) => p === "" || p === "." || p === ".." || /^\.\.?[. ]*$/.test(p))) return true;
  const names = parts.map((p) => loose(p.split(":")[0]!));
  const git = names.indexOf(".git");
  if (git < 0) return false;
  const inside = names.slice(git + 1);
  if (inside.length === 0) return true;
  // Branches and logs may carry any name, `config` included.
  if (["refs", "logs", "objects"].includes(inside[0]!)) return false;
  return inside.includes("hooks") || ["config", "config.worktree", "commondir"].includes(inside.at(-1)!);
}

export interface IgnoreOptions {
  /** Defaults to `DEFAULT_SYNC_IGNORES`. */
  defaults?: readonly string[];
  /**
   * The `.ucchignore` files' text by the directory holding them, relative to
   * the project root (`""` for the root itself).
   */
  ignoreFiles?: Readonly<Record<string, string>>;
}

/**
 * A predicate over project-relative, `/`-separated paths: true when the
 * path, or a directory above it, is ignored.
 */
export function createIgnore(options: IgnoreOptions = {}): (path: string) => boolean {
  const defaults = new Set(options.defaults ?? DEFAULT_SYNC_IGNORES);
  const names = new Map<string, Set<string>>();
  const paths = new Set<string>(DEVICE_ONLY_PATHS);
  for (const [dir, text] of Object.entries(options.ignoreFiles ?? {})) {
    const base = dir.replace(/^\/+|\/+$/g, "");
    for (const entry of parseUcchignore(text)) {
      if (entry.includes("/")) paths.add(base ? `${base}/${entry}` : entry);
      else {
        let set = names.get(base);
        if (!set) names.set(base, (set = new Set()));
        set.add(entry);
      }
    }
  }
  return (path: string) => {
    const parts = path.replace(/^\/+|\/+$/g, "").split("/");
    let dir = "";
    for (const name of parts) {
      const here = dir ? `${dir}/${name}` : name;
      if (defaults.has(name) || names.get(dir)?.has(name) || paths.has(here)) return true;
      dir = here;
    }
    return isGitLocalFile(parts.join("/"));
  };
}
