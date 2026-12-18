import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, realpath, stat, symlink, copyFile, chmod, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";

/**
 * A small tar (ustar + PAX) writer and reader for the app-layer tarball,
 * gzip-compressed. Plan 14 names `app-<sha>.tar.zst`; Node has gzip built in
 * and zstd only behind a flag on some versions, so the app layer is a
 * `.tar.gz` and no dependency is added. Only what the layer needs is
 * supported: regular files, directories and symlinks, with names of any
 * length (PAX `path` / `linkpath`, and GNU `L`/`K` when reading).
 *
 * The reader is hostile-input safe: every entry must land inside the target
 * directory (no absolute names, no `..`, no symlink pointing outside), and
 * symlinks are made after every file so a link can never be written through.
 */

const BLOCK = 512;

export interface TarEntryInfo {
  name: string;
  type: "file" | "dir" | "symlink";
  size: number;
}

// --- writing -----------------------------------------------------------------

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: string, type: string, size: number, mode: number, linkname = ""): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name.slice(0, 100), 0, "utf8");
  block.write(octal(mode & 0o7777, 8), 100, "ascii");
  block.write(octal(0, 8), 108, "ascii"); // uid
  block.write(octal(0, 8), 116, "ascii"); // gid
  block.write(octal(size, 12), 124, "ascii");
  block.write(octal(0, 12), 136, "ascii"); // mtime: fixed, so builds are reproducible
  block.write("        ", 148, "ascii"); // checksum placeholder
  block.write(type, 156, "ascii");
  block.write(linkname.slice(0, 100), 157, "utf8");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 7) + " ", 148, "ascii");
  return block;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
}

function padding(size: number): Buffer {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest);
}

/** The header blocks for one entry, with a PAX header first when a name does not fit ustar. */
function headersFor(name: string, type: string, size: number, mode: number, linkname = ""): Buffer[] {
  const long = Buffer.byteLength(name) > 99 || Buffer.byteLength(linkname) > 99;
  if (!long) return [header(name, type, size, mode, linkname)];
  let records = paxRecord("path", name);
  if (linkname) records += paxRecord("linkpath", linkname);
  const body = Buffer.from(records, "utf8");
  return [header("././@PaxHeader", "x", body.length, 0o644), body, padding(body.length), header(name, type, size, mode, linkname)];
}

/** A relative, `/`-separated link target that stays inside `root`, or null. */
function linkInside(root: string, linkPath: string, target: string): string | null {
  const absolute = isAbsolute(target) ? target : resolve(dirname(linkPath), target);
  const fromRoot = relative(root, absolute);
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) return null;
  return relative(dirname(linkPath), absolute).split(sep).join("/") || ".";
}

/**
 * Packs `sourceDir` into a gzip tarball at `outFile`. Entries are sorted, so
 * the same tree gives the same bytes. Absolute symlinks (Windows junctions)
 * inside the tree are rewritten relative; links that leave it are refused.
 */
export async function packTarGz(sourceDir: string, outFile: string): Promise<{ entries: number }> {
  const root = resolve(sourceDir);
  const gzip = createGzip({ level: 9 });
  const done = pipeline(gzip, createWriteStream(outFile));
  const write = async (chunk: Buffer): Promise<void> => {
    if (!gzip.write(chunk)) await once(gzip, "drain");
  };
  let entries = 0;

  const walk = async (dir: string): Promise<void> => {
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      const full = join(dir, name);
      const rel = relative(root, full).split(sep).join("/");
      const info = await lstat(full);
      entries += 1;
      if (info.isSymbolicLink()) {
        const target = linkInside(root, full, await readlink(full));
        if (target === null) throw new Error(`symlink leaves the layer: ${rel}`);
        for (const block of headersFor(rel, "2", 0, 0o777, target)) await write(block);
      } else if (info.isDirectory()) {
        for (const block of headersFor(`${rel}/`, "5", 0, info.mode | 0o755)) await write(block);
        await walk(full);
      } else if (info.isFile()) {
        for (const block of headersFor(rel, "0", info.size, info.mode)) await write(block);
        for await (const chunk of createReadStream(full)) await write(chunk as Buffer);
        await write(padding(info.size));
      }
    }
  };

  try {
    await walk(root);
    await write(Buffer.alloc(BLOCK * 2));
    gzip.end();
    await done;
  } catch (error) {
    gzip.destroy();
    await done.catch(() => {});
    throw error;
  }
  return { entries };
}

// --- reading -----------------------------------------------------------------

function readString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? length : end).toString("utf8");
}

function readOctal(block: Buffer, start: number, length: number): number {
  const text = readString(block, start, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("corrupt tar header");
  return Number.parseInt(text, 8);
}

function checksumOk(block: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 32 : block[i]!;
  return sum === readOctal(block, 148, 8);
}

function parsePax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(body.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isFinite(length) || length <= 0) throw new Error("corrupt pax header");
    const record = body.subarray(space + 1, offset + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return out;
}

/** The safe destination for an entry name, or an error. */
export function safeEntryPath(root: string, name: string): string {
  const clean = name.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (clean === "" || clean === ".") return root;
  if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) throw new Error(`absolute path in tarball: ${name}`);
  if (clean.split("/").some((part) => part === "..")) throw new Error(`path escapes the tarball: ${name}`);
  const dest = resolve(root, clean);
  const rel = relative(root, dest);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path escapes the tarball: ${name}`);
  return dest;
}

type Mode = "header" | "data" | "pax" | "longname" | "longlink" | "skip" | "end";

/** The stateful tar parser: feed it chunks, it writes files into `root`. */
class Extractor extends Writable {
  readonly #root: string;
  #buffer: Buffer = Buffer.alloc(0);
  #mode: Mode = "header";
  #remaining = 0;
  #pad = 0;
  #meta: Buffer = Buffer.alloc(0);
  #pax: Record<string, string> = {};
  #longName: string | null = null;
  #longLink: string | null = null;
  #file: FileHandle | null = null;
  readonly links: { path: string; target: string }[] = [];
  readonly entries: TarEntryInfo[] = [];

  constructor(root: string) {
    super();
    this.#root = root;
  }

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    this.#drain().then(() => callback(), (error: Error) => callback(error));
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.#mode !== "end" && (this.#mode !== "header" || this.#buffer.length > 0)) {
      callback(new Error("tarball is truncated"));
      return;
    }
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    const file = this.#file;
    this.#file = null;
    if (file) file.close().then(() => callback(error), () => callback(error));
    else callback(error);
  }

  async #drain(): Promise<void> {
    for (;;) {
      if (this.#mode === "end") {
        this.#buffer = Buffer.alloc(0);
        return;
      }
      if (this.#mode === "header") {
        if (this.#buffer.length < BLOCK) return;
        const block = this.#buffer.subarray(0, BLOCK);
        this.#buffer = this.#buffer.subarray(BLOCK);
        await this.#header(block);
        continue;
      }
      // Data of some kind, then the padding to the next block.
      if (this.#remaining > 0) {
        if (this.#buffer.length === 0) return;
        const take = Math.min(this.#remaining, this.#buffer.length);
        const piece = this.#buffer.subarray(0, take);
        this.#buffer = this.#buffer.subarray(take);
        this.#remaining -= take;
        if (this.#mode === "data" && this.#file) await this.#file.write(piece);
        else if (this.#mode !== "skip" && this.#mode !== "data") this.#meta = Buffer.concat([this.#meta, piece]);
        if (this.#remaining > 0) return;
      }
      if (this.#pad > 0) {
        const take = Math.min(this.#pad, this.#buffer.length);
        this.#buffer = this.#buffer.subarray(take);
        this.#pad -= take;
        if (this.#pad > 0) return;
      }
      await this.#finishEntry();
    }
  }

  async #finishEntry(): Promise<void> {
    if (this.#mode === "data" && this.#file) {
      await this.#file.close();
      this.#file = null;
    } else if (this.#mode === "pax") {
      this.#pax = parsePax(this.#meta);
    } else if (this.#mode === "longname") {
      this.#longName = this.#meta.toString("utf8").replace(/\0+$/, "");
    } else if (this.#mode === "longlink") {
      this.#longLink = this.#meta.toString("utf8").replace(/\0+$/, "");
    }
    this.#meta = Buffer.alloc(0);
    this.#mode = "header";
  }

  #expect(mode: Mode, size: number): void {
    this.#mode = mode;
    this.#remaining = size;
    this.#pad = size % BLOCK === 0 ? 0 : BLOCK - (size % BLOCK);
  }

  async #header(block: Buffer): Promise<void> {
    if (block.every((byte) => byte === 0)) {
      this.#mode = "end";
      return;
    }
    if (!checksumOk(block)) throw new Error("corrupt tar header (checksum)");
    const type = String.fromCharCode(block[156] || 48);
    const size = readOctal(block, 124, 12);
    if (type === "x") return this.#expect("pax", size);
    if (type === "g") return this.#expect("skip", size);
    if (type === "L") return this.#expect("longname", size);
    if (type === "K") return this.#expect("longlink", size);

    const prefix = readString(block, 345, 155);
    const base = readString(block, 0, 100);
    const name = this.#pax.path ?? this.#longName ?? (prefix ? `${prefix}/${base}` : base);
    const linkname = this.#pax.linkpath ?? this.#longLink ?? readString(block, 157, 100);
    const mode = readOctal(block, 100, 8);
    this.#pax = {};
    this.#longName = null;
    this.#longLink = null;

    const dest = safeEntryPath(this.#root, name);
    if (type === "5") {
      this.entries.push({ name, type: "dir", size: 0 });
      await mkdir(dest, { recursive: true });
      return this.#expect("skip", 0);
    }
    if (type === "2") {
      this.entries.push({ name, type: "symlink", size: 0 });
      const absolute = resolve(dirname(dest), linkname);
      const rel = relative(this.#root, absolute);
      if (isAbsolute(linkname) || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`symlink leaves the tarball: ${name}`);
      this.links.push({ path: dest, target: linkname });
      return this.#expect("skip", 0);
    }
    if (type === "0" || type === "7") {
      this.entries.push({ name, type: "file", size });
      await mkdir(dirname(dest), { recursive: true });
      this.#file = await open(dest, "wx", (mode & 0o777) | 0o600);
      return this.#expect("data", size);
    }
    // Hard links, devices, FIFOs: never in an app layer.
    throw new Error(`unsupported tar entry type "${type}": ${name}`);
  }
}

/** Makes a symlink, as a junction for folders on Windows, or a copy where links are not allowed. */
async function makeLink(root: string, path: string, target: string): Promise<void> {
  const absolute = resolve(dirname(path), target);
  // A link whose real target is outside (through another link) is refused too.
  const real = await realpath(absolute).catch(() => absolute);
  const realRoot = await realpath(root);
  const rel = relative(realRoot, real);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`symlink leaves the tarball: ${path}`);
  await mkdir(dirname(path), { recursive: true });
  const isDir = await stat(absolute).then((info) => info.isDirectory(), () => false);
  if (process.platform === "win32") {
    if (isDir) return symlink(absolute, path, "junction");
    try {
      await symlink(target, path, "file");
    } catch {
      await copyFile(absolute, path);
    }
    return;
  }
  await symlink(target, path);
}

/**
 * Unpacks the gzip tarball `file` into `destDir`, which must exist and be
 * empty. Throws on anything unsafe or truncated; the caller unpacks into a
 * temp dir and renames it, so a failure leaves nothing half-written behind.
 */
export async function extractTarGz(file: string, destDir: string): Promise<TarEntryInfo[]> {
  const root = resolve(destDir);
  const extractor = new Extractor(root);
  await pipeline(createReadStream(file), createGunzip(), extractor);
  // Shallow links first, so a link to a linked folder resolves.
  const links = [...extractor.links].sort((a, b) => a.path.length - b.path.length);
  for (const link of links) await makeLink(root, link.path, link.target);
  for (const entry of extractor.entries) {
    if (entry.type === "file") {
      const path = safeEntryPath(root, entry.name);
      // Group/other write bits are never kept.
      const info = await stat(path);
      await chmod(path, info.mode & 0o755);
    }
  }
  return extractor.entries;
}
