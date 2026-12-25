import type { Socket } from "node:net";
import type { LinkChannel, OpenCall } from "@ucch/node-link";

/** Pipes one local connection through one call to main, both ways; either side closing ends both. */
export function relaySocket(socket: Socket, open: (signal: AbortSignal) => OpenCall<unknown>): void {
  const abort = new AbortController();
  const call = open(abort.signal);
  socket.on("data", (chunk: Buffer) => {
    socket.pause();
    call.input.write(chunk).then(
      () => socket.resume(),
      () => socket.destroy(),
    );
  });
  socket.on("end", () => call.input.end());
  socket.on("error", () => socket.destroy());
  socket.on("close", () => abort.abort());
  void (async () => {
    try {
      for await (const chunk of call.out) if (!socket.write(chunk)) await new Promise((r) => socket.once("drain", r));
    } catch {
      /* main closed it */
    }
    socket.end();
  })();
  call.result.catch(() => socket.destroy());
}

export type Link = () => LinkChannel | null;
