import { chmod, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import type { LinkChannel } from "@ucch/node-link";
import { relaySocket } from "./relay-socket.js";

/**
 * The OMP bridge relay (plan10 B6).
 *
 * `omp-bridge`, started by a CLI on this node, reaches main's scheduler over
 * a Unix socket (`UCCH_SCHEDULER_SOCK`). That socket is on main. The node
 * listens on its own socket in its place, and relays each connection to main
 * as one `bridge.connect` call: bytes in both directions, and the call ends
 * when either side closes -- so a lease is still the life of a connection.
 */
export class BridgeRelay {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly link: () => LinkChannel | null) {}

  async listen(path: string): Promise<void> {
    await rm(path, { force: true });
    const server = createServer((socket) => this.relay(socket));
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

  private relay(socket: Socket): void {
    const channel = this.link();
    if (!channel?.isOpen) {
      socket.end(`${JSON.stringify({ type: "refused", reason: "this node is not connected to main" })}\n`);
      return;
    }
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    relaySocket(socket, (signal) => channel.open("bridge.connect", {}, { signal }));
  }
}
