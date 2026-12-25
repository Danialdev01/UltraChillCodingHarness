import { createServer, type Server, type Socket } from "node:net";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import type { NodeRegistry } from "./registry.js";

export interface PreviewTunnelOptions {
  registry: Pick<NodeRegistry, "channel">;
  /** The project's own loopback address, the same on every server. */
  host(projectId: string): string;
  /** Main's own listeners. */
  local(projectId: string, port: number): Promise<{ hosts: string[]; port: number }>;
  /** The servers the project's dev server may be on: its own first, then its sessions'. */
  serversOf(projectId: string): Promise<string[]>;
  now?: () => number;
}

interface Tunnel {
  server: Server;
  sockets: Set<Socket>;
  port: number;
  used: number;
}

/** How long a reading of which server answers is used again: a page asks for many files at once. */
const FOUND_TTL_MS = 2_000;
const IDLE_MS = 10 * 60_000;

/**
 * Previews of dev servers on workers. Main listens on the project's own
 * loopback address and carries each connection over the worker's link, so the
 * preview gateway -- pages, WebSockets, hot reload -- and the agents' browser
 * reach it as they reach one on main.
 */
export class PreviewTunnels {
  readonly #tunnels = new Map<string, Promise<Tunnel>>();
  readonly #found = new Map<string, { until: number; target: Promise<{ hosts: string[]; port: number }> }>();

  constructor(private readonly options: PreviewTunnelOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  async target(projectId: string, port: number): Promise<{ hosts: string[]; port: number }> {
    const key = `${projectId}:${port}`;
    const known = this.#found.get(key);
    if (known && known.until > this.now()) return known.target;
    const target = this.#find(projectId, port);
    this.#found.set(key, { until: this.now() + FOUND_TTL_MS, target });
    // One that answers is trusted for a moment; "nothing there" is asked again at once.
    target.then(
      (t) => void (t.hosts.length || this.#found.delete(key)),
      () => this.#found.delete(key),
    );
    return target;
  }

  async #find(projectId: string, port: number): Promise<{ hosts: string[]; port: number }> {
    this.#sweep();
    const host = this.options.host(projectId);
    const servers = await this.options.serversOf(projectId);
    for (const nodeId of servers) {
      if (nodeId === LOCAL_NODE_ID) {
        const here = await this.options.local(projectId, port);
        if (here.hosts.length) return here;
        continue;
      }
      const channel = this.options.registry.channel(nodeId);
      if (!channel) continue;
      const answer = await channel.call("tcp.connect", { projectId, host, port, probe: true }, { deadlineMs: 5_000 }).catch(() => null);
      if (!answer?.open) continue;
      const tunnel = await this.#tunnel(nodeId, projectId, host, port, !servers.includes(LOCAL_NODE_ID));
      tunnel.used = this.now();
      return { hosts: [host], port: tunnel.port };
    }
    return { hosts: [], port };
  }

  #tunnel(nodeId: string, projectId: string, host: string, port: number, samePort: boolean): Promise<Tunnel> {
    const key = `${nodeId}:${projectId}:${port}`;
    const known = this.#tunnels.get(key);
    if (known) return known;
    const made = this.#open(nodeId, projectId, host, port, samePort);
    this.#tunnels.set(key, made);
    made.catch(() => this.#tunnels.delete(key));
    return made;
  }

  async #open(nodeId: string, projectId: string, host: string, port: number, samePort: boolean): Promise<Tunnel> {
    const sockets = new Set<Socket>();
    const server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
      const channel = this.options.registry.channel(nodeId);
      if (!channel) return void socket.destroy();
      sockets.add(socket);
      const abort = new AbortController();
      const call = channel.open("tcp.connect", { projectId, host, port }, { signal: abort.signal });
      socket.on("data", (chunk: Buffer) => {
        socket.pause();
        call.input.write(chunk).then(
          () => socket.resume(),
          () => socket.destroy(),
        );
      });
      socket.on("end", () => call.input.end());
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        abort.abort();
      });
      void (async () => {
        try {
          for await (const chunk of call.out) if (!socket.write(chunk)) await new Promise((r) => socket.once("drain", r));
          socket.end();
        } catch {
          socket.destroy();
        }
      })();
      call.result.catch(() => socket.destroy());
    });
    const listen = (at: number) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(at, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
    // The same port when it is free, so an address an agent is told means
    // the same on both servers. Never for a project that also runs on main:
    // the tunnel would hold the port its dev server there wants.
    await (samePort ? listen(port).catch(() => listen(0)) : listen(0));
    server.on("error", () => {});
    server.unref();
    return { server, sockets, port: (server.address() as { port: number }).port, used: this.now() };
  }

  /** The project is on another server now: its tunnels lead to the old one. */
  async forget(projectId: string): Promise<void> {
    for (const key of this.#found.keys()) if (key.startsWith(`${projectId}:`)) this.#found.delete(key);
    for (const [key, made] of this.#tunnels) {
      if (key.split(":")[1] !== projectId) continue;
      this.#tunnels.delete(key);
      await made.then(shut, () => {});
    }
  }

  /** Closes tunnels nobody has used for a while. */
  #sweep(): void {
    for (const [key, made] of this.#tunnels) {
      void made.then((t) => {
        if (t.sockets.size || this.now() - t.used < IDLE_MS || this.#tunnels.get(key) !== made) return;
        this.#tunnels.delete(key);
        t.server.close();
      }, () => {});
    }
    for (const [key, f] of this.#found) if (f.until <= this.now()) this.#found.delete(key);
  }

  async close(): Promise<void> {
    const all = [...this.#tunnels.values()];
    this.#tunnels.clear();
    for (const made of all) await made.then(shut, () => {});
  }
}

function shut(t: Tunnel): void {
  for (const socket of t.sockets) socket.destroy();
  t.server.close();
}
