import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, constants, link, lstat, mkdir, readdir, realpath, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { FsEntry, FsStat } from "@ucch/protocol";
import type { Handlers, HandlerContext } from "@ucch/node-link";
import { jail } from "./jail.js";

/**
 * The node side of the `fs.*` methods (plan10 B4): plain `node:fs` under the
 * jail. Main's `RemoteFs` is the other half; together they behave like the
 * `node:fs/promises` calls main's services already make.
 */

export function entryType(s: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FsEntry["type"] {
  if (s.isSymbolicLink()) return "symlink";
  if (s.isFile()) return "file";
  if (s.isDirectory()) return "dir";
  return "other";
}

export function toStat(s: Awaited<ReturnType<typeof stat>>): FsStat {
  return { name: "", type: entryType(s), size: Number(s.size), mtimeMs: Number(s.mtimeMs), mode: Number(s.mode) };
}

async function* fromInput(input: AsyncIterable<Buffer>): AsyncIterable<Buffer> {
  for await (const chunk of input) yield chunk;
}

export interface FsServeOptions {
  /** Called after every successful change, with the relative paths: the replication journal (plan10 G1). */
  onChange?: (change: { op: "put" | "rm" | "rename" | "mkdir"; path: string; to?: string }) => void;
}

export function fsHandlers(root: string, options: FsServeOptions = {}): Handlers {
  const changed = options.onChange ?? (() => {});
  return {
    "fs.read": async (p: { path: string; offset?: number; length?: number }, ctx: HandlerContext) => {
      const path = await jail(root, p.path);
      const info = await stat(path);
      if (!info.isFile()) throw Object.assign(new Error(`not a file: ${p.path}`), { code: "EISDIR" });
      const start = p.offset ?? 0;
      const end = p.length !== undefined ? start + p.length - 1 : undefined;
      const stream = createReadStream(path, { start, ...(end !== undefined ? { end } : {}), signal: ctx.signal });
      for await (const chunk of stream) await ctx.out.write(chunk as Buffer);
      return { size: Number(info.size) };
    },
    "fs.write": async (p: { path: string; mode?: number; append?: boolean; mkdirs?: boolean }, ctx: HandlerContext) => {
      const path = await jail(root, p.path);
      if (p.mkdirs) await mkdir(dirname(path), { recursive: true });
      const out = createWriteStream(path, { flags: p.append ? "a" : "w", ...(p.mode !== undefined ? { mode: p.mode } : {}) });
      await pipeline(Readable.from(fromInput(ctx.input)), out, { signal: ctx.signal });
      const size = Number((await stat(path)).size);
      changed({ op: "put", path: p.path });
      return { size };
    },
    "fs.list": async (p: { path: string }) => {
      const path = await jail(root, p.path);
      const dirents = await readdir(path, { withFileTypes: true });
      const entries: FsEntry[] = await Promise.all(
        dirents.map(async (d) => {
          const info = await lstat(`${path}${sep}${d.name}`).catch(() => null);
          return { name: d.name, type: entryType(d), size: Number(info?.size ?? 0), mtimeMs: Number(info?.mtimeMs ?? 0) };
        }),
      );
      return { entries };
    },
    "fs.stat": async (p: { path: string; follow?: boolean }) => {
      const follow = p.follow !== false;
      const path = await jail(root, p.path, { follow });
      try {
        return toStat(follow ? await stat(path) : await lstat(path));
      } catch (e) {
        if ((e as { code?: string }).code === "ENOENT") return null;
        throw e;
      }
    },
    "fs.mkdir": async (p: { path: string; recursive?: boolean }) => {
      await mkdir(await jail(root, p.path), { recursive: p.recursive ?? false });
      changed({ op: "mkdir", path: p.path });
      return {};
    },
    "fs.rm": async (p: { path: string; recursive?: boolean; force?: boolean }) => {
      await rm(await jail(root, p.path, { follow: false }), { recursive: p.recursive ?? false, force: p.force ?? false });
      changed({ op: "rm", path: p.path });
      return {};
    },
    "fs.rename": async (p: { from: string; to: string }) => {
      await rename(await jail(root, p.from, { follow: false }), await jail(root, p.to, { follow: false }));
      changed({ op: "rename", path: p.from, to: p.to });
      return {};
    },
    "fs.copy": async (p: { from: string; to: string; exclusive?: boolean }) => {
      await copyFile(await jail(root, p.from), await jail(root, p.to), p.exclusive ? constants.COPYFILE_EXCL : 0);
      changed({ op: "put", path: p.to });
      return {};
    },
    "fs.chmod": async (p: { path: string; mode: number }) => {
      await chmod(await jail(root, p.path), p.mode);
      changed({ op: "put", path: p.path });
      return {};
    },
    "fs.utimes": async (p: { path: string; atimeMs: number; mtimeMs: number }) => {
      await utimes(await jail(root, p.path), p.atimeMs / 1000, p.mtimeMs / 1000);
      return {};
    },
    "fs.link": async (p: { from: string; to: string }) => {
      await link(await jail(root, p.from), await jail(root, p.to));
      changed({ op: "put", path: p.to });
      return {};
    },
    "fs.realpath": async (p: { path: string }) => {
      const real = await realpath(await jail(root, p.path));
      const realRoot = await realpath(root);
      return { path: relative(realRoot, real).split(sep).join("/") || "." };
    },
    "fs.du": async (p: { path: string }) => ({ bytes: await diskUsage(await jail(root, p.path)) }),
  };
}

/** Bytes under a path, without following links. */
export async function diskUsage(path: string): Promise<number> {
  const info = await lstat(path).catch(() => null);
  if (!info) return 0;
  if (!info.isDirectory()) return Number(info.size);
  let total = 0;
  for (const name of await readdir(path).catch(() => [] as string[])) total += await diskUsage(`${path}${sep}${name}`);
  return total;
}
