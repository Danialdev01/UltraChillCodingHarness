/**
 * Version vectors for two-way file sync (plan14 D7, Spec §3).
 *
 * Every file carries a vector `{nodeId: counter}`: a place that changes the
 * file bumps its own counter. Two vectors are `equal`, one is `before` or
 * `after` the other, or they are `concurrent` (each saw a change the other
 * did not). A deletion is a tombstone: a version with no content hash, so a
 * delete travels and wins like any other change.
 *
 * Concurrent changes with different content are a conflict: the main side
 * wins in place and the other copy is saved under
 * `.ucch-conflicts/<time>/<path>`, named as main's replication already names
 * its conflict copies (`placement-control.ts`).
 */

/** Counter per node. A missing node reads as 0; counters are never negative. */
export type VersionVector = Readonly<Record<string, number>>;

/** How vector `a` stands to vector `b`. */
export type VectorOrder = "equal" | "before" | "after" | "concurrent";

/** Main's node id, as replication names main's own disk. */
export const MAIN_NODE_ID = "local";

/** The folder conflict copies go to, at the project's root. */
export const CONFLICTS_DIR = ".ucch-conflicts";

function counter(v: VersionVector, node: string): number {
  const n = v[node];
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** The vector without zero or invalid counters, keys sorted: equal vectors are equal objects. */
export function normalizeVector(v: VersionVector): VersionVector {
  const out: Record<string, number> = {};
  for (const node of Object.keys(v).sort()) {
    const n = counter(v, node);
    if (n > 0) out[node] = n;
  }
  return out;
}

/** How `a` stands to `b`: `before` means every change `a` has, `b` has too, and more. */
export function compareVectors(a: VersionVector, b: VersionVector): VectorOrder {
  let less = false;
  let more = false;
  for (const node of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = counter(a, node);
    const y = counter(b, node);
    if (x < y) less = true;
    else if (x > y) more = true;
    if (less && more) return "concurrent";
  }
  if (less) return "before";
  if (more) return "after";
  return "equal";
}

/** Pointwise max: a vector that has seen everything either has. Commutative, associative, idempotent. */
export function mergeVectors(a: VersionVector, b: VersionVector): VersionVector {
  const out: Record<string, number> = {};
  for (const node of new Set([...Object.keys(a), ...Object.keys(b)])) out[node] = Math.max(counter(a, node), counter(b, node));
  return normalizeVector(out);
}

/** The vector after `nodeId` makes one more change. */
export function bumpVector(v: VersionVector, nodeId: string): VersionVector {
  if (!nodeId) throw new Error("bumpVector needs a node id");
  return normalizeVector({ ...v, [nodeId]: counter(v, nodeId) + 1 });
}

/** One file's version on one side. `sha256: null` is a tombstone: the file was deleted. */
export interface FileVersion {
  vector: VersionVector;
  sha256: string | null;
  size?: number;
  mtime?: number;
}

/** A side's files by project-relative, `/`-separated path. */
export type FileIndex = Readonly<Record<string, FileVersion>>;

/** Which side is main: it wins a true conflict in place. */
export type Side = "local" | "remote";

/**
 * The version after a place changed (or, with `sha256: null`, deleted) a
 * file: its own counter bumped. Rewriting the same bytes is not a change.
 */
export function recordChange(prev: FileVersion | undefined, nodeId: string, sha256: string | null, meta: { size?: number; mtime?: number } = {}): FileVersion {
  if (prev && prev.sha256 === sha256) return { ...prev, ...meta };
  if (!prev && sha256 === null) throw new Error("cannot delete a file that has no version");
  return { vector: bumpVector(prev?.vector ?? {}, nodeId), sha256, ...meta };
}

export type SyncDecision =
  /** Nothing to copy. `vector` is what both sides should now record (merged when they had concurrent vectors and the same content). */
  | { action: "keep"; reason: "same" | "absent" | "same-content" | "deleted-both"; vector: VersionVector }
  /** Copy the remote version here (a tombstone: delete here). */
  | { action: "pull"; reason: "remote-newer" | "remote-only" | "concurrent-delete"; vector: VersionVector }
  /** Copy the local version there (a tombstone: delete there). */
  | { action: "push"; reason: "local-newer" | "local-only" | "concurrent-delete"; vector: VersionVector }
  /**
   * Both changed it. `winner` (the main side) is applied on both sides with
   * the merged vector; the loser's content is kept as a conflict copy.
   */
  | { action: "conflict"; reason: "concurrent"; winner: Side; loser: Side; vector: VersionVector };

/**
 * What to do with one path, given its version here and there (`undefined`:
 * that side never had it). `mainSide` names the side that wins a conflict;
 * a device syncing with main passes `"remote"`, the default.
 */
export function decideFileSync(local: FileVersion | undefined, remote: FileVersion | undefined, mainSide: Side = "remote"): SyncDecision {
  if (!local && !remote) return { action: "keep", reason: "absent", vector: {} };
  if (!remote) {
    const l = local!;
    return l.sha256 === null ? { action: "keep", reason: "absent", vector: normalizeVector(l.vector) } : { action: "push", reason: "local-only", vector: normalizeVector(l.vector) };
  }
  if (!local) {
    return remote.sha256 === null ? { action: "keep", reason: "absent", vector: normalizeVector(remote.vector) } : { action: "pull", reason: "remote-only", vector: normalizeVector(remote.vector) };
  }
  const order = compareVectors(local.vector, remote.vector);
  const merged = mergeVectors(local.vector, remote.vector);
  // The same bytes (or both deleted) never move, whatever the vectors say: only the vectors merge.
  if (local.sha256 === remote.sha256) {
    return { action: "keep", reason: local.sha256 === null ? "deleted-both" : order === "equal" ? "same" : "same-content", vector: merged };
  }
  if (order === "after") return { action: "push", reason: "local-newer", vector: merged };
  if (order === "before") return { action: "pull", reason: "remote-newer", vector: merged };
  // Equal vectors with different bytes should not happen (a counter reused
  // after a lost database): treated as concurrent, so nothing is lost.
  const winner = mainSide;
  const loser: Side = winner === "local" ? "remote" : "local";
  const loserVersion = loser === "local" ? local : remote;
  // A deletion that loses keeps nothing to save: the winner's content stays.
  if (loserVersion.sha256 === null) return winner === "local" ? { action: "push", reason: "concurrent-delete", vector: merged } : { action: "pull", reason: "concurrent-delete", vector: merged };
  return { action: "conflict", reason: "concurrent", winner, loser, vector: merged };
}

/** The `<time>` folder name: an ISO instant with `:` and `.` made `-`, as replication writes it. */
export function conflictStamp(time: number | Date): string {
  return new Date(time).toISOString().replace(/[:.]/g, "-");
}

/** Where a conflict copy of `path` goes: `.ucch-conflicts/<time>/<path>`, relative to the project root. */
export function conflictPath(time: number | Date, path: string): string {
  return `${CONFLICTS_DIR}/${conflictStamp(time)}/${path.replace(/^\/+/, "")}`;
}

/** True for paths inside the conflict folder. */
export function isConflictCopy(path: string): boolean {
  return path === CONFLICTS_DIR || path.startsWith(`${CONFLICTS_DIR}/`);
}

export type SyncAction =
  | { action: "pull" | "push"; path: string; reason: string; vector: VersionVector; sha256: string | null }
  /** Both sides record `vector`; no bytes move. */
  | { action: "record"; path: string; reason: string; vector: VersionVector }
  | {
      action: "conflict";
      path: string;
      winner: Side;
      vector: VersionVector;
      /** The winner's content, applied on both sides. */
      sha256: string | null;
      /** The loser's content, saved as a new file at `copyPath` on the loser's side (then synced as usual). */
      copy: { from: Side; path: string; sha256: string };
    };

export interface SyncPlan {
  actions: SyncAction[];
  pulls: number;
  pushes: number;
  conflicts: number;
}

export interface PlanOptions {
  mainSide?: Side;
  /** The time conflict copies are filed under. */
  now?: number | Date;
  /** Paths to leave out, as `createIgnore` builds. */
  ignore?: (path: string) => boolean;
}

/**
 * Every action that brings two indexes together, in path order. Paths with
 * nothing to do are left out; paths whose vectors only need merging are
 * `record` actions.
 */
export function planSync(localIndex: FileIndex, remoteIndex: FileIndex, options: PlanOptions = {}): SyncPlan {
  const mainSide = options.mainSide ?? "remote";
  const now = options.now ?? Date.now();
  const actions: SyncAction[] = [];
  let pulls = 0;
  let pushes = 0;
  let conflicts = 0;
  const paths = [...new Set([...Object.keys(localIndex), ...Object.keys(remoteIndex)])].sort();
  for (const path of paths) {
    if (options.ignore?.(path)) continue;
    const local = localIndex[path];
    const remote = remoteIndex[path];
    const d = decideFileSync(local, remote, mainSide);
    if (d.action === "keep") {
      const same = (v: FileVersion | undefined) => !v || compareVectors(v.vector, d.vector) === "equal";
      if (!same(local) || !same(remote)) actions.push({ action: "record", path, reason: d.reason, vector: d.vector });
      continue;
    }
    if (d.action === "conflict") {
      const win = d.winner === "local" ? local! : remote!;
      const lose = d.loser === "local" ? local! : remote!;
      conflicts++;
      actions.push({ action: "conflict", path, winner: d.winner, vector: d.vector, sha256: win.sha256, copy: { from: d.loser, path: conflictPath(now, path), sha256: lose.sha256! } });
      continue;
    }
    const source = d.action === "pull" ? remote! : local!;
    if (d.action === "pull") pulls++;
    else pushes++;
    actions.push({ action: d.action, path, reason: d.reason, vector: d.vector, sha256: source.sha256 });
  }
  return { actions, pulls, pushes, conflicts };
}
