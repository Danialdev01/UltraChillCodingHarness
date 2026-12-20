import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { MAIN_TO_NODE, parseNodeParams } from "@ucch/protocol";
import { LinkChannel, memoryTransportPair } from "@ucch/node-link";
import { MemoryNativeStore } from "./native-store.js";
import { NodeRegistry } from "./registry.js";
import { registerRemoteProjectSettings } from "./remote-project.js";
import { registerRemoteControlRoutes } from "./remote-control.js";
import { MemoryNodeStore } from "./store.js";
import type { NodeAuditEntry } from "./routes.js";

async function setup() {
  let clock = 100;
  const store = new MemoryNodeStore();
  const native = new MemoryNativeStore();
  const registry = new NodeRegistry({ store, mainVersion: "1" });
  const pending = await store.startDeviceSignIn({
    publicKey: "key", ttlMs: 60000,
    device: { name: "PC", os: "linux", arch: "x64", hostname: null, ip: null, label: null, shellVersion: null, appVersion: null },
  });
  const nodeId = (await store.approveDeviceSignIn(pending.userCode, "alice"))!.id;
  const projectId = randomUUID();
  const enable = (remoteControl: boolean) => native.putStub(nodeId, { projectId, name: "Demo", remoteControl });
  await enable(true);
  const call = vi.fn(async () => ({ data: "private response" }));
  const channel = vi.spyOn(registry, "channel").mockReturnValue({ call } as unknown as LinkChannel);
  const audits: NodeAuditEntry[] = [];
  const app = Fastify();
  const permitsRemote = vi.fn(async () => true);
  registerRemoteControlRoutes(app, {
    permitsRemote,
    store, native, registry, now: () => clock,
    audit: async (entry) => { audits.push(entry); },
    principal: async (req) => {
      const login = String(req.headers.login);
      return login === "guest" ? null : { userId: login === "bob" ? "bob" : "alice", sessionId: login,
        ...(login === "pending" ? { pending: true as const } : {}), scopes: login === "reader" ? ["read"] : ["read", "write", "exec"] };
    },
  });
  app.addHook("onClose", async () => registry.close());
  const base = "/api/account/native-projects";
  const post = (payload: object, login = "alice", url = `${base}/${nodeId}/${projectId}/remote`) =>
    app.inject({ method: "POST", url, headers: { login }, payload });
  const open = async () => {
    const res = await post({ nodeId }, "alice", `${base}/${projectId}/open`);
    expect(res.statusCode).toBe(200);
    return res.json<{ sessionId: string }>().sessionId;
  };
  return { app, permitsRemote, post, open, enable, call, channel, audits, store, nodeId, projectId, expire: () => { clock += 300001; } };
}

it("requires a fully authorized owner, active personal node, opt-in and live link", async ({ onTestFinished }) => {
  const t = await setup();
  onTestFinished(() => t.app.close());
  const open = { op: "open" };
  for (const [login, status] of [["guest", 401], ["pending", 403], ["reader", 403], ["bob", 404]] as const) {
    expect((await t.post(open, login)).statusCode).toBe(status);
  }
  t.permitsRemote.mockResolvedValueOnce(false);
  expect((await t.post(open)).statusCode).toBe(404);
  await t.enable(false);
  expect((await t.post(open)).statusCode).toBe(404);
  await t.enable(true);
  await t.store.updateNode(t.nodeId, { status: "disabled" });
  expect((await t.post(open)).statusCode).toBe(404);
  await t.store.updateNode(t.nodeId, { status: "active" });
  t.channel.mockReturnValue(null);
  expect((await t.post(open)).statusCode).toBe(503);
  expect(t.audits).toEqual([]);
  expect(t.call).not.toHaveBeenCalled();
});

it("binds to a browser login, constrains RPC and audits metadata only", async ({ onTestFinished }) => {
  const t = await setup();
  onTestFinished(() => t.app.close());
  const sessionId = await t.open();
  const send = { op: "call", sessionId, request: { method: "files.write", path: "a", text: "private input" } };
  expect((await t.post(send, "other-login")).statusCode).toBe(404);
  for (const request of [{ method: "proc.spawn" }, { method: "terminal.open", console: true, rows: 2, cols: 3 },
    { method: "files.read", path: "../secret" }, { method: "session.close" }]) {
    expect((await t.post({ ...send, request })).statusCode).toBe(400);
  }
  expect(t.call).not.toHaveBeenCalled();
  const res = await t.post(send);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.json()).toEqual({ data: "private response" });
  const params = { projectId: t.projectId, sessionId, request: send.request };
  expect(t.call).toHaveBeenCalledWith("native.remote", parseNodeParams("native.remote", params), expect.anything());
  expect((await t.post({ op: "close", sessionId })).statusCode).toBe(200);
  expect((await t.post(send)).statusCode).toBe(404);
  expect(t.audits).toMatchObject(["start", "end"].map((phase) => ({
    userId: "alice", targetId: t.nodeId, details: { sessionId, projectId: t.projectId, phase },
  })));
  expect(JSON.stringify(t.audits)).not.toContain("private");
});

it("drops in-flight results on revocation and expires idle sessions", async ({ onTestFinished }) => {
  const t = await setup();
  onTestFinished(() => t.app.close());
  const send = { op: "call", sessionId: await t.open(), request: { method: "git.status" } };
  t.call.mockImplementationOnce(async () => {
    await t.enable(false);
    return { data: "private" };
  });
  expect((await t.post(send)).statusCode).toBe(404);
  await t.enable(true);
  expect((await t.post(send)).statusCode).toBe(404);
  send.sessionId = await t.open();
  t.expire();
  expect((await t.post(send)).statusCode).toBe(404);
  expect(t.audits.map((a) => a.details?.reason)).toEqual([undefined, "revoked", undefined, "idle"]);
});

it("only accepts explicit boolean consent from the local desktop", async ({ onTestFinished }) => {
  const app = Fastify();
  onTestFinished(() => app.close());
  const setting = vi.fn(async (_user: string, _hash: string, enabled?: boolean) => enabled ?? false);
  registerRemoteProjectSettings(app, {
    secret: "desktop", setting,
    principal: async () => ({ userId: "alice", sessionId: "login", scopes: ["read", "write", "exec"] }),
  });
  const url = "/api/projects/demo/remote-control";
  const headers = { "x-ucch-local": "desktop" };
  expect((await app.inject({ url, method: "PATCH", payload: { enabled: true } })).statusCode).toBe(403);
  expect((await app.inject({ url, headers, method: "PATCH", payload: { enabled: "false" } })).statusCode).toBe(400);
  expect(setting).not.toHaveBeenCalled();
  expect((await app.inject({ url, headers })).json()).toEqual({ enabled: false });
  expect((await app.inject({ url, headers, method: "PATCH", payload: { enabled: true } })).json()).toEqual({ enabled: true });
  expect(setting).toHaveBeenLastCalledWith("alice", "demo", true);
});

it("relays each operation family over the node allowlist and rejects a replacement link", async ({ onTestFinished }) => {
  const t = await setup();
  const [a, b] = memoryTransportPair();
  const main = new LinkChannel(a);
  const device = new LinkChannel(b, {
    serves: MAIN_TO_NODE,
    handlers: {
      "native.remote": async (params: unknown) => {
        const { request } = parseNodeParams("native.remote", params);
        return { data: request.method };
      },
    },
  });
  onTestFinished(async () => {
    await t.app.close();
    main.close();
    device.close();
  });
  t.channel.mockReturnValue(main);
  const sessionId = await t.open();
  for (const request of [
    { method: "thread.subscribe", threadId: randomUUID() },
    { method: "files.list", path: "." },
    { method: "git.diff" },
    { method: "terminal.open", cols: 80, rows: 24 },
  ]) {
    const response = await t.post({ op: "call", sessionId, request });
    expect(response.json()).toEqual({ data: request.method });
  }
  t.channel.mockReturnValue(device);
  expect((await t.post({ op: "call", sessionId, request: { method: "terminal.read" } })).statusCode).toBe(503);
  expect(t.audits.at(-1)?.details?.reason).toBe("offline");
});
