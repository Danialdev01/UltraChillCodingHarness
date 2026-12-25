import * as nodeFs from "node:fs";
import * as fsp from "node:fs/promises";
import { PassThrough, Readable, Writable } from "node:stream";
import type { FsStat } from "@ucch/protocol";
import { asFsError, collect, NodeCallError, type LinkChannel } from "@ucch/node-link";

/**
 * Workspace storage (plan10 C6): the `node:fs/promises` calls main's services
 * make, routed by path to wherever the bytes live.
 *
 * A path under `WORKSPACE_ROOT` that belongs to a workspace placed on a
 * headless node goes over that node's link, relative to the root; anything
 * else -- every path while no router is set, and every path of a workspace
 * on `local` -- is plain `node:fs`. The functions keep `node:fs`'s names and
 * signatures, so moving a module onto them is an import change, and its
 * error handling (`code === "ENOENT"`) still works: wire errors come back
 * carrying the same `code`.
 */

export interface RemoteTarget {
  channel: LinkChannel;
  /** The path relative to the workspace root, `/`-separated. */
  rel: string;
  /** The workspace's generation, carried by every write (the fence of plan10 G3). */
  generation: number;
  /** Which node, for errors and for checking two paths are on the same one. */
  nodeId: string;
  /** The placement key the write is fenced under: a workspace's id, or a project's or session's with a server of its own. */
  workspaceId: string;
}

/** Resolves a path to the node holding it; null keeps it local. */
export type StorageRouter = (path: string) => Promise<RemoteTarget | null>;

let router: StorageRouter | null = null;

export function setStorageRouter(next: StorageRouter | null): void {
  router = next;
}

async function route(path: unknown): Promise<RemoteTarget | null> {
  if (!router || typeof path !== "string") return null;
  return router(path);
}

/** The fence options every write carries. */
function fence(t: RemoteTarget): { generation: number; workspaceId: string } {
  return { generation: t.generation, workspaceId: t.workspaceId };
}

async function remote<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw asFsError(e);
  }
}

function encodingOf(options: unknown): BufferEncoding | null {
  if (typeof options === "string") return options as BufferEncoding;
  if (options && typeof options === "object" && "encoding" in options) return ((options as { encoding?: BufferEncoding | null }).encoding ?? null) as BufferEncoding | null;
  return null;
}

/** A `Stats` look-alike for the fields main's services read. */
export class RemoteStats {
  readonly size: number;
  readonly mtimeMs: number;
  readonly mtime: Date;
  readonly atimeMs: number;
  readonly atime: Date;
  readonly ctimeMs: number;
  readonly ctime: Date;
  readonly birthtimeMs: number;
  readonly birthtime: Date;
  readonly mode: number;
  readonly uid = 0;
  readonly gid = 0;
  readonly nlink = 1;
  readonly ino = 0;
  readonly dev = 0;
  constructor(private readonly s: Pick<FsStat, "type" | "size" | "mtimeMs"> & { mode?: number }) {
    this.size = s.size;
    this.mtimeMs = this.atimeMs = this.ctimeMs = this.birthtimeMs = s.mtimeMs;
    this.mtime = this.atime = this.ctime = this.birthtime = new Date(s.mtimeMs);
    this.mode = s.mode ?? (s.type === "dir" ? 0o40755 : 0o100644);
  }
  isFile() {
    return this.s.type === "file";
  }
  isDirectory() {
    return this.s.type === "dir";
  }
  isSymbolicLink() {
    return this.s.type === "symlink";
  }
  isFIFO() {
    return false;
  }
  isSocket() {
    return false;
  }
  isBlockDevice() {
    return false;
  }
  isCharacterDevice() {
    return false;
  }
}

/** A `Dirent` look-alike. */
export class RemoteDirent extends RemoteStats {
  constructor(
    readonly name: string,
    readonly parentPath: string,
    s: Pick<FsStat, "type" | "size" | "mtimeMs">,
  ) {
    super(s);
  }
  get path() {
    return this.parentPath;
  }
}

async function remoteStat(t: RemoteTarget, follow: boolean): Promise<RemoteStats> {
  const s = await remote(() => t.channel.call("fs.stat", { path: t.rel, follow }));
  if (!s) throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${t.rel}'`), { code: "ENOENT" });
  return new RemoteStats(s);
}

function readRemote(t: RemoteTarget, offset?: number, length?: number, options: { signal?: AbortSignal; deadlineMs?: number } = {}): { stream: AsyncIterable<Buffer>; result: Promise<unknown> } {
  const call = t.channel.open("fs.read", { path: t.rel, ...(offset !== undefined ? { offset } : {}), ...(length !== undefined ? { length } : {}) }, options);
  return { stream: call.out, result: call.result };
}

async function writeRemote(t: RemoteTarget, data: unknown, options: { append?: boolean; mode?: number } = {}): Promise<void> {
  const call = t.channel.open(
    "fs.write",
    { path: t.rel, ...(options.append ? { append: true } : {}), ...(options.mode !== undefined ? { mode: options.mode } : {}) },
    fence(t),
  );
  try {
    if (typeof data === "string" || Buffer.isBuffer(data) || data instanceof Uint8Array) {
      if ((data as { length: number }).length > 0) await call.input.write(Buffer.from(data as Uint8Array));
    } else if (data && typeof (data as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
      for await (const chunk of data as AsyncIterable<string | Uint8Array>) await call.input.write(Buffer.from(chunk as Uint8Array));
    } else throw new TypeError("unsupported data for a remote write");
    call.input.end();
  } catch (e) {
    call.input.end();
    // The link closes input when the node rejects a write. Preserve its specific error.
    if (e instanceof NodeCallError && e.code === "ECANCELLED") await remote(() => call.result);
    else await call.result.catch(() => {});
    throw asFsError(e);
  }
  await remote(() => call.result);
}

function sameNode(a: RemoteTarget | null, b: RemoteTarget | null, op: string): void {
  if ((a === null) !== (b === null) || (a && b && a.nodeId !== b.nodeId)) {
    throw Object.assign(new Error(`EXDEV: ${op} across servers is not supported`), { code: "EXDEV" });
  }
}

// -- The fs/promises surface ------------------------------------------------------

export const readFile = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.readFile(path, options);
  const { stream, result } = readRemote(t);
  const body = await remote(async () => {
    const [b] = await Promise.all([collect(stream), result]);
    return b;
  });
  const enc = encodingOf(options);
  return enc ? body.toString(enc) : body;
}) as typeof fsp.readFile;

export const writeFile = (async (path: any, data: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.writeFile(path, data, options);
  const enc = encodingOf(options);
  await writeRemote(t, typeof data === "string" && enc ? Buffer.from(data, enc) : data, { ...(typeof options === "object" && options?.mode !== undefined ? { mode: options.mode } : {}), append: typeof options === "object" && options?.flag === "a" });
}) as typeof fsp.writeFile;

export const appendFile = (async (path: any, data: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.appendFile(path, data, options);
  await writeRemote(t, data, { append: true });
}) as typeof fsp.appendFile;

export const readdir = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.readdir(path, options);
  const { entries } = await remote(() => t.channel.call("fs.list", { path: t.rel }));
  if (options && typeof options === "object" && options.withFileTypes) return entries.map((e) => new RemoteDirent(e.name, path, e));
  return entries.map((e) => e.name);
}) as typeof fsp.readdir;

export const stat = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.stat(path, options);
  return remoteStat(t, true);
}) as typeof fsp.stat;

export const lstat = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.lstat(path, options);
  return remoteStat(t, false);
}) as typeof fsp.lstat;

export const access = (async (path: any, mode?: number) => {
  const t = await route(path);
  if (!t) return fsp.access(path, mode);
  await remoteStat(t, true);
}) as typeof fsp.access;

export const mkdir = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.mkdir(path, options);
  const recursive = typeof options === "object" && !!options?.recursive;
  await remote(() => t.channel.call("fs.mkdir", { path: t.rel, recursive }, fence(t)));
  return undefined;
}) as typeof fsp.mkdir;

export const rm = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.rm(path, options);
  await remote(() => t.channel.call("fs.rm", { path: t.rel, recursive: !!options?.recursive, force: !!options?.force }, fence(t)));
}) as typeof fsp.rm;

export const unlink = (async (path: any) => {
  const t = await route(path);
  if (!t) return fsp.unlink(path);
  await remote(() => t.channel.call("fs.rm", { path: t.rel }, fence(t)));
}) as typeof fsp.unlink;

export const rmdir = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.rmdir(path, options);
  await remote(() => t.channel.call("fs.rm", { path: t.rel, recursive: false }, fence(t)));
}) as typeof fsp.rmdir;

export const rename = (async (from: any, to: any) => {
  const [a, b] = await Promise.all([route(from), route(to)]);
  sameNode(a, b, "rename");
  if (!a || !b) return fsp.rename(from, to);
  await remote(() => a.channel.call("fs.rename", { from: a.rel, to: b.rel }, fence(a)));
}) as typeof fsp.rename;

export const copyFile = (async (from: any, to: any, mode?: number) => {
  const [a, b] = await Promise.all([route(from), route(to)]);
  if (!a && !b) return fsp.copyFile(from, to, mode);
  if (a && b && a.nodeId === b.nodeId) {
    await remote(() => a.channel.call("fs.copy", { from: a.rel, to: b.rel, exclusive: !!((mode ?? 0) & nodeFs.constants.COPYFILE_EXCL) }, fence(a)));
    return;
  }
  // Across servers: stream it through main.
  const body = await readFile(from);
  if ((mode ?? 0) & nodeFs.constants.COPYFILE_EXCL && (await exists(to))) throw Object.assign(new Error(`EEXIST: ${to}`), { code: "EEXIST" });
  await writeFile(to, body);
}) as typeof fsp.copyFile;

export const chmod = (async (path: any, mode: any) => {
  const t = await route(path);
  if (!t) return fsp.chmod(path, mode);
  await remote(() => t.channel.call("fs.chmod", { path: t.rel, mode: Number(mode) }, fence(t)));
}) as typeof fsp.chmod;

export const utimes = (async (path: any, atime: any, mtime: any) => {
  const t = await route(path);
  if (!t) return fsp.utimes(path, atime, mtime);
  const ms = (v: any) => (v instanceof Date ? v.getTime() : Number(v) * 1000);
  await remote(() => t.channel.call("fs.utimes", { path: t.rel, atimeMs: ms(atime), mtimeMs: ms(mtime) }, fence(t)));
}) as typeof fsp.utimes;

export const link = (async (from: any, to: any) => {
  const [a, b] = await Promise.all([route(from), route(to)]);
  sameNode(a, b, "link");
  if (!a || !b) return fsp.link(from, to);
  await remote(() => a.channel.call("fs.link", { from: a.rel, to: b.rel }, fence(a)));
}) as typeof fsp.link;

export const realpath = (async (path: any, options?: any) => {
  const t = await route(path);
  if (!t) return fsp.realpath(path, options);
  // The node answers relative to its root; main sees the same layout under its own.
  const { path: real } = await remote(() => t.channel.call("fs.realpath", { path: t.rel }));
  const rootOf = (path as string).slice(0, (path as string).length - t.rel.length).replace(/\/$/, "");
  return real === "." ? rootOf : `${rootOf}/${real}`;
}) as typeof fsp.realpath;

/** A read-only `FileHandle` look-alike: what `open(path, "r")` is used for. */
class RemoteFileHandle {
  private position = 0;
  constructor(
    private readonly t: RemoteTarget,
    readonly path: string,
  ) {}
  stat() {
    return remoteStat(this.t, true);
  }
  async read(buffer: Buffer, offset = 0, length = buffer.length - offset, position: number | null = null) {
    const at = position ?? this.position;
    if (length <= 0) return { bytesRead: 0, buffer };
    const { stream, result } = readRemote(this.t, at, length);
    const body = await remote(async () => (await Promise.all([collect(stream), result]))[0]);
    body.copy(buffer, offset);
    if (position === null) this.position += body.length;
    return { bytesRead: body.length, buffer };
  }
  async readFile(options?: any) {
    return readFile(this.path, options);
  }
  createReadStream(options: { start?: number; end?: number } = {}) {
    return createReadStream(this.path, options);
  }
  async close() {}
  async [Symbol.asyncDispose]() {}
}

export const open = (async (path: any, flags?: any, mode?: any) => {
  const t = await route(path);
  if (!t) return fsp.open(path, flags, mode);
  if (flags !== undefined && flags !== "r") throw Object.assign(new Error(`a remote file opens read-only, not '${flags}'`), { code: "EINVAL" });
  await remoteStat(t, true);
  return new RemoteFileHandle(t, path) as unknown as fsp.FileHandle;
}) as typeof fsp.open;

/** Until `out` takes more, or is closed: a closed stream never drains. */
function drained(out: PassThrough): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      out.off("drain", done);
      out.off("close", done);
      resolve();
    };
    if (out.destroyed) return resolve();
    out.once("drain", done);
    out.once("close", done);
  });
}

/**
 * `createReadStream`, which is synchronous: a remote path becomes a stream
 * that fills once the route is known. A reader that goes away (a video
 * player seeking) stops the read where the file is.
 */
export function createReadStream(path: any, options?: any): nodeFs.ReadStream {
  if (!router || typeof path !== "string") return nodeFs.createReadStream(path, options);
  const out = new PassThrough();
  const gone = new AbortController();
  out.once("close", () => gone.abort());
  void (async () => {
    try {
      const t = await route(path);
      if (out.destroyed) return;
      if (!t) {
        const local = nodeFs.createReadStream(path, options);
        local.on("error", (e) => out.destroy(e));
        gone.signal.addEventListener("abort", () => local.destroy(), { once: true });
        local.pipe(out);
        return;
      }
      const start = typeof options === "object" ? options?.start : undefined;
      const end = typeof options === "object" ? options?.end : undefined;
      const length = end !== undefined ? end - (start ?? 0) + 1 : undefined;
      // No deadline: the reader sets the pace, and a paused video or a large
      // download outlasts any. It ends with the reader, or with the link.
      const { stream, result } = readRemote(t, start, length, { signal: gone.signal, deadlineMs: 0 });
      result.catch((e) => out.destroy(asFsError(e)));
      for await (const chunk of stream) {
        if (out.destroyed) return;
        if (!out.write(chunk)) await drained(out);
      }
      out.end();
    } catch (e) {
      out.destroy(asFsError(e));
    }
  })();
  Object.assign(out, { path, bytesRead: 0, pending: false, close: (cb?: () => void) => (out.destroy(), cb?.()) });
  return out as unknown as nodeFs.ReadStream;
}

/**
 * `createWriteStream` for a remote path: everything written goes up one
 * `fs.write`. A `Writable` whose `final` waits for the node's answer, so
 * `finish` and `close` mean the bytes are on the node -- the same promise a
 * local stream gives.
 */
export function createWriteStream(path: any, options?: any): nodeFs.WriteStream {
  if (!router || typeof path !== "string") return nodeFs.createWriteStream(path, options);
  const feed = new PassThrough();
  let done: Promise<void> | null = null;
  const start = () =>
    (done ??= (async () => {
      const t = await route(path);
      if (!t) {
        const local = nodeFs.createWriteStream(path, options);
        await pipelineLocal(feed, local);
        return;
      }
      await writeRemote(t, Readable.from(feed), { append: typeof options === "object" && options?.flags === "a" });
    })());
  let bytesWritten = 0;
  const out = new Writable({
    write(chunk: Buffer, _enc, cb) {
      // A failed remote write may never drain the feed. Fail the pending writer too.
      if (!done) void start().catch((error: unknown) => out.destroy(asFsError(error)));
      bytesWritten += chunk.length;
      if (feed.write(chunk)) cb();
      else feed.once("drain", () => cb());
    },
    final(cb) {
      const work = start();
      feed.end();
      work.then(
        () => cb(),
        (e: unknown) => cb(asFsError(e)),
      );
    },
    destroy(error, cb) {
      feed.destroy(error ?? undefined);
      cb(error);
    },
  });
  Object.defineProperty(out, "bytesWritten", { get: () => bytesWritten });
  Object.assign(out, { path, pending: false });
  return out as unknown as nodeFs.WriteStream;
}

async function pipelineLocal(from: PassThrough, to: nodeFs.WriteStream): Promise<void> {
  const { pipeline } = await import("node:stream/promises");
  await pipeline(from, to);
}

export async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Disk use of a path: one call on a node, a walk locally. */
export async function du(path: string): Promise<number> {
  const t = await route(path);
  if (!t) {
    const { diskUsage } = await import("./serve.js");
    return diskUsage(path);
  }
  return (await remote(() => t.channel.call("fs.du", { path: t.rel }))).bytes;
}

/** Whether a path is on a headless node right now: for the few callers that must know. */
export async function isRemotePath(path: string): Promise<boolean> {
  return (await route(path)) !== null;
}

/** The route of a path, for callers that talk to the node directly (git, processes). */
export function routeOf(path: string): Promise<RemoteTarget | null> {
  return route(path);
}

/** The first of several paths that routes to a node, with that path. */
export async function routeOfAny(paths: readonly string[]): Promise<{ path: string; target: RemoteTarget } | null> {
  if (!router) return null;
  for (const path of paths) {
    if (typeof path !== "string" || !path.startsWith("/")) continue;
    const target = await route(path);
    if (target) return { path, target };
  }
  return null;
}

/** Main's workspace root, as a routed path shows it: the path without its relative tail. */
export function rootOfRoute(path: string, target: RemoteTarget): string {
  const root = path.slice(0, path.length - target.rel.length);
  return root.endsWith("/") ? root.slice(0, -1) : root;
}

/** Writes main's root as the node's placeholder, everywhere a value holds it. */
export function toNodePaths(value: string, mainRoot: string, token = "@@UCCH_ROOT@@"): string {
  if (value === mainRoot) return token;
  return value.split(mainRoot + "/").join(token + "/");
}

export { NodeCallError };

/** The `node:fs` constants, re-exported so a migrated module needs one import. */
export const constants = nodeFs.constants;
