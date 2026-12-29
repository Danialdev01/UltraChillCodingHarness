import { randomUUID } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { NodeCallError, type LinkChannel, type OpenCall } from "@ucch/node-link";
import { NODE_DETACH_MS, NODE_FEATURES } from "@ucch/protocol";
import { relaySocket } from "./relay-socket.js";

/**
 * The OMP bridge relay (plan10 B6).
 *
 * `omp-bridge`, started by a CLI on this node, reaches main's scheduler over
 * a Unix socket (`UCCH_SCHEDULER_SOCK`). That socket is on main. The node
 * listens on its own socket in its place, and relays each connection to main
 * as one `bridge.connect` call: bytes in both directions, and the call ends
 * when either side closes -- so a lease is still the life of a connection.
 *
 * A lost link does not end a connection (plan17 D3). The agent's tool call
 * waits; when main is back the relay says how much of the answer it has and
 * sends on what main had not received. A new call made during the cut waits
 * up to a minute.
 */

const NEW_CALL_WAIT_MS = 60_000;

export interface RelayLink {
  channel: LinkChannel | null;
  /** The optional parts main has (`ready.features`). */
  features: readonly string[];
}

/** Until the client took what was written, or went. */
function drained(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      resolve();
    };
    socket.on("drain", done);
    socket.on("close", done);
  });
}

export class BridgeRelay {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly link: () => RelayLink,
    private readonly options: { newCallWaitMs?: number; holdMs?: number } = {},
  ) {}

  async listen(path: string): Promise<void> {
    await rm(path, { force: true });
    const server = createServer((socket) => void this.relay(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => resolve());
    });
    await chmod(path, 0o600);
    this.server = server;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((r) => server.close(() => r()));
  }

  /** The link, once it is up; null after `ms`, or when `gone`. */
  private async up(ms: number, gone: () => boolean, not?: LinkChannel): Promise<(RelayLink & { channel: LinkChannel }) | null> {
    const until = performance.now() + ms;
    for (;;) {
      const { channel, features } = this.link();
      if (channel?.isOpen && channel !== not) return { channel, features };
      if (gone() || performance.now() >= until) return null;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Main keeps an answer until it hears that this end has it, so that word is repeated after a cut. */
  private async over(id: string): Promise<void> {
    for (;;) {
      const link = await this.up(this.options.holdMs ?? NODE_DETACH_MS, () => this.server === null);
      if (!link) return;
      try {
        await link.channel.call("bridge.status", { id, done: true });
        return;
      } catch (error) {
        if (!(error instanceof NodeCallError) || error.code !== "ENODE_DOWN") return;
      }
    }
  }

  private async relay(socket: Socket): Promise<void> {
    this.sockets.add(socket);
    const abort = new AbortController();
    let closed = false;
    const sent: Buffer[] = [];
    let ended = false;
    let current: OpenCall<unknown> | null = null;
    let writing: Promise<unknown> = Promise.resolve();
    const send = (data: Buffer) => {
      const input = current?.input;
      if (input) writing = writing.then(() => input.write(data)).catch(() => {});
    };
    const end = () => {
      const input = current?.input;
      if (input) writing = writing.then(() => input.end());
    };
    socket.on("close", () => {
      closed = true;
      this.sockets.delete(socket);
      abort.abort();
    });
    socket.on("error", () => socket.destroy());

    const first = await this.up(this.options.newCallWaitMs ?? NEW_CALL_WAIT_MS, () => closed);
    if (closed) return;
    if (!first) {
      socket.end(`${JSON.stringify({ type: "refused", reason: "this node is not connected to main" })}\n`);
      return;
    }
    if (!first.features.includes(NODE_FEATURES.bridgeResume)) {
      relaySocket(socket, (signal) => first.channel.open("bridge.connect", {}, { signal }));
      return;
    }

    socket.on("data", (chunk: Buffer) => {
      sent.push(chunk);
      send(chunk);
    });
    socket.on("end", () => {
      ended = true;
      end();
    });
    const id = randomUUID();
    let got = 0;
    let channel = first.channel;
    const attach = (from: number) => {
      // In one step: what the client sends from here on follows the rest.
      current = channel.open("bridge.connect", { id, ...(got ? { out: got } : {}) }, { signal: abort.signal });
      writing = Promise.resolve();
      const rest = Buffer.concat(sent).subarray(from);
      if (rest.length) send(rest);
      if (ended) end();
      return current;
    };
    let call = attach(0);
    const over = () => void this.over(id);
    for (;;) {
      try {
        try {
          for await (const chunk of call.out) {
            got += chunk.length;
            if (!closed && !socket.write(chunk)) await drained(socket);
          }
        } catch {
          // The result says why.
        }
        await call.result;
        socket.end();
        return over();
      } catch (error) {
        if (closed && channel.isOpen) return;
        if (!(error instanceof NodeCallError) || error.code !== "ENODE_DOWN") return void socket.destroy();
      }
      const next = await this.up(this.options.holdMs ?? NODE_DETACH_MS, () => false, channel);
      if (!next) return void socket.destroy();
      channel = next.channel;
      // The agent hung up during the cut: main's side ends now.
      if (closed) return over();
      try {
        const status = await channel.call("bridge.status", { id });
        // Not known, with nothing received: main never saw it, or restarted, and then the turn's token is refused.
        if (!status.found && got > 0) return void socket.destroy();
        call = attach(status.found ? status.input : 0);
      } catch {
        // Gone again: `call` still fails with the lost link, and the loop waits for the next.
      }
    }
  }
}
