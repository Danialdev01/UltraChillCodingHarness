import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

/** Output comes a line at a time; it is kept, and sent on, in pieces of at least this. */
const BLOCK = 16 * 1024;

interface Block {
  bytes: Buffer;
  used: number;
}

/**
 * One output stream of a process, kept until main has it (plan17 D3).
 *
 * Bytes are addressed by their place in the whole stream, so a link that
 * comes back reads on from the exact byte where the last one stopped. The
 * newest part is in memory; past `memoryBytes` it goes to a file, and past
 * `capBytes` `append` waits, which holds the process back rather than losing
 * anything.
 *
 * One writer and one reader at a time.
 */
export class RunSpool {
  /** The first byte still kept: main confirmed all before it. */
  private base = 0;
  private total = 0;
  private ended = false;
  private memory: Block[] = [];
  private memoryStart = 0;
  /** What the file holds, as places in the stream; equal when it holds nothing. */
  private fileStart = 0;
  private fileEnd = 0;
  private file: FileHandle | null = null;
  private io: Promise<unknown> = Promise.resolve();
  private readonly waiters = new Set<() => void>();

  constructor(private readonly options: { path: string; capBytes?: number; memoryBytes?: number }) {}

  get end(): number {
    return this.total;
  }

  get start(): number {
    return this.base;
  }

  private wake(): void {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const w of waiters) w();
  }

  private changed(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      this.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted) done();
    });
  }

  /** Adds output; resolves once there is room for more. */
  async append(chunk: Buffer): Promise<void> {
    if (this.ended || chunk.length === 0) return;
    const last = this.memory.at(-1);
    // Written behind what was handed out before, never over it.
    if (last && last.bytes.length - last.used >= chunk.length) last.used += chunk.copy(last.bytes, last.used);
    else if (chunk.length >= BLOCK) this.memory.push({ bytes: chunk, used: chunk.length });
    else {
      const bytes = Buffer.allocUnsafe(BLOCK);
      this.memory.push({ bytes, used: chunk.copy(bytes) });
    }
    this.total += chunk.length;
    this.wake();
    if (this.total - Math.max(this.memoryStart, this.base) > (this.options.memoryBytes ?? 2 * 1024 * 1024)) await this.spill();
    while (!this.ended && this.total - this.base > (this.options.capBytes ?? 64 * 1024 * 1024)) await this.changed();
  }

  /** No more output comes. */
  finish(): void {
    this.ended = true;
    this.wake();
  }

  private spill(): Promise<void> {
    const work = async () => {
      const bytes = Buffer.concat(this.memory.map((b) => b.bytes.subarray(0, b.used)));
      const from = this.memoryStart;
      if (bytes.length === 0) return;
      if (!this.file) {
        await mkdir(dirname(this.options.path), { recursive: true, mode: 0o700 });
        this.file = await open(this.options.path, "w+", 0o600);
      }
      if (this.fileStart === this.fileEnd) {
        await this.file.truncate(0);
        this.fileStart = this.fileEnd = from;
      }
      await this.file.write(bytes, 0, bytes.length, from - this.fileStart);
      this.fileEnd = from + bytes.length;
      // Whatever `trim` dropped meanwhile is in the file as well; nothing was added, as there is one writer.
      this.memory = [];
      this.memoryStart = this.fileEnd;
    };
    const next = this.io.then(work);
    this.io = next.catch(() => {});
    return next;
  }

  /** Main has every byte before `offset`. */
  trim(offset: number): void {
    if (offset <= this.base) return;
    this.base = Math.min(offset, this.total);
    // The last block stays: the next line goes into the rest of it.
    while (this.memory.length > 1 && this.memoryStart + this.memory[0]!.used <= this.base) this.memoryStart += this.memory.shift()!.used;
    if (this.fileEnd > this.fileStart && this.base >= this.fileEnd) {
      this.io = this.io.then(async () => {
        if (!this.file || this.base < this.fileEnd) return;
        this.fileStart = this.fileEnd = this.memoryStart;
        await this.file.truncate(0);
      }).catch(() => {});
    }
    this.wake();
  }

  /** The bytes from `offset` on, as many as are at hand; waits for some, and is null at the end or on abort. */
  async read(offset: number, signal?: AbortSignal, max = 256 * 1024): Promise<Buffer | null> {
    for (;;) {
      if (signal?.aborted) return null;
      if (offset < this.base) throw new Error(`output before ${this.base} is gone`);
      if (offset < this.total) {
        if (offset >= this.memoryStart) return this.fromMemory(offset, max);
        await this.io;
        if (offset >= this.memoryStart) continue;
        if (!this.file || offset < this.fileStart || offset >= this.fileEnd) throw new Error(`output at ${offset} is gone`);
        const buffer = Buffer.alloc(Math.min(max, this.fileEnd - offset));
        const { bytesRead } = await this.file.read(buffer, 0, buffer.length, offset - this.fileStart);
        return buffer.subarray(0, bytesRead);
      }
      if (this.ended) return null;
      await this.changed(signal);
      // Lines come in bursts: those of this one go together.
      await nextTurn();
    }
  }

  private fromMemory(offset: number, max: number): Buffer {
    let at = this.memoryStart;
    for (const { bytes, used } of this.memory) {
      if (offset < at + used) return bytes.subarray(offset - at, Math.min(used, offset - at + max));
      at += used;
    }
    throw new Error(`output at ${offset} is gone`);
  }

  async dispose(): Promise<void> {
    this.finish();
    await this.io;
    await this.file?.close().catch(() => {});
    this.file = null;
    this.memory = [];
    await rm(this.options.path, { force: true });
  }
}
