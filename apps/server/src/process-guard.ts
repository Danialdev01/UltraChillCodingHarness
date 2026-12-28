/**
 * What the server does with an error nothing caught.
 *
 * Every running agent lives in this process, so one background bug must not
 * end them all without warning:
 *
 * - an unhandled promise rejection is one task that failed: logged and
 *   counted, and the server goes on -- unless they come in a burst, which
 *   says something is broken for good;
 * - an uncaught exception may have left anything half done: the server shuts
 *   down in order and exits 1, the service manager starts it again, and the
 *   turns it cut off carry on (`restart-recovery.ts`);
 * - either one before the server is up ends it at once, as Node would.
 */

export const REJECTION_BURST = 20;
export const REJECTION_WINDOW_MS = 60_000;

export type UncaughtKind = "exception" | "rejection" | "rejection_burst";

export interface ProcessGuardOptions {
  log(entry: { kind: UncaughtKind; error: unknown }): void;
  /** Counts each one (`/metrics`, the reliability figures). */
  onError?(kind: "exception" | "rejection"): void;
  /** Shuts down in order, then exits 1. Called once. */
  restart(reason: string): void;
  exit?(code: number): void;
  now?(): number;
}

export class ProcessGuard {
  #ready = false;
  #restarting = false;
  #recent: number[] = [];

  constructor(private readonly options: ProcessGuardOptions) {}

  install(target: Pick<NodeJS.Process, "on"> = process): this {
    target.on("uncaughtException", (error: unknown) => this.exception(error));
    target.on("unhandledRejection", (error: unknown) => this.rejection(error));
    return this;
  }

  /** The server is up: from here on an error is survived or shut down for, not died of. */
  ready(): void {
    this.#ready = true;
  }

  exception(error: unknown): void {
    this.#record("exception", error);
    if (!this.#ready) return this.#exit();
    this.#restart(`uncaught exception: ${messageOf(error)}`);
  }

  rejection(error: unknown): void {
    this.#record("rejection", error);
    if (!this.#ready) return this.#exit();
    const now = this.options.now?.() ?? Date.now();
    this.#recent = this.#recent.filter((at) => now - at < REJECTION_WINDOW_MS);
    this.#recent.push(now);
    if (this.#recent.length <= REJECTION_BURST) return;
    if (!this.#restarting) this.#log("rejection_burst", error);
    this.#restart(`${this.#recent.length} unhandled rejections within a minute, the last: ${messageOf(error)}`);
  }

  #record(kind: "exception" | "rejection", error: unknown): void {
    this.#log(kind, error);
    try {
      this.options.onError?.(kind);
    } catch {
      // Counting must not be what ends the server.
    }
  }

  #log(kind: UncaughtKind, error: unknown): void {
    try {
      this.options.log({ kind, error });
    } catch {
      // Nor must logging.
    }
  }

  #restart(reason: string): void {
    if (this.#restarting) return;
    this.#restarting = true;
    this.options.restart(reason);
  }

  #exit(): void {
    (this.options.exit ?? process.exit)(1);
  }
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).replace(/\s+/g, " ").slice(0, 300);
}

/**
 * A shutdown's steps, in order: one that throws is logged and the rest still
 * run, so a service that will not close cannot keep the agents from being
 * stopped cleanly.
 */
export async function runSteps(steps: readonly (readonly [name: string, run: () => unknown])[], onError: (name: string, error: unknown) => void): Promise<void> {
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (error) {
      onError(name, error);
    }
  }
}
