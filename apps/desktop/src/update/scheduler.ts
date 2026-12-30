import type { KeyObject } from "node:crypto";
import type { AppLayerManager } from "./app-layer.js";
import { currentPlatform, fetchManifest, selectUpdate, type FetchLike, type Manifest, type Selection } from "./manifest.js";
import type { ShellState, ShellUpdater } from "./shell.js";
import { updateErrorMessage, type UpdateStatus } from "./status.js";

/**
 * When and how the desktop updates (plan 14 §6, client update manager):
 *
 * - checks at start, every 15 minutes, on the OS `online` event, and when
 *   main's handshake reports a newer link `protocol`;
 * - a verified manifest with a new sha is downloaded and unpacked in the
 *   background (`AppLayerManager.prepare`);
 * - a prepared layer is swapped in as soon as the app is idle, polled every
 *   10 s and also tried whenever the window is hidden;
 * - a layer that needs a newer shell waits, and the shell updater fetches it;
 * - `checkNow` is the person's own check: it says how it went, looks for a new
 *   shell too, swaps as soon as no turn is running, and restarts the app by
 *   itself when that is what the update needs. Nothing else restarts it.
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
  /** Installs the downloaded shell and starts the app again. */
  restart?: () => void;
  /** Whether an agent, a clone or an import is at work on this computer, which a restart would end. */
  working?: () => boolean;
  /** Injected for tests; default setInterval/clearInterval. */
  timers?: { every(ms: number, fn: () => void): () => void };
  log?: { info(message: string, extra?: unknown): void; warn(message: string, extra?: unknown): void };
  /** Called whenever what the sidebar should show changes. */
  onStatus?: (status: UpdateStatus) => void;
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
  #status: UpdateStatus = { state: "idle" };
  #shell: ShellState = { kind: "current" };
  /** The person asked for this check: tell them its outcome, and do not wait for a quiet minute. */
  #asked = false;
  /** The shell to restart into for the person who asked, once no agent is working. */
  #restartInto: string | null = null;

  constructor(options: UpdateSchedulerOptions) {
    this.#o = options;
  }

  start(): void {
    const timers = this.#o.timers ?? defaultTimers;
    void this.check();
    this.#stops.push(timers.every(CHECK_EVERY_MS, () => void this.check()));
    this.#stops.push(timers.every(SWAP_POLL_MS, () => {
      void this.#swapPending();
      this.#tryRestart();
    }));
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
    void this.#swapPending();
  }

  /** Main's `ready` frame carried its protocol; a newer one than ours means update before syncing. */
  onMainProtocol(mainProtocol: number, ownProtocol: number): void {
    if (mainProtocol > ownProtocol && mainProtocol > this.#protocol) {
      this.#protocol = mainProtocol;
      void this.check();
    }
  }

  get status(): UpdateStatus {
    return this.#status;
  }

  #publish(status: UpdateStatus): void {
    this.#status = status;
    this.#o.onStatus?.(status);
  }

  /** The end of a check the person asked for. */
  #finish(status: UpdateStatus): void {
    this.#asked = false;
    this.#publish(status);
  }

  /** A new shell is downloaded. A person who asked for the update gets it without another click. */
  #ready(version: string): void {
    if (!this.#asked || !this.#o.restart) return this.#finish({ state: "restart", version });
    this.#asked = false;
    this.#restartInto = version;
    this.#tryRestart();
  }

  /** "Restart to update": at once, or when the work on this computer is done. */
  restartNow(): void {
    if (this.#shell.kind !== "ready") return;
    this.#restartInto ??= this.#shell.version;
    this.#tryRestart();
  }

  #tryRestart(): void {
    const version = this.#restartInto;
    if (!version) return;
    if (this.#o.working?.()) {
      if (this.#status.state !== "waiting") this.#publish({ state: "waiting" });
      return;
    }
    this.#restartInto = null;
    this.#publish({ state: "restart", version });
    this.#o.restart?.();
  }

  /** A failure is shown only to a person who asked; in the background the next check tries again. */
  #fail(message: string): void {
    if (this.#asked) this.#finish({ state: "error", message });
    else if (this.#status.state !== "restart" && this.#status.state !== "updated") this.#publish({ state: "idle" });
  }

  /** The person's own check. Never throws; the outcome arrives through `onStatus`. */
  async checkNow(): Promise<void> {
    if (this.#restartInto) return this.#tryRestart();
    this.#asked = true;
    if (this.#o.layers.pending) {
      await this.#swapPending();
      return;
    }
    const { state } = this.#status;
    if (state === "downloading" || state === "installing") return;
    this.#publish({ state: "checking" });
    await this.check();
    // It joined a background check that was already past the point of answering.
    if (this.#status.state === "checking") await this.check();
  }

  /** The shell updater moved on. An optional shell is only mentioned to a person who asked. */
  onShellState(shell: ShellState): void {
    this.#shell = shell;
    if (this.#o.layers.pending) return;
    if (shell.kind === "downloading") {
      if (this.#asked || shell.wanted) this.#publish({ state: "downloading", percent: shell.percent ?? 0 });
    } else if (shell.kind === "ready") {
      if (this.#asked || shell.required) this.#ready(shell.version);
    } else if (shell.kind === "failed" && this.#status.state === "downloading") {
      this.#fail(updateErrorMessage(shell.error));
    }
  }

  /** The app layer is settled; ends an asked check unless a new shell is still downloading. */
  async #checkShell(shellMin?: string): Promise<void> {
    await this.#o.shell.check(shellMin);
    if (!this.#asked || this.#o.layers.pending) return;
    const shell = this.#shell;
    if (shell.kind === "ready") this.#ready(shell.version);
    else if (shell.kind === "downloading") this.#publish({ state: "downloading", percent: shell.percent ?? 0 });
    else if (this.#status.state === "updated") this.#asked = false;
    else if (shell.kind === "failed") this.#fail(updateErrorMessage(shell.error));
    else this.#finish({ state: "current", version: await this.#version() });
  }

  async #version(): Promise<string> {
    const layer = await this.#o.layers.currentLayer().catch(() => null);
    return layer?.version ?? this.#o.shellVersion;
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
      if (selection.action === "needs-shell") {
        log?.info(`app layer ${manifest.sha.slice(0, 12)} needs shell ${selection.shellMin}`);
        await this.#checkShell(selection.shellMin);
      } else if (selection.action === "install") {
        await layers.prepare(manifest, selection.asset, {
          onPercent: (percent) => this.#publish({ state: "downloading", percent }),
          onUnpack: () => this.#publish({ state: "installing" }),
        });
        await this.trySwap();
        // A new build may also carry a new shell; electron-updater decides.
        void this.#checkShell();
      } else if (this.#asked) {
        if (selection.reason === "bad") this.#fail("The newest version did not start on this computer, so it was skipped.");
        else if (selection.reason === "no-asset") this.#fail("The newest version is not available for this computer.");
        else await this.#checkShell();
      } else if (this.#status.state === "updated") {
        // Said since the last check; a page opened from now on need not say it again.
        this.#publish({ state: "idle" });
      }
      return selection;
    } catch (error) {
      log?.warn("update check failed", error instanceof Error ? error.message : error);
      // An update that is here already, or on its way, needs nothing from this
      // check: the person who asked for it still gets it.
      if (this.#asked && layers.pending) {
        this.#publish({ state: "waiting" });
        return null;
      }
      if (this.#asked && this.#shell.kind === "downloading") {
        this.#publish({ state: "downloading", percent: this.#shell.percent ?? 0 });
        return null;
      }
      this.#fail(updateErrorMessage(error));
      return null;
    }
  }

  /** A layer that had to wait: once it is in, look for the shell that goes with it. */
  async #swapPending(): Promise<void> {
    if (this.#o.layers.pending && (await this.trySwap())) await this.#checkShell();
  }

  /** Swaps a prepared layer in if the app is idle. */
  async trySwap(): Promise<boolean> {
    const { layers } = this.#o;
    const target = layers.pending;
    try {
      const swapped = await layers.swapIfIdle(this.#asked);
      if (swapped) this.#publish({ state: "updated", version: await this.#version() });
      else if (layers.pending) {
        if (this.#status.state !== "waiting") this.#publish({ state: "waiting" });
      } else if (target) this.#fail("The new version did not start, so the previous one was restored.");
      return swapped;
    } catch (error) {
      this.#o.log?.warn("app layer swap failed", error instanceof Error ? error.message : error);
      this.#fail("The update could not be installed.");
      return false;
    }
  }
}
