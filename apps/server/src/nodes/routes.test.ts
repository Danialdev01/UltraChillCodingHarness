import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import { MemoryStepUpStore, STEP_UP_TTL_MS } from "../step-up.js";
import { NodeRegistry } from "./registry.js";
import { registerNodeRoutes, type NodeAuditEntry } from "./routes.js";
import { JOIN_TOKEN_TTL_MS, MemoryNodeStore } from "./store.js";

const ADMIN = { userId: "admin", sessionId: "s-admin", scopes: ["read", "write", "exec", "admin"] as never };
const MEMBER = { userId: "member", sessionId: "s-member", scopes: ["read", "write"] as never };
const KEY_A = Buffer.alloc(32, 1).toString("base64");
const KEY_B = Buffer.alloc(32, 2).toString("base64");

const registries: NodeRegistry[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
});

async function setup(options: { distDir?: string; image?: string; hasPassword?: boolean } = {}) {
  let clock = 5_000_000;
  const store = new MemoryNodeStore(() => clock);
  const registry = new NodeRegistry({ store, mainVersion: "0.1.0", now: () => clock });
  registries.push(registry);
  const stepUp = new MemoryStepUpStore();
  const audits: NodeAuditEntry[] = [];
  const app = Fastify();
  registerNodeRoutes(app, {
    store,
    registry,
    principal: async (request) => {
      const who = request.headers["x-user"];
      return who === "admin" ? ADMIN : who === "member" ? MEMBER : null;
    },
    isAdmin: async (userId) => userId === "admin",
    hasPassword: async () => options.hasPassword ?? true,
    stepUp,
    mainUrl: () => "https://ucch.example.com",
    image: options.image ?? null,
    distDir: options.distDir ?? null,
    audit: async (entry) => {
      audits.push(entry);
    },
    now: () => clock,
  });
  await app.ready();
  const as = (user: "admin" | "member" | null) => (user ? { "x-user": user } : {});
  const mint = (body: object = { name: "vps-1" }) => app.inject({ method: "POST", url: "/api/admin/nodes/join-tokens", headers: as("admin"), payload: body });
  const join = (token: string, publicKey = KEY_A) =>
    app.inject({ method: "POST", url: "/api/nodes/join", payload: { token, publicKey, hostname: "vps-1", os: "linux", arch: "x64", version: "0.1.0", capabilities: ["fs"] } });
  return {
    app,
    store,
    registry,
    stepUp,
    audits,
    as,
    mint,
    join,
    stepUpNow: () => stepUp.mark(ADMIN.sessionId, new Date(clock)),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("admin node routes", () => {
  it("are for server admins only", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "GET", url: "/api/admin/nodes" })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/admin/nodes", headers: t.as("member") })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/admin/nodes/join-tokens", headers: t.as("member"), payload: { name: "x" } })).statusCode).toBe(403);
    const list = await t.app.inject({ method: "GET", url: "/api/admin/nodes", headers: t.as("admin") });
    expect(list.statusCode).toBe(200);
    expect(list.json().nodes).toEqual([expect.objectContaining({ id: LOCAL_NODE_ID, local: true, online: true })]);
  });

  it("asks for a fresh password before minting a join token", async () => {
    const t = await setup();
    const refused = await t.mint();
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe("REAUTH_REQUIRED");

    await t.stepUpNow();
    const minted = await t.mint({ name: "vps-1", availability: "intermittent", labels: ["Office"] });
    expect(minted.statusCode).toBe(200);
    const body = minted.json();
    expect(body.token).toMatch(/^ucch_join_/);
    expect(body.command).toContain("https://ucch.example.com/api/nodes/install.sh?token=");
    expect(body.powershell).toContain("install.ps1");
    expect(body.env).toContain(`UCCH_JOIN_TOKEN=${body.token}`);
    expect(minted.headers["cache-control"]).toBe("no-store");
    expect(t.audits.map((a) => a.action)).toEqual(["node.join_token"]);
    // The token itself is never written to the audit log.
    expect(JSON.stringify(t.audits)).not.toContain(body.token);

    t.advance(STEP_UP_TTL_MS + 1);
    expect((await t.mint()).json().code).toBe("REAUTH_REQUIRED");
  });

  it("lets an account with no password through without a step-up", async () => {
    const t = await setup({ hasPassword: false });
    expect((await t.mint()).statusCode).toBe(200);
  });

  it("keeps at most five tokens open", async () => {
    const t = await setup();
    await t.stepUpNow();
    for (let i = 0; i < 5; i++) expect((await t.mint({ name: `n${i}` })).statusCode).toBe(200);
    expect((await t.mint({ name: "n5" })).statusCode).toBe(429);
  });

  it("renames, drains, disables, enables and revokes, each audited", async () => {
    const t = await setup();
    await t.stepUpNow();
    const { token } = (await t.mint()).json();
    const { nodeId } = (await t.join(token)).json();

    const renamed = await t.app.inject({ method: "PATCH", url: `/api/admin/nodes/${nodeId}`, headers: t.as("admin"), payload: { name: "Office PC", labels: ["office"] } });
    expect(renamed.json()).toMatchObject({ name: "Office PC", labels: ["office"], online: false });
    expect((await t.app.inject({ method: "PATCH", url: `/api/admin/nodes/${nodeId}`, headers: t.as("admin"), payload: { bogus: 1 } })).statusCode).toBe(400);

    for (const [action, status] of [
      ["drain", "draining"],
      ["disable", "disabled"],
      ["enable", "active"],
    ] as const) {
      const res = await t.app.inject({ method: "POST", url: `/api/admin/nodes/${nodeId}/${action}`, headers: t.as("admin") });
      expect(res.json().status).toBe(status);
    }

    // The main server itself cannot be drained or revoked, nor its availability changed.
    expect((await t.app.inject({ method: "POST", url: `/api/admin/nodes/${LOCAL_NODE_ID}/revoke`, headers: t.as("admin") })).statusCode).toBe(409);
    expect((await t.app.inject({ method: "PATCH", url: `/api/admin/nodes/${LOCAL_NODE_ID}`, headers: t.as("admin"), payload: { availability: "intermittent" } })).statusCode).toBe(409);
    expect((await t.app.inject({ method: "PATCH", url: `/api/admin/nodes/${LOCAL_NODE_ID}`, headers: t.as("admin"), payload: { name: "Main" } })).statusCode).toBe(200);

    t.advance(STEP_UP_TTL_MS + 1);
    expect((await t.app.inject({ method: "POST", url: `/api/admin/nodes/${nodeId}/revoke`, headers: t.as("admin") })).json().code).toBe("REAUTH_REQUIRED");
    await t.stepUpNow();
    expect((await t.app.inject({ method: "POST", url: `/api/admin/nodes/${nodeId}/revoke`, headers: t.as("admin") })).statusCode).toBe(200);
    expect((await t.store.getNode(nodeId))!.status).toBe("revoked");
    // A revoked node is gone for good: nothing more can be done to it.
    expect((await t.app.inject({ method: "POST", url: `/api/admin/nodes/${nodeId}/enable`, headers: t.as("admin") })).statusCode).toBe(409);

    expect(t.audits.map((a) => a.action)).toEqual(["node.join_token", "node.join", "node.update", "node.drain", "node.disable", "node.enable", "node.update", "node.revoke"]);
  });

  it("refuses an update for a node that is offline", async () => {
    const t = await setup();
    await t.stepUpNow();
    const { nodeId } = (await t.join((await t.mint()).json().token)).json();
    const res = await t.app.inject({ method: "POST", url: `/api/admin/nodes/${nodeId}/update`, headers: t.as("admin") });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("offline");
  });
});

describe("POST /api/nodes/join", () => {
  it("works exactly once", async () => {
    const t = await setup();
    await t.stepUpNow();
    const { token } = (await t.mint({ name: "vps-1", availability: "intermittent", labels: ["eu"] })).json();
    const first = await t.join(token);
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe("active");
    const node = (await t.store.getNode(first.json().nodeId))!;
    expect(node).toMatchObject({ name: "vps-1", availability: "intermittent", labels: ["eu"], publicKey: KEY_A });

    const second = await t.join(token, KEY_B);
    expect(second.statusCode).toBe(401);
    expect(t.audits.filter((a) => a.action === "node.join")).toHaveLength(1);
  });

  it("is useless after fifteen minutes", async () => {
    const t = await setup();
    await t.stepUpNow();
    const { token } = (await t.mint()).json();
    t.advance(JOIN_TOKEN_TTL_MS + 1);
    expect((await t.join(token)).statusCode).toBe(401);
  });

  it("refuses a key that already joined, without spending the token", async () => {
    const t = await setup();
    await t.stepUpNow();
    await t.join((await t.mint({ name: "a" })).json().token, KEY_A);
    const { token } = (await t.mint({ name: "b" })).json();
    expect((await t.join(token, KEY_A)).statusCode).toBe(409);
    expect((await t.join(token, KEY_B)).statusCode).toBe(200);
  });

  it("rejects malformed bodies", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "POST", url: "/api/nodes/join", payload: { token: "short" } })).statusCode).toBe(400);
  });
});

describe("installer endpoints", () => {
  it("serve a script for an open token, and a refusal once it is spent", async () => {
    const t = await setup();
    await t.stepUpNow();
    const { token } = (await t.mint({ name: "it's-mine" })).json();
    const sh = await t.app.inject({ method: "GET", url: `/api/nodes/install.sh?token=${token}` });
    expect(sh.statusCode).toBe(200);
    expect(sh.body.startsWith("#!/bin/sh")).toBe(true);
    expect(sh.body).toContain(`UCCH_JOIN_TOKEN=${token}`);
    expect(sh.body).toContain("UCCH_NODE_NAME=it's-mine");
    expect(sh.body).toContain("docker compose build --pull");
    const ps1 = await t.app.inject({ method: "GET", url: `/api/nodes/install.ps1?token=${token}` });
    expect(ps1.body).toContain("$Main = 'https://ucch.example.com'");

    await t.join(token);
    const spent = await t.app.inject({ method: "GET", url: `/api/nodes/install.sh?token=${token}` });
    expect(spent.statusCode).toBe(410);
    expect(spent.body).toContain("exit 1");
    // Without a token it is not a refusal: the server asks, and an admin approves it (plan17 D9).
    const asks = await t.app.inject({ method: "GET", url: "/api/nodes/install.sh" });
    expect(asks.statusCode).toBe(200);
    expect(asks.body).toMatch(/^UCCH_JOIN_TOKEN=$/m);
    expect(asks.body).toContain("dist/ucch-node");
    const asksOnWindows = await t.app.inject({ method: "GET", url: "/api/nodes/install.ps1" });
    // The lines added after the block start on a line of their own.
    expect(asksOnWindows.body).not.toContain("-NoNewline");
  });

  it("pull a named image instead of building", async () => {
    const t = await setup({ image: "ghcr.io/acme/ucch-headless:1" });
    await t.stepUpNow();
    const { token } = (await t.mint()).json();
    const sh = await t.app.inject({ method: "GET", url: `/api/nodes/install.sh?token=${token}` });
    expect(sh.body).toContain("docker compose pull");
    expect(sh.body).not.toContain("dist/headless.mjs");
    const compose = await t.app.inject({ method: "GET", url: "/api/nodes/compose.yml?image=1" });
    expect(compose.body).not.toContain("build: ./build");
  });

  it("hand out only the three build files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-node-dist-"));
    await writeFile(join(dir, "Dockerfile.node"), "FROM node:22\n");
    await writeFile(join(dir, "package.json"), "{}");
    await writeFile(join(dir, "headless.mjs"), "console.log(1)");
    const t = await setup({ distDir: dir });
    expect((await t.app.inject({ method: "GET", url: "/api/nodes/dist/Dockerfile" })).body).toBe("FROM node:22\n");
    expect((await t.app.inject({ method: "GET", url: "/api/nodes/dist/headless.mjs" })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/nodes/dist/..%2F..%2Fetc%2Fpasswd" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/api/nodes/dist/Dockerfile.node" })).statusCode).toBe(404);
    const compose = await t.app.inject({ method: "GET", url: "/api/nodes/compose.yml" });
    expect(compose.body).toContain("build: ./build");
  });
});
