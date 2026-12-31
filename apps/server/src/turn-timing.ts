import { availableParallelism, loadavg } from "node:os";
import type { DomainEvent, GateCheckTiming, TurnTiming } from "@ucch/protocol";
import { registry as metrics } from "./metrics.js";

/**
 * Where an agent turn's time goes (plan15 Phase 0): waiting on the model,
 * running tools, or in the done gate. Measured before anything is made
 * faster, so the changes that matter can be told from the ones that don't.
 */

/** From a second to an hour: turns and checks are long. */
const LONG_BUCKETS: readonly number[] = [1, 2.5, 5, 10, 20, 30, 60, 120, 300, 600, 900, 1800, 3600];
/** Load average per core: 1 is every core busy. */
const LOAD_BUCKETS: readonly number[] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

const turnTime = metrics.histogram(
  "turn_time_seconds",
  "Where agent turns' wall time went, by provider and part: model, tools or gate",
  LONG_BUCKETS,
  ["provider", "part"],
);
export const gateCheckSeconds = metrics.histogram(
  "done_gate_check_seconds",
  "Done-gate check runs by scope and run: now, every_package, setup or baseline",
  LONG_BUCKETS,
  ["scope", "run"],
);
export const gateQueueSeconds = metrics.histogram(
  "done_gate_queue_seconds",
  "Time done-gate checks waited for the server's check queue (GATE_MAX_PARALLEL)",
  LONG_BUCKETS,
);
export const gateBaselines = metrics.counter(
  "done_gate_baselines_total",
  "Done-gate comparisons by where the answer came from: run, disk (the result cache) or shared (another turn's copy)",
  ["source"],
);
const cpuLoadAt = metrics.histogram(
  "cpu_load_per_core",
  "1-minute load average per core when a turn was admitted (admit) or a gate check started (gate_check)",
  LOAD_BUCKETS,
  ["moment"],
);

/**
 * The 1-minute load average per core, recorded under `moment`. The load
 * average rather than the sampler's CPU percent: it counts what waits for
 * a core as well as what runs, which is the crowding this is measuring.
 */
export function cpuLoad(moment: "admit" | "gate_check"): number {
  const load = Math.round((loadavg()[0]! / Math.max(1, availableParallelism())) * 100) / 100;
  cpuLoadAt.observe({ moment }, load);
  return load;
}

const MAX_CHECKS = 60;

/**
 * One turn's clock. Each moment counts once, as the gate's while it runs,
 * else as a tool's while one is in flight, else as the model's: a native
 * `done_gate` tool call is the gate's time, and parallel tool calls are not
 * counted twice.
 */
export class TurnClock {
  #startedAt: number | null = null;
  #endedAt: number | null = null;
  #since = 0;
  #tools = new Set<string>();
  #gates = 0;
  readonly #spent = { model: 0, tools: 0, gate: 0 };
  #admitLoad: number | undefined;
  readonly #checks: GateCheckTiming[] = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** The turn got its slot: the load it started into. */
  admitted(load: number): void {
    this.#admitLoad = load;
  }

  /** Follows the turn's events: its start, its tool calls and its end. Returns true at the end. */
  observe(event: DomainEvent): boolean {
    if (event.type === "turn.started") {
      if (this.#startedAt === null) {
        this.#startedAt = this.#since = this.now();
      }
    } else if (event.type === "agent.tool_use") {
      this.#tick();
      this.#tools.add(event.toolUseId);
    } else if (event.type === "agent.tool_result") {
      this.#tick();
      this.#tools.delete(event.toolUseId);
    } else if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") {
      if (this.#endedAt !== null || this.#startedAt === null) return false;
      this.#tick();
      this.#endedAt = this.now();
      this.#tools.clear();
      return true;
    }
    return false;
  }

  /** Times the gate: what `run` takes is the gate's, not the model's or a tool's. */
  async gate<T>(run: () => Promise<T>): Promise<T> {
    this.#tick();
    this.#gates++;
    try {
      return await run();
    } finally {
      this.#tick();
      this.#gates--;
    }
  }

  check(timing: GateCheckTiming): void {
    if (this.#checks.length < MAX_CHECKS) this.#checks.push(timing);
  }

  /** The split so far, or at the end; undefined for a turn that never started. */
  summary(): TurnTiming | undefined {
    if (this.#startedAt === null) return undefined;
    if (this.#endedAt === null) this.#tick();
    const seconds = (ms: number) => Math.round(ms) / 1000;
    return {
      modelSeconds: seconds(this.#spent.model),
      toolSeconds: seconds(this.#spent.tools),
      gateSeconds: seconds(this.#spent.gate),
      ...(this.#admitLoad !== undefined ? { admitLoad: this.#admitLoad } : {}),
      ...(this.#checks.length > 0 ? { checks: [...this.#checks] } : {}),
    };
  }

  /** Into the server's metrics, once the turn has ended. `gate` is false when its checks run on, and are timed on their own (`recordGate`). */
  record(provider: string, gate = true): void {
    const timing = this.summary();
    if (!timing) return;
    turnTime.observe({ provider, part: "model" }, timing.modelSeconds);
    turnTime.observe({ provider, part: "tools" }, timing.toolSeconds);
    if (gate) recordGate(provider, timing.gateSeconds);
  }

  #tick(): void {
    if (this.#startedAt === null || this.#endedAt !== null) return;
    const now = this.now();
    const part = this.#gates > 0 ? "gate" : this.#tools.size > 0 ? "tools" : "model";
    this.#spent[part] += Math.max(0, now - this.#since);
    this.#since = now;
  }
}

/** What a turn's checks took, into the server's metrics. */
export function recordGate(provider: string, seconds: number): void {
  turnTime.observe({ provider, part: "gate" }, seconds);
}
