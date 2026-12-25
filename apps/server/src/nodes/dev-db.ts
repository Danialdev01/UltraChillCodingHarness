import { connect } from "node:net";
import { once } from "node:events";
import { NodeCallError, type HandlerContext, type Handlers } from "@ucch/node-link";
import { NODE_DEV_DB_PORTS, parseNodeParams, type DatabaseEngine } from "@ucch/protocol";
import { databaseUrl, type DevDatabaseServers } from "../dev-database.js";

/**
 * Main's half of the development databases on workers: the node names an
 * engine, and main connects it to that engine's one configured server --
 * never to an address the node gives. Refused to personal devices and to a
 * worker with no work on it that uses the engine.
 */
export function devDatabaseHandlers(servers: DevDatabaseServers, allowed: (engine: DatabaseEngine) => Promise<boolean>): Handlers {
  return {
    "devdb.connect": async (params: unknown, ctx: HandlerContext) => {
      const { engine } = parseNodeParams("devdb.connect", params);
      const server = servers[engine];
      if (!server) throw new NodeCallError("ENOENT", `no ${engine} development server is configured`);
      if (!(await allowed(engine))) throw new NodeCallError("EACCES", `nothing on this server uses ${engine}`);
      const socket = connect({ host: server.host, port: server.port, allowHalfOpen: true });
      const stop = () => socket.destroy();
      ctx.signal.addEventListener("abort", stop, { once: true });
      try {
        await once(socket, "connect");
        socket.setNoDelay(true);
        void (async () => {
          try {
            for await (const chunk of ctx.input) if (!socket.write(chunk)) await once(socket, "drain");
            socket.end();
          } catch {
            socket.destroy();
          }
        })();
        for await (const chunk of socket) await ctx.out.write(chunk as Buffer);
      } finally {
        ctx.signal.removeEventListener("abort", stop);
        socket.destroy();
      }
      return {};
    },
  };
}

/** The address a project uses for its development database: main's own server, or on a worker the worker's relay to it. */
export function databaseUrlOn(server: Parameters<typeof databaseUrl>[0], name: string, remote: boolean): string {
  return databaseUrl(remote ? { ...server, host: "127.0.0.1", port: NODE_DEV_DB_PORTS[server.engine as "postgresql" | "mysql"] } : server, name);
}
