import { describe, expect, it } from "vitest";
import { NodeCallError, PortCalls, PortServer, type DelegateLinkState, type LinkChannel } from "../../packages/node-link/src/index.js";
import { NODE_FEATURES, type DelegateMethod } from "../../packages/protocol/src/index.js";
import { delegateRoute } from "../../apps/desktop/src/delegate-relay.js";
import { ShellLink } from "../../apps/server/src/delegation/shell-link.js";
import { DelegateRelay } from "../../apps/headless/src/delegate-relay.js";

/** The desktop's three processes, joined by the shell's real routing. */
function desktop(options: { features?: string[]; main?: (method: string, params: unknown, options: { signal?: AbortSignal }) => Promise<unknown> } = {}) {
  let online = true;
  const listeners: ((event: { data: never }) => void)[] = [];
  const passed: string[] = [];
  const shell = (from: string, message: Record<string, unknown>) => {
    const to = delegateRoute(from, message.type);
    if (!to) throw new Error(`the shell does not pass on ${String(message.type)} from ${from}`);
    passed.push(String(message.type));
    const copy = structuredClone(message);
    setImmediate(() => (to === "headless" ? relay.receive(copy) : listeners.forEach((listen) => listen({ data: copy as never }))));
  };
  const channel = { call: (method: string, params: unknown, o: { signal?: AbortSignal }) => (options.main ?? (async () => ({})))(method, params, o) } as unknown as LinkChannel;
  const relay = new DelegateRelay({ send: (message) => shell("headless", message), channel: () => (online ? channel : null), features: () => options.features ?? [NODE_FEATURES.delegate] });
  const server = new ShellLink({ postMessage: (message) => shell("server", message as Record<string, unknown>), on: (_event, listener) => void listeners.push(listener as never) });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const ask = (method: DelegateMethod, params: unknown, signal = new AbortController().signal) => relay.handlers()[method]!(params, { signal } as never);
  return { relay, server, passed, settle, ask, cut: () => { online = false; relay.linkChanged(); }, back: () => { online = true; relay.linkChanged(); } };
}

const ID = "11111111-1111-4111-8111-111111111111";

describe("delegated work across a desktop's processes", () => {
  it("carries the server's calls to main, and main's answers and errors back", async () => {
    const d = desktop({ main: async (method, params) => {
      if (method === "delegate.ack") throw new NodeCallError("ENOENT", "unknown task");
      return { method, params };
    } });
    expect(d.server.link()).toBeNull();
    d.server.open(async () => null);
    await d.settle();
    expect(d.server.state).toEqual({ online: true, supported: true });
    const link = d.server.link()!;
    expect(await link.call("delegate.cancel", { id: ID }, { deadlineMs: 1_000 })).toEqual({ method: "delegate.cancel", params: { id: ID } });
    await expect(link.call("delegate.ack", { id: ID }, { deadlineMs: 1_000 })).rejects.toMatchObject({ code: "ENOENT", message: "unknown task" });
  });

  it("fails what waits when the link goes, and says so", async () => {
    const d = desktop({ main: () => new Promise(() => {}) });
    const states: DelegateLinkState[] = [];
    d.server.onChange = (state) => states.push(state);
    d.server.open(async () => null);
    await d.settle();
    const waiting = d.server.link()!.call("delegate.follow", { id: ID, cursor: 0 }, { deadlineMs: 60_000 });
    d.cut();
    await expect(waiting).rejects.toMatchObject({ code: "ENODE_DOWN" });
    expect(d.server.link()).toBeNull();
    d.back();
    await d.settle();
    expect(states.map((state) => state.online)).toEqual([true, false, true]);
  });

  it("stops a call at main when the server gives it up", async () => {
    let stopped = false;
    const d = desktop({ main: (_m, _p, { signal }) => new Promise((_, reject) => signal!.addEventListener("abort", () => { stopped = true; reject(new Error("x")); })) });
    d.server.open(async () => null);
    await d.settle();
    const abort = new AbortController();
    const waiting = d.server.link()!.call("delegate.follow", {}, { deadlineMs: 60_000, signal: abort.signal });
    await d.settle();
    abort.abort();
    await expect(waiting).rejects.toMatchObject({ code: "ECANCELLED" });
    await d.settle();
    expect(stopped).toBe(true);
  });

  it("names a main that is too old, and asks nothing of it", async () => {
    const asked: string[] = [];
    const d = desktop({ features: [], main: async (method) => void asked.push(method) });
    d.server.open(async () => null);
    await d.settle();
    expect(d.server.state).toEqual({ online: true, supported: false });
    await expect(d.server.link()!.call("delegate.ack", {}, { deadlineMs: 1_000 })).rejects.toMatchObject({ code: "EUNSUPPORTED" });
    expect(asked).toEqual([]);
  });

  it("passes main's requests to the server only once it is up, and again after it restarts", async () => {
    const d = desktop();
    await expect(d.ask("delegate.ack", { id: ID })).rejects.toMatchObject({ code: "ENODE_DOWN" });
    d.server.open(async (method, params) => {
      if (method === "delegate.put") throw new NodeCallError("EFULL", "no room");
      if (method === "delegate.follow") return new Promise(() => {});
      return { got: params };
    });
    await d.settle();
    expect(await d.ask("delegate.ack", { id: ID })).toEqual({ got: { id: ID } });
    await expect(d.ask("delegate.put", {})).rejects.toMatchObject({ code: "EFULL", message: "no room" });
    const lost = d.ask("delegate.follow", {});
    await d.settle();
    d.server.open(async () => "new");
    await expect(lost).rejects.toMatchObject({ code: "ENODE_DOWN" });
  });

  it("passes on nothing but the fixed messages, each one way", () => {
    expect(delegateRoute("server", "delegate-call")).toBe("headless");
    expect(delegateRoute("headless", "delegate-serve")).toBe("server");
    for (const [from, type] of [["headless", "delegate-call"], ["web", "delegate-call"], ["server", "delegate-serve"], ["server", "device-revoked"], ["server", "toString"], ["server", undefined]] as const) expect(delegateRoute(from, type)).toBeNull();
  });

  it("runs no call but the delegate ones", async () => {
    const sent: Record<string, unknown>[] = [];
    const server = new PortServer((message) => sent.push(message), "answer", async () => "ran");
    await server.take({ id: "1", method: "fs.read", params: {} });
    expect(sent).toEqual([{ type: "answer", id: "1", ok: false, code: "EUNSUPPORTED", message: "unknown call" }]);
    const calls = new PortCalls(() => {}, { call: "c", abort: "a" });
    await expect(calls.call("delegate.ack", {}, { deadlineMs: 5 })).rejects.toMatchObject({ code: "ETIMEOUT" });
  });
});
