import { connect } from "node:net";
import { once } from "node:events";
import type { HandlerContext, Handlers } from "@ucch/node-link";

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
 */
export function bridgeHandlers(schedulerSocket: string): Handlers {
  return {
    "bridge.connect": async (_params: unknown, ctx: HandlerContext) => {
      const socket = connect(schedulerSocket);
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
    },
  };
}
