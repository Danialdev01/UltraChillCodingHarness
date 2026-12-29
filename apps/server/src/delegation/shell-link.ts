import { NodeCallError, PortCalls, PortServer, type DelegateLinkState } from "@ucch/node-link";
import type { DelegateMethod } from "@ucch/protocol";
import type { DelegationLink } from "./client.js";

interface Port {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: { type?: string; id?: unknown } }) => void): void;
}

/** A desktop's server and its way to main, through the shell and the link process (`port.ts` in `@ucch/node-link`). */
export class ShellLink {
  readonly #calls: PortCalls;
  #state: DelegateLinkState = { online: false, supported: false };
  #serve: ((method: DelegateMethod, params: unknown) => Promise<unknown>) | null = null;
  onChange: (state: DelegateLinkState) => void = () => {};

  constructor(private readonly port: Port | undefined = (process as unknown as { parentPort?: Port }).parentPort) {
    const send = (message: Record<string, unknown>) => port?.postMessage(message);
    this.#calls = new PortCalls(send, { call: "delegate-call", abort: "delegate-abort" });
    const server = new PortServer(send, "delegate-served", async (method, params) => {
      if (!this.#serve) throw new NodeCallError("ENODE_DOWN", "UCCH is starting on this computer");
      return this.#serve(method, params);
    });
    port?.on("message", ({ data }) => {
      switch (data?.type) {
        case "delegate-link": {
          const { online, supported } = data as unknown as DelegateLinkState;
          this.#state = { online: online === true, supported: supported === true };
          if (!this.#state.online) this.#calls.fail("the link to the cloud was lost");
          this.onChange(this.#state);
          break;
        }
        case "delegate-result":
          this.#calls.answered(data as never);
          break;
        case "delegate-serve":
          void server.take(data);
          break;
        case "delegate-serve-abort":
          server.abort(data.id);
          break;
      }
    });
  }

  get state(): DelegateLinkState {
    return this.#state;
  }

  link(): DelegationLink | null {
    return this.#state.online ? { call: (method, params, options) => this.#calls.call(method, params, options) } : null;
  }

  /** The server is up: takes what main asks, and hears how the link is. */
  open(serve: (method: DelegateMethod, params: unknown) => Promise<unknown>): void {
    this.#serve = serve;
    this.port?.postMessage({ type: "delegate-hello" });
  }
}
