import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { PassThrough, Readable, type Writable } from "node:stream";
import { createDeflateRaw, createInflateRaw, crc32 } from "node:zlib";
import { z } from "zod";

/**
 * The `.ucchws` workspace backup (plan10 H1, H2): a plain zip anyone can open,
 * holding a workspace's settings, knowledge, notes and resources -- never a
 * project's code -- with a `manifest.json` that lists every other entry's size
 * and sha256.
 *
 *   manifest.json        written last; `files` checks everything else
 *   workspace.json       name, logo, policy, agent settings, members by email
 *   projects.json        how to re-clone each project, and its settings
 *   knowledge/<base>/    documents.json, originals/<doc>, blobs/<doc>.txt|.graph.json
 *   notes/notes.json     notes, links, tags; notes/ydocs/<note>.bin
 *   resources/…          the built-in resource store's files
 *   stores.json          S3 resource stores, config only
 *   profiles.json        agent profile labels, never tokens
 *   secrets.enc          everything secret, under a passphrase (absent without one)
 *
 * The zip is written as it goes: each entry streams through deflate with a
 * data descriptor after it, so main never holds a whole file. No zip64: one
 * backup stays under 4 GiB and 65,535 entries.
 */

export const UCCHWS_FORMAT = "ucchws";
export const UCCHWS_VERSION = 1;
const ZIP_LIMIT = 0xffff_ffff;

// -- Manifest ------------------------------------------------------------------------

export const ManifestFile = z.object({ path: z.string(), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export type ManifestFile = z.infer<typeof ManifestFile>;

export const Manifest = z.object({
  format: z.literal(UCCHWS_FORMAT),
  formatVersion: z.literal(UCCHWS_VERSION),
  exportedAt: z.string(),
  ucchVersion: z.string(),
  sourceNode: z.object({ id: z.string(), name: z.string() }),
  workspace: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  counts: z.record(z.number().int().nonnegative()),
  /** `omitted` when no passphrase was given: the file then holds no secret at all. */
  secrets: z.enum(["included", "omitted"]),
  files: z.array(ManifestFile),
});
export type Manifest = z.infer<typeof Manifest>;

/** A name inside the archive is relative, `/`-separated and never climbs out. */
export function safeEntryName(name: string): boolean {
  if (!name || name.length > 1024 || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  return name.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

// -- Writer ---------------------------------------------------------------------------

function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getFullYear());
  return {
    time: (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  };
}

export class ZipTooLargeError extends Error {
  constructor() {
    super("a backup is limited to 4 GiB and 65,535 files");
  }
}

/** A zip written to a stream, one entry at a time, with backpressure. */
export class ZipWriter {
  private offset = 0;
  private readonly central: Buffer[] = [];
  private count = 0;
  private readonly stamp = dosDateTime(new Date());
  /** Every entry written but the manifest: what `manifest.files` lists. */
  readonly files: ManifestFile[] = [];

  constructor(private readonly out: Writable) {}

  private write(chunk: Buffer): Promise<void> {
    this.offset += chunk.length;
    if (this.offset > ZIP_LIMIT) return Promise.reject(new ZipTooLargeError());
    if (this.out.write(chunk)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        this.out.off("error", fail);
        resolve();
      };
      const fail = (e: Error) => {
        this.out.off("drain", done);
        reject(e);
      };
      this.out.once("drain", done);
      this.out.once("error", fail);
    });
  }

  /** Adds an entry from bytes or a stream; returns its size and sha256. */
  async add(name: string, source: Buffer | string | Readable | AsyncIterable<Buffer>, options: { listed?: boolean } = {}): Promise<ManifestFile> {
    if (!safeEntryName(name)) throw new Error(`bad entry name ${JSON.stringify(name)}`);
    if (this.count >= 0xffff) throw new ZipTooLargeError();
    const nameBytes = Buffer.from(name, "utf8");
    const localOffset = this.offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6); // data descriptor follows; UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(this.stamp.time, 10);
    local.writeUInt16LE(this.stamp.date, 12);
    // crc and sizes are in the descriptor
    local.writeUInt16LE(nameBytes.length, 26);
    await this.write(Buffer.concat([local, nameBytes]));

    const hash = createHash("sha256");
    let crc = 0;
    let size = 0;
    let compressed = 0;
    const deflate = createDeflateRaw({ level: 6 });
    const pump = (async () => {
      for await (const chunk of deflate as AsyncIterable<Buffer>) {
        compressed += chunk.length;
        await this.write(chunk);
      }
    })();
    const input: AsyncIterable<Buffer> | Iterable<Buffer> =
      typeof source === "string" ? [Buffer.from(source, "utf8")] : Buffer.isBuffer(source) ? [source] : (source as AsyncIterable<Buffer>);
    try {
      for await (const raw of input) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
        hash.update(chunk);
        crc = crc32(chunk, crc);
        size += chunk.length;
        if (size > ZIP_LIMIT) throw new ZipTooLargeError();
        if (!deflate.write(chunk)) await new Promise<void>((r) => deflate.once("drain", r));
      }
      deflate.end();
      await pump;
    } catch (e) {
      deflate.destroy();
      await pump.catch(() => {});
      throw e;
    }

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressed, 8);
    descriptor.writeUInt32LE(size, 12);
    await this.write(descriptor);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0808, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(this.stamp.time, 12);
    header.writeUInt16LE(this.stamp.date, 14);
    header.writeUInt32LE(crc >>> 0, 16);
    header.writeUInt32LE(compressed, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt32LE(localOffset, 42);
    this.central.push(header, nameBytes);
    this.count++;
    const file = { path: name, size, sha256: hash.digest("hex") };
    if (options.listed !== false) this.files.push(file);
    return file;
  }

  /** Writes the central directory. The stream is left open for the caller to end. */
  async finish(): Promise<void> {
    const directory = Buffer.concat(this.central);
    const start = this.offset;
    await this.write(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.count, 8);
    end.writeUInt16LE(this.count, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(start, 16);
    await this.write(end);
  }
}

// -- Reader -----------------------------------------------------------------------------

interface ReaderEntry {
  method: number;
  size: number;
  compressed: number;
  local: number;
}

/** A zip on disk, read through its central directory: nothing is loaded whole. */
export class ZipReader {
  private constructor(
    private readonly path: string,
    private readonly entries: Map<string, ReaderEntry>,
  ) {}

  static async open(path: string): Promise<ZipReader> {
    const fh = await open(path, "r");
    try {
      const { size } = await fh.stat();
      const tailLength = Math.min(size, 65_557);
      const tail = Buffer.alloc(tailLength);
      await fh.read(tail, 0, tailLength, size - tailLength);
      let eocd = -1;
      for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x06054b50) {
          eocd = i;
          break;
        }
      }
      if (eocd < 0) throw new Error("not a zip file");
      const count = tail.readUInt16LE(eocd + 10);
      const dirSize = tail.readUInt32LE(eocd + 12);
      const dirStart = tail.readUInt32LE(eocd + 16);
      if (dirStart + dirSize > size) throw new Error("the zip's directory is cut off");
      const dir = Buffer.alloc(dirSize);
      await fh.read(dir, 0, dirSize, dirStart);
      const entries = new Map<string, ReaderEntry>();
      let offset = 0;
      for (let i = 0; i < count && offset + 46 <= dir.length; i++) {
        if (dir.readUInt32LE(offset) !== 0x02014b50) throw new Error("the zip's directory is damaged");
        const method = dir.readUInt16LE(offset + 10);
        const compressed = dir.readUInt32LE(offset + 20);
        const entrySize = dir.readUInt32LE(offset + 24);
        const nameLength = dir.readUInt16LE(offset + 28);
        const extraLength = dir.readUInt16LE(offset + 30);
        const commentLength = dir.readUInt16LE(offset + 32);
        const local = dir.readUInt32LE(offset + 42);
        const name = dir.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
        offset += 46 + nameLength + extraLength + commentLength;
        if (name.endsWith("/")) continue; // a folder entry another tool added
        if (!safeEntryName(name)) throw new Error(`unsafe path in the backup: ${JSON.stringify(name)}`);
        entries.set(name, { method, size: entrySize, compressed, local });
      }
      return new ZipReader(path, entries);
    } finally {
      await fh.close();
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  size(name: string): number {
    return this.entries.get(name)?.size ?? 0;
  }

  /** An entry's bytes as a stream. */
  async stream(name: string): Promise<Readable> {
    const entry = this.entries.get(name);
    if (!entry) throw Object.assign(new Error(`${name} is not in the backup`), { code: "ENOENT" });
    const fh = await open(this.path, "r");
    const header = Buffer.alloc(30);
    try {
      await fh.read(header, 0, 30, entry.local);
    } finally {
      await fh.close();
    }
    if (header.readUInt32LE(0) !== 0x04034b50) throw new Error(`${name}: damaged entry`);
    const start = entry.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    if (entry.compressed === 0) return Readable.from([]);
    const raw = createReadStream(this.path, { start, end: start + entry.compressed - 1 });
    if (entry.method === 0) return raw;
    if (entry.method !== 8) throw new Error(`${name}: unsupported compression ${entry.method}`);
    const out = new PassThrough();
    const inflate = createInflateRaw();
    raw.on("error", (e) => out.destroy(e));
    inflate.on("error", (e) => out.destroy(e));
    raw.pipe(inflate).pipe(out);
    return out;
  }

  async buffer(name: string, max = 256 * 1024 * 1024): Promise<Buffer> {
    if (this.size(name) > max) throw new Error(`${name} is larger than ${max} bytes`);
    const parts: Buffer[] = [];
    let total = 0;
    for await (const chunk of await this.stream(name)) {
      total += (chunk as Buffer).length;
      if (total > max) throw new Error(`${name} is larger than ${max} bytes`);
      parts.push(chunk as Buffer);
    }
    return Buffer.concat(parts);
  }

  async json<T>(name: string): Promise<T> {
    return JSON.parse((await this.buffer(name, 512 * 1024 * 1024)).toString("utf8")) as T;
  }

  /** The sha256 and size of an entry, read through. */
  async checksum(name: string): Promise<{ size: number; sha256: string }> {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of await this.stream(name)) {
      hash.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
    return { size, sha256: hash.digest("hex") };
  }

  /** Reads and checks the manifest, then every file it lists. Throws with what is wrong. */
  async verify(): Promise<Manifest> {
    if (!this.has("manifest.json")) throw new Error("this is not a UCCH workspace backup (no manifest.json)");
    const parsed = Manifest.safeParse(await this.json("manifest.json"));
    if (!parsed.success) {
      const raw = await this.json<{ format?: unknown; formatVersion?: unknown }>("manifest.json").catch(() => ({}) as { format?: unknown; formatVersion?: unknown });
      if (raw.format === UCCHWS_FORMAT && raw.formatVersion !== UCCHWS_VERSION) {
        throw new Error(`this backup is format version ${String(raw.formatVersion)}; this server reads version ${UCCHWS_VERSION}`);
      }
      throw new Error(`the backup's manifest is not valid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
    }
    for (const file of parsed.data.files) {
      if (!this.has(file.path)) throw new Error(`${file.path} is listed in the manifest but missing`);
      const got = await this.checksum(file.path);
      if (got.sha256 !== file.sha256 || got.size !== file.size) throw new Error(`${file.path} does not match its checksum: the file is damaged`);
    }
    return parsed.data;
  }
}

// -- Secrets (H2) -------------------------------------------------------------------------

export const SealedSecrets = z.object({
  v: z.literal(1),
  kdf: z.literal("scrypt"),
  N: z.number().int().positive(),
  r: z.number().int().positive(),
  p: z.number().int().positive(),
  salt: z.string(),
  iv: z.string(),
  ct: z.string(),
  tag: z.string(),
});
export type SealedSecrets = z.infer<typeof SealedSecrets>;

/** scrypt's cost for backups: 2^17, as plan10 H2 sets it. Tests may pass a smaller one. */
export const SCRYPT_N = 2 ** 17;

function deriveKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(passphrase.normalize("NFKC"), salt, 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (error, key) => (error ? reject(error) : resolve(key))),
  );
}

export class WrongPassphraseError extends Error {
  constructor() {
    super("The passphrase does not open this backup's secrets.");
  }
}

export async function sealSecrets(value: unknown, passphrase: string, options: { N?: number } = {}): Promise<SealedSecrets> {
  if (!passphrase) throw new Error("a passphrase is required to include secrets");
  const N = options.N ?? SCRYPT_N;
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, N, 8, 1);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("ucchws-secrets-v1"));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return { v: 1, kdf: "scrypt", N, r: 8, p: 1, salt: salt.toString("base64"), iv: iv.toString("base64"), ct: ct.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}

export async function openSecrets<T>(sealed: SealedSecrets, passphrase: string): Promise<T> {
  // Refuse a cost that would tie the server up: a file is data from outside.
  if (sealed.N > 2 ** 20 || sealed.r > 16 || sealed.p > 4) throw new Error("the backup asks for an unreasonable key-derivation cost");
  const key = await deriveKey(passphrase, Buffer.from(sealed.salt, "base64"), sealed.N, sealed.r, sealed.p);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAAD(Buffer.from("ucchws-secrets-v1"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  try {
    const plain = Buffer.concat([decipher.update(Buffer.from(sealed.ct, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as T;
  } catch {
    throw new WrongPassphraseError();
  }
}
