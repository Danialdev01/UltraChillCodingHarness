import { createServer, type Server, type Socket } from "node:net";
import { NODE_DEV_DB_PORTS } from "@ucch/protocol";
import { relaySocket, type Link } from "./relay-socket.js";

/**
 * Main's development databases, for the projects on this node: a loopback
 * port for each engine, each connection relayed to main as one
 * `devdb.connect` call. Main decides where it goes, or refuses it.
 */
export class DevDbRelay {
  readonly #servers: Server[] = [];
  readonly #sockets = new Set<Socket>();

  constructor(private readonly link: Link, private readonly log: (message: string) => void, private readonly ports: Record<"postgresql" | "mysql", number> = NODE_DEV_DB_PORTS) {}

  /** A port already in use only costs that engine: everything else on the node still works. */
  async listen(): Promise<Record<string, number>> {
    const bound: Record<string, number> = {};
    for (const engine of ["postgresql", "mysql"] as const) {
      const server = createServer((socket) => {
        const channel = this.link();
        if (!channel?.isOpen) return void socket.destroy();
        this.#sockets.add(socket);
        socket.on("close", () => this.#sockets.delete(socket));
        relaySocket(socket, (signal) => channel.open("devdb.connect", { engine }, { signal }));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(this.ports[engine], "127.0.0.1", () => resolve());
        });
        server.on("error", (error) => this.log(`development ${engine}: ${error.message}`));
        this.#servers.push(server);
        bound[engine] = (server.address() as { port: number }).port;
      } catch (error) {
        this.log(`development ${engine} is not available to projects here: ${(error as Error).message}`);
      }
    }
    return bound;
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await Promise.all(this.#servers.splice(0).map((server) => new Promise<void>((r) => server.close(() => r()))));
  }
}
