import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { NODE_PROTOCOL, type DeviceSignInStarted } from "@ucch/protocol";
import { DEVICE_SIGN_IN_TTL_MS } from "../connect/pairing.js";
import { registerDeviceRoutes, nodeWsUrl } from "./device-routes.js";
import { NodeRegistry } from "./registry.js";
import type { NodeAuditEntry } from "./routes.js";
import { MemoryNodeStore } from "./store.js";

const ALICE = { userId: "alice", sessionId: "s-a", scopes: ["read", "write"] as never };
const BOB = { userId: "bob", sessionId: "s-b", scopes: ["read", "write"] as never };
const KEY = Buffer.alloc(32, 7).toString("base64");

const registries: NodeRegistry[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
});

async function setup() {
  let clock = 9_000_000;
  const store = new MemoryNodeStore(() => clock);
  const registry = new NodeRegistry({ store, mainVersion: "0.1.0", now: () => clock });
  registries.push(registry);
  const audits: NodeAuditEntry[] = [];
  const confirmed = { yes: true };
  const app = Fastify();
  registerDeviceRoutes(app, {
    store,
    registry,
    principal: async (request) => (request.headers["x-user"] === "alice" ? ALICE : request.headers["x-user"] === "bob" ? BOB : null),
    mainUrl: () => "https://ucch.example.com",
    audit: async (entry) => {
      audits.push(entry);
    },
    now: () => clock,
    servers: { isAdmin: async (userId) => userId === "alice", steppedUp: async () => confirmed.yes },
  });
  await app.ready();
  const as = (user: "alice" | "bob") => ({ "x-user": user });
  const start = async (publicKey = KEY) => {
    const res = await app.inject({ method: "POST", url: "/api/nodes/device/start", payload: { publicKey, name: "Arch PC", os: "linux", arch: "x64", label: "Arch Linux", appVersion: "0.12.0" } });
    return { res, body: res.json() as DeviceSignInStarted };
  };
  const poll = (deviceCode: string) => app.inject({ method: "POST", url: "/api/nodes/device/poll", payload: { deviceCode } });
  return { app, store, audits, confirmed, as, start, poll, advance: (ms: number) => (clock += ms) };
}

describe("UCCH Native device sign-in", () => {
  it("runs start → pending → approve → poll once, registering a personal node", async () => {
    const t = await setup();
    const { res, body } = await t.start();
    expect(res.statusCode).toBe(200);
    expect(body.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(body.verificationUrl).toBe(`https://ucch.example.com/pair?device=${body.userCode}`);

    expect((await t.poll(body.deviceCode)).json()).toEqual({ status: "pending" });

    const pending = await t.app.inject({ method: "GET", url: `/api/nodes/device/pending?code=${body.userCode.toLowerCase().replace("-", "")}`, headers: t.as("alice") });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toMatchObject({ name: "Arch PC", label: "Arch Linux", os: "linux" });

    const approved = await t.app.inject({ method: "POST", url: "/api/nodes/device/approve", headers: t.as("alice"), payload: { code: body.userCode } });
    expect(approved.statusCode).toBe(200);
    expect(t.audits.map((a) => a.action)).toEqual(["node.device_sign_in"]);

    const answer = (await t.poll(body.deviceCode)).json();
    expect(answer).toMatchObject({ status: "approved", mainUrl: "https://ucch.example.com", wsUrl: "wss://ucch.example.com/api/nodes/ws", protocol: NODE_PROTOCOL });
    const node = await t.store.getNode(answer.nodeId);
    expect(node).toMatchObject({ kind: "personal", ownerUserId: "alice", availability: "intermittent", publicKey: KEY });

    // Handed out once.
    expect((await t.poll(body.deviceCode)).statusCode).toBe(410);
  });

  it("needs a signed-in browser to see or approve a code", async () => {
    const t = await setup();
    const { body } = await t.start();
    expect((await t.app.inject({ method: "GET", url: `/api/nodes/device/pending?code=${body.userCode}` })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "POST", url: "/api/nodes/device/approve", payload: { code: body.userCode } })).statusCode).toBe(401);
  });

  it("denies, and the poll says so", async () => {
    const t = await setup();
    const { body } = await t.start();
    expect((await t.app.inject({ method: "POST", url: "/api/nodes/device/deny", headers: t.as("alice"), payload: { code: body.userCode } })).statusCode).toBe(200);
    expect((await t.poll(body.deviceCode)).json()).toEqual({ status: "denied" });
  });

  it("expires codes and rejects bad keys", async () => {
    const t = await setup();
    const { body } = await t.start();
    t.advance(DEVICE_SIGN_IN_TTL_MS + 1);
    expect((await t.poll(body.deviceCode)).statusCode).toBe(410);
    expect((await t.app.inject({ method: "POST", url: "/api/nodes/device/approve", headers: t.as("alice"), payload: { code: body.userCode } })).statusCode).toBe(404);
    const bad = await t.app.inject({ method: "POST", url: "/api/nodes/device/start", payload: { publicKey: Buffer.alloc(31, 1).toString("base64") + "AAAAAAAA", name: "x", os: "linux", arch: "x64" } });
    expect(bad.statusCode).toBe(400);
  });
});

describe("a server that asks to join", () => {
  const ask = async () => {
    const t = await setup();
    const res = await t.app.inject({ method: "POST", url: "/api/nodes/device/start", payload: { publicKey: KEY, name: "vps-1", os: "linux", arch: "x64", label: "Debian GNU/Linux 12", kind: "server" } });
    const body = res.json() as DeviceSignInStarted;
    const decide = (action: "approve" | "deny", user: "alice" | "bob") => t.app.inject({ method: "POST", url: `/api/nodes/device/${action}`, headers: t.as(user), payload: { code: body.userCode } });
    const see = (user: "alice" | "bob") => t.app.inject({ method: "GET", url: `/api/nodes/device/pending?code=${body.userCode}`, headers: t.as(user) });
    return { ...t, body, decide, see };
  };

  it("is an admin's to see, approve or deny, and nobody else's", async () => {
    const t = await ask();
    expect(t.body.kind).toBe("server");
    for (const res of [await t.see("bob"), await t.decide("approve", "bob"), await t.decide("deny", "bob")]) {
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain("vps-1");
    }
    expect((await t.poll(t.body.deviceCode)).json()).toEqual({ status: "pending" });
    expect((await t.see("alice")).json()).toMatchObject({ kind: "server", name: "vps-1", label: "Debian GNU/Linux 12", os: "linux" });
    expect((await t.decide("approve", "alice")).statusCode).toBe(200);
    const { nodeId } = (await t.poll(t.body.deviceCode)).json();
    expect(await t.store.getNode(nodeId)).toMatchObject({ kind: "server", ownerUserId: null, availability: "always_on", deviceLabel: null });
    expect(t.audits).toEqual([expect.objectContaining({ action: "node.join", userId: "alice" })]);
    // It is not among the admin's own computers, and its code is spent.
    expect((await t.app.inject({ method: "GET", url: "/api/account/device-nodes", headers: t.as("alice") })).json().devices).toEqual([]);
    expect((await t.decide("approve", "alice")).statusCode).toBe(404);
  });

  it("needs the admin's password again, and keeps the code meanwhile", async () => {
    const t = await ask();
    t.confirmed.yes = false;
    const refused = await t.decide("approve", "alice");
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe("REAUTH_REQUIRED");
    t.confirmed.yes = true;
    expect((await t.decide("approve", "alice")).statusCode).toBe(200);
  });

  it("cannot be approved once its code has expired", async () => {
    const t = await ask();
    t.advance(DEVICE_SIGN_IN_TTL_MS + 1);
    expect((await t.decide("approve", "alice")).statusCode).toBe(404);
    expect((await t.poll(t.body.deviceCode)).statusCode).toBe(410);
  });

  it("is never registered by a caller that took it for a computer", async () => {
    const t = await ask();
    expect(await t.store.approveDeviceSignIn(t.body.userCode, "bob")).toBeNull();
    expect(await t.store.approveDeviceSignIn(t.body.userCode, "alice", "server")).not.toBeNull();
  });
});

describe("Account → Devices", () => {
  async function signedIn() {
    const t = await setup();
    const { body } = await t.start();
    await t.app.inject({ method: "POST", url: "/api/nodes/device/approve", headers: t.as("alice"), payload: { code: body.userCode } });
    const { nodeId } = (await t.poll(body.deviceCode)).json();
    return { ...t, nodeId: nodeId as string };
  }

  it("lists only the caller's own devices", async () => {
    const t = await signedIn();
    const mine = (await t.app.inject({ method: "GET", url: "/api/account/device-nodes", headers: t.as("alice") })).json();
    expect(mine.devices).toHaveLength(1);
    expect(mine.devices[0]).toMatchObject({ id: t.nodeId, name: "Arch PC", online: false, outdated: false });
    const theirs = (await t.app.inject({ method: "GET", url: "/api/account/device-nodes", headers: t.as("bob") })).json();
    expect(theirs.devices).toEqual([]);
  });

  it("renames and sets the remote-control default; another user gets 404", async () => {
    const t = await signedIn();
    const res = await t.app.inject({ method: "PATCH", url: `/api/account/device-nodes/${t.nodeId}`, headers: t.as("alice"), payload: { name: "Desk", remoteControlDefault: true } });
    expect(res.json().device).toMatchObject({ name: "Desk", remoteControlDefault: true });
    expect((await t.app.inject({ method: "PATCH", url: `/api/account/device-nodes/${t.nodeId}`, headers: t.as("bob"), payload: { name: "Mine" } })).statusCode).toBe(404);
  });

  it("signs a device out by revoking its key", async () => {
    const t = await signedIn();
    expect((await t.app.inject({ method: "DELETE", url: `/api/account/device-nodes/${t.nodeId}`, headers: t.as("alice") })).statusCode).toBe(200);
    expect((await t.store.getNode(t.nodeId))?.status).toBe("revoked");
    expect((await t.app.inject({ method: "GET", url: "/api/account/device-nodes", headers: t.as("alice") })).json().devices).toEqual([]);
    expect(t.audits.map((a) => a.action)).toContain("node.device_sign_out");
  });
});

describe("nodeWsUrl", () => {
  it("maps http to ws and https to wss", () => {
    expect(nodeWsUrl("http://localhost:4001")).toBe("ws://localhost:4001/api/nodes/ws");
    expect(nodeWsUrl("https://a.example/")).toBe("wss://a.example/api/nodes/ws");
  });
});

describe("Native usage and project stubs (plan14 §4)", () => {
  const row = { day: "1970-01-01", model: "claude-sonnet", projectKey: "h1", requests: 3, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5, timeSpentMs: 1000, sessions: 1 };

  async function withDevice() {
    const { MemoryNativeStore, nativeHandlers } = await import("./native-store.js");
    const native = new MemoryNativeStore();
    const t = await setup();
    const { body } = await t.start();
    await t.app.inject({ method: "POST", url: "/api/nodes/device/approve", headers: t.as("alice"), payload: { code: body.userCode } });
    const { nodeId } = (await t.poll(body.deviceCode)).json();
    return { ...t, native, nodeId: nodeId as string, handlers: nativeHandlers(nodeId, { nodes: t.store, native }) };
  }

  it("counts a repeated upload once", async () => {
    const t = await withDevice();
    await t.handlers["usage.upload"]({ rows: [row] });
    await t.handlers["usage.upload"]({ rows: [row] });
    expect(await t.native.usageByDevice("alice", "1970-01-01")).toEqual([{ nodeId: t.nodeId, requests: 3, tokens: 150, costUsd: 0.5, timeSpentMs: 1000, sessions: 1 }]);
    // A corrected roll-up for the same day replaces the old one.
    await t.handlers["usage.upload"]({ rows: [{ ...row, requests: 5 }] });
    expect((await t.native.usageByDevice("alice", "1970-01-01"))[0]?.requests).toBe(5);
  });

  it("refuses uploads from a server node or a signed-out device", async () => {
    const t = await withDevice();
    await t.store.updateNode(t.nodeId, { status: "revoked" });
    await expect(t.handlers["usage.upload"]({ rows: [row] })).rejects.toThrow(/personal device/);
  });

  it("validates rows", async () => {
    const t = await withDevice();
    await expect(t.handlers["usage.upload"]({ rows: [{ ...row, day: "yesterday" }] })).rejects.toThrow(/usage.upload/);
  });

  it("keeps and drops project stubs", async () => {
    const t = await withDevice();
    const projectId = "3f7d8a8e-4d2b-4c4e-9f3a-2b1c0d9e8f7a";
    await t.handlers["projects.stub"]({ projectId, name: "My app", remoteControl: false });
    expect(await t.native.stubsOf([t.nodeId])).toMatchObject([{ projectId, name: "My app", remoteControl: false }]);
    await t.handlers["projects.unstub"]({ projectId });
    expect(await t.native.stubsOf([t.nodeId])).toEqual([]);
  });
});
