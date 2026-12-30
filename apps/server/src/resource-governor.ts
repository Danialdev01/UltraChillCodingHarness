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
 * - **Memory** over its limit, or under pressure (PSI: time stalled waiting
 *   for memory), in steps, so a turn is cut off only as a last resort:
 *   1. new turns are held back (`holding`) and idle browser sessions are
 *      closed (`reclaim`), at once;
 *   2. still over after `memoryGraceMs`: the newest turn is frozen, one per
 *      `memoryStepMs`, always leaving one running. Freezing frees nothing,
 *      but it stops the growth;
 *   3. only at `memoryHardLimitPercent` (or frozen past `maxFrozenMs`) is a
 *      turn stopped safely -- interrupted the way the stop button does it,
 *      which keeps its session -- to continue once there is room
 *      (`roomToContinue`). One between tool calls is picked first; when
 *      every turn has a call open, the stop waits up to `toolWaitMs` for one
 *      to finish.
 *   Under the resume line again, memory-frozen turns thaw, oldest first.
 *   With no agent running, or none left unfrozen, waiting frees nothing: up to
 *   `idleMemoryLine` one goes on all the same, or the server would stand still.
 * - **Admission** (`cpuAdmission`, on by default, whatever `enabled` says):
 *   while CPU stays at its limit for `sustainSeconds` and an agent turn is
 *   running, new turns wait (`holding`, `holdReason` "cpu") until CPU is
 *   back under its resume line (plan15 Phase 1).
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
  freeze(reason: "cpu" | "memory"): boolean;
  thaw(): void;
  /** Stop it safely and have it continue by itself later. */
  checkpointStop(reason: "cpu" | "memory"): void;
  /** The process at the root of the turn's tree, when it runs in one of its own. */
  pid?(): number | null;
  /** Whether a tool call is open: a stop now would cut it off. Unknown counts as none. */
  toolCallRunning?(): boolean;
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
  /** `pressureSome`: PSI `some avg10`, percent of time stalled on memory; null or absent without PSI. */
  memory(): { usedBytes: number; limitBytes: number; pressureSome?: number | null; at: number } | null;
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
  /** At the hard limit, how long a stop waits for an open tool call to finish. Default 60 s. */
  toolWaitMs?: number;
  /** Frees what can go without touching a turn (idle browser sessions). Resolves to how many things it freed. */
  reclaim?: () => Promise<number>;
  log?: (message: string, details: Record<string, unknown>) => void;
}

interface Entry {
  turn: GovernedTurn;
  frozenAt: number | null;
  /** What it was frozen for: each limit thaws only its own. */
  frozenFor: "cpu" | "memory" | null;
  stopping: boolean;
}

export class ResourceGovernor {
  readonly #options: ResourceGovernorOptions;
  readonly #now: () => number;
  readonly #turns = new Map<string, Entry>();
  #cpuOverSince: number | null = null;
  #memoryOverSince: number | null = null;
  #lastMemoryStepAt = Number.NEGATIVE_INFINITY;
  #lastReclaimAt = Number.NEGATIVE_INFINITY;
  #hardSince: number | null = null;
  #holding = false;
  /** CPU over its limit since (for admission), and whether new turns are held for it. */
  #admissionOverSince: number | null = null;
  #cpuHolding = false;

  constructor(options: ResourceGovernorOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** A turn that has opened. Returns what to call however it ends. */
  register(turn: GovernedTurn): () => void {
    const entry: Entry = { turn, frozenAt: null, frozenFor: null, stopping: false };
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
    entry.frozenFor = null;
    entry.turn.thaw();
    this.#cpuOverSince = null;
    return true;
  }

  /** New turns wait: memory or CPU is at its limit, or turns are frozen. */
  get holding(): boolean {
    const settings = this.#options.settings();
    const cpu = settings.cpuAdmission && this.#cpuHolding;
    if (!settings.enabled) return cpu;
    return this.#holding || this.#frozen().length > 0 || cpu;
  }

  /**
   * `holding`, for a start that would be the server's only agent (`idle`):
   * what keeps memory over its limit is then not an agent that will end, so
   * only a real shortage holds it.
   */
  holdsStart(idle: boolean): boolean {
    return idle ? this.#options.settings().enabled && this.#short() : this.holding;
  }

  /** Memory too short for even one agent. */
  #short(): boolean {
    const settings = this.#options.settings();
    const percent = this.#memoryPercent();
    const pressure = this.#pressure();
    return (percent !== null && percent >= idleMemoryLine(settings)) || (pressure !== null && pressure >= settings.memoryPressurePercent);
  }

  /**
   * Why new turns are held, for the queued thread's message: memory when it
   * is over, CPU when CPU holds them or a turn is frozen for it, otherwise
   * memory.
   */
  get holdReason(): "cpu" | "memory" {
    const settings = this.#options.settings();
    if (settings.enabled && this.#holding) return "memory";
    if (settings.cpuAdmission && this.#cpuHolding) return "cpu";
    return settings.enabled && this.#frozen("cpu").length > 0 ? "cpu" : "memory";
  }

  /** How many turns are frozen. */
  get frozenCount(): number {
    return this.#frozen().length;
  }

  /**
   * Whether a turn stopped for resources (or by a restart) may continue now:
   * both figures under their resume line, and nothing frozen waiting ahead
   * of it; with no turn open, only a real shortage of memory keeps it waiting.
   * With limits off, always.
   */
  roomToContinue(): boolean {
    const settings = this.#options.settings();
    if (!settings.enabled) return true;
    if (this.#turns.size === 0) return !this.#short();
    if (this.#holding || this.#frozen().length > 0) return false;
    const cpu = this.#fresh(this.#options.readings.cpu());
    if (cpu && cpu.percent >= resumeThreshold(settings.cpuLimitPercent, settings.resumeMarginPercent)) return false;
    const memory = this.#memoryPercent();
    if (memory !== null && memory >= resumeThreshold(settings.memoryLimitPercent, settings.resumeMarginPercent)) return false;
    const pressure = this.#pressure();
    if (pressure !== null && pressure >= settings.memoryPressurePercent / 2) return false;
    return true;
  }

  /** Looks at the latest readings: call it after every sample. */
  tick(): void {
    const settings = this.#options.settings();
    const now = this.#now();
    this.#admission(settings, now);
    if (!settings.enabled) {
      // Limits switched off: nothing stays frozen.
      for (const entry of this.#frozen()) this.#thaw(entry, "limits off");
      this.#cpuOverSince = null;
      this.#memoryOverSince = null;
      this.#hardSince = null;
      this.#holding = false;
      return;
    }
    this.#memory(settings, now);
    this.#cpu(settings, now);
    // The turn left running has ended: another takes its place.
    if (this.#active().every((entry) => entry.frozenAt !== null) && !this.#short()) {
      const [oldest] = this.#frozen().filter((entry) => !entry.stopping).sort((a, b) => a.frozenAt! - b.frozenAt!);
      if (oldest) this.#thaw(oldest, "no other agent is running");
    }
    // Frozen too long: stopped and continued later, rather than held open.
    for (const entry of this.#frozen()) {
      if (!entry.stopping && now - entry.frozenAt! >= (this.#options.maxFrozenMs ?? 10 * 60_000)) {
        this.#stop(entry, entry.frozenFor ?? "cpu", "frozen too long");
      }
    }
  }

  /**
   * New turns held while CPU stays at its limit and a turn is running: with
   * none running there is nothing of the agents' to slow down, so a person's
   * own build never keeps the first turn out. A stale reading holds nothing.
   */
  #admission(settings: ServerResourceSettings, now: number): void {
    const cpu = this.#fresh(this.#options.readings.cpu());
    if (!settings.cpuAdmission || !cpu || this.#turns.size === 0) {
      this.#admissionOverSince = null;
      this.#cpuHolding = false;
      return;
    }
    if (cpu.percent >= settings.cpuLimitPercent) {
      this.#admissionOverSince ??= now;
      if (!this.#cpuHolding && now - this.#admissionOverSince >= settings.sustainSeconds * 1000) {
        this.#cpuHolding = true;
        this.#options.log?.("holding new agent turns: CPU at its limit", { cpuPercent: Math.round(cpu.percent), limit: settings.cpuLimitPercent });
      }
      return;
    }
    this.#admissionOverSince = null;
    if (this.#cpuHolding && cpu.percent < resumeThreshold(settings.cpuLimitPercent, settings.resumeMarginPercent)) this.#cpuHolding = false;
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
          entry.frozenFor = "cpu";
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
      const [oldest] = this.#frozen("cpu").sort((a, b) => a.frozenAt! - b.frozenAt!);
      if (oldest) this.#thaw(oldest, "CPU below its resume line");
    }
  }

  #memory(settings: ServerResourceSettings, now: number): void {
    const percent = this.#memoryPercent();
    const pressure = this.#pressure();
    if (percent === null && pressure === null) return;
    const over = (percent !== null && percent >= settings.memoryLimitPercent) || (pressure !== null && pressure >= settings.memoryPressurePercent);
    if (!over) {
      this.#memoryOverSince = null;
      this.#hardSince = null;
      const underResume =
        (percent === null || percent < resumeThreshold(settings.memoryLimitPercent, settings.resumeMarginPercent)) &&
        (pressure === null || pressure < settings.memoryPressurePercent / 2);
      if (underResume) {
        this.#holding = false;
        const [oldest] = this.#frozen("memory").sort((a, b) => a.frozenAt! - b.frozenAt!);
        if (oldest) this.#thaw(oldest, "memory below its resume line");
      }
      return;
    }
    const why = `memory at ${percent === null ? "?" : Math.round(percent)}%${pressure ? `, ${Math.round(pressure)}% stalled` : ""}`;
    // 1. Hold new turns, and free what costs no turn anything.
    if (!this.#holding) this.#options.log?.("holding new agent turns: memory at its limit", { why, limit: settings.memoryLimitPercent });
    this.#holding = true;
    this.#memoryOverSince ??= now;
    const step = this.#options.memoryStepMs ?? 15_000;
    if (this.#options.reclaim && now - this.#lastReclaimAt >= step) {
      this.#lastReclaimAt = now;
      this.#options
        .reclaim()
        .then((freed) => {
          if (freed > 0) this.#options.log?.("freed idle browser sessions: memory at its limit", { freed, why });
        })
        .catch(() => {});
    }
    if (now - this.#memoryOverSince < (this.#options.memoryGraceMs ?? 10_000)) return;
    if (now - this.#lastMemoryStepAt < step) return;
    const hard = percent !== null && percent >= Math.max(settings.memoryHardLimitPercent, settings.memoryLimitPercent);
    if (!hard) {
      this.#hardSince = null;
      // 2. Freeze the newest, leaving one running.
      const running = this.#active().filter((entry) => entry.frozenAt === null);
      if (running.length <= 1) return;
      for (const entry of running.sort(newestFirst)) {
        if (entry.turn.freeze("memory")) {
          entry.frozenAt = now;
          entry.frozenFor = "memory";
          this.#lastMemoryStepAt = now;
          this.#options.log?.("froze an agent turn: memory at its limit", { threadId: entry.turn.threadId, why });
          return;
        }
      }
      return;
    }
    // 3. The hard limit: stop one, between tool calls when there is one.
    this.#hardSince ??= now;
    const candidates = this.#active().sort(newestFirst);
    if (candidates.length === 0) return;
    const idle = candidates.find((entry) => !entry.turn.toolCallRunning?.());
    const waited = now - this.#hardSince >= (this.#options.toolWaitMs ?? 60_000);
    const target = idle ?? (waited ? candidates[0] : undefined);
    if (!target) return;
    this.#lastMemoryStepAt = now;
    this.#hardSince = null;
    this.#stop(target, "memory", `${why}: at the hard limit`);
  }

  #stop(entry: Entry, reason: "cpu" | "memory", why: string): void {
    entry.stopping = true;
    this.#options.log?.("stopped an agent turn to continue later", { threadId: entry.turn.threadId, reason, why });
    entry.turn.checkpointStop(reason);
  }

  #thaw(entry: Entry, why: string): void {
    entry.frozenAt = null;
    entry.frozenFor = null;
    this.#options.log?.("thawed an agent turn", { threadId: entry.turn.threadId, why });
    entry.turn.thaw();
  }

  #memoryPercent(): number | null {
    const memory = this.#fresh(this.#options.readings.memory());
    if (!memory || memory.limitBytes <= 0) return null;
    return (memory.usedBytes / memory.limitBytes) * 100;
  }

  #pressure(): number | null {
    return this.#fresh(this.#options.readings.memory())?.pressureSome ?? null;
  }

  #fresh<T extends { at: number }>(reading: T | null): T | null {
    if (!reading) return null;
    return this.#now() - reading.at > (this.#options.staleMs ?? 60_000) ? null : reading;
  }

  #active(): Entry[] {
    return [...this.#turns.values()].filter((entry) => !entry.stopping);
  }

  #frozen(reason?: "cpu" | "memory"): Entry[] {
    return [...this.#turns.values()].filter((entry) => entry.frozenAt !== null && (!reason || entry.frozenFor === reason));
  }
}

function newestFirst(a: Entry, b: Entry): number {
  return b.turn.startedAt - a.turn.startedAt;
}

/** Percent of memory under which one agent may run whatever the limit: short of the hard limit, and never below the limit itself. */
export function idleMemoryLine(settings: Pick<ServerResourceSettings, "memoryLimitPercent" | "memoryHardLimitPercent" | "resumeMarginPercent">): number {
  return Math.max(settings.memoryLimitPercent, settings.memoryHardLimitPercent - settings.resumeMarginPercent);
}

/** Even the lowest limit must have a reachable resume threshold. */
function resumeThreshold(limit: number, margin: number): number {
  return Math.max(1, limit - margin);
}
