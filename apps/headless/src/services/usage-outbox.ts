import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DeviceUsageRow, type UsageDay } from "@ucch/protocol";

/**
 * Native usage upload (plan14 §4): the device's local server writes the same
 * `usage_days` records as main; this rolls each day up into rows per day,
 * model and project, queues them in a persisted outbox and uploads them to
 * main (`usage.upload`) whenever the link is up.
 *
 * Main replaces a row by `(node, day, model, project)`, so an upload is
 * idempotent: a row sent twice, or re-sent after a lost ack, counts once.
 * The outbox relies on that too: a newer row for the same key replaces the
 * queued one, so a day rewritten every hour while offline queues one row.
 */

/** Main takes at most this many rows per call (`usage.upload` in the protocol). */
export const UPLOAD_BATCH = 5000;
/** The outbox holds without limit up to 1 GiB, then keeps the newest (plan14 §4). */
export const OUTBOX_CAP_BYTES = 1024 ** 3;

export interface RollUpOptions {
  /** Keys project ids into an opaque, per-device stable key; the node id is a good secret. */
  secret: string;
  /** True for projects whose owner allows their names to go to main. Default: none. */
  allowName?: (projectId: string) => boolean;
}

/** An opaque project key: the same project always maps to the same key on one device. */
export function projectKeyOf(secret: string, projectId: string): string {
  return createHmac("sha256", secret).update(projectId).digest("hex").slice(0, 32);
}

/** One day's records (any number of people) as `usage.upload` rows, one per model and project. */
export function rollUpUsageDays(days: readonly UsageDay[], options: RollUpOptions): DeviceUsageRow[] {
  const rows = new Map<string, DeviceUsageRow & { sessionIds: Set<string> }>();
  for (const day of days) {
    const names = new Map(day.breakdown.projects.map((p) => [p.id, p.name]));
    for (const session of day.breakdown.sessions) {
      for (const m of session.models) {
        const model = m.model ?? "unknown";
        const projectKey = projectKeyOf(options.secret, session.projectId);
        const key = `${day.day}\0${model}\0${projectKey}`;
        let row = rows.get(key);
        if (!row) {
          const name = options.allowName?.(session.projectId) ? (names.get(session.projectId) ?? null) : null;
          row = { day: day.day, model, projectKey, projectName: name?.slice(0, 200) ?? null, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, timeSpentMs: 0, sessions: 0, sessionIds: new Set() };
          rows.set(key, row);
        }
        row.requests += m.requests;
        row.inputTokens += m.inputTokens;
        row.outputTokens += m.outputTokens;
        row.cacheReadTokens += m.cacheReadTokens;
        row.cacheWriteTokens += m.cacheWriteTokens;
        row.costUsd += m.costUsd;
        row.timeSpentMs += m.timeSpentMs;
        row.sessionIds.add(session.id);
      }
    }
  }
  return [...rows.values()].map((r) => ({
    day: r.day, model: r.model.slice(0, 128), projectKey: r.projectKey, projectName: r.projectName ?? null,
    requests: r.requests, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens, costUsd: r.costUsd, timeSpentMs: r.timeSpentMs, sessions: r.sessionIds.size,
  }));
}

interface Entry {
  seq: number;
  row: DeviceUsageRow;
  bytes: number;
}

interface OutboxFile {
  v: 1;
  nextSeq: number;
  full: boolean;
  entries: { seq: number; row: DeviceUsageRow }[];
}

export interface OutboxStatus {
  queued: number;
  bytes: number;
  /** The cap was reached and the oldest rows were dropped; cleared once the outbox empties. */
  full: boolean;
}

export type UploadCall = (rows: DeviceUsageRow[]) => Promise<unknown>;

const keyOf = (r: DeviceUsageRow) => `${r.day}\0${r.model}\0${r.projectKey}`;

export class UsageOutbox {
  private readonly entries = new Map<string, Entry>();
  private nextSeq = 1;
  private bytes = 0;
  private full = false;
  private writing: Promise<void> = Promise.resolve();
  private flushing: Promise<number> | null = null;

  constructor(
    private readonly file: string,
    private readonly options: { capBytes?: number; batch?: number; onChange?: (status: OutboxStatus) => void } = {},
  ) {}

  /** Reads what a previous run left; a missing or unreadable file is an empty outbox. */
  async load(): Promise<void> {
    const raw = await readFile(this.file, "utf8").catch(() => null);
    if (!raw) return;
    let data: OutboxFile;
    try {
      data = JSON.parse(raw) as OutboxFile;
    } catch {
      return;
    }
    if (data?.v !== 1 || !Array.isArray(data.entries)) return;
    this.entries.clear();
    this.bytes = 0;
    for (const e of [...data.entries].sort((a, b) => a.seq - b.seq)) {
      const parsed = DeviceUsageRow.safeParse(e.row);
      if (!parsed.success || !Number.isInteger(e.seq)) continue;
      this.put(e.seq, parsed.data);
    }
    this.nextSeq = Math.max(data.nextSeq | 0, ...[...this.entries.values()].map((e) => e.seq + 1), 1);
    this.full = !!data.full && this.entries.size > 0;
  }

  status(): OutboxStatus {
    return { queued: this.entries.size, bytes: this.bytes, full: this.full };
  }

  /** In upload order: oldest first. */
  rows(): DeviceUsageRow[] {
    return [...this.entries.values()].sort((a, b) => a.seq - b.seq).map((e) => e.row);
  }

  /** Queues rows, newest last; a row with a queued key replaces it. Persists before resolving. */
  async enqueue(rows: readonly DeviceUsageRow[]): Promise<void> {
    if (rows.length === 0) return;
    for (const row of rows) this.put(this.nextSeq++, row);
    this.trim();
    await this.persist();
  }

  /**
   * Uploads everything queued, oldest first, in batches. A row is removed only
   * after main acknowledged it and only if it was not replaced meanwhile. Stops
   * at the first failure and leaves the rest queued. Returns rows uploaded.
   * One flush runs at a time; a second call joins it.
   */
  flush(upload: UploadCall): Promise<number> {
    this.flushing ??= this.drain(upload).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async drain(upload: UploadCall): Promise<number> {
    let sent = 0;
    const batch = this.options.batch ?? UPLOAD_BATCH;
    // Rows queued while a batch is in flight carry a higher seq: they go in a later batch.
    let after = 0;
    for (;;) {
      const next = [...this.entries.values()].filter((e) => e.seq > after).sort((a, b) => a.seq - b.seq).slice(0, batch);
      if (next.length === 0) break;
      await upload(next.map((e) => e.row));
      for (const e of next) {
        const key = keyOf(e.row);
        if (this.entries.get(key)?.seq === e.seq) this.remove(key);
      }
      after = next[next.length - 1]!.seq;
      sent += next.length;
      if (this.entries.size === 0) this.full = false;
      await this.persist();
    }
    return sent;
  }

  private put(seq: number, row: DeviceUsageRow): void {
    const key = keyOf(row);
    this.remove(key);
    const bytes = JSON.stringify(row).length + 24;
    this.entries.set(key, { seq, row, bytes });
    this.bytes += bytes;
  }

  private remove(key: string): void {
    const old = this.entries.get(key);
    if (!old) return;
    this.entries.delete(key);
    this.bytes -= old.bytes;
  }

  /** Over the cap: drops the oldest rows until it fits, and says so. */
  private trim(): void {
    const cap = this.options.capBytes ?? OUTBOX_CAP_BYTES;
    if (this.bytes <= cap) return;
    for (const e of [...this.entries.values()].sort((a, b) => a.seq - b.seq)) {
      if (this.bytes <= cap) break;
      this.remove(keyOf(e.row));
      this.full = true;
    }
  }

  /** Writes the outbox whole, atomically (temp file and rename), one write at a time. */
  private persist(): Promise<void> {
    const snapshot: OutboxFile = { v: 1, nextSeq: this.nextSeq, full: this.full, entries: [...this.entries.values()].sort((a, b) => a.seq - b.seq).map(({ seq, row }) => ({ seq, row })) };
    const status = this.status();
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
      await rename(tmp, this.file);
    };
    this.writing = this.writing.then(write, write);
    this.options.onChange?.(status);
    return this.writing;
  }
}

/**
 * Drives the outbox: uploads when the link comes up and after each enqueue,
 * and retries a failed upload after `retryMs` while the link stays up.
 */
export class UsageUploader {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly outbox: UsageOutbox,
    private readonly options: { upload: () => UploadCall | null; retryMs?: number; log?: (m: string) => void; rollUp: RollUpOptions | (() => RollUpOptions | null) },
  ) {}

  /** A day's records from the local server: rolled up, queued, and sent if online. */
  async report(days: readonly UsageDay[]): Promise<void> {
    const opts = typeof this.options.rollUp === "function" ? this.options.rollUp() : this.options.rollUp;
    if (!opts) return;
    await this.outbox.enqueue(rollUpUsageDays(days, opts));
    void this.kick();
  }

  /** Uploads what is queued now, if the link is up. Never throws. */
  async kick(): Promise<number> {
    const upload = this.options.upload();
    if (!upload) return 0;
    try {
      return await this.outbox.flush(upload);
    } catch (error) {
      this.options.log?.(`usage upload: ${(error as Error).message}; retrying`);
      this.schedule();
      return 0;
    }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.kick();
    }, this.options.retryMs ?? 30_000);
    this.timer.unref?.();
  }
}
