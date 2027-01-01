import { randomBytes } from "node:crypto";
import { chmod, rm } from "@ucch/workspace-fs/fs";
import { createServer, type Server, type Socket } from "node:net";
import type { FleetScheduler } from "./fleet-scheduler.js";
import type { TurnScheduler, WaitReason } from "./turn-scheduler.js";

/**
 * Where `omp-bridge` asks for an OMP slot (solution §10.5).
 *
 * A Claude Code or Codex turn's bridge starts an `omp` process per tool
 * call, and those count against `OMP_TURN_TOTAL` like OMP turns. The bridge
 * is a child of the CLI, not of this server, so it asks over a local Unix
 * socket (`UCCH_SCHEDULER_SOCK`), one connection per call:
 *
 *   bridge -> {"type":"lease","token":"<the turn's token>"}\n
 *   server -> {"type":"granted"}\n      the slot is the bridge's while the
 *                                       connection stays open; closing it
 *                                       gives the slot back
 *          or {"type":"busy"}\n         no slot within the wait (30 s)
 *          or {"type":"refused","reason":"…"}\n
 *
 * The same socket starts `ucch_agent` subagents (`omp-bridge/src/spawn.ts`):
 *
 *   bridge -> {"type":"spawn","token":"…","description":"…","task":"…","model":"…"}\n
 *   server -> {"type":"result","text":"…"}\n   once the subagent's session is done
 *          or {"type":"error","reason":"…"}\n
 *          or {"type":"refused","reason":"…"}\n
 *
 * and the connection is the subagent's life as it is a slot's: closing it
 * stops the subagent.
 *
 * And the shared browser's calls (`omp-bridge/src/tools/browser.ts`):
 *
 *   bridge -> {"type":"browser","token":"…","op":"browser_open","args":{…}}\n
 *   server -> {"type":"result","text":"…","images":[{mediaType,data,path}],"isError":false}\n
 *          or {"type":"refused","reason":"…"}\n
 *
 * Closing the connection cancels the call.
 *
 * The connection is the lease, so a bridge that crashes, or a CLI killed
 * with its children, can never keep a slot: the socket closes and the slot
 * comes back.
 *
 * The token names the turn the bridge was started for, registered when the
 * turn's MCP config is written (OM6.4) and revoked when the turn ends. Any
 * process in the container can reach the socket; without a live token it
 * gets nothing, so nothing outside a turn can take the server's OMP slots.
 */

/** How long a bridge call waits for a slot before it is told "busy". */
export const LEASE_WAIT_MS = 30_000;

/** A lease line is a token and a type; a spawn line carries a task, held to this. */
const MAX_REQUEST_BYTES = 128 * 1024;

/**
 * An output to store (plan12): up to `OUTPUT_MAX_STORED_BYTES` of text, and
 * what JSON escaping adds. Only for a connection whose line already opens
 * with a live turn's token; anything else keeps the small limit.
 */
const MAX_STORE_REQUEST_BYTES = 12 * 1024 * 1024;
const STORE_REQUEST_HEAD = /^\{"type":"collaboration","token":"([A-Za-z0-9_-]+)","name":"output_store",/;

export interface Holder {
  ownerId: string;
  threadId: string;
  /** The turn the bridge was opened for: where a question it raises (SQL to approve) is shown. */
  turnId?: string;
  /**
   * A turn of the Terminal section's agent: `threadId` is its conversation
   * (`remote_chats.id`), and only such a turn may call the `ssh_*` tools.
   */
  remote?: boolean;
}

export interface SpawnFrame {
  description: string;
  task: string;
  model?: string;
  background?: boolean;
  server?: string;
}

/** Runs one `ucch_agent` subagent for the turn `holder` names: its answer, or why not. */
export type Spawner = (holder: Holder, frame: SpawnFrame, signal: AbortSignal) => Promise<{ text: string } | { error: string }>;

/** `signal` aborts when the bridge's connection closes: the call was cancelled, or the CLI is gone. */
type Collaborator = (holder: Holder, name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string } | { error: string }>;

/** Runs one browser call for the turn `holder` names. */
export type BrowserCaller = (
  holder: Holder,
  op: string,
  args: unknown,
  signal: AbortSignal,
) => Promise<{ text: string; images?: { mediaType: string; data: string; path: string }[]; isError?: boolean }>;

export interface BridgeLeaseOptions {
  waitMs?: number;
  /** The server a turn runs on: its tool calls start processes there. Absent: main. */
  serverOf?: (threadId: string) => Promise<string>;
}

/** A started turn's tool calls waiting for room: how many are ahead of the first, and why. */
export interface HeldWait {
  ahead: number;
  reason: WaitReason;
}

/** Told when a turn starts or stops being held (null), and when its wait changes. */
export type HeldListener = (holder: Holder, wait: HeldWait | null) => void;

export class BridgeLeases {
  readonly #scheduler: Pick<TurnScheduler | FleetScheduler, "lease">;
  readonly #serverOf: ((threadId: string) => Promise<string>) | null;
  readonly #waitMs: number;
  readonly #tokens = new Map<string, Holder>();
  readonly #sockets = new Set<Socket>();
  #server: Server | null = null;
  #spawner: Spawner | null = null;
  #collaborator: Collaborator | null = null;
  #browser: BrowserCaller | null = null;
  #held: HeldListener | null = null;
  /** Each thread's tool calls waiting for a slot now, with their last known wait. */
  readonly #waiting = new Map<string, Map<symbol, HeldWait>>();

  /** Where held turns are announced: bound late, as the turns are built after the leases. */
  setHeldListener(listener: HeldListener): void { this.#held = listener; }

  /**
   * Whether the thread's turn is held: a tool call of it waits for room on
   * the server, so the agent is stopped although its turn is open.
   */
  isHeld(threadId: string): boolean {
    return (this.#waiting.get(threadId)?.size ?? 0) > 0;
  }

  /** A tool call's wait began or changed (`wait`), or ended (null). */
  #noteWait(holder: Holder, call: symbol, wait: HeldWait | null): void {
    const calls = this.#waiting.get(holder.threadId);
    if (!wait) {
      if (!calls?.delete(call)) return;
      if (calls.size > 0) return;
      this.#waiting.delete(holder.threadId);
      this.#held?.(holder, null);
      return;
    }
    const waits = calls ?? new Map<symbol, HeldWait>();
    const before = calls ? closest(calls) : null;
    waits.set(call, wait);
    this.#waiting.set(holder.threadId, waits);
    const after = closest(waits)!;
    if (!before || before.ahead !== after.ahead || before.reason !== after.reason) this.#held?.(holder, after);
  }

  setCollaborator(handler: Collaborator): void { this.#collaborator = handler; }

  /** Where browser frames go: bound late, as the browser and the turns are built after the leases. */
  setBrowser(handler: BrowserCaller): void { this.#browser = handler; }

  constructor(scheduler: Pick<TurnScheduler | FleetScheduler, "lease">, options: BridgeLeaseOptions = {}) {
    this.#scheduler = scheduler;
    this.#serverOf = options.serverOf ?? null;
    this.#waitMs = options.waitMs ?? LEASE_WAIT_MS;
  }

  /**
   * A token for one turn's bridge: what goes into its MCP config as
   * `UCCH_BRIDGE_TOKEN`. `revoke` once the turn is over; slots the bridge
   * still holds come back when its connections close, as they do when the
   * CLI exits.
   */
  register(holder: Holder): { token: string; revoke(): void } {
    const token = randomBytes(24).toString("base64url");
    this.#tokens.set(token, holder);
    return { token, revoke: () => void this.#tokens.delete(token) };
  }

  /**
   * A token for a CLI started ahead of its turn (`warm-runs.ts`): refused
   * like any unknown one until `activate` names the turn it is for.
   */
  reserve(holder: Omit<Holder, "turnId">): { token: string; activate(turnId: string): void; revoke(): void } {
    const token = randomBytes(24).toString("base64url");
    let revoked = false;
    return {
      token,
      activate: (turnId) => {
        if (!revoked) this.#tokens.set(token, { ...holder, turnId });
      },
      revoke: () => {
        revoked = true;
        this.#tokens.delete(token);
      },
    };
  }

  /** Where spawn frames go: bound late, as the subagent service is built after the leases. */
  setSpawner(spawner: Spawner): void {
    this.#spawner = spawner;
  }

  /** Listens on `path`, owner-only. A socket file left by an earlier run is replaced. */
  async listen(path: string): Promise<void> {
    await rm(path, { force: true });
    const server = createServer((socket) => this.#serve(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(path, 0o600);
    this.#server = server;
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    const server = this.#server;
    this.#server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #serve(socket: Socket): void {
    this.#sockets.add(socket);
    const gone = new AbortController();
    let release: (() => void) | null = null;
    let asked = false;
    let buffer = "";
    let limit = MAX_REQUEST_BYTES;

    const reply = (frame: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
    };
    const refuse = (reason: string) => {
      reply({ type: "refused", reason });
      socket.end();
    };

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (asked) return;
      buffer += chunk;
      if (buffer.length > limit && limit === MAX_REQUEST_BYTES) {
        const head = STORE_REQUEST_HEAD.exec(buffer.slice(0, 300));
        if (head && this.#tokens.has(head[1]!)) limit = MAX_STORE_REQUEST_BYTES;
      }
      if (buffer.length > limit) return refuse("request too long");
      // Only the new piece can hold the line's end: an output arrives in
      // many pieces, and searching it all again for each is quadratic.
      const at = chunk.indexOf("\n");
      const end = at < 0 ? -1 : buffer.length - chunk.length + at;
      if (end < 0) return;
      asked = true;
      let request: { type?: unknown; token?: unknown; description?: unknown; task?: unknown; model?: unknown; background?: unknown; server?: unknown; name?: unknown; args?: unknown; op?: unknown };
      try {
        request = JSON.parse(buffer.slice(0, end)) as typeof request;
      } catch {
        return refuse("not a lease request");
      }
      if (request.type !== "lease" && request.type !== "spawn" && request.type !== "collaboration" && request.type !== "browser") return refuse("not a lease request");
      const holder = typeof request.token === "string" ? this.#tokens.get(request.token) : undefined;
      if (!holder) return refuse("no turn holds this token: the bridge belongs to a turn that is over");
      if (request.type === "browser") {
        const browser = this.#browser;
        if (!browser) return refuse("this server has no browser");
        if (typeof request.op !== "string" || !request.args || typeof request.args !== "object") return refuse("invalid browser request");
        void browser(holder, request.op, request.args, gone.signal)
          .catch((error: unknown) => ({ text: error instanceof Error ? error.message : String(error), isError: true }))
          .then((outcome) => {
            reply({ type: "result", ...outcome });
            socket.end();
          });
        return;
      }
      if (request.type === "collaboration") {
        if (!this.#collaborator || typeof request.name !== "string" || !request.args || typeof request.args !== "object" || Array.isArray(request.args)) return refuse("invalid collaboration request");
        void this.#collaborator(holder, request.name, request.args as Record<string, unknown>, gone.signal)
          .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
          .then((outcome) => { reply("text" in outcome ? { type: "result", text: outcome.text } : { type: "error", reason: outcome.error }); socket.end(); });
        return;
      }
      if (request.type === "spawn") {
        const spawner = this.#spawner;
        if (!spawner) return refuse("this server does not run subagents");
        if (typeof request.task !== "string" || !request.task.trim()) return refuse("a subagent needs a task");
        const frame: SpawnFrame = {
          description: typeof request.description === "string" && request.description.trim() ? request.description.trim().slice(0, 200) : "Subagent",
          task: request.task,
          ...(request.background === true ? { background: true } : {}),
          ...(typeof request.model === "string" && request.model.trim() ? { model: request.model.trim().slice(0, 200) } : {}),
          ...(typeof request.server === "string" && request.server.trim() ? { server: request.server.trim().slice(0, 100) } : {}),
        };
        void spawner(holder, frame, gone.signal)
          .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
          .then((outcome) => {
            reply("text" in outcome ? { type: "result", text: outcome.text } : { type: "error", reason: outcome.error });
            socket.end();
          });
        return;
      }
      // Told only when the call has to wait: the turn is then held, and
      // its session reads as queued until the call has a slot or gives up.
      const call = Symbol("tool call");
      void Promise.resolve(this.#serverOf?.(holder.threadId))
        // Not known (the thread is going): main's slots, as ever.
        .catch(() => undefined)
        .then((nodeId) => this.#scheduler.lease({ ...holder, ...(nodeId ? { nodeId } : {}), waitMs: this.#waitMs, signal: gone.signal, onAhead: (ahead, reason) => this.#noteWait(holder, call, { ahead, reason }) }))
        .finally(() => this.#noteWait(holder, call, null))
        .then((granted) => {
          if (!granted) {
            reply({ type: "busy" });
            socket.end();
            return;
          }
          if (gone.signal.aborted) return granted();
          release = granted;
          reply({ type: "granted" });
        });
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      this.#sockets.delete(socket);
      gone.abort();
      release?.();
      release = null;
    });
  }
}

/** The wait nearest its slot among a thread's waiting calls. */
function closest(waits: ReadonlyMap<symbol, HeldWait>): HeldWait | null {
  let best: HeldWait | null = null;
  for (const wait of waits.values()) if (!best || wait.ahead < best.ahead) best = wait;
  return best;
}
