import { updateErrorMessage, type UpdateStatus } from "./status.js";

/**
 * Updates for a copy built from source (`scripts/arch.sh`). It has no release
 * key, so it cannot check a signed manifest; it runs the install script
 * instead, which is what the person would do by hand:
 *
 * - a published release is installed, and updates itself from then on;
 * - otherwise the newest commit on main is built, unless this copy has it.
 *
 * Only a person's click starts it: a build is minutes of work for the
 * computer. The app then restarts by itself, once nothing is running here.
 * The script puts the new app in place as its last step, so one that fails or
 * is cut off leaves the installed copy as it was.
 */

const RETRY_MS = 10_000;

/** The script stopped; `output` is the end of what it printed. */
export class InstallError extends Error {
  constructor(readonly output: string) {
    super("the install script failed");
  }
}

export interface SourceUpdaterOptions {
  /** The version of the published release, or null when there is none. */
  release(): Promise<string | null>;
  /** The newest commit on main. */
  newest(): Promise<string>;
  /** The commit this copy was built from. */
  current(): Promise<{ sha: string; version: string } | null>;
  /** Runs the install script; throws `InstallError`. */
  install(): Promise<void>;
  /** Starts the installed copy in place of this one. */
  restart(): void;
  /** Whether an agent, a clone or an import is at work on this computer, which a restart would end. */
  working(): boolean;
  onStatus(status: UpdateStatus): void;
  log?: (message: string) => void;
}

export class SourceUpdater {
  readonly #o: SourceUpdaterOptions;
  #status: UpdateStatus = { state: "idle" };
  #running = false;
  /** Installed, and not started yet. */
  #installed: string | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: SourceUpdaterOptions) {
    this.#o = options;
  }

  get status(): UpdateStatus {
    return this.#status;
  }

  stop(): void {
    clearTimeout(this.#timer);
  }

  /** Never throws; the outcome arrives through `onStatus`. */
  async checkNow(): Promise<void> {
    if (this.#installed) return this.restartNow();
    if (this.#running) return;
    this.#running = true;
    this.#publish({ state: "checking" });
    try {
      const release = await this.#o.release();
      let version = release;
      if (!version) {
        const [newest, current] = await Promise.all([this.#o.newest(), this.#o.current()]);
        if (current?.sha === newest) return this.#publish({ state: "current", version: current.version });
        version = newest.slice(0, 7);
      }
      this.#publish(release ? { state: "installing" } : { state: "installing", building: true });
      await this.#o.install();
      this.#installed = version;
      this.restartNow();
    } catch (error) {
      this.#o.log?.(`update failed: ${error instanceof InstallError ? error.output : String(error)}`);
      this.#publish({ state: "error", message: error instanceof InstallError ? installErrorMessage(error.output) : updateErrorMessage(error) });
    } finally {
      this.#running = false;
    }
  }

  /** At once, or when the work on this computer is done. */
  restartNow(): void {
    if (!this.#installed) return;
    clearTimeout(this.#timer);
    if (this.#o.working()) {
      if (this.#status.state !== "waiting") this.#publish({ state: "waiting" });
      this.#timer = setTimeout(() => this.restartNow(), RETRY_MS);
      this.#timer.unref?.();
      return;
    }
    this.#publish({ state: "restart", version: this.#installed });
    this.#o.restart();
  }

  #publish(status: UpdateStatus): void {
    this.#status = status;
    this.#o.onStatus(status);
  }
}

function installErrorMessage(output: string): string {
  if (/sudo:/.test(output)) return "The update needs system packages that are not installed. Run the install script once in a terminal to add them.";
  if (/ENOSPC|No space left/i.test(output)) return "There is not enough disk space for the update.";
  if (/Could not resolve host|Could not reach|unable to access|ENOTFOUND|EAI_AGAIN/i.test(output)) return "Could not get the update. Check your connection and try again.";
  return "The update could not be installed. Your current version still works. Details are in update.log, in UCCH's data folder.";
}

/**
 * The environment for programs outside the AppImage: without its libraries and
 * folders, which would break them, and with nothing that waits for an answer.
 */
export function outsideEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { APPDIR: mount, APPIMAGE: _image, ARGV0: _argv0, OWD: _owd, NODE_ENV: _mode, NODE_OPTIONS: _node, ELECTRON_RUN_AS_NODE: _electron, ...rest } = env;
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(rest)) {
    if (!mount || !value?.includes(mount)) {
      out[name] = value;
      continue;
    }
    const kept = value.split(":").filter((part) => part && part !== mount && !part.startsWith(`${mount}/`));
    if (kept.length > 0) out[name] = kept.join(":");
  }
  return out;
}
