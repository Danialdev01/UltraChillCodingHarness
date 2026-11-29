import type { ServerResourceSettings } from "@ucch/protocol";

/**
 * Keeps the server under the CPU and memory limits set in Settings (plan6
 * §3) by pausing agents that are already running. The turn scheduler only
 * decides who may *start*; this decides who must stop for a while.
 *
 * - **CPU** over its limit, smoothed, for `sustainSeconds`: the newest
 *   running turn is frozen (its process group SIGSTOPped, or the native loop
 *   held at its next step). One per sample, then measure again. Once CPU is
 *   `resumeMarginPercent` below the limit, frozen turns thaw, oldest first,
 *   one per sample. One turn is always left running, so the server cannot
 *   freeze itself to a standstill, and a turn frozen for `maxFrozenMs` is
 *   stopped and continued later instead of sitting there forever.
 * - **Memory** over its limit: freezing frees no memory, so new turns are
 *   held back (`holding`), and if it stays over, the newest turn is stopped
 *   safely -- interrupted the way the stop button does it, which keeps its
 *   session -- to continue on that session once there is room again
 *   (`roomToContinue`). One every `memoryStepMs`, so what a stop frees shows
 *   up before the next.
 *
 * Pure policy: readings, clock and turns are injected, and a turn's
 * `freeze`, `thaw` and `checkpointStop` do the work and record it.
 */

export type GovernedKind = "cli" | "native" | "omp";

export interface GovernedTurn {
  threadId: string;
  turnId: string;
  kind: GovernedKind;
  /** ms, the governor's clock. */
  startedAt: number;
  /** Freeze it. False when it cannot be frozen now (no process yet, already ending). */
  freeze(reason: "cpu"): boolean;
  thaw(): void;
  /** Stop it safely and have it continue by itself later. */
  checkpointStop(reason: "cpu" | "memory"): void;
  /** The process at the root of the turn's tree, when it runs in one of its own. */
  pid?(): number | null;
}

/** An open turn as Settings → Admin → Usage lists it. */
export interface RunningTurn {
  threadId: string;
  turnId: string;
  kind: GovernedKind;
  startedAt: number;
  frozen: boolean;
  pid: number | null;
}

export interface GovernorReadings {
  /** Smoothed CPU percent of what the server may use. */
  cpu(): { percent: number; at: number } | null;
  memory(): { usedBytes: number; limitBytes: number; at: number } | null;
}

export interface ResourceGovernorOptions {
  readings: GovernorReadings;
  settings: () => ServerResourceSettings;
  now?: () => number;
  /** A reading older than this decides nothing. Default 60 s. */
  staleMs?: number;
  /** How long a turn may stay frozen before it is stopped instead. Default 10 min. */
  maxFrozenMs?: number;
  /** Memory over its limit this long before the first stop. Default 10 s. */
  memoryGraceMs?: number;
  /** Between two memory stops. Default 15 s. */
  memoryStepMs?: number;
  log?: (message: string, details: Record<string, unknown>) => void;
}

interface Entry {
  turn: GovernedTurn;
  frozenAt: number | null;
  stopping: boolean;
}

export class ResourceGovernor {
  readonly #options: ResourceGovernorOptions;
  readonly #now: () => number;
  readonly #turns = new Map<string, Entry>();
  #cpuOverSince: number | null = null;
  #memoryOverSince: number | null = null;
  #lastMemoryStopAt = Number.NEGATIVE_INFINITY;
  #holding = false;

  constructor(options: ResourceGovernorOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** A turn that has opened. Returns what to call however it ends. */
  register(turn: GovernedTurn): () => void {
    const entry: Entry = { turn, frozenAt: null, stopping: false };
    this.#turns.set(turn.threadId, entry);
    return () => {
      if (this.#turns.get(turn.threadId) === entry) this.#turns.delete(turn.threadId);
    };
  }

  /** Every open turn, newest first. */
  running(): RunningTurn[] {
    return [...this.#turns.values()]
      .map(({ turn, frozenAt }) => ({
        threadId: turn.threadId,
        turnId: turn.turnId,
        kind: turn.kind,
        startedAt: turn.startedAt,
        frozen: frozenAt !== null,
        pid: turn.pid?.() ?? null,
      }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Whether the thread's turn is frozen right now. */
  isFrozen(threadId: string): boolean {
    return this.#turns.get(threadId)?.frozenAt != null;
  }

  /** "Resume now": thaws this one turn, and keeps it running until the next time CPU calls for a freeze. */
  thaw(threadId: string): boolean {
    const entry = this.#turns.get(threadId);
    if (!entry || entry.frozenAt === null) return false;
    entry.frozenAt = null;
    entry.turn.thaw();
    this.#cpuOverSince = null;
    return true;
  }

  /** New turns wait: memory or CPU is at its limit, or turns are frozen. */
  get holding(): boolean {
    const settings = this.#options.settings();
    if (!settings.enabled) return false;
    return this.#holding || this.#frozen().length > 0;
  }

  /** How many turns are frozen. */
  get frozenCount(): number {
    return this.#frozen().length;
  }

  /**
   * Whether a turn stopped for resources (or by a restart) may continue now:
   * both figures under their resume line, and nothing frozen waiting ahead
   * of it. With limits off, always.
   */
  roomToContinue(): boolean {
    const settings = this.#options.settings();
    if (!settings.enabled) return true;
    if (this.#holding || this.#frozen().length > 0) return false;
    const cpu = this.#fresh(this.#options.readings.cpu());
    if (cpu && cpu.percent >= resumeThreshold(settings.cpuLimitPercent, settings.resumeMarginPercent)) return false;
    const memory = this.#memoryPercent();
    if (memory !== null && memory >= resumeThreshold(settings.memoryLimitPercent, settings.resumeMarginPercent)) return false;
    return true;
  }

  /** Looks at the latest readings: call it after every sample. */
  tick(): void {
    const settings = this.#options.settings();
    const now = this.#now();
    if (!settings.enabled) {
      // Limits switched off: nothing stays frozen.
      for (const entry of this.#frozen()) this.#thaw(entry, "limits off");
      this.#cpuOverSince = null;
      this.#memoryOverSince = null;
      this.#holding = false;
      return;
    }
    this.#memory(settings, now);
    this.#cpu(settings, now);
    // Frozen too long: stopped and continued later, rather than held open.
    for (const entry of this.#frozen()) {
      if (!entry.stopping && now - entry.frozenAt! >= (this.#options.maxFrozenMs ?? 10 * 60_000)) {
        this.#stop(entry, "cpu", "frozen too long");
      }
    }
  }

  #cpu(settings: ServerResourceSettings, now: number): void {
    const cpu = this.#fresh(this.#options.readings.cpu());
    if (!cpu) return;
    if (cpu.percent >= settings.cpuLimitPercent) {
      this.#cpuOverSince ??= now;
      if (now - this.#cpuOverSince < settings.sustainSeconds * 1000) return;
      const running = this.#active().filter((entry) => entry.frozenAt === null);
      // Always one left running.
      if (running.length <= 1) return;
      for (const entry of running.sort(newestFirst)) {
        if (entry.turn.freeze("cpu")) {
          entry.frozenAt = now;
          this.#options.log?.("froze an agent turn: CPU at its limit", {
            threadId: entry.turn.threadId,
            cpuPercent: Math.round(cpu.percent),
            limit: settings.cpuLimitPercent,
          });
          return;
        }
      }
      return;
    }
    this.#cpuOverSince = null;
    if (cpu.percent < resumeThreshold(settings.cpuLimitPercent, settings.resumeMarginPercent)) {
      const [oldest] = this.#frozen().sort((a, b) => a.frozenAt! - b.frozenAt!);
      if (oldest) this.#thaw(oldest, "CPU below its resume line");
    }
  }

  #memory(settings: ServerResourceSettings, now: number): void {
    const percent = this.#memoryPercent();
    if (percent === null) return;
    if (percent >= settings.memoryLimitPercent) {
      this.#holding = true;
      this.#memoryOverSince ??= now;
      if (now - this.#memoryOverSince < (this.#options.memoryGraceMs ?? 10_000)) return;
      if (now - this.#lastMemoryStopAt < (this.#options.memoryStepMs ?? 15_000)) return;
      const [newest] = this.#active().sort(newestFirst);
      if (!newest) return;
      this.#lastMemoryStopAt = now;
      this.#stop(newest, "memory", `memory at ${Math.round(percent)}%`);
      return;
    }
    this.#memoryOverSince = null;
    if (percent < resumeThreshold(settings.memoryLimitPercent, settings.resumeMarginPercent)) this.#holding = false;
  }

  #stop(entry: Entry, reason: "cpu" | "memory", why: string): void {
    entry.stopping = true;
    this.#options.log?.("stopped an agent turn to continue later", { threadId: entry.turn.threadId, reason, why });
    entry.turn.checkpointStop(reason);
  }

  #thaw(entry: Entry, why: string): void {
    entry.frozenAt = null;
    this.#options.log?.("thawed an agent turn", { threadId: entry.turn.threadId, why });
    entry.turn.thaw();
  }

  #memoryPercent(): number | null {
    const memory = this.#fresh(this.#options.readings.memory());
    if (!memory || memory.limitBytes <= 0) return null;
    return (memory.usedBytes / memory.limitBytes) * 100;
  }

  #fresh<T extends { at: number }>(reading: T | null): T | null {
    if (!reading) return null;
    return this.#now() - reading.at > (this.#options.staleMs ?? 60_000) ? null : reading;
  }

  #active(): Entry[] {
    return [...this.#turns.values()].filter((entry) => !entry.stopping);
  }

  #frozen(): Entry[] {
    return [...this.#turns.values()].filter((entry) => entry.frozenAt !== null);
  }
}

function newestFirst(a: Entry, b: Entry): number {
  return b.turn.startedAt - a.turn.startedAt;
}

/** Even the lowest limit must have a reachable resume threshold. */
function resumeThreshold(limit: number, margin: number): number {
  return Math.max(1, limit - margin);
}
