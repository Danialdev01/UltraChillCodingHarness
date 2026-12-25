import { once } from "node:events";
import { connect } from "node:net";
import type { HandlerContext, Handlers } from "@ucch/node-link";
import { parseNodeParams } from "@ucch/protocol";
import { ProjectListeners } from "@ucch/workspace-fs";

/** `tcp.connect`: main's previews reach a project's dev server on this node, and nothing else on it. */
export function tcpHandlers(workspaceRoot: string): Handlers {
  const listeners = new ProjectListeners(workspaceRoot);
  return {
    "tcp.connect": async (params: unknown, ctx: HandlerContext) => {
      const { projectId, host, port, probe } = parseNodeParams("tcp.connect", params);
      const [address] = process.platform === "linux" ? await listeners.hostsOf(projectId, host, port) : [];
      if (!address || probe) return { open: Boolean(address) };
      const socket = connect({ host: address, port, allowHalfOpen: true });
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
      return { open: true };
    },
  };
}
