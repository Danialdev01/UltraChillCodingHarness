import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { LAYER_FILE, parseLayerInfo, type LayerInfo, type Layout } from "../layout.js";
import { extractTarGz } from "./tar.js";
import { assetUrl, compareVersions, defaultFetch, releaseTag, type FetchLike, type Manifest, type ManifestAsset } from "./manifest.js";

/**
 * The app layer (plan 14 D2, §6): the server, web and headless bundles that
 * change on almost every push. A new one is downloaded in the background,
 * checked against the signed manifest's sha256, unpacked into
 * `versions/<sha>/` through a temp folder and an atomic rename, and swapped
 * in only while the app is idle. If the new runtime does not answer
 * `/health` within 30 s, or crashes twice within 5 minutes, the previous
 * version comes back, the database is restored from the copy taken before
 * the switch (its migrations may have run), and the sha is marked bad so it
 * is never tried again. The newest 3 versions are kept.
 */

/** The runtime the manager starts and stops; the Electron adapter forks utility processes. */
export interface RuntimeControl {
  start(dir: string, layer: LayerInfo): Promise<void>;
  stop(): Promise<void>;
  /** One `/health` probe. */
  healthy(): Promise<boolean>;
}

export interface Logger {
  info(message: string, extra?: unknown): void;
  warn(message: string, extra?: unknown): void;
}

export interface AppLayerDeps {
  layout: Layout;
  runtime: RuntimeControl;
  idle: { isIdle(asked?: boolean): boolean };
  repo: string;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  crashWindowMs?: number;
  keep?: number;
  /** After a successful swap: reload the window, show "Updated to <sha>". */
  onSwapped?: (layer: LayerInfo) => void;
  onRolledBack?: (badSha: string, reason: string) => void;
}

export interface LayerState {
  current: string | null;
  /** Earlier versions, newest first, to roll back to. */
  history: string[];
  bad: string[];
  /** The sha whose pre-switch database copy is in `db-backups/<sha>`. */
  backupFor: string | null;
  /** sha256 of the shell's bundled layer last installed, so a local rebuild of one commit is noticed. */
  bundled?: string;
}

/** A fresh state each time: the arrays are mutated in place, so they must never be shared. */
const empty = (): LayerState => ({ current: null, history: [], bad: [], backupFor: null });

export async function sha256File(path: string): Promise<string> {
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

export class AppLayerManager {
  readonly #deps: AppLayerDeps;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: Logger;
  #state: LayerState = empty();
  #pending: string | null = null;
  #busy = false;
  #crashes: number[] = [];
  #switchedThisRun = false;

  constructor(deps: AppLayerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.#log = deps.log ?? { info: () => {}, warn: () => {} };
  }

  get state(): Readonly<LayerState> {
    return this.#state;
  }

  get pending(): string | null {
    return this.#pending;
  }

  versionDir(sha: string): string {
    return join(this.#deps.layout.versions, sha);
  }

  /** Loads the saved state and clears what an interrupted run left behind. */
  async init(): Promise<void> {
    const { layout } = this.#deps;
    await mkdir(layout.versions, { recursive: true });
    try {
      const saved = JSON.parse(await readFile(layout.state, "utf8")) as Partial<LayerState>;
      this.#state = {
        current: typeof saved.current === "string" ? saved.current : null,
        history: Array.isArray(saved.history) ? saved.history.filter((s) => typeof s === "string") : [],
        bad: Array.isArray(saved.bad) ? saved.bad.filter((s) => typeof s === "string") : [],
        backupFor: typeof saved.backupFor === "string" ? saved.backupFor : null,
        ...(typeof saved.bundled === "string" ? { bundled: saved.bundled } : {}),
      };
    } catch {
      this.#state = empty();
    }
    for (const name of await readdir(layout.versions)) {
      if (name.startsWith(".tmp-")) await rm(join(layout.versions, name), { recursive: true, force: true });
    }
    await rm(layout.downloads, { recursive: true, force: true });
    // A current version whose folder is gone (deleted by hand) falls back.
    while (this.#state.current && !(await exists(join(this.versionDir(this.#state.current), LAYER_FILE)))) {
      this.#state.current = this.#state.history.shift() ?? null;
    }
  }

  async #save(): Promise<void> {
    const file = this.#deps.layout.state;
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(this.#state, null, 2));
    await rename(tmp, file);
  }

  async layerInfo(sha: string): Promise<LayerInfo> {
    return parseLayerInfo(JSON.parse(await readFile(join(this.versionDir(sha), LAYER_FILE), "utf8")));
  }

  async currentLayer(): Promise<LayerInfo | null> {
    return this.#state.current ? this.layerInfo(this.#state.current) : null;
  }

  isBad(sha: string): boolean {
    return this.#state.bad.includes(sha);
  }

  /**
   * Unpacks a verified tarball into `versions/<sha>/` through a temp folder
   * and one rename, so a version folder is either whole or absent.
   */
  async unpack(tarball: string, expectedSha: string, replace = false): Promise<LayerInfo> {
    const dest = this.versionDir(expectedSha);
    if (!replace && (await exists(join(dest, LAYER_FILE)))) return this.layerInfo(expectedSha);
    const tmp = join(this.#deps.layout.versions, `.tmp-${expectedSha.slice(0, 12)}-${randomBytes(4).toString("hex")}`);
    await mkdir(tmp, { recursive: true });
    try {
      await extractTarGz(tarball, tmp);
      const layer = parseLayerInfo(JSON.parse(await readFile(join(tmp, LAYER_FILE), "utf8")));
      if (layer.sha !== expectedSha) throw new Error(`layer.json names ${layer.sha}, expected ${expectedSha}`);
      await rm(dest, { recursive: true, force: true });
      await rename(tmp, dest);
      return layer;
    } catch (error) {
      await rm(tmp, { recursive: true, force: true });
      throw error;
    }
  }

  /** Downloads an asset to `downloads/`, refusing it unless size and sha256 match the manifest. */
  async download(manifest: Manifest, asset: ManifestAsset, onPercent?: (percent: number) => void): Promise<string> {
    const fetcher = this.#deps.fetch ?? defaultFetch;
    await mkdir(this.#deps.layout.downloads, { recursive: true });
    const file = join(this.#deps.layout.downloads, `${asset.name}.${randomBytes(4).toString("hex")}.part`);
    const url = assetUrl(this.#deps.repo, releaseTag(manifest.sha), asset.name);
    const response = await fetcher(url, { redirect: "follow", signal: AbortSignal.timeout(30 * 60_000) });
    if (!response.ok || !response.body) throw new Error(`GET ${url}: HTTP ${response.status}`);
    const hash = createHash("sha256");
    const out = createWriteStream(file, { mode: 0o600 });
    let size = 0;
    let percent = 0;
    onPercent?.(0);
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > asset.size) throw new Error(`${asset.name}: larger than the manifest says`);
        hash.update(chunk);
        const now = Math.floor((size / asset.size) * 100);
        if (now > percent) onPercent?.((percent = now));
        if (!out.write(chunk)) await once(out, "drain");
      }
      out.end();
      await once(out, "finish");
    } catch (error) {
      out.destroy();
      await rm(file, { force: true });
      throw error;
    }
    const digest = hash.digest("hex");
    if (size !== asset.size || digest !== asset.sha256) {
      await rm(file, { force: true });
      throw new Error(`${asset.name}: sha256 or size mismatch (got ${digest}, ${size} bytes)`);
    }
    return file;
  }

  /** Download, verify, unpack; the swap waits for `swapIfIdle`. */
  async prepare(manifest: Manifest, asset: ManifestAsset, progress: { onPercent?: (percent: number) => void; onUnpack?: () => void } = {}): Promise<void> {
    if (this.isBad(manifest.sha) || this.#state.current === manifest.sha) return;
    if (this.#pending === manifest.sha) return;
    const file = await this.download(manifest, asset, progress.onPercent);
    progress.onUnpack?.();
    try {
      await this.unpack(file, manifest.sha);
    } finally {
      await rm(file, { force: true });
    }
    this.#pending = manifest.sha;
    this.#log.info(`app layer ${manifest.sha.slice(0, 12)} ready; waiting for idle`);
  }

  /**
   * Installs the layer the shell was built with when nothing newer is
   * installed (first run, or a shell update that carries a newer layer).
   * Returns true when it became pending; nothing runs yet at launch, so
   * `swapPending` can apply it at once.
   */
  async adoptBundled(tarball: string, info: { sha: string; version: string; sha256?: string }): Promise<boolean> {
    if (this.isBad(info.sha)) return false;
    const rebuilt = this.#state.current === info.sha;
    if (rebuilt && (!info.sha256 || this.#state.bundled === info.sha256)) return false;
    const current = await this.currentLayer().catch(() => null);
    if (!rebuilt && current && compareVersions(info.version, current.version) <= 0) return false;
    if (info.sha256 && (await sha256File(tarball)) !== info.sha256) throw new Error("bundled app layer: sha256 mismatch");
    await this.unpack(tarball, info.sha, true);
    if (info.sha256) this.#state.bundled = info.sha256;
    const adopted = rebuilt || !this.#state.current;
    if (adopted) this.#state.current = info.sha;
    else this.#pending = info.sha;
    await this.#save();
    return !adopted;
  }

  /** Swaps to the pending version without waiting for idle: for launch, before anything runs. */
  async swapPending(): Promise<boolean> {
    const target = this.#pending;
    this.#pending = null;
    return target ? this.swapTo(target) : false;
  }

  async #waitHealthy(): Promise<boolean> {
    const timeout = this.#deps.healthTimeoutMs ?? 30_000;
    const interval = this.#deps.healthIntervalMs ?? 500;
    const deadline = this.#now() + timeout;
    while (this.#now() < deadline) {
      if (await this.#deps.runtime.healthy().catch(() => false)) return true;
      await this.#sleep(interval);
    }
    return false;
  }

  async #backupDb(forSha: string): Promise<void> {
    const { db, dbBackups } = this.#deps.layout;
    await rm(dbBackups, { recursive: true, force: true });
    this.#state.backupFor = null;
    if (await exists(db)) {
      await mkdir(dbBackups, { recursive: true });
      await cp(db, join(dbBackups, forSha), { recursive: true });
      this.#state.backupFor = forSha;
    }
  }

  async #restoreDb(forSha: string): Promise<void> {
    const { db, dbBackups } = this.#deps.layout;
    const backup = join(dbBackups, forSha);
    if (this.#state.backupFor !== forSha || !(await exists(backup))) return;
    await rm(db, { recursive: true, force: true });
    await rename(backup, db);
    this.#state.backupFor = null;
    this.#log.info(`database restored from before ${forSha.slice(0, 12)}`);
  }

  /** Starts the current version at launch; a version that never comes up is rolled back. */
  async startCurrent(): Promise<LayerInfo | null> {
    const sha = this.#state.current;
    if (!sha) return null;
    const layer = await this.layerInfo(sha);
    await this.#deps.runtime.start(this.versionDir(sha), layer);
    if (await this.#waitHealthy()) return layer;
    if (this.#state.history.length === 0) {
      this.#log.warn(`app layer ${sha.slice(0, 12)} is not healthy and there is nothing to roll back to`);
      return layer;
    }
    await this.rollback(sha, "health check failed at start");
    return this.currentLayer();
  }

  /** Swaps to the pending version if the app is idle. Returns true when it swapped. */
  async swapIfIdle(asked = false): Promise<boolean> {
    if (!this.#pending || this.#busy || !this.#deps.idle.isIdle(asked)) return false;
    const target = this.#pending;
    this.#pending = null;
    return this.swapTo(target);
  }

  /** Stops the runtime, backs up the database, starts `sha`, and rolls back if it is not healthy. */
  async swapTo(sha: string): Promise<boolean> {
    if (this.#busy) return false;
    this.#busy = true;
    try {
      const layer = await this.layerInfo(sha);
      const previous = this.#state.current;
      const before = previous ? await this.layerInfo(previous).catch(() => null) : null;
      await this.#deps.runtime.stop();
      // Migrations run when the new runtime boots, so the copy is taken first.
      if (!before || before.migrations !== layer.migrations || layer.migrations < 0) await this.#backupDb(sha);
      if (previous) this.#state.history = [previous, ...this.#state.history.filter((s) => s !== previous && s !== sha)];
      this.#state.current = sha;
      await this.#save();
      this.#crashes = [];
      this.#switchedThisRun = true;
      await this.#deps.runtime.start(this.versionDir(sha), layer);
      if (!(await this.#waitHealthy())) {
        this.#busy = false;
        await this.rollback(sha, "health check failed");
        return false;
      }
      await this.prune();
      this.#log.info(`updated to ${sha.slice(0, 12)}`);
      this.#deps.onSwapped?.(layer);
      return true;
    } finally {
      this.#busy = false;
    }
  }

  /** Marks `badSha` bad and goes back to the version before it, database included. */
  async rollback(badSha: string, reason: string): Promise<void> {
    this.#log.warn(`rolling back ${badSha.slice(0, 12)}: ${reason}`);
    if (!this.#state.bad.includes(badSha)) this.#state.bad.push(badSha);
    await this.#deps.runtime.stop().catch(() => {});
    await this.#restoreDb(badSha);
    const previous = this.#state.history.shift() ?? null;
    this.#state.current = previous;
    await this.#save();
    if (this.#pending === badSha) this.#pending = null;
    this.#crashes = [];
    this.#switchedThisRun = false;
    this.#deps.onRolledBack?.(badSha, reason);
    if (!previous) return;
    await this.#deps.runtime.start(this.versionDir(previous), await this.layerInfo(previous));
    if (!(await this.#waitHealthy())) this.#log.warn(`previous version ${previous.slice(0, 12)} is not healthy either`);
  }

  /**
   * The runtime exited without being asked. A version swapped in this run
   * that crashes twice within 5 minutes is rolled back; otherwise the caller
   * restarts it. Returns what happened.
   */
  async onRuntimeCrash(): Promise<"rolled-back" | "restart"> {
    const now = this.#now();
    const window = this.#deps.crashWindowMs ?? 5 * 60_000;
    this.#crashes = [...this.#crashes.filter((at) => now - at < window), now];
    const sha = this.#state.current;
    if (sha && this.#switchedThisRun && this.#crashes.length >= 2 && this.#state.history.length > 0) {
      await this.rollback(sha, "crashed twice within 5 minutes");
      return "rolled-back";
    }
    return "restart";
  }

  /** Keeps the current version and the newest earlier ones, `keep` in all; deletes the rest. */
  async prune(): Promise<string[]> {
    const keep = this.#deps.keep ?? 3;
    const { current } = this.#state;
    this.#state.history = this.#state.history.filter((s) => s !== current).slice(0, Math.max(0, keep - 1));
    const kept = new Set([current, ...this.#state.history, this.#pending].filter((s): s is string => !!s));
    const removed: string[] = [];
    for (const name of await readdir(this.#deps.layout.versions)) {
      if (name.startsWith(".") || kept.has(name)) continue;
      await rm(join(this.#deps.layout.versions, name), { recursive: true, force: true });
      removed.push(name);
    }
    await this.#save();
    return removed;
  }
}
