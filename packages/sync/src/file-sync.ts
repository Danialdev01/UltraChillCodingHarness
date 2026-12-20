import { assemble, chunkBytes, type ChunkStore, missingChunks } from "./chunks.js";
import { createIgnore } from "./ignore.js";
import { type FileIndex, type FileVersion, planSync, recordChange, type Side, type SyncAction, type VersionVector } from "./version-vector.js";

/**
 * Two-way file sync between a device and main (plan14 §3), built on the
 * version vectors of `version-vector.ts` and the chunks of `chunks.ts`.
 *
 * Each side is a `SyncSide`: its files with their versions, and a way to
 * read and write them. A round plans with `planSync`, then moves bytes
 * through the relay chunk store (main's), so a piece main already has is
 * never uploaded again. A true conflict keeps main's content in place on
 * both sides and saves the other under `.ucch-conflicts/<time>/<path>` on
 * both, so it is listed on main and can be resolved from either place.
 *
 * `.git` travels as files, minus `index` and the lock files (the default
 * ignore); a side whose `.git` changed in a pull runs
 * `git update-index --refresh` in `afterPull`.
 */

export interface SyncSide {
  /** The key this side's own changes bump in a vector: a device's node id, or `local` for main. */
  readonly nodeId: string;
  index(): Promise<FileIndex>;
  /** A file's bytes, or null when it is gone. */
  read(path: string): Promise<Buffer | null>;
  /** Writes (or with `bytes: null` deletes) a file and records `version` for it. */
  write(path: string, bytes: Buffer | null, version: FileVersion): Promise<void>;
  /** Records a merged vector for a file whose content did not change. */
  record(path: string, vector: VersionVector): Promise<void>;
  /** A conflict the round filed, before `afterPull`. */
  noteConflict?(conflict: ConflictRecord): void;
  /** Called once at the end of every round, with the paths it changed here (possibly none). */
  afterPull?(paths: string[]): Promise<void>;
}

export interface ConflictRecord {
  path: string;
  conflictPath: string;
  /** Whose copy lost: the node id of that side. */
  nodeId: string;
  sha256: string;
}

export interface SyncReport {
  pulled: string[];
  pushed: string[];
  conflicts: ConflictRecord[];
  recorded: number;
  /** Bytes put into the relay that it did not already have. */
  uploadedBytes: number;
}

export interface SyncOptions {
  /** Main's chunk store; pieces pass through it in both directions. */
  relay: ChunkStore;
  /** Which side is main. Defaults to `remote` (a device syncing with main). */
  mainSide?: Side;
  ignore?: (path: string) => boolean;
  now?: number;
}

/** True when a pull touched the repository, so the index must be refreshed. */
export function touchesGit(paths: readonly string[]): boolean {
  return paths.some((p) => p === ".git" || p.startsWith(".git/") || p.includes("/.git/"));
}

/**
 * A side's new index after a scan: files whose content changed (or that are
 * new) get this side's counter bumped, files that vanished become tombstones,
 * the rest keep their version. Ignored paths are left out.
 */
export function refreshIndex(prev: FileIndex, scan: Readonly<Record<string, { sha256: string; size?: number; mtime?: number }>>, nodeId: string, ignore: (path: string) => boolean = createIgnore()): FileIndex {
  const next: Record<string, FileVersion> = {};
  for (const [path, file] of Object.entries(scan)) {
    if (ignore(path)) continue;
    next[path] = recordChange(prev[path], nodeId, file.sha256, { size: file.size, mtime: file.mtime });
  }
  for (const [path, version] of Object.entries(prev)) {
    if (path in next || ignore(path)) continue;
    next[path] = version.sha256 === null ? version : recordChange(version, nodeId, null);
  }
  return next;
}

async function carry(from: SyncSide, relay: ChunkStore, path: string, sha256: string): Promise<{ bytes: Buffer; uploaded: number }> {
  const source = await from.read(path);
  if (!source) throw new Error(`${path} vanished from ${from.nodeId} during sync`);
  const { manifest, pieces } = chunkBytes(source);
  if (manifest.sha256 !== sha256) throw new Error(`${path} changed on ${from.nodeId} during sync; next round`);
  const missing = new Set((await missingChunks(relay, manifest)).map((c) => c.sha256));
  let uploaded = 0;
  for (let i = 0; i < pieces.length; i++) {
    const ref = manifest.chunks[i]!;
    if (!missing.has(ref.sha256)) continue;
    missing.delete(ref.sha256);
    await relay.put(ref.sha256, pieces[i]!);
    uploaded += pieces[i]!.length;
  }
  return { bytes: await assemble(relay, manifest), uploaded };
}

/** One sync round. Returns what moved. A file that changes mid-round fails the round; the next round picks it up. */
export async function syncOnce(local: SyncSide, remote: SyncSide, options: SyncOptions): Promise<SyncReport> {
  const mainSide = options.mainSide ?? "remote";
  const ignore = options.ignore ?? createIgnore();
  const now = options.now ?? Date.now();
  const [li, ri] = await Promise.all([local.index(), remote.index()]);
  const plan = planSync(li, ri, { mainSide, now, ignore });
  const report: SyncReport = { pulled: [], pushed: [], conflicts: [], recorded: 0, uploadedBytes: 0 };
  const side = (s: Side) => (s === "local" ? local : remote);
  const changed = { local: new Set<string>(), remote: new Set<string>() };

  const move = async (a: Extract<SyncAction, { action: "pull" | "push" }>) => {
    const [from, to, toKey, fromIndex] = a.action === "pull" ? ([remote, local, "local", ri] as const) : ([local, remote, "remote", li] as const);
    const meta = fromIndex[a.path];
    if (a.sha256 === null) {
      await to.write(a.path, null, { vector: a.vector, sha256: null });
    } else {
      const { bytes, uploaded } = await carry(from, options.relay, a.path, a.sha256);
      report.uploadedBytes += uploaded;
      await to.write(a.path, bytes, { vector: a.vector, sha256: a.sha256, size: bytes.length, ...(meta?.mtime !== undefined ? { mtime: meta.mtime } : {}) });
    }
    await from.record(a.path, a.vector);
    changed[toKey].add(a.path);
    (a.action === "pull" ? report.pulled : report.pushed).push(a.path);
  };

  for (const a of plan.actions) {
    if (a.action === "record") {
      await Promise.all([local.record(a.path, a.vector), remote.record(a.path, a.vector)]);
      report.recorded++;
    } else if (a.action !== "conflict") {
      await move(a);
    } else {
      const winner = side(a.winner);
      const loser = side(a.copy.from);
      const loserKey: Side = a.copy.from;
      // Save the losing content first, on both sides, so nothing is lost if the round stops halfway.
      const lost = await carry(loser, options.relay, a.path, a.copy.sha256);
      report.uploadedBytes += lost.uploaded;
      const copyVersion: FileVersion = { vector: { [loser.nodeId]: 1 }, sha256: a.copy.sha256, size: lost.bytes.length };
      await loser.write(a.copy.path, lost.bytes, copyVersion);
      await winner.write(a.copy.path, lost.bytes, copyVersion);
      changed.local.add(a.copy.path);
      changed.remote.add(a.copy.path);
      if (a.sha256 === null) await loser.write(a.path, null, { vector: a.vector, sha256: null });
      else {
        const won = await carry(winner, options.relay, a.path, a.sha256);
        report.uploadedBytes += won.uploaded;
        await loser.write(a.path, won.bytes, { vector: a.vector, sha256: a.sha256, size: won.bytes.length });
      }
      await winner.record(a.path, a.vector);
      changed[loserKey].add(a.path);
      const record: ConflictRecord = { path: a.path, conflictPath: a.copy.path, nodeId: loser.nodeId, sha256: a.copy.sha256 };
      report.conflicts.push(record);
      local.noteConflict?.(record);
      remote.noteConflict?.(record);
    }
  }
  // Called after every round, changed or not: main's side uses it to mark the device in sync.
  await local.afterPull?.([...changed.local]);
  await remote.afterPull?.([...changed.remote]);
  return report;
}

/** A side over memory, for tests and simulations. `files` holds content; `versions` the index. */
export class MemorySide implements SyncSide {
  readonly files = new Map<string, Buffer>();
  versions: Record<string, FileVersion> = {};
  readonly refreshed: string[][] = [];

  constructor(readonly nodeId: string) {}

  /** A local edit (or deletion): the content changes and this side's counter goes up. */
  edit(path: string, content: string | Buffer | null): void {
    if (content === null) this.files.delete(path);
    else this.files.set(path, Buffer.isBuffer(content) ? content : Buffer.from(content));
    const scan: Record<string, { sha256: string; size: number }> = {};
    for (const [p, b] of this.files) scan[p] = { sha256: chunkBytes(b).manifest.sha256, size: b.length };
    this.versions = { ...refreshIndex(this.versions, scan, this.nodeId, () => false) };
  }

  text(path: string): string | null {
    return this.files.get(path)?.toString() ?? null;
  }

  async index() {
    return this.versions;
  }

  async read(path: string) {
    return this.files.get(path) ?? null;
  }

  async write(path: string, bytes: Buffer | null, version: FileVersion) {
    if (bytes === null) this.files.delete(path);
    else this.files.set(path, bytes);
    this.versions[path] = version;
  }

  async record(path: string, vector: VersionVector) {
    const prev = this.versions[path];
    if (prev) this.versions[path] = { ...prev, vector };
  }

  async afterPull(paths: string[]) {
    if (touchesGit(paths)) this.refreshed.push(paths);
  }
}
