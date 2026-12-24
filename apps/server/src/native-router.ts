import { randomUUID } from "node:crypto";

interface Port {
  postMessage(message: unknown): void;
  on(event: "message", handle: (event: { data: {
    type: string; id: string; error?: string; done?: boolean; chunk?: Uint8Array;
  } }) => void): void;
}

export function createRouterClient(port: Port) {
  const pending = new Map<string, { finish(error?: Error): void; write(chunk: Uint8Array): void }>();
  port.on("message", ({ data }) => {
    if (data.type !== "router-response") return;
    const target = pending.get(data.id);
    if (data.chunk) target?.write(data.chunk);
    else target?.finish(data.error ? new Error(data.error) : undefined);
  });
  return (keyId?: string, body?: string, signal?: AbortSignal | null) => {
    signal?.throwIfAborted();
    const id = randomUUID();
    function abort() {
      if (pending.has(id)) {
        port.postMessage({ type: "router-cancel", id });
        pending.get(id)?.finish(new Error("Cloud request cancelled"));
      }
    }
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        pending.set(id, {
          write: chunk => controller.enqueue(new Uint8Array(chunk)),
          finish(error) {
            pending.delete(id);
            signal?.removeEventListener("abort", abort);
            if (error) controller.error(error);
            else controller.close();
          },
        });
        signal?.addEventListener("abort", abort, { once: true });
        port.postMessage({ type: "router-request", id, keyId, body });
      },
      cancel: abort,
    });
    return new Response(stream);
  };
}

const port = (process as unknown as { parentPort?: Port }).parentPort;
export const nativeRouter = process.env.UCCH_NATIVE === "1" && port ? createRouterClient(port) : undefined;

// The provider card and picker must agree about the cloud keys available to a
// local turn. Share only concurrent reads, so a change of account cannot reuse
// a previous owner's catalogue.
let listing: Promise<{ defaultKey: boolean; keys: unknown[] }> | undefined;
export function deviceModels() {
  if (!nativeRouter) throw new Error("No desktop router");
  listing ??= nativeRouter(undefined, undefined, AbortSignal.timeout(16_000)).json()
    .finally(() => { listing = undefined; });
  return listing;
}
