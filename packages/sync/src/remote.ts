import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assemble, chunkBytes, type ChunkStore, type FileManifest, missingChunks } from "./chunks.js";
import { type ConflictRecord, refreshIndex, type SyncSide } from "./file-sync.js";
import { createIgnore } from "./ignore.js";
import type { FileIndex, FileVersion, VersionVector } from "./version-vector.js";

/**
 * The device's view of main in a sync round (plan14 §3): main's chunk store
 * and main's copy of a project, both over the node link's `sync.*` methods.
 * `call` is the link channel's `call`; it is typed loosely so this package
 * does not depend on the protocol package.
 */
export type SyncCall = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export class RemoteChunkStore implements ChunkStore {
  constructor(private readonly call: SyncCall) {}

  async has(sha256: string) {
    const { missing } = (await this.call("sync.chunks.missing", { sha256: [sha256] })) as { missing: string[] };
    return missing.length === 0;
  }

  async put(sha256: string, bytes: Uint8Array) {
    await this.call("sync.chunk.put", { sha256, data: Buffer.from(bytes).toString("base64") });
  }

  async get(sha256: string) {
    const { data } = (await this.call("sync.chunk.get", { sha256 })) as { data: string | null };
    return data === null ? null : Buffer.from(data, "base64");
  }

  /** One round trip for a whole manifest. */
  async missing(manifest: FileManifest): Promise<Set<string>> {
    const unique = [...new Set(manifest.chunks.map((c) => c.sha256))];
    if (!unique.length) return new Set();
    const { missing } = (await this.call("sync.chunks.missing", { sha256: unique })) as { missing: string[] };
    return new Set(missing);
  }
}

/** Main's copy of a project, as the remote side of a device's round. Its bytes are written by manifest: the pieces are already in main's store. */
export class RemoteMainSide implements SyncSide {
  readonly nodeId = "local";
  /** Conflicts the round filed, sent with `done`. */
  readonly conflicts: ConflictRecord[] = [];

  constructor(
    private readonly call: SyncCall,
    private readonly projectId: string,
    private readonly chunks: ChunkStore,
  ) {}

  noteConflict(conflict: ConflictRecord) {
    this.conflicts.push(conflict);
  }

  async index(): Promise<FileIndex> {
    const { files } = (await this.call("sync.index", { projectId: this.projectId })) as { files: (FileVersion & { path: string })[] };
    const out: Record<string, FileVersion> = {};
    for (const { path, ...v } of files) out[path] = v;
    return out;
  }

  async read(path: string) {
    const { manifest } = (await this.call("sync.read", { projectId: this.projectId, path })) as { manifest: FileManifest | null };
    return manifest ? assemble(this.chunks, manifest) : null;
  }

  async write(path: string, bytes: Buffer | null, version: FileVersion) {
    let manifest: FileManifest | null = null;
    if (bytes) {
      const split = chunkBytes(bytes);
      manifest = split.manifest;
      // Normally none: the round put them through this store already.
      for (const ref of await missingChunks(this.chunks, manifest)) {
        const i = manifest.chunks.findIndex((c) => c.sha256 === ref.sha256);
        await this.chunks.put(ref.sha256, split.pieces[i]!);
      }
    }
    const { ok, reason } = (await this.call("sync.write", { projectId: this.projectId, path, version, manifest })) as { ok: boolean; reason: string | null };
    if (!ok) throw new Error(`main refused ${path}: ${reason ?? "unknown"}`);
  }

  async record(path: string, vector: VersionVector) {
    await this.call("sync.record", { projectId: this.projectId, path, vector });
  }

  async afterPull(paths: string[]) {
    await this.call("sync.done", { projectId: this.projectId, changed: paths, conflicts: this.conflicts.splice(0) });
  }
}

/** The file operations a `FolderSide` uses: `node:fs/promises`, or the server's routed equivalent. */
export interface FolderFs {
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  readdir(path: string, options: { withFileTypes: true }): Promise<{ name: string; isDirectory(): boolean; isFile(): boolean }[]>;
  stat(path: string): Promise<{ size: number; mtimeMs: number }>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  utimes(path: string, atime: Date, mtime: Date): Promise<void>;
}

const nodeFs: FolderFs = { readFile, writeFile, readdir, stat, mkdir, rm, rename, utimes } as unknown as FolderFs;

/** Where a side keeps its versions: a JSON file on a device, Postgres on main. */
export interface VersionStore {
  load(): Promise<Record<string, FileVersion>>;
  /** The whole index after a change; `changed` names the paths that differ from the last save. */
  save(versions: Record<string, FileVersion>, changed: string[]): Promise<void>;
}

/** Versions in a JSON file, written through a temporary name. */
export function jsonVersionStore(file: string, fs: FolderFs = nodeFs): VersionStore {
  return {
    async load() {
      try {
        return JSON.parse((await fs.readFile(file)).toString("utf8")) as Record<string, FileVersion>;
      } catch {
        return {};
      }
    },
    async save(versions) {
      await fs.mkdir(dirname(file), { recursive: true });
      await fs.writeFile(`${file}.tmp`, JSON.stringify(versions));
      await fs.rename(`${file}.tmp`, file);
    },
  };
}

export interface FolderSideOptions {
  nodeId: string;
  root: string;
  versions: VersionStore;
  ignore?: (path: string) => boolean;
  fs?: FolderFs;
  afterPull?: (paths: string[]) => Promise<void>;
  noteConflict?: (conflict: ConflictRecord) => void;
}

/**
 * A project folder as a sync side. `index()` rescans the folder (rehashing
 * only files whose size or mtime moved) and bumps this side's counter for
 * what changed since the stored versions.
 */
export class FolderSide implements SyncSide {
  readonly nodeId: string;
  readonly root: string;
  private versions: Record<string, FileVersion> | null = null;
  private readonly hashes = new Map<string, { size: number; mtime: number; sha256: string }>();
  private readonly fs: FolderFs;
  private readonly ignore: (path: string) => boolean;

  constructor(private readonly options: FolderSideOptions) {
    this.nodeId = options.nodeId;
    this.root = options.root;
    this.fs = options.fs ?? nodeFs;
    this.ignore = options.ignore ?? createIgnore();
  }

  private async load(): Promise<Record<string, FileVersion>> {
    return (this.versions ??= await this.options.versions.load());
  }

  private async save(changed: string[]): Promise<void> {
    if (changed.length) await this.options.versions.save(this.versions ?? {}, changed);
  }

  private async scan(): Promise<Record<string, { sha256: string; size: number; mtime: number }>> {
    const out: Record<string, { sha256: string; size: number; mtime: number }> = {};
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const e of await this.fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (this.ignore(path)) continue;
        if (e.isDirectory()) await walk(join(dir, e.name), path);
        else if (e.isFile() && !e.name.endsWith(".ucch-sync.tmp")) {
          const abs = join(dir, e.name);
          const s = await this.fs.stat(abs);
          const cached = this.hashes.get(path);
          const mtime = Math.floor(s.mtimeMs);
          const sha256 = cached && cached.size === s.size && cached.mtime === mtime ? cached.sha256 : createHash("sha256").update(await this.fs.readFile(abs)).digest("hex");
          this.hashes.set(path, { size: s.size, mtime, sha256 });
          out[path] = { sha256, size: s.size, mtime };
        }
      }
    };
    await walk(this.root, "");
    return out;
  }

  async index(): Promise<FileIndex> {
    const prev = await this.load();
    const next = { ...refreshIndex(prev, await this.scan(), this.nodeId, this.ignore) };
    const changed = Object.keys(next).filter((p) => prev[p] !== next[p] && JSON.stringify(prev[p]) !== JSON.stringify(next[p]));
    this.versions = next;
    await this.save(changed);
    return next;
  }

  async read(path: string) {
    return this.fs.readFile(join(this.root, path)).catch(() => null);
  }

  async write(path: string, bytes: Buffer | null, version: FileVersion) {
    const abs = join(this.root, path);
    if (bytes === null) {
      await this.fs.rm(abs, { force: true });
      this.hashes.delete(path);
    } else {
      await this.fs.mkdir(dirname(abs), { recursive: true });
      const tmp = `${abs}.ucch-sync.tmp`;
      await this.fs.writeFile(tmp, bytes);
      if (version.mtime !== undefined) await this.fs.utimes(tmp, new Date(), new Date(version.mtime));
      await this.fs.rename(tmp, abs);
      const s = await this.fs.stat(abs);
      this.hashes.set(path, { size: s.size, mtime: Math.floor(s.mtimeMs), sha256: version.sha256! });
    }
    (await this.load())[path] = version;
    await this.save([path]);
  }

  async record(path: string, vector: VersionVector) {
    const versions = await this.load();
    if (!versions[path]) return;
    versions[path] = { ...versions[path], vector };
    await this.save([path]);
  }

  /** The stored version of one path, without a rescan. */
  async version(path: string): Promise<FileVersion | undefined> {
    return (await this.load())[path];
  }

  noteConflict(conflict: ConflictRecord) {
    this.options.noteConflict?.(conflict);
  }

  async afterPull(paths: string[]) {
    await this.options.afterPull?.(paths);
  }
}
