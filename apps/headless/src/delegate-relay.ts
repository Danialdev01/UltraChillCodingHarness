import { NodeCallError, PortCalls, PortServer, type Handlers, type LinkChannel } from "@ucch/node-link";
import { DELEGATE_METHODS, NODE_FEATURES, type DelegateMethod } from "@ucch/protocol";

/**
 * A desktop's half of the way between its own server and main (plan17 Phase
 * 5): `port.ts` in `@ucch/node-link` says what is carried. This process runs
 * no work and decides nothing; the desktop's server checks who asks.
 */
export class DelegateRelay {
  readonly #calls: PortCalls;
  readonly #server: PortServer;
  /** The desktop's server has said it is there. */
  #ready = false;

  constructor(
    private readonly deps: { send(message: Record<string, unknown>): void; channel(): LinkChannel | null; features(): readonly string[] },
  ) {
    this.#calls = new PortCalls(deps.send, { call: "delegate-serve", abort: "delegate-serve-abort" });
    this.#server = new PortServer(deps.send, "delegate-result", async (method, params, options) => {
      const channel = deps.channel();
      if (!channel) throw new NodeCallError("ENODE_DOWN", "this computer is offline");
      if (!deps.features().includes(NODE_FEATURES.delegate)) throw new NodeCallError("EUNSUPPORTED", "the cloud server needs an update");
      return channel.call(method, params as never, options);
    });
  }

  /** What main may ask of this computer, passed on to its server. */
  handlers(): Handlers {
    const serve = (method: DelegateMethod) => async (params: unknown, ctx: { signal: AbortSignal }) => {
      // Main waits, as for a computer that is away: the server is starting, or being updated.
      if (!this.#ready) throw new NodeCallError("ENODE_DOWN", "UCCH is starting on that computer");
      return this.#calls.call(method, params, { deadlineMs: 30 * 60_000, signal: ctx.signal });
    };
    return Object.fromEntries((Object.keys(DELEGATE_METHODS) as DelegateMethod[]).map((method) => [method, serve(method)]));
  }

  /** One of the shell's messages; anything else is not for this. */
  receive(message: { type?: unknown; id?: unknown }): void {
    if (message.type === "delegate-hello") {
      // Another server than before: what the last one was asked is lost, and is asked again.
      this.#calls.fail("UCCH restarted on that computer");
      this.#server.abortAll();
      this.#ready = true;
      this.linkChanged();
    } else if (message.type === "delegate-call") void this.#server.take(message);
    else if (message.type === "delegate-abort") this.#server.abort(message.id);
    else if (message.type === "delegate-served") this.#calls.answered(message as never);
  }

  linkChanged(): void {
    const online = this.deps.channel() !== null;
    this.deps.send({ type: "delegate-link", online, supported: online && this.deps.features().includes(NODE_FEATURES.delegate) });
  }
}
