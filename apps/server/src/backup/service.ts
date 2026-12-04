import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, type Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { z } from "zod";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import type { LinkChannel } from "@ucch/node-link";
import { exportWorkspace } from "./export.js";
import type { BackupSource } from "./source.js";

/**
 * Workspace backups (plan10 H4): made by hand or on a schedule, written to
 * main's `/data/backups`, another node, or an S3 resource store, with the
 * last N scheduled ones kept. A backup is never kept only on the server the
 * workspace lives on: losing that server would lose both.
 */

export const BackupFrequency = z.enum(["off", "daily", "weekly"]);

export const BackupSettings = z.object({
  frequency: BackupFrequency.default("off"),
  /** UTC, `HH:MM`. */
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default("03:00"),
  /** For weekly: 0 is Sunday. */
  weekday: z.number().int().min(0).max(6).default(0),
  target: z
    .string()
    .regex(/^(main|node:[A-Za-z0-9-]{1,64}|store:[0-9a-f-]{36})$/)
    .default("main"),
  keep: z.number().int().min(1).max(100).default(7),
});
export type BackupSettings = z.infer<typeof BackupSettings>;

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = BackupSettings.parse({});

export interface BackupRow {
  id: string;
  workspaceId: string | null;
  workspaceName: string;
  sourceNodeId: string | null;
  target: string;
  path: string;
  size: number;
  sha256: string;
  formatVersion: number;
  encrypted: boolean;
  trigger: "manual" | "schedule" | "pre_move";
  createdBy: string | null;
  createdAt: Date;
}

export interface ScheduledWorkspace {
  workspaceId: string;
  name: string;
  slug: string;
  ownerUserId: string;
  primaryNodeId: string;
  settings: BackupSettings;
  passphrase: string | null;
}

/** The catalog side of backups: rows and each workspace's settings. */
export interface BackupRecords {
  /** `createdAt` is when the backup was taken: the schedule compares slots with it. */
  insert(row: Omit<BackupRow, "id">): Promise<BackupRow>;
  list(workspaceId: string): Promise<BackupRow[]>;
  get(id: string): Promise<BackupRow | null>;
  remove(id: string): Promise<void>;
  workspace(workspaceId: string): Promise<ScheduledWorkspace | null>;
  /** Every workspace with a schedule other than off. */
  scheduled(): Promise<ScheduledWorkspace[]>;
}

/** Where backup files go: main's disk, a node's `backups/`, or a bucket. */
export interface BackupTargets {
  /** Main's own folder, `/data/backups`. */
  mainDir: string;
  /** A node's live link, or null when it is offline. */
  channel(nodeId: string): LinkChannel | null;
  /** A resource store's S3 backend for a workspace. */
  bucket(workspaceId: string, storeId: string): Promise<{ putStream(key: string, body: Readable, size: number, type: string): Promise<void>; read(key: string): Promise<{ stream: Readable } | null>; remove(key: string): Promise<boolean> } | null>;
}

export class BackupTargetError extends Error {}

export interface BackupServiceOptions {
  records: BackupRecords;
  source: BackupSource;
  targets: BackupTargets;
  workspaceRoot: string;
  ucchVersion: string;
  nodeName(nodeId: string): Promise<string>;
  /** A backup failed: tell the workspace's owner. */
  onFailure?(workspace: ScheduledWorkspace, error: Error): void;
  now?: () => Date;
  scryptN?: number;
  log?: (message: string) => void;
}

/** The last time a schedule was due at or before `now`; null for off. */
export function lastSlot(settings: BackupSettings, now: Date): Date | null {
  if (settings.frequency === "off") return null;
  const [hh, mm] = settings.time.split(":").map(Number) as [number, number];
  const slot = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hh, mm));
  if (settings.frequency === "daily") {
    if (slot > now) slot.setUTCDate(slot.getUTCDate() - 1);
    return slot;
  }
  const back = (slot.getUTCDay() - settings.weekday + 7) % 7;
  slot.setUTCDate(slot.getUTCDate() - back);
  if (slot > now) slot.setUTCDate(slot.getUTCDate() - 7);
  return slot;
}

/** Why a target cannot hold this workspace's backups, or null when it can. */
export function targetRefusal(target: string, primaryNodeId: string): string | null {
  if (target === "main" && primaryNodeId === LOCAL_NODE_ID) return null;
  if (target === `node:${primaryNodeId}`) return "A backup cannot be kept only on the server the workspace lives on. Choose main, another server or a bucket.";
  if (target === `node:${LOCAL_NODE_ID}`) return "Use “main” for this server's own disk.";
  return null;
}

export class BackupService {
  private readonly running = new Set<string>();
  /** The slot each workspace's last scheduled backup failed for: retried at the next slot, not every minute. */
  private readonly failedSlot = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: BackupServiceOptions) {}

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  /** Makes one backup and stores it on the target; returns its row. */
  async run(workspaceId: string, input: { trigger: BackupRow["trigger"]; userId: string | null; passphrase?: string | null; target?: string }): Promise<BackupRow> {
    if (this.running.has(workspaceId)) throw new Error("A backup of this workspace is already running.");
    this.running.add(workspaceId);
    try {
      const ws = await this.options.records.workspace(workspaceId);
      if (!ws) throw new Error("no such workspace");
      const target = input.target ?? ws.settings.target;
      const refusal = targetRefusal(target, ws.primaryNodeId);
      if (refusal) throw new BackupTargetError(refusal);
      const passphrase = input.passphrase === undefined ? ws.passphrase : input.passphrase;
      const at = this.now();
      const name = `${ws.slug.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 60) || "workspace"}-${at.toISOString().replace(/[:.]/g, "-")}.ucchws`;

      // Built in main's folder first: written once, checksummed, then copied where it goes.
      const tmpDir = join(this.options.targets.mainDir, ".tmp");
      await mkdir(tmpDir, { recursive: true, mode: 0o700 });
      const tmp = join(tmpDir, `${randomUUID()}.ucchws`);
      try {
        const out = createWriteStream(tmp, { mode: 0o600 });
        await exportWorkspace({
          source: this.options.source,
          workspaceRoot: this.options.workspaceRoot,
          workspaceId,
          out,
          passphrase: passphrase ?? null,
          ucchVersion: this.options.ucchVersion,
          sourceNode: { id: ws.primaryNodeId, name: await this.options.nodeName(ws.primaryNodeId) },
          ...(this.options.scryptN ? { scryptN: this.options.scryptN } : {}),
          now: () => at,
        });
        out.end();
        await finished(out);
        const { size } = await stat(tmp);
        const sha256 = await sha256Of(tmp);
        const path = await this.store(target, workspaceId, name, tmp, size);
        return await this.options.records.insert({
          workspaceId,
          workspaceName: ws.name,
          sourceNodeId: ws.primaryNodeId,
          target,
          path,
          size,
          sha256,
          formatVersion: 1,
          encrypted: Boolean(passphrase),
          trigger: input.trigger,
          createdBy: input.userId,
          createdAt: at,
        });
      } finally {
        await rm(tmp, { force: true });
      }
    } finally {
      this.running.delete(workspaceId);
    }
  }

  private async store(target: string, workspaceId: string, name: string, file: string, size: number): Promise<string> {
    if (target === "main") {
      const dir = join(this.options.targets.mainDir, workspaceId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, name);
      await pipeline(createReadStream(file), createWriteStream(path, { mode: 0o600 }));
      return path;
    }
    if (target.startsWith("node:")) {
      const nodeId = target.slice(5);
      const channel = this.options.targets.channel(nodeId);
      if (!channel) throw new BackupTargetError(`Server “${await this.options.nodeName(nodeId)}” is offline.`);
      const call = channel.open("backup.put", { workspaceId, name }, { deadlineMs: 0 });
      const send = (async () => {
        for await (const chunk of createReadStream(file)) await call.input.write(chunk as Buffer);
        await call.input.end();
      })();
      const [result] = await Promise.all([call.result, send]);
      if (result.size !== size) throw new Error(`the copy on the server is ${result.size} bytes, expected ${size}`);
      return name;
    }
    const storeId = target.slice(6);
    const bucket = await this.options.targets.bucket(workspaceId, storeId);
    if (!bucket) throw new BackupTargetError("That resource store is gone, or this server cannot open it.");
    const key = `ucch-backups/${workspaceId}/${name}`;
    await bucket.putStream(key, createReadStream(file), size, "application/zip");
    return key;
  }

  /** A stored backup's bytes, wherever it is. */
  async open(row: BackupRow): Promise<Readable> {
    if (row.target === "main") return createReadStream(row.path);
    if (row.target.startsWith("node:")) {
      const nodeId = row.target.slice(5);
      const channel = this.options.targets.channel(nodeId);
      if (!channel) throw new BackupTargetError(`Server “${await this.options.nodeName(nodeId)}” is offline.`);
      const call = channel.open("backup.get", { workspaceId: row.workspaceId ?? "", name: row.path }, { deadlineMs: 0 });
      call.input.end();
      call.result.catch(() => {});
      return Readable.from(call.out);
    }
    const bucket = await this.options.targets.bucket(row.workspaceId ?? "", row.target.slice(6));
    const read = bucket ? await bucket.read(row.path) : null;
    if (!read) throw new BackupTargetError("The backup is no longer in that bucket.");
    return read.stream;
  }

  /** Writes a stored backup to a stream: a download, or the importer's temp file. */
  async copyTo(row: BackupRow, out: Writable): Promise<void> {
    await pipeline(await this.open(row), out);
  }

  async remove(row: BackupRow): Promise<void> {
    try {
      if (row.target === "main") await rm(row.path, { force: true });
      else if (row.target.startsWith("node:")) {
        const channel = this.options.targets.channel(row.target.slice(5));
        if (!channel) throw new BackupTargetError("That server is offline; remove the backup when it is back.");
        await channel.call("backup.rm", { workspaceId: row.workspaceId ?? "", name: row.path });
      } else {
        const bucket = await this.options.targets.bucket(row.workspaceId ?? "", row.target.slice(6));
        await bucket?.remove(row.path);
      }
    } finally {
      await this.options.records.remove(row.id);
    }
  }

  /** Keeps the newest `keep` scheduled backups of a workspace; manual and pre-move ones stay. */
  async prune(workspaceId: string, keep: number): Promise<number> {
    const scheduled = (await this.options.records.list(workspaceId)).filter((r) => r.trigger === "schedule").sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    let removed = 0;
    for (const row of scheduled.slice(keep)) {
      await this.remove(row).catch((e: unknown) => this.options.log?.(`could not prune backup ${row.id}: ${String(e)}`));
      removed++;
    }
    return removed;
  }

  /** Runs every schedule that is due: called once a minute. */
  async tick(): Promise<void> {
    const now = this.now();
    for (const ws of await this.options.records.scheduled()) {
      const slot = lastSlot(ws.settings, now);
      if (!slot) continue;
      const last = (await this.options.records.list(ws.workspaceId)).filter((r) => r.trigger === "schedule").reduce<Date | null>((a, r) => (!a || r.createdAt > a ? r.createdAt : a), null);
      if (last && last >= slot) continue;
      if (this.failedSlot.get(ws.workspaceId) === slot.getTime()) continue;
      try {
        await this.run(ws.workspaceId, { trigger: "schedule", userId: null });
        this.failedSlot.delete(ws.workspaceId);
        await this.prune(ws.workspaceId, ws.settings.keep);
      } catch (error) {
        this.failedSlot.set(ws.workspaceId, slot.getTime());
        const e = error instanceof Error ? error : new Error(String(error));
        this.options.log?.(`scheduled backup of ${ws.name} failed: ${e.message}`);
        this.options.onFailure?.(ws, e);
      }
    }
  }

  start(everyMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch((e: unknown) => this.options.log?.(`backup tick failed: ${String(e)}`)), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
