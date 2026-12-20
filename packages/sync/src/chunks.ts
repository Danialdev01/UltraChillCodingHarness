import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Content-addressed chunks (plan14 §3): a file's bytes travel through main
 * as fixed-size pieces named by their sha256, so the same piece is never
 * sent twice -- not for a file synced again, not for two files that share it,
 * not for two devices pushing the same change.
 */

/** 4 MiB: large enough to keep the manifest small, small enough to resume. */
export const CHUNK_SIZE = 4 * 1024 * 1024;

export interface ChunkRef {
  sha256: string;
  size: number;
}

/** A file as chunks: its own hash and size, and its pieces in order. An empty file has no pieces. */
export interface FileManifest {
  sha256: string;
  size: number;
  chunks: ChunkRef[];
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const HEX64 = /^[0-9a-f]{64}$/;
export function isSha256(value: string): boolean {
  return HEX64.test(value);
}

/** Splits bytes into chunks and describes them. */
export function chunkBytes(bytes: Uint8Array, chunkSize = CHUNK_SIZE): { manifest: FileManifest; pieces: Buffer[] } {
  if (chunkSize <= 0) throw new Error("chunk size must be positive");
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pieces: Buffer[] = [];
  for (let at = 0; at < buf.length; at += chunkSize) pieces.push(buf.subarray(at, Math.min(at + chunkSize, buf.length)));
  return {
    manifest: { sha256: sha256Hex(buf), size: buf.length, chunks: pieces.map((p) => ({ sha256: sha256Hex(p), size: p.length })) },
    pieces,
  };
}

export interface ChunkStore {
  has(sha256: string): Promise<boolean>;
  /** Stores a piece. Rejects bytes whose hash is not `sha256`. Storing a piece twice is a no-op. */
  put(sha256: string, bytes: Uint8Array): Promise<void>;
  /** The piece, or null when this store does not have it. */
  get(sha256: string): Promise<Buffer | null>;
}

function verify(sha256: string, bytes: Uint8Array): void {
  if (!isSha256(sha256)) throw new Error(`not a sha256: ${sha256}`);
  if (sha256Hex(bytes) !== sha256) throw new Error(`chunk ${sha256.slice(0, 12)} does not match its bytes`);
}

export class MemoryChunkStore implements ChunkStore {
  readonly pieces = new Map<string, Buffer>();
  /** Bytes accepted by `put` that were not already here, for tests that count transfer. */
  stored = 0;

  async has(sha256: string) {
    return this.pieces.has(sha256);
  }

  async put(sha256: string, bytes: Uint8Array) {
    verify(sha256, bytes);
    if (this.pieces.has(sha256)) return;
    this.pieces.set(sha256, Buffer.from(bytes));
    this.stored += bytes.byteLength;
  }

  async get(sha256: string) {
    return this.pieces.get(sha256) ?? null;
  }
}

/** Pieces as files under `root/<aa>/<sha256>`, written through a temporary name so a reader never sees half a piece. */
export class FsChunkStore implements ChunkStore {
  constructor(readonly root: string) {}

  private path(sha256: string): string {
    if (!isSha256(sha256)) throw new Error(`not a sha256: ${sha256}`);
    return join(this.root, sha256.slice(0, 2), sha256);
  }

  async has(sha256: string) {
    try {
      await stat(this.path(sha256));
      return true;
    } catch {
      return false;
    }
  }

  async put(sha256: string, bytes: Uint8Array) {
    verify(sha256, bytes);
    const target = this.path(sha256);
    if (await this.has(sha256)) return;
    await mkdir(join(this.root, sha256.slice(0, 2)), { recursive: true });
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, target);
  }

  async get(sha256: string) {
    try {
      return await readFile(this.path(sha256));
    } catch {
      return null;
    }
  }
}

/** The pieces of `manifest` that `store` lacks, each once. */
export async function missingChunks(store: ChunkStore, manifest: FileManifest): Promise<ChunkRef[]> {
  const seen = new Set<string>();
  const missing: ChunkRef[] = [];
  for (const c of manifest.chunks) {
    if (seen.has(c.sha256)) continue;
    seen.add(c.sha256);
    if (!(await store.has(c.sha256))) missing.push(c);
  }
  return missing;
}

/** Copies what `to` lacks of `manifest` from `from`. Returns the bytes copied. */
export async function transferChunks(from: ChunkStore, to: ChunkStore, manifest: FileManifest): Promise<number> {
  let bytes = 0;
  for (const c of await missingChunks(to, manifest)) {
    const piece = await from.get(c.sha256);
    if (!piece) throw new Error(`chunk ${c.sha256.slice(0, 12)} is missing at the source`);
    await to.put(c.sha256, piece);
    bytes += piece.length;
  }
  return bytes;
}

/** Puts a file back together from its pieces and checks the whole. */
export async function assemble(store: ChunkStore, manifest: FileManifest): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (const c of manifest.chunks) {
    const piece = await store.get(c.sha256);
    if (!piece) throw new Error(`chunk ${c.sha256.slice(0, 12)} is missing`);
    parts.push(piece);
  }
  const whole = Buffer.concat(parts);
  if (whole.length !== manifest.size || sha256Hex(whole) !== manifest.sha256) throw new Error(`file ${manifest.sha256.slice(0, 12)} did not reassemble`);
  return whole;
}
