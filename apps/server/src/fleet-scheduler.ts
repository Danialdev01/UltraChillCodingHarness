import { LOCAL_NODE_ID } from "@ucch/protocol";
import { TurnScheduler, type TurnKind, type TurnRequest, type WaitReason } from "./turn-scheduler.js";

/**
 * One turn scheduler per server, so a worker adds room for more agents
 * instead of sharing main's.
 *
 * A Claude Code, Codex or OMP turn is a process on the server its folder is
 * on, and takes a slot there: that server's total, and the account's own
 * allowance on it. The native loop runs in main's process wherever its files
 * are, so it always counts against main -- but a turn whose server is
 * offline waits for it like any other.
 *
 * Main's scheduler is the one it always had, with the resource governor and
 * measured memory. A worker's holds new turns back while it is offline, and
 * while it has little memory left; turns waiting for an offline server never
 * time out.
 */

/** A worker with less free memory than this share starts no new turn. */
export const WORKER_MEMORY_FLOOR = 0.05;

export interface ServerReading {
  online: boolean;
  /** Most agent runs it takes at once; null until it has said. */
  maxRuns: number | null;
  memFree: number;
  memTotal: number;
}

export interface FleetSchedulerOptions {
  local: TurnScheduler;
  /** What a worker last reported; null when it is not known at all. */
  read(nodeId: string): ServerReading | null;
  /** CLI turns one account may run at once on each worker. */
  cliPerUser: number;
  maxWaiting?: number | undefined;
}

/** A request that says which server the turn's folder is on. Absent: main. */
export type FleetRequest = TurnRequest & { nodeId?: string | undefined };

/** What starts turns: the fleet, or in a test one scheduler alone. */
export interface TurnSlots {
  acquire(request: FleetRequest): Promise<() => void>;
}

export class FleetScheduler implements TurnSlots {
  readonly #options: FleetSchedulerOptions;
  readonly #workers = new Map<string, TurnScheduler>();

  #held = false;

  constructor(options: FleetSchedulerOptions) {
    this.#options = options;
  }

  async acquire({ nodeId, ...request }: FleetRequest): Promise<() => void> {
    const { local } = this.#options;
    if (!nodeId || nodeId === LOCAL_NODE_ID) return local.acquire(request);
    const there = await this.#worker(nodeId).acquire(request);
    if (request.kind !== "native") return there;
    // The loop itself runs here: main's slot too, once its server can be reached.
    try {
      const here = await local.acquire(request);
      return () => {
        here();
        there();
      };
    } catch (error) {
      there();
      throw error;
    }
  }

  lease({ nodeId, ...request }: Parameters<TurnScheduler["lease"]>[0] & { nodeId?: string | undefined }): ReturnType<TurnScheduler["lease"]> {
    return (nodeId && nodeId !== LOCAL_NODE_ID ? this.#worker(nodeId) : this.#options.local).lease(request);
  }

  waitOf(threadId: string): { ahead: number; reason: WaitReason } | null {
    for (const scheduler of this.#all()) {
      const wait = scheduler.waitOf(threadId);
      if (wait) return wait;
    }
    return null;
  }

  /** Turns running and waiting on every server together, by kind. */
  stats(): ReturnType<TurnScheduler["stats"]> {
    const sum = { running: { cli: 0, native: 0, omp: 0 }, waiting: { cli: 0, native: 0, omp: 0 } };
    const local = this.#options.local.stats();
    for (const scheduler of this.#all()) {
      const stats = scheduler === this.#options.local ? local : scheduler.stats();
      for (const kind of ["cli", "native", "omp"] as const) {
        // A native turn also holds a place on its worker; it is one turn, counted on main.
        if (kind !== "native" || scheduler === this.#options.local) sum.running[kind] += stats.running[kind];
        sum.waiting[kind] += stats.waiting[kind];
      }
    }
    return sum;
  }

  /** Starts no more turns on any worker: this process is ending, and the next one starts them. */
  hold(): void {
    this.#held = true;
  }

  /** Looks again at a server's waiting turns: it came or went, or sent new figures. */
  recheck(nodeId: string): void {
    if (nodeId === LOCAL_NODE_ID) this.#options.local.recheck();
    else this.#workers.get(nodeId)?.recheck();
  }

  *#all(): Iterable<TurnScheduler> {
    yield this.#options.local;
    yield* this.#workers.values();
  }

  #worker(nodeId: string): TurnScheduler {
    const known = this.#workers.get(nodeId);
    if (known) return known;
    const read = () => this.#options.read(nodeId);
    // Two at the least: a turn that waits for a subagent holds one itself.
    const room = () => Math.max(2, read()?.maxRuns ?? 2);
    const scheduler = new TurnScheduler({
      cliPerUser: this.#options.cliPerUser,
      // Read again at every start: a worker says how much it takes with each heartbeat.
      get cliTotal() {
        return room();
      },
      get ompTotal() {
        return room();
      },
      get processTotal() {
        return room();
      },
      nativeTotal: Infinity,
      ...(this.#options.maxWaiting !== undefined ? { maxWaiting: this.#options.maxWaiting } : {}),
    });
    const holding = (): WaitReason | null => {
      if (this.#held) return "memory";
      const reading = read();
      if (!reading?.online) return "offline";
      if (reading.memTotal > 0 && reading.memFree < reading.memTotal * WORKER_MEMORY_FLOOR) return "memory";
      return null;
    };
    scheduler.setAdmissionGate(() => holding() === null, () => holding() ?? "server");
    this.#workers.set(nodeId, scheduler);
    return scheduler;
  }
}

export type { TurnKind };
