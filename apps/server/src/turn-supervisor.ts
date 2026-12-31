/**
 * Watches every open agent turn for one that is stuck, and follows it up.
 *
 * Three things it looks for, whatever the harness:
 *
 * - a loop: the agent makes the same tool call and gets the same result
 *   again and again (`loopRepeats` times in its last `loopWindow` calls), or
 *   goes round a short cycle of two or three calls `cycleRepeats` times;
 * - quiet: nothing has come from the turn for `quietMs` -- `quietToolMs`
 *   while a tool call is running, since a build or a test suite may take
 *   that long without a word;
 * - long: every `longMs` the turn has run, a check-in.
 *
 * What it does is the reactor's (`SupervisorActions`): the first time, a
 * nudge -- a follow-up message to the agent, saying what was seen. A loop
 * seen again after the nudge, or a turn still quiet `graceMs` after it, is
 * stopped. A long run is only ever nudged: taking long is not being stuck.
 *
 * Calls that wait on something by design -- reading a background task's
 * output, a status poll, a sleep -- are left out of the loop count.
 *
 * Pure bookkeeping on an injected clock; `tick` is driven from outside.
 */
import { createHash } from "node:crypto";
import type { DomainEvent, SupervisedProblem } from "@ucch/protocol";

export interface SupervisorPolicy {
  loopRepeats: number;
  loopWindow: number;
  cycleRepeats: number;
  quietMs: number;
  quietToolMs: number;
  longMs: number;
  graceMs: number;
}

export const DEFAULT_POLICY: SupervisorPolicy = {
  loopRepeats: 4,
  loopWindow: 12,
  cycleRepeats: 3,
  quietMs: 10 * 60_000,
  quietToolMs: 30 * 60_000,
  longMs: 45 * 60_000,
  graceMs: 5 * 60_000,
};

export interface Finding {
  problem: SupervisedProblem;
  /** What was seen, for the person and for the agent. */
  detail: string;
}

export interface SupervisorActions {
  /** Follow the agent up: it is told what was seen and asked to change course. */
  nudge(threadId: string, turnId: string, finding: Finding): void;
  /** Stop the turn: the nudge did not help. */
  stop(threadId: string, turnId: string, finding: Finding): void;
}

/** Tools whose repeated calls are waiting, not looping. */
const POLLING = /(output|status|wait|sleep|poll|monitor|inbox|progress|tail)/i;

interface Call {
  name: string;
  input: string;
  /** The turn's own (""), or one of its subagents'. */
  lane: string;
}

interface Watch {
  threadId: string;
  turnId: string;
  startedAt: number;
  lastActivity: number;
  /** Calls started and not yet returned, by id. */
  open: Map<string, Call>;
  /** Signatures of finished calls (call and result), newest last, per lane (the turn, or one of its subagents). */
  lanes: Map<string, string[]>;
  /** Readable names of those signatures, for the detail line. */
  names: Map<string, string>;
  /** The problem the turn was last nudged for, and when; null before any. */
  nudged: { problem: SupervisedProblem; at: number } | null;
  /** Check-ins sent so far for its length. */
  checkIns: number;
  /** Frozen by the resource governor: quiet on purpose. */
  paused: boolean;
  /** Its checks are queued or running since then: the agent has nothing to say until they answer. */
  checkingSince: number | null;
  stopped: boolean;
}

export class TurnSupervisor {
  readonly #policy: SupervisorPolicy;
  readonly #actions: SupervisorActions;
  readonly #now: () => number;
  readonly #watches = new Map<string, Watch>();

  constructor(actions: SupervisorActions, options: { policy?: Partial<SupervisorPolicy>; now?: () => number } = {}) {
    this.#actions = actions;
    this.#policy = { ...DEFAULT_POLICY, ...options.policy };
    this.#now = options.now ?? Date.now;
  }

  /** Starts watching a turn that has opened. Returns what to call however it ends. */
  watch(threadId: string, turnId: string): () => void {
    const now = this.#now();
    const watch: Watch = {
      threadId,
      turnId,
      startedAt: now,
      lastActivity: now,
      open: new Map(),
      lanes: new Map(),
      names: new Map(),
      nudged: null,
      checkIns: 0,
      paused: false,
      checkingSince: null,
      stopped: false,
    };
    this.#watches.set(threadId, watch);
    return () => {
      if (this.#watches.get(threadId) === watch) this.#watches.delete(threadId);
    };
  }

  /** The turns being watched, for the metrics and the admin page. */
  get watching(): number {
    return this.#watches.size;
  }

  /** One of a watched turn's events, as it is written. */
  observe(event: DomainEvent): void {
    if (!("threadId" in event) || typeof event.threadId !== "string") return;
    const watch = this.#watches.get(event.threadId);
    if (!watch || watch.stopped) return;
    if ("turnId" in event && event.turnId !== watch.turnId) return;
    // The supervisor's own notice is not the agent's answer to it.
    if (event.type === "agent.supervised") return;
    watch.lastActivity = this.#now();
    // Anything from the agent answers a nudge for being quiet.
    if (watch.nudged?.problem === "quiet") watch.nudged = null;
    if (event.type === "agent.checks_progress") {
      if (event.stage !== "done") watch.checkingSince ??= watch.lastActivity;
      else if (watch.checkingSince !== null) {
        // The checks' time is not the agent's: it does not bring a check-in closer.
        watch.startedAt += watch.lastActivity - watch.checkingSince;
        watch.checkingSince = null;
      }
      return;
    }
    if (event.type === "turn.paused") watch.paused = true;
    else if (event.type === "turn.resumed") watch.paused = false;
    if (event.type === "agent.tool_use") {
      watch.open.set(event.toolUseId, { name: event.name, input: stable(event.input), lane: event.subagentId ?? "" });
      return;
    }
    if (event.type !== "agent.tool_result") return;
    const call = watch.open.get(event.toolUseId);
    watch.open.delete(event.toolUseId);
    if (!call || POLLING.test(call.name)) return;
    const lane = call.lane;
    const signature = digest(`${call.name}\0${call.input}\0${event.isError ? "error" : "ok"}\0${event.content}`);
    watch.names.set(signature, describeCall(call));
    const calls = watch.lanes.get(lane) ?? [];
    calls.push(signature);
    if (calls.length > this.#policy.loopWindow) calls.splice(0, calls.length - this.#policy.loopWindow);
    watch.lanes.set(lane, calls);
    const loop = this.#loopIn(calls, watch.names);
    if (loop) this.#found(watch, { problem: "loop", detail: loop });
  }

  /** Looks at every watched turn for one gone quiet or running long: call it every half minute or so. */
  tick(): void {
    const now = this.#now();
    for (const watch of [...this.#watches.values()]) {
      if (watch.stopped) continue;
      // Frozen for the server's limits, or waiting for its checks: its quiet is not the agent's doing.
      if (watch.paused || watch.checkingSince !== null) {
        watch.lastActivity = now;
        continue;
      }
      const quietFor = now - watch.lastActivity;
      const limit = watch.open.size > 0 ? this.#policy.quietToolMs : this.#policy.quietMs;
      if (watch.nudged?.problem === "quiet") {
        // Nudged for being quiet, and nothing since: stopped once the grace is up.
        if (now - watch.nudged.at >= this.#policy.graceMs) {
          this.#stop(watch, { problem: "quiet", detail: `Still nothing from the agent ${minutes(now - watch.nudged.at)} after it was followed up.` });
        }
        continue;
      }
      if (quietFor >= limit) {
        const running = [...watch.open.values()].at(-1);
        this.#found(watch, {
          problem: "quiet",
          detail: running
            ? `Nothing from the agent for ${minutes(quietFor)} while ${describeCall(running)} runs.`
            : `Nothing from the agent for ${minutes(quietFor)}.`,
        });
        continue;
      }
      const ranFor = now - watch.startedAt;
      if (ranFor >= this.#policy.longMs * (watch.checkIns + 1)) {
        watch.checkIns++;
        this.#actions.nudge(watch.threadId, watch.turnId, { problem: "long", detail: `The turn has run for ${minutes(ranFor)}.` });
      }
    }
  }

  /** A problem seen: nudged the first time, stopped if it was already nudged for it. */
  #found(watch: Watch, finding: Finding): void {
    if (watch.nudged?.problem === finding.problem) {
      this.#stop(watch, finding);
      return;
    }
    watch.nudged = { problem: finding.problem, at: this.#now() };
    // The nudge is a fresh start for the count: only calls after it say it did not help.
    if (finding.problem === "loop") watch.lanes.clear();
    this.#actions.nudge(watch.threadId, watch.turnId, finding);
  }

  #stop(watch: Watch, finding: Finding): void {
    watch.stopped = true;
    this.#actions.stop(watch.threadId, watch.turnId, finding);
  }

  /** The loop in a lane's latest calls, described; null when there is none. */
  #loopIn(calls: readonly string[], names: ReadonlyMap<string, string>): string | null {
    const latest = calls.at(-1)!;
    const same = calls.filter((signature) => signature === latest).length;
    if (same >= this.#policy.loopRepeats) {
      return `The agent made the same call ${same} times in its last ${calls.length}, with the same result each time: ${names.get(latest)}.`;
    }
    for (const period of [2, 3]) {
      const span = period * this.#policy.cycleRepeats;
      if (calls.length < span) continue;
      const tail = calls.slice(-span);
      const cycle = tail.slice(0, period);
      if (new Set(cycle).size < period) continue;
      if (tail.every((signature, i) => signature === cycle[i % period])) {
        return `The agent went round the same ${period} calls ${this.#policy.cycleRepeats} times, with the same results: ${cycle.map((s) => names.get(s)).join(", then ")}.`;
      }
    }
    return null;
  }
}

/** JSON with its keys sorted, so the same input reads the same however it was built. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  ) ?? "null";
}

function digest(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** A call as one short line: the tool, and the start of what it was given. */
function describeCall(call: Call): string {
  const input = call.input.length > 80 ? `${call.input.slice(0, 77)}...` : call.input;
  return `${call.name} ${input}`;
}

function minutes(ms: number): string {
  const n = Math.round(ms / 60_000);
  return n === 1 ? "1 minute" : `${n} minutes`;
}
