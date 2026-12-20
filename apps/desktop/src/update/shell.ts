import { compareVersions } from "./manifest.js";

/**
 * The shell layer (plan 14 D2, §6): Electron and the native modules, updated
 * by electron-updater from the same `desktop-latest` release (its
 * `latest.yml` / `latest-linux.yml`, sha512-checked). It downloads in the
 * background and installs on quit; nothing interrupts the person. When the
 * newest app layer needs a newer shell than the one running, the app layer
 * waits and a banner asks for a restart once the shell is downloaded.
 *
 * Written against the slice of electron-updater's `autoUpdater` it uses, so
 * it is tested without Electron.
 */

export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease?: boolean;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: "update-downloaded", listener: (info: { version: string }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type ShellState =
  | { kind: "current" }
  | { kind: "downloading"; wanted: string | null }
  | { kind: "ready"; version: string; required: boolean };

export interface ShellUpdaterOptions {
  updater: AutoUpdaterLike;
  /** The running shell's version, `app.getVersion()`. */
  version: string;
  /** Called whenever the state changes: the window shows the restart banner from it. */
  onState?: (state: ShellState) => void;
  log?: { warn(message: string, extra?: unknown): void };
}

export class ShellUpdater {
  readonly #o: ShellUpdaterOptions;
  #state: ShellState = { kind: "current" };
  #required: string | null = null;
  #checking: Promise<void> | null = null;

  constructor(options: ShellUpdaterOptions) {
    this.#o = options;
    const u = options.updater;
    u.autoDownload = true;
    u.autoInstallOnAppQuit = true;
    u.on("update-downloaded", (info) => {
      const required = this.#required !== null && compareVersions(info.version, this.#required) >= 0;
      this.#set({ kind: "ready", version: info.version, required });
    });
    u.on("error", (error) => {
      options.log?.warn("shell update failed", error.message);
      if (this.#state.kind === "downloading") this.#set({ kind: "current" });
    });
  }

  get state(): ShellState {
    return this.#state;
  }

  /** Whether the running shell can run an app layer that needs `shellMin`. */
  satisfies(shellMin: string): boolean {
    return compareVersions(this.#o.version, shellMin) >= 0;
  }

  /**
   * Looks for a new shell. `shellMin` comes from a manifest whose app layer
   * this shell is too old for: the downloaded shell is then marked required.
   */
  async check(shellMin?: string): Promise<void> {
    if (shellMin && !this.satisfies(shellMin)) {
      this.#required = shellMin;
      if (this.#state.kind === "ready" && compareVersions(this.#state.version, shellMin) >= 0) {
        this.#set({ ...this.#state, required: true });
        return;
      }
    }
    if (this.#state.kind === "ready") return;
    if (this.#checking) return this.#checking;
    this.#checking = (async () => {
      try {
        if (this.#state.kind === "current" && this.#required) this.#set({ kind: "downloading", wanted: this.#required });
        await this.#o.updater.checkForUpdates();
      } catch (error) {
        this.#o.log?.warn("shell update check failed", error instanceof Error ? error.message : error);
        if (this.#state.kind === "downloading") this.#set({ kind: "current" });
      } finally {
        this.#checking = null;
      }
    })();
    return this.#checking;
  }

  /** The banner's Restart button. */
  restartNow(): void {
    if (this.#state.kind === "ready") this.#o.updater.quitAndInstall(true, true);
  }

  #set(state: ShellState): void {
    this.#state = state;
    this.#o.onState?.(state);
  }
}
