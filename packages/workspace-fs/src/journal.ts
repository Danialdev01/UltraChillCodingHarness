import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, chmod, lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { windowsPathProblem } from "./winpath.js";

/**
 * A workspace's change journal (plan10 G1): what changed in its files, in
 * order, so a second copy can follow.
 *
 * The journal lives in its own folder (`index.json`, `log.jsonl`) and
 * covers the workspace's roots under the workspace root: its projects'
 * checkouts, worktrees, uploads and snapshots, its resource store and its
 * knowledge bases. `.git` is included -- commits and uncommitted work must
 * survive a failover -- and what `DEFAULT_IGNORES` or a root's
 * `.ucchignore` names is not.
 *
 * Changes are found by `scan`, which compares the tree with the index
 * (size and mtime first, the hash only when those moved): it sees writes
 * made through the node's file API and by agent processes alike, and is
 * run before every pull, so a copy is as fresh as its last pull.
 *
 * A copy follows with `since` (the changes after a sequence number, the last
 * one per path), `open` (a file's bytes by path and hash) and `apply` (the
 * changes with their bytes, each written beside its place and renamed in,
 * its hash checked). `apply` keeps its own index and log, so a copy that is
 * promoted can be followed in turn.
 */

export type JournalOp = "put" | "rm" | "mkdir" | "link";

export interface JournalEntry {
  seq: number;
  op: JournalOp;
  /** Relative to the workspace root, `/`-separated. */
  path: string;
  size: number;
  sha256: string;
  mtime: number;
  /** `put`: the permission bits. */
  mode?: number;
  /** `link`: where the link points (relative only). */
  target?: string;
}

interface IndexEntry {
  kind: "file" | "dir" | "link";
  size: number;
  mtimeMs: number;
  sha256: string;
  mode: number;
  target?: string;
}

interface IndexFile {
  head: number;
  files: Record<string, IndexEntry>;
}

/** Never journaled: rebuildable, or ours. */
export const DEFAULT_IGNORES = ["node_modules", ".next", ".turbo", ".cache", "__pycache__", ".venv", ".ucch-staging", ".DS_Store"];

/** Where `apply` stages bytes before renaming them in: outside every workspace's roots. */
export const STAGING_DIR = ".ucch-staging";

export class JournalPathError extends Error {}

/** A relative, `/`-separated path that stays under the root. */
export function safeRel(path: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) throw new JournalPathError(`bad path ${JSON.stringify(path)}`);
  // On a Windows node a drive letter, stream or device name would leave the root: winpath.ts.
  if (platform === "win32" && windowsPathProblem(path)) throw new JournalPathError(`bad path ${JSON.stringify(path)}`);
  for (const part of path.split("/")) if (!part || part === "." || part === "..") throw new JournalPathError(`bad path ${JSON.stringify(path)}`);
  return path;
}

function within(path: string, roots: readonly string[]): boolean {
  return roots.some((r) => path === r || path.startsWith(`${r}/`));
}

/** One hash for a set of files: equal on two copies when they hold the same tree. */
function hashTree(files: Record<string, IndexEntry>, roots?: readonly string[]): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    if (roots && !within(path, roots)) continue;
    const e = files[path]!;
    hash.update(`${path}\0${e.kind}\0${e.kind === "link" ? e.target : e.kind === "file" ? e.sha256 : ""}\0${e.kind === "file" && e.mode & 0o111 ? "x" : ""}\n`);
  }
  return hash.digest("hex");
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Reads exact byte counts from a stream of chunks, in order. */
class ByteReader {
  private readonly it: AsyncIterator<Buffer>;
  private rest: Buffer = Buffer.alloc(0);

  constructor(input: AsyncIterable<Buffer>) {
    this.it = input[Symbol.asyncIterator]();
  }

  async *take(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (!this.rest.length) {
        const next = await this.it.next();
        if (next.done) throw new Error(`the stream ended ${left} bytes early`);
        this.rest = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        continue;
      }
      const piece = this.rest.subarray(0, Math.min(left, this.rest.length));
      this.rest = this.rest.subarray(piece.length);
      left -= piece.length;
      yield piece;
    }
  }
}

export class Journal {
  private state: IndexFile | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  /**
   * @param root the workspace root the paths are relative to
   * @param dir this workspace's journal folder
   */
  constructor(
    readonly root: string,
    readonly dir: string,
    private readonly ignores: readonly string[] = DEFAULT_IGNORES,
  ) {}

  /** One operation at a time: a scan and an apply never interleave. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => {});
    return next;
  }

  private async load(): Promise<IndexFile> {
    if (this.state) return this.state;
    try {
      this.state = JSON.parse(await readFile(join(this.dir, "index.json"), "utf8")) as IndexFile;
    } catch {
      this.state = { head: 0, files: {} };
    }
    return this.state;
  }

  private async save(state: IndexFile, entries: JournalEntry[]): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    if (entries.length) await appendFile(join(this.dir, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const tmp = join(this.dir, `index.json.${randomBytes(4).toString("hex")}`);
    await writeFile(tmp, JSON.stringify(state));
    await rename(tmp, join(this.dir, "index.json"));
  }

  async head(): Promise<number> {
    return (await this.load()).head;
  }

  async treeHash(roots?: readonly string[]): Promise<{ treeHash: string; files: number }> {
    const state = await this.load();
    const files = Object.values(state.files).filter((e) => e.kind === "file").length;
    return { treeHash: hashTree(state.files, roots), files };
  }

  /** Finds what changed under `roots` since the last scan and journals it. */
  scan(roots: readonly string[]): Promise<{ head: number; files: number; treeHash: string; changed: number }> {
    return this.exclusive(async () => {
      const list = roots.map((r) => safeRel(r));
      const state = await this.load();
      const seen = new Set<string>();
      const entries: JournalEntry[] = [];
      const add = (e: Omit<JournalEntry, "seq">) => entries.push({ ...e, seq: ++state.head });

      const walk = async (rel: string): Promise<void> => {
        const abs = join(this.root, rel);
        const info = await lstat(abs).catch(() => null);
        if (!info) return;
        const known = state.files[rel];
        seen.add(rel);
        if (info.isSymbolicLink()) {
          const target = await readlink(abs).catch(() => null);
          if (target === null) return;
          if (known?.kind !== "link" || known.target !== target) {
            state.files[rel] = { kind: "link", size: 0, mtimeMs: info.mtimeMs, sha256: "", mode: 0, target };
            add({ op: "link", path: rel, size: 0, sha256: "", mtime: info.mtimeMs, target });
          }
          return;
        }
        if (info.isDirectory()) {
          if (known?.kind !== "dir") {
            if (known) add({ op: "rm", path: rel, size: 0, sha256: "", mtime: info.mtimeMs });
            state.files[rel] = { kind: "dir", size: 0, mtimeMs: info.mtimeMs, sha256: "", mode: info.mode & 0o777 };
            add({ op: "mkdir", path: rel, size: 0, sha256: "", mtime: info.mtimeMs });
          }
          const ignored = new Set(this.ignores);
          const extra = await readFile(join(abs, ".ucchignore"), "utf8").catch(() => "");
          for (const line of extra.split("\n")) if (line.trim() && !line.startsWith("#")) ignored.add(line.trim().replace(/\/$/, ""));
          for (const name of await readdir(abs).catch(() => [] as string[])) {
            if (ignored.has(name)) continue;
            await walk(`${rel}/${name}`);
          }
          return;
        }
        if (!info.isFile()) return;
        const mode = info.mode & 0o777;
        if (known?.kind === "file" && known.size === info.size && known.mtimeMs === info.mtimeMs && known.mode === mode) return;
        const sha256 = await sha256File(abs).catch(() => null);
        if (sha256 === null) return;
        const changed = known?.kind !== "file" || known.sha256 !== sha256 || (known.mode & 0o111) !== (mode & 0o111);
        state.files[rel] = { kind: "file", size: info.size, mtimeMs: info.mtimeMs, sha256, mode };
        if (changed) add({ op: "put", path: rel, size: info.size, sha256, mtime: info.mtimeMs, mode });
      };

      for (const root of list) await walk(root);
      for (const path of Object.keys(state.files)) {
        if (!within(path, list) || seen.has(path)) continue;
        delete state.files[path];
        add({ op: "rm", path, size: 0, sha256: "", mtime: Date.now() });
      }
      await this.save(state, entries);
      const files = Object.values(state.files).filter((e) => e.kind === "file").length;
      return { head: state.head, files, treeHash: hashTree(state.files, list), changed: entries.length };
    });
  }

  /**
   * The changes after `seq`, the last one per path, oldest first. With a
   * `limit`, `head` is the last entry returned, so a copy can ack in steps.
   */
  async since(seq: number, limit = 10_000): Promise<{ entries: JournalEntry[]; head: number }> {
    const state = await this.load();
    const text = await readFile(join(this.dir, "log.jsonl"), "utf8").catch(() => "");
    const last = new Map<string, JournalEntry>();
    for (const line of text.split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line) as JournalEntry;
      if (entry.seq <= seq) continue;
      last.delete(entry.path);
      last.set(entry.path, entry);
    }
    const entries = [...last.values()].sort((a, b) => a.seq - b.seq);
    if (entries.length > limit) {
      const page = entries.slice(0, limit);
      return { entries: page, head: page[page.length - 1]!.seq };
    }
    return { entries, head: state.head };
  }

  /** A journaled file's bytes, while it still has that hash. */
  async open(path: string, sha256: string): Promise<{ stream: Readable; size: number }> {
    const rel = safeRel(path);
    const entry = (await this.load()).files[rel];
    if (!entry || entry.kind !== "file" || entry.sha256 !== sha256) throw Object.assign(new Error(`${rel} has changed since it was journaled`), { code: "ENOENT" });
    return { stream: createReadStream(join(this.root, rel)), size: entry.size };
  }

  /**
   * Applies another copy's changes, reading each `put`'s bytes from `input`
   * in order. Safe to repeat: a retried batch lands the same way.
   */
  apply(entries: readonly JournalEntry[], input: AsyncIterable<Buffer>): Promise<{ seq: number; treeHash: string }> {
    return this.exclusive(async () => {
      const state = await this.load();
      const reader = new ByteReader(input);
      const staging = join(this.root, STAGING_DIR);
      await mkdir(staging, { recursive: true });
      const logged: JournalEntry[] = [];
      try {
        for (const e of entries) {
          const rel = safeRel(e.path);
          const abs = join(this.root, rel);
          if (e.op === "put") {
            const tmp = join(staging, randomBytes(8).toString("hex"));
            const hash = createHash("sha256");
            const out = createWriteStream(tmp, { mode: (e.mode ?? 0o644) & 0o777 });
            try {
              for await (const chunk of reader.take(e.size)) {
                hash.update(chunk);
                if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
              }
              await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
              const got = hash.digest("hex");
              if (got !== e.sha256) throw new Error(`${rel}: expected sha256 ${e.sha256}, got ${got}`);
              await mkdir(dirname(abs), { recursive: true });
              const there = await lstat(abs).catch(() => null);
              if (there && !there.isFile()) await rm(abs, { recursive: true, force: true });
              await rename(tmp, abs);
              await chmod(abs, (e.mode ?? 0o644) & 0o777);
            } finally {
              out.destroy();
              await rm(tmp, { force: true });
            }
            const info = await lstat(abs);
            state.files[rel] = { kind: "file", size: info.size, mtimeMs: info.mtimeMs, sha256: e.sha256, mode: info.mode & 0o777 };
          } else if (e.op === "rm") {
            await rm(abs, { recursive: true, force: true });
            for (const p of Object.keys(state.files)) if (p === rel || p.startsWith(`${rel}/`)) delete state.files[p];
          } else if (e.op === "mkdir") {
            const there = await lstat(abs).catch(() => null);
            if (there && !there.isDirectory()) await rm(abs, { force: true });
            await mkdir(abs, { recursive: true });
            const info = await lstat(abs);
            state.files[rel] = { kind: "dir", size: 0, mtimeMs: info.mtimeMs, sha256: "", mode: info.mode & 0o777 };
          } else if (e.op === "link") {
            // Only links that stay inside the tree they sit in.
            const target = e.target ?? "";
            if (!target || target.startsWith("/") || join(dirname(rel), target).startsWith("..")) continue;
            await mkdir(dirname(abs), { recursive: true });
            await rm(abs, { recursive: true, force: true });
            await symlink(target, abs);
            const info = await lstat(abs);
            state.files[rel] = { kind: "link", size: 0, mtimeMs: info.mtimeMs, sha256: "", mode: 0, target };
          }
          logged.push({ ...e, path: rel, seq: ++state.head });
        }
      } finally {
        await this.save(state, logged);
      }
      return { seq: state.head, treeHash: hashTree(state.files) };
    });
  }

  /** Removes this copy: its files under `roots`, and the journal itself. */
  drop(roots: readonly string[]): Promise<{ removed: number }> {
    return this.exclusive(async () => {
      const list = roots.map((r) => safeRel(r));
      for (const r of list) await rm(join(this.root, r), { recursive: true, force: true });
      await rm(this.dir, { recursive: true, force: true });
      this.state = null;
      return { removed: list.length };
    });
  }
}

/** The journals of every workspace kept under one folder: `<dir>/<workspaceId>/`. */
export class Journals {
  private readonly open = new Map<string, Journal>();

  constructor(
    private readonly root: string,
    private readonly dir: string,
  ) {}

  of(workspaceId: string): Journal {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(workspaceId)) throw new JournalPathError(`bad workspace id ${workspaceId}`);
    let j = this.open.get(workspaceId);
    if (!j) {
      j = new Journal(this.root, join(this.dir, workspaceId));
      this.open.set(workspaceId, j);
    }
    return j;
  }

  forget(workspaceId: string): void {
    this.open.delete(workspaceId);
  }
}
