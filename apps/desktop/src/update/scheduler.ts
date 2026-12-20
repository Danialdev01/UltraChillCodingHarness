import type { KeyObject } from "node:crypto";
import type { AppLayerManager } from "./app-layer.js";
import { currentPlatform, fetchManifest, selectUpdate, type FetchLike, type Manifest, type Selection } from "./manifest.js";
import type { ShellUpdater } from "./shell.js";

/**
 * When and how the desktop updates (plan 14 §6, client update manager):
 *
 * - checks at start, every 15 minutes, on the OS `online` event, and when
 *   main's handshake reports a newer link `protocol`;
 * - a verified manifest with a new sha is downloaded and unpacked in the
 *   background (`AppLayerManager.prepare`);
 * - a prepared layer is swapped in as soon as the app is idle, polled every
 *   10 s and also tried whenever the window is hidden;
 * - a layer that needs a newer shell waits, and the shell updater fetches it.
 */

export const CHECK_EVERY_MS = 15 * 60_000;
export const SWAP_POLL_MS = 10_000;

export interface UpdateSchedulerOptions {
  layers: AppLayerManager;
  shell: Pick<ShellUpdater, "check">;
  repo: string;
  publicKey: KeyObject;
  shellVersion: string;
  platform?: string;
  fetch?: FetchLike;
  /** Injected for tests; default setInterval/clearInterval. */
  timers?: { every(ms: number, fn: () => void): () => void };
  log?: { info(message: string, extra?: unknown): void; warn(message: string, extra?: unknown): void };
  /** The last selection, for the tray's "Check for updates" status line. */
  onChecked?: (selection: Selection, manifest: Manifest) => void;
}

const defaultTimers = {
  every(ms: number, fn: () => void) {
    const id = setInterval(fn, ms);
    id.unref?.();
    return () => clearInterval(id);
  },
};

export class UpdateScheduler {
  readonly #o: UpdateSchedulerOptions;
  readonly #stops: (() => void)[] = [];
  #checking: Promise<Selection | null> | null = null;
  #protocol = 0;

  constructor(options: UpdateSchedulerOptions) {
    this.#o = options;
  }

  start(): void {
    const timers = this.#o.timers ?? defaultTimers;
    void this.check();
    this.#stops.push(timers.every(CHECK_EVERY_MS, () => void this.check()));
    this.#stops.push(timers.every(SWAP_POLL_MS, () => void this.trySwap()));
  }

  stop(): void {
    for (const stop of this.#stops.splice(0)) stop();
  }

  /** The OS came back online. */
  onOnline(): void {
    void this.check();
  }

  /** The window was hidden: a good moment to swap. */
  onHidden(): void {
    void this.trySwap();
  }

  /** Main's `ready` frame carried its protocol; a newer one than ours means update before syncing. */
  onMainProtocol(mainProtocol: number, ownProtocol: number): void {
    if (mainProtocol > ownProtocol && mainProtocol > this.#protocol) {
      this.#protocol = mainProtocol;
      void this.check();
    }
  }

  /** One check; concurrent calls share it. Never throws. */
  check(): Promise<Selection | null> {
    this.#checking ??= this.#check().finally(() => {
      this.#checking = null;
    });
    return this.#checking;
  }

  async #check(): Promise<Selection | null> {
    const { layers, log } = this.#o;
    try {
      const manifest = await fetchManifest({ repo: this.#o.repo, publicKey: this.#o.publicKey, ...(this.#o.fetch ? { fetch: this.#o.fetch } : {}) });
      const current = await layers.currentLayer().catch(() => null);
      const selection = selectUpdate({
        manifest,
        current: current ? { sha: current.sha, version: current.version } : null,
        bad: layers.state.bad,
        shellVersion: this.#o.shellVersion,
        platform: this.#o.platform ?? currentPlatform(),
      });
      this.#o.onChecked?.(selection, manifest);
      if (selection.action === "needs-shell") {
        log?.info(`app layer ${manifest.sha.slice(0, 12)} needs shell ${selection.shellMin}`);
        await this.#o.shell.check(selection.shellMin);
      } else if (selection.action === "install") {
        await layers.prepare(manifest, selection.asset);
        await this.trySwap();
        // A new build may also carry a new shell; electron-updater decides.
        void this.#o.shell.check();
      }
      return selection;
    } catch (error) {
      log?.warn("update check failed", error instanceof Error ? error.message : error);
      return null;
    }
  }

  /** Swaps a prepared layer in if the app is idle. */
  async trySwap(): Promise<boolean> {
    try {
      return await this.#o.layers.swapIfIdle();
    } catch (error) {
      this.#o.log?.warn("app layer swap failed", error instanceof Error ? error.message : error);
      return false;
    }
  }
}
