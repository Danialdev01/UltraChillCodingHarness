import { createServer, type Server } from "node:http";
import { connect, createServer as createTcp, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";

/**
 * A TCP proxy between a node and main that misbehaves on request (plan17
 * Phase 1): `cut` drops every connection, `freeze` keeps them open and passes
 * nothing (a pulled cable, a laptop that slept), `delay` adds latency each way.
 */
export interface FaultLink {
  url: string;
  cut(): void;
  /** Refuses new connections as well, until `restore`. */
  block(): void;
  freeze(): void;
  restore(): void;
  delay(ms: number): void;
  connections(): number;
  close(): Promise<void>;
}

export async function faultLink(targetPort: number): Promise<FaultLink> {
  const pairs = new Set<[Socket, Socket]>();
  const all = new Set<Socket>();
  let frozen = false;
  let blocked = false;
  let delayMs = 0;
  /** Sockets frozen once stay dead, as real ones do: `restore` lets new ones through. */
  const dead = new WeakSet<Socket>();
  const server: TcpServer = createTcp((client) => {
    if (blocked) return void client.destroy();
    const upstream = connect(targetPort, "127.0.0.1");
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    if (frozen) dead.add(client);
    const pipe = (from: Socket, to: Socket) => {
      all.add(from);
      // The delay is `delay`'s, not the kernel holding small pieces back.
      from.setNoDelay(true);
      from.on("data", (chunk) => {
        if (dead.has(client)) return;
        if (!delayMs) return void to.write(chunk);
        setTimeout(() => {
          if (!dead.has(client) && !to.destroyed) to.write(chunk);
        }, delayMs);
      });
      from.on("error", () => {});
      from.on("close", () => {
        all.delete(from);
        pairs.delete(pair);
        // The other end of a frozen link hears nothing, not even the close.
        if (!dead.has(client)) to.destroy();
      });
    };
    pipe(client, upstream);
    pipe(upstream, client);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const drop = () => {
    for (const [a, b] of pairs) {
      a.destroy();
      b.destroy();
    }
  };
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut: drop,
    block() {
      blocked = true;
      drop();
    },
    freeze() {
      frozen = true;
      for (const [a] of pairs) dead.add(a);
    },
    restore() {
      frozen = blocked = false;
    },
    delay(ms) {
      delayMs = ms;
    },
    connections: () => pairs.size,
    async close() {
      for (const socket of all) socket.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** An HTTP server whose upgrades go to `handle`: main's `/api/nodes/ws` over a real socket. */
export async function upgradeServer(handle: (request: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => unknown): Promise<{ port: number; server: Server; close(): Promise<void> }> {
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (request, socket, head) => void handle(request, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    server,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
