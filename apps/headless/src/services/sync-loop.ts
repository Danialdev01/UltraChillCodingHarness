import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { NodeResult } from "@ucch/protocol";
import {
  createIgnore,
  DeviceOutbox,
  FolderSide,
  isUnsafeForDevice,
  jsonVersionStore,
  RemoteChunkStore,
  RemoteMainSide,
  syncOnce,
  touchesGit,
  type FolderFs,
  type OutboxEvent,
  type OutboxSnapshot,
  type SyncCall,
  type SyncReport,
} from "@ucch/sync";

/**
 * A personal device's side of Sync mode (plan14 §3).
 *
 * While the link to main is up it:
 * - asks main which Sync projects this device holds a clone of, where, and
 *   which sessions' runner lease it holds (`sync.projects`);
 * - runs a two-way file round per project (`syncOnce` between the folder
 *   and main) every 2 s while a turn runs here and every 15 s otherwise;
 * - renews each held lease every 10 s (`sync.lease`), dropping one main
 *   refuses and passing on a forced handover's turn to cancel;
 * - on every connect uploads the persisted device outbox (`sync.upload`)
 *   and takes the messages waiting for its sessions (`sync.queue`), in seq
 *   order, after a cursor that survives a restart.
 *
 * Main names the folder, so main could name any folder. One is synced only
 * when a person on this computer chose it (plan17 Phase 1): UCCH Native's own
 * link file, or an approval kept here in `approved.json`. Paths that leave
 * the folder, and git's config and hooks, are never taken from main.
 *
 * It stops at once when the link goes down or the node stops; a round in
 * flight finishes, but nothing after it is scheduled.
 */

export const ACTIVE_ROUND_MS = 2_000;
export const IDLE_ROUND_MS = 15_000;
export const LEASE_RENEW_MS = 10_000;
/** `sync.upload` takes at most this many events per call. */
const UPLOAD_BATCH = 500;

export type SyncProjectsResult = NodeResult<"sync.projects">["projects"];
export type QueuedMessages = NodeResult<"sync.queue">["messages"];

export interface DeviceSyncLoopOptions {
  /** The device's node id, once main gave it one. */
  nodeId: () => string | null;
  /** Where the outbox, queue cursors and per-project file versions live. */
  stateDir: string;
  /** Messages for a session this device runs, in seq order: for the local runner. */
  onMessages?: (threadId: string, messages: QueuedMessages) => void;
  /** Main names a folder nobody here approved: ask the person. Once per folder until they answer. */
  onUnapproved?: (projectId: string, path: string) => void;
  /** Main moved a session away mid-turn and confirmed: the local runner stops that turn. */
  onCancelTurn?: (threadId: string, turnId: string) => void;
  /** `git update-index --refresh` after a pull touched `.git`. */
  refreshGit?: (root: string) => Promise<void>;
  fs?: FolderFs;
  log?: (message: string) => void;
  activeMs?: number;
  idleMs?: number;
  renewMs?: number;
}

interface CursorFile {
  v: 1;
  cursors: Record<string, number>;
}

const run = promisify(execFile);

/**
 * After a pull touched `.git`. A first clone arrives without a config, which
 * is never taken from main: `git init` writes a plain one and changes nothing
 * that is there.
 */
async function refreshGitIndex(root: string): Promise<void> {
  const has = (name: string) => stat(join(root, ".git", name)).then(() => true, () => false);
  if ((await has("HEAD")) && !(await has("config"))) await run("git", ["init", "-q", "--template="], { cwd: root }).catch(() => {});
  await run("git", ["update-index", "-q", "--refresh"], { cwd: root }).catch(() => {});
}

async function writeAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
}

/** Main named a folder nobody on this computer chose. */
export class UnapprovedFolder extends Error {
  constructor(path: string) {
    super(`nobody on this computer agreed to sync ${path}`);
  }
}

export class DeviceSyncLoop {
  private outbox: DeviceOutbox | null = null;
  private cursors: Record<string, number> = {};
  private projects: SyncProjectsResult = [];
  private readonly sides = new Map<string, { root: string; side: FolderSide }>();
  private call: SyncCall | null = null;
  /** Goes up on every start and stop: work from an older connection stops at its next step. */
  private generation = 0;
  private roundTimer: ReturnType<typeof setTimeout> | null = null;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeTurns = new Set<string>();
  private rounding: Promise<void> | null = null;
  private uploading: Promise<number> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private readonly log: (m: string) => void;

  constructor(private readonly options: DeviceSyncLoopOptions) {
    this.log = options.log ?? (() => {});
  }

  private get dir(): string {
    return join(this.options.stateDir, "sync");
  }

  /** Reads the outbox and cursors a previous run left. */
  async load(): Promise<void> {
    const outbox = await readFile(join(this.dir, "outbox.json"), "utf8").catch(() => null);
    const cursors = await readFile(join(this.dir, "cursors.json"), "utf8").catch(() => null);
    try {
      if (outbox) this.outboxSnapshot = JSON.parse(outbox) as OutboxSnapshot;
    } catch {
      this.log("sync: the outbox file is unreadable; starting empty");
    }
    try {
      const data = cursors ? (JSON.parse(cursors) as CursorFile) : null;
      if (data?.v === 1 && data.cursors && typeof data.cursors === "object") this.cursors = { ...data.cursors };
    } catch {
      // A lost cursor only means the next take starts from main's `takenSeq`.
    }
  }

  private outboxSnapshot: OutboxSnapshot | null = null;

  /** Folders already asked about since the start: one question each. */
  private readonly asked = new Set<string>();

  private async approvals(): Promise<Record<string, string>> {
    try {
      const data = JSON.parse(await readFile(join(this.dir, "approved.json"), "utf8")) as { v?: number; roots?: Record<string, string> };
      return data.v === 1 && data.roots && typeof data.roots === "object" ? data.roots : {};
    } catch {
      return {};
    }
  }

  /** The person on this computer agreed to sync this folder with this project. */
  async approve(projectId: string, path: string): Promise<void> {
    if (!isAbsolute(path)) throw new Error("the folder must be a full path");
    await mkdir(path, { recursive: true });
    const real = await realpath(path);
    const roots = { ...(await this.approvals()), [projectId]: real };
    await this.persist("approved.json", () => JSON.stringify({ v: 1, roots }));
    this.asked.delete(`${projectId}\0${path}`);
    if (this.call) this.scheduleRound(0);
  }

  /** The approved folder, or a refusal; the first refusal asks. */
  private async approvedRoot(projectId: string, path: string): Promise<string> {
    const approved = (await this.approvals())[projectId];
    const real = isAbsolute(path) ? await realpath(path).catch(() => null) : null;
    if (approved && real === approved) return approved;
    const key = `${projectId}\0${path}`;
    if (!this.asked.has(key)) {
      this.asked.add(key);
      this.options.onUnapproved?.(projectId, path);
    }
    throw new UnapprovedFolder(path);
  }

  /** The outbox, made for this device once its node id is known. */
  private box(): DeviceOutbox | null {
    if (this.outbox) return this.outbox;
    const nodeId = this.options.nodeId();
    if (!nodeId) return null;
    const snap = this.outboxSnapshot?.nodeId === nodeId ? this.outboxSnapshot : undefined;
    this.outbox = new DeviceOutbox(nodeId, snap);
    return this.outbox;
  }

  get queued(): number {
    return this.outbox?.size ?? this.outboxSnapshot?.pending.length ?? 0;
  }

  /** The sessions this device holds now, with their epochs. */
  held(): { threadId: string; epoch: number }[] {
    return this.projects.flatMap((p) => p.threads.map((t) => ({ threadId: t.threadId, epoch: t.epoch })));
  }

  /** A turn event the local runner made: queued, persisted, and uploaded when online. */
  async record(event: { threadId: string; epoch: number; turnId?: string | null; type: string; payload: unknown }): Promise<OutboxEvent> {
    const box = this.box();
    if (!box) throw new Error("this device has no node id yet");
    const e = box.push(event);
    await this.persistOutbox();
    if (this.call) void this.upload().catch((error: unknown) => this.log(`sync upload: ${(error as Error).message}`));
    return e;
  }

  /** A turn started or ended here: rounds run every 2 s while any is active. */
  setTurnActive(threadId: string, active: boolean): void {
    const was = this.activeTurns.size > 0;
    if (active) this.activeTurns.add(threadId);
    else this.activeTurns.delete(threadId);
    if (!was && active && this.call) this.scheduleRound(0);
  }

  get interval(): number {
    return this.activeTurns.size > 0 ? (this.options.activeMs ?? ACTIVE_ROUND_MS) : (this.options.idleMs ?? IDLE_ROUND_MS);
  }

  /** The link is up: upload, take the queue, then start rounds and renewals. */
  async start(call: SyncCall): Promise<void> {
    this.stop();
    this.call = call;
    const gen = ++this.generation;
    try {
      await this.refreshProjects(gen);
      await this.upload();
      await this.takeQueues(gen);
    } catch (error) {
      this.log(`sync: ${(error as Error).message}`);
    }
    if (gen !== this.generation) return;
    this.renewTimer = setInterval(() => void this.renewTick(gen), this.options.renewMs ?? LEASE_RENEW_MS);
    this.renewTimer.unref?.();
    this.scheduleRound(0);
  }

  /** The link went down, or the node stops: nothing more is scheduled. */
  stop(): void {
    this.generation++;
    this.call = null;
    if (this.roundTimer) clearTimeout(this.roundTimer);
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.roundTimer = null;
    this.renewTimer = null;
  }

  /** Waits for writes in flight (shutdown). */
  async flush(): Promise<void> {
    await this.writing;
  }

  private alive(gen: number): SyncCall | null {
    return gen === this.generation ? this.call : null;
  }

  private async refreshProjects(gen: number): Promise<void> {
    const call = this.alive(gen);
    if (!call) return;
    const { projects } = (await call("sync.projects", {})) as NodeResult<"sync.projects">;
    if (gen !== this.generation) return;
    this.projects = projects;
    for (const id of this.sides.keys()) if (!projects.some((p) => p.projectId === id)) this.sides.delete(id);
  }

  private scheduleRound(delay: number): void {
    if (this.roundTimer) clearTimeout(this.roundTimer);
    const gen = this.generation;
    this.roundTimer = setTimeout(() => {
      this.roundTimer = null;
      void this.round(gen).finally(() => {
        if (gen === this.generation && !this.roundTimer) this.scheduleRound(this.interval);
      });
    }, delay);
    this.roundTimer.unref?.();
  }

  /** One file round over every project; one at a time. */
  round(gen = this.generation): Promise<void> {
    this.rounding ??= this.roundAll(gen).finally(() => {
      this.rounding = null;
    });
    return this.rounding;
  }

  private async roundAll(gen: number): Promise<void> {
    for (const project of this.projects) {
      const call = this.alive(gen);
      if (!call) return;
      try {
        await this.syncProject(call, project.projectId, project.localPath);
      } catch (error) {
        // Waiting for an answer: said once, by the question.
        if (!(error instanceof UnapprovedFolder)) this.log(`sync ${project.projectId}: ${(error as Error).message}`);
      }
    }
  }

  /** `syncOnce` between the project's folder and main. */
  async syncProject(call: SyncCall, projectId: string, root: string): Promise<SyncReport> {
    const nodeId = this.options.nodeId();
    if (!nodeId) throw new Error("this device has no node id yet");
    let ignore = createIgnore();
    const native = root.startsWith("ucch-native:");
    if (native) {
      const hash = root.slice("ucch-native:".length);
      if (!/^[a-z0-9]{6,40}$/i.test(hash)) throw new Error("Invalid native project");
      const link = JSON.parse(await readFile(join(this.dir, "links", hash + ".json"), "utf8")) as { id: string; path: string };
      if (link.id !== projectId || await realpath(link.path) !== link.path) throw new Error("Native project folder changed");
      root = link.path;
      ignore = await nativeIgnore(root);
      // Re-read ignore rules on every round.
      this.sides.delete(projectId);
    } else root = await this.approvedRoot(projectId, root);
    const base = ignore;
    ignore = (path) => isUnsafeForDevice(path) || base(path);
    let entry = this.sides.get(projectId);
    if (!entry || entry.root !== root) {
      const refresh = this.options.refreshGit ?? refreshGitIndex;
      entry = {
        root,
        side: new DeviceSide({
          nodeId,
          root,
          versions: jsonVersionStore(join(this.dir, "versions", `${projectId}.json`), this.options.fs),
          ignore,
          ...(this.options.fs ? { fs: this.options.fs } : {}),
          afterPull: async (paths) => {
            if (touchesGit(paths)) await refresh(root);
          },
        }),
      };
      this.sides.set(projectId, entry);
    }
    const relay = new RemoteChunkStore(call);
    return syncOnce(entry.side, new RemoteMainSide(call, projectId, relay), { relay, ignore });
  }

  /** Every 10 s: learns which sessions it holds (a Run here moves one to it), renews them, takes their messages. */
  private async renewTick(gen: number): Promise<void> {
    try {
      await this.refreshProjects(gen);
      await this.renew(gen);
      await this.takeQueues(gen);
    } catch (error) {
      if (gen === this.generation) this.log(`sync lease: ${(error as Error).message}`);
    }
  }

  /** Renews each held lease; a refused one is dropped until main hands it back. */
  async renew(gen = this.generation): Promise<void> {
    for (const project of this.projects) {
      for (const thread of project.threads) {
        const call = this.alive(gen);
        if (!call) return;
        const view = (await call("sync.lease", { threadId: thread.threadId, op: "renew", epoch: thread.epoch })) as NodeResult<"sync.lease">;
        if (view.cancelTurn) this.options.onCancelTurn?.(thread.threadId, view.cancelTurn);
        if (!view.ok || view.holder !== this.options.nodeId()) {
          project.threads = project.threads.filter((t) => t.threadId !== thread.threadId);
          this.log(`sync: lost the lease of session ${thread.threadId} (${view.reason ?? "moved"})`);
        } else thread.epoch = view.epoch;
      }
    }
  }

  /** Uploads the outbox, oldest first, until it is empty or a call fails. One upload at a time. */
  upload(): Promise<number> {
    this.uploading ??= this.drain().finally(() => {
      this.uploading = null;
    });
    return this.uploading;
  }

  private async drain(): Promise<number> {
    const box = this.box();
    let sent = 0;
    while (box && box.size > 0) {
      const call = this.call;
      if (!call) break;
      const batch = box.batch(UPLOAD_BATCH);
      const { verdicts } = (await call("sync.upload", { events: batch })) as NodeResult<"sync.upload">;
      box.ack(verdicts.map((v) => v.localSeq));
      sent += verdicts.length;
      await this.persistOutbox();
      // Main acknowledged none of them: try again on the next connect rather than spin.
      if (verdicts.length === 0) break;
    }
    return sent;
  }

  /** The messages waiting for each held session, after its cursor, in seq order. */
  async takeQueues(gen = this.generation): Promise<void> {
    let moved = false;
    for (const project of this.projects) {
      for (const thread of project.threads) {
        const call = this.alive(gen);
        if (!call) return;
        const after = Math.max(this.cursors[thread.threadId] ?? 0, thread.takenSeq);
        const { messages } = (await call("sync.queue", { threadId: thread.threadId, afterSeq: after })) as NodeResult<"sync.queue">;
        if (gen !== this.generation) return;
        const last = messages.at(-1)?.seq ?? after;
        if (last !== (this.cursors[thread.threadId] ?? 0)) {
          this.cursors[thread.threadId] = last;
          moved = true;
        }
        if (messages.length) this.options.onMessages?.(thread.threadId, messages);
      }
    }
    if (moved) await this.persistCursors();
  }

  private persist(name: string, data: () => string): Promise<void> {
    const write = async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeAtomic(join(this.dir, name), data());
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }

  private persistOutbox(): Promise<void> {
    const box = this.box();
    if (!box) return Promise.resolve();
    return this.persist("outbox.json", () => JSON.stringify(box.snapshot()));
  }

  private persistCursors(): Promise<void> {
    return this.persist("cursors.json", () => JSON.stringify({ v: 1, cursors: this.cursors } satisfies CursorFile));
  }
}

/** Working files only. Git history, local keys and agent state stay private. */
export async function nativeIgnore(root: string) {
  const text = await readFile(join(root, ".ucchignore"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const base = createIgnore({ ignoreFiles: { "": text } });
  const ignored = new Set<string>();
  const hasGit = await realpath(join(root, ".git")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (hasGit) {
    const { stdout } = await promisify(execFile)("git", ["ls-files", "-zo", "--ignored", "--exclude-standard", "--directory"], { cwd: root, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    for (const path of stdout.split("\0")) if (path) ignored.add(path.replace(/\/$/, ""));
  }
  return (path: string) => {
    if (base(path) || /[\\:\x00]/.test(path)) return true;
    const parts = path.split("/");
    return parts.some((part, i) => !part || /[. ]$/.test(part) || ignored.has(parts.slice(0, i + 1).join("/")) ||
      /^(?:\.git|\.gitignore|\.ucchignore|\.ucch|\.agent|\.ssh|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|credentials(?:\.json)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i.test(part));
  };
}

/** The scanner skips symlinks. A pull must also refuse writes through them. */
class DeviceSide extends FolderSide {
  override async write(...args: Parameters<FolderSide["write"]>) {
    if (isUnsafeForDevice(args[0])) throw new Error(`main sent a path this computer does not take: ${args[0]}`);
    let current = this.root;
    for (const part of args[0].split("/")) {
      current = join(current, part);
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (info?.isSymbolicLink()) throw new Error("Cannot sync through a symbolic link.");
    }
    const temp = await lstat(current + ".ucch-sync.tmp").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (temp?.isSymbolicLink()) throw new Error("Cannot sync through a symbolic link.");
    return super.write(...args);
  }
}
