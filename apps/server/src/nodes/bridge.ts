import { connect, type Socket } from "node:net";
import { once } from "node:events";
import { NodeCallError, type HandlerContext, type Handlers } from "@ucch/node-link";
import { NODE_DETACH_MS } from "@ucch/protocol";

/**
 * Main's half of the OMP bridge relay (plan10 B6).
 *
 * A CLI on a node speaks to its node's scheduler socket; the node relays
 * each connection as one `bridge.connect` call. Here every such call opens a
 * connection to main's own scheduler socket and pipes bytes both ways, so
 * `bridge-leases.ts` sees the same lines, leases and token checks as from a
 * local CLI, and a connection's life is still a lease's. Spawns the bridge
 * asks for then go through main's scheduler, whose process host runs them
 * where the workspace is (plan10 C7).
 *
 * A connection with an id outlives the link (plan17 D3): main's side stays
 * open, so a tool call goes on, a subagent is not stopped and a slot is not
 * given back. The node comes back with the same id and the number of bytes it
 * has; each side then sends exactly what the other lacks, so a tool never
 * runs twice and an answer is never lost.
 */

/** A little longer than the node waits, so it never comes back to a connection main has just dropped. */
const HOLD_MS = NODE_DETACH_MS + 60_000;

interface Connection {
  socket: Socket;
  /** Bytes of the node's side that reached the scheduler's socket. */
  input: number;
  reading: Promise<void>;
  /** All the scheduler answered. */
  answer: Buffer[];
  size: number;
  over: boolean;
  wake: Set<() => void>;
  taken: AbortController | null;
  timer: NodeJS.Timeout | null;
}

const linkLost = (signal: AbortSignal) => (signal.reason as { code?: string } | undefined)?.code === "ENODE_DOWN";

export class BridgeConnections {
  private readonly connections = new Map<string, Connection>();

  constructor(
    private readonly schedulerSocket: string,
    private readonly options: { holdMs?: number } = {},
  ) {}

  get open(): number {
    return this.connections.size;
  }

  private drop(key: string): void {
    const c = this.connections.get(key);
    if (!c) return;
    this.connections.delete(key);
    if (c.timer) clearTimeout(c.timer);
    c.taken?.abort();
    c.socket.destroy();
  }

  private hold(key: string, c: Connection): void {
    if (c.timer) clearTimeout(c.timer);
    c.timer = setTimeout(() => this.drop(key), this.options.holdMs ?? HOLD_MS);
    c.timer.unref?.();
  }

  private async create(key: string): Promise<Connection> {
    const socket = connect(this.schedulerSocket);
    const c: Connection = { socket, input: 0, reading: Promise.resolve(), answer: [], size: 0, over: false, wake: new Set(), taken: null, timer: null };
    this.connections.set(key, c);
    const wake = () => {
      for (const w of [...c.wake]) w();
    };
    socket.on("data", (chunk: Buffer) => {
      c.answer.push(chunk);
      c.size += chunk.length;
      wake();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      c.over = true;
      wake();
    });
    try {
      await once(socket, "connect");
    } catch (error) {
      this.connections.delete(key);
      throw error;
    }
    return c;
  }

  /** What one node may call. */
  handlers(nodeId: string): Handlers {
    const keyOf = (id: string) => `${nodeId}\0${id}`;
    return {
      "bridge.connect": async (params: { id?: string; out?: number }, ctx: HandlerContext) => {
        if (!params.id) return this.once(ctx);
        const key = keyOf(params.id);
        let c = this.connections.get(key);
        if (!c) {
          // It has part of an answer main no longer knows.
          if (params.out) throw new NodeCallError("ENOENT", "this connection is over");
          c = await this.create(key);
        }
        return this.serve(key, c, ctx, params.out ?? 0);
      },
      "bridge.status": async ({ id, done }: { id: string; done?: boolean }) => {
        const key = keyOf(id);
        const c = this.connections.get(key);
        if (!c) return { found: false, input: 0 };
        if (done) {
          this.drop(key);
          return { found: true, input: c.input };
        }
        await c.reading;
        return { found: true, input: c.input };
      },
    };
  }

  private async serve(key: string, c: Connection, ctx: HandlerContext, from: number): Promise<object> {
    c.taken?.abort();
    const taken = (c.taken = new AbortController());
    if (c.timer) clearTimeout(c.timer);
    c.timer = null;
    const lost = () => {
      if (!linkLost(ctx.signal)) this.drop(key);
      else if (c.taken === taken) this.hold(key, c);
    };
    if (ctx.signal.aborted) lost();
    else ctx.signal.addEventListener("abort", lost, { once: true });
    c.reading = (async () => {
      try {
        for await (const chunk of ctx.input) {
          c.input += chunk.length;
          if (!c.socket.destroyed) c.socket.write(chunk);
        }
        c.socket.end();
      } catch {
        // The link went: what follows comes over the next one.
      }
    })();
    const stop = AbortSignal.any([ctx.signal, taken.signal]);
    let at = from;
    for (;;) {
      if (stop.aborted) throw ctx.signal.aborted ? ctx.signal.reason : new NodeCallError("ECANCELLED", "another link took this connection over");
      if (at < c.size) {
        const rest = Buffer.concat(c.answer).subarray(at);
        await ctx.out.write(rest);
        at += rest.length;
      } else if (c.over) break;
      else
        await new Promise<void>((resolve) => {
          const done = () => {
            c.wake.delete(done);
            stop.removeEventListener("abort", done);
            resolve();
          };
          c.wake.add(done);
          stop.addEventListener("abort", done, { once: true });
        });
    }
    ctx.signal.removeEventListener("abort", lost);
    // The node says when it has all of this; until then the link may still have dropped it.
    this.hold(key, c);
    return {};
  }

  /** From a node that cannot come back: the connection ends with the call. */
  private async once(ctx: HandlerContext): Promise<object> {
    const socket = connect(this.schedulerSocket);
    await once(socket, "connect");
    const stop = () => socket.destroy();
    ctx.signal.addEventListener("abort", stop, { once: true });
    void (async () => {
      try {
        for await (const chunk of ctx.input) if (!socket.write(chunk)) await once(socket, "drain");
        socket.end();
      } catch {
        socket.destroy();
      }
    })();
    try {
      for await (const chunk of socket) await ctx.out.write(chunk as Buffer);
    } finally {
      ctx.signal.removeEventListener("abort", stop);
      // The scheduler ended the connection: done, whether or not the
      // client ever closed its side (the bridge reads its answer and goes).
      socket.destroy();
    }
    return {};
  }
}
