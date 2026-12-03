import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import type { Scope, SessionVia, TunnelStatus } from "@ucch/protocol";
import type { ApprovalStatus, Principal } from "../auth.js";
import { MemoryStepUpStore } from "../step-up.js";
import { ConnectService } from "./connect-service.js";
import { needsApproval, registerConnectRoutes, type ConnectAuditEntry } from "./connect-routes.js";
import { PAIRING_SCOPES } from "./pairing.js";
import { requestIsHttps } from "./request-origin.js";

const SECRET_KEY = "0".repeat(64);
const TOKEN = "eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0In0=";

/** Who a cookie is: `admin`, `alice` (not an admin), `pending` (alice's new device), `reader`. */
const PRINCIPALS: Record<string, Principal> = {
  admin: { userId: "u-admin", sessionId: "s-admin", scopes: ["read", "write", "exec", "admin"] },
  alice: { userId: "u-alice", sessionId: "s-alice", scopes: ["read", "write", "exec", "admin"] },
  pending: { userId: "u-alice", sessionId: "s-pending", scopes: ["read", "write", "exec", "admin"], pending: true },
  reader: { userId: "u-alice", sessionId: "s-reader", scopes: ["read"] },
};

function fakeRuntime() {
  let status: TunnelStatus = { state: "off", mode: "off", url: null, since: new Date(0).toISOString(), lastError: null, protocol: "auto" };
  const starts: unknown[] = [];
  return {
    starts,
    get status() {
      return status;
    },
    get hostname() {
      return status.state === "connected" && status.url ? new URL(status.url).hostname : null;
    },
    get publicUrl() {
      return status.state === "connected" ? status.url : null;
    },
    binary: null,
    async probeBinary() {
      return { path: "/usr/bin/cloudflared", version: "2026.11.0" };
    },
    async start(config: { mode: "quick" | "named" }) {
      starts.push(config);
      status = { ...status, state: "connected", mode: config.mode, url: "https://quiet-river-1234.trycloudflare.com" };
      return status;
    },
    async stop() {
      status = { ...status, state: "off", mode: "off", url: null };
    },
  };
}

/** The pairings table, in memory: one link, spent once. */
function fakePairings(now: () => number) {
  const rows = new Map<string, { id: string; userId: string; token: string; scopes: Scope[]; label: string | null; expiresAt: number; usedAt: number | null; usedBy?: string }>();
  let n = 0;
  return {
    rows,
    async create(input: { userId: string; access: "full" | "read"; label?: string | null }) {
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      const token = `token-${n}-abcdefghijklmnopqrstuvwxyz`;
      rows.set(id, { id, userId: input.userId, token, scopes: PAIRING_SCOPES[input.access], label: input.label ?? null, expiresAt: now() + 300_000, usedAt: null });
      return { id, token, expiresAt: new Date(now() + 300_000) };
    },
    async redeem(token: string) {
      const row = [...rows.values()].find((r) => r.token === token && r.usedAt === null && r.expiresAt > now());
      if (!row) return null;
      row.usedAt = now();
      return { id: row.id, userId: row.userId, scopes: row.scopes, label: row.label };
    },
    async markUsedBy(id: string, sessionId: string) {
      rows.get(id)!.usedBy = sessionId;
    },
    async get(userId: string, id: string) {
      const row = rows.get(id);
      if (!row || row.userId !== userId) return null;
      return { id, label: row.label, access: "full" as const, expiresAt: new Date(row.expiresAt).toISOString(), usedAt: row.usedAt ? new Date(row.usedAt).toISOString() : null };
    },
    async cancel(userId: string, id: string) {
      const row = rows.get(id);
      if (!row || row.userId !== userId || row.usedAt) return false;
      rows.delete(id);
      return true;
    },
  };
}

async function setup(options: { devBypass?: boolean; adminCanSignIn?: boolean; passwords?: boolean } = {}) {
  let clock = Date.parse("2026-12-03T10:00:00Z");
  const now = () => clock;
  const saved: unknown[] = [];
  const db = {
    insert: () => ({
      values: (value: unknown) => ({
        onConflictDoUpdate: async () => {
          saved.push(value);
        },
      }),
    }),
  };
  const runtime = fakeRuntime();
  const connect = new ConnectService({
    db: db as never,
    runtime: runtime as never,
    env: { DEV_AUTH_BYPASS: options.devBypass ?? false, NODE_ENV: "production", SECRET_KEY },
    adminCanSignIn: async () => options.adminCanSignIn ?? true,
    remoteSessionCount: async () => 0,
  });
  const pairings = fakePairings(now);
  const stepUp = new MemoryStepUpStore();
  const audits: ConnectAuditEntry[] = [];
  const notified: string[] = [];
  const sessions: { userId: string; scopes: Scope[]; via?: SessionVia; ip?: string | null }[] = [];
  const pendingCodes = new Map<string, string>([["ABC123", "u-alice"]]);
  const approvals: string[] = [];

  const app = Fastify({ trustProxy: "loopback" });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  registerConnectRoutes(app, {
    connect,
    pairings: pairings as never,
    principal: async (request: FastifyRequest) => PRINCIPALS[request.cookies.who ?? ""] ?? null,
    isAdmin: async (userId) => userId === "u-admin",
    auth: {
      async createSession(userId, scopes, device, opts) {
        sessions.push({ userId, scopes, via: opts.via, ip: device.ip });
        return `session-token-${sessions.length}`;
      },
      sessionIdOf: (token) => `hash(${token})`,
      async approveDevice(userId, match) {
        if ("code" in match && pendingCodes.get(match.code) === userId) {
          pendingCodes.delete(match.code);
          approvals.push(match.code);
          return true;
        }
        return false;
      },
      async approvalStatus(token): Promise<ApprovalStatus> {
        return token === "pending-token" ? { state: "pending", code: "ABC123", expiresAt: new Date(clock + 600_000).toISOString() } : { state: "signed_out" };
      },
      revokeRemoteSessions: async () => 3,
      isSuspended: async (userId) => userId === "u-suspended",
      hasPassword: async () => options.passwords ?? true,
    },
    stepUp,
    setSessionCookie: (request, reply, token) =>
      void reply.setCookie("ucch_session", token, { httpOnly: true, path: "/", secure: requestIsHttps(request, "http") }),
    sessionToken: (request) => request.cookies.ucch_session,
    clientIp: (request) => request.ip,
    viaTunnel: () => false,
    pairingOrigin: () => ({ origin: "https://quiet-river-1234.trycloudflare.com", reachableRemotely: true }),
    audit: async (entry) => void audits.push(entry),
    notify: (userId, resource) => void notified.push(`${userId}:${resource}`),
    now,
  });

  const as = (who: string) => ({ cookie: `who=${who}` });
  return {
    app,
    connect,
    runtime,
    pairings,
    stepUp,
    audits,
    notified,
    sessions,
    approvals,
    saved,
    as,
    advance: (ms: number) => {
      clock += ms;
    },
    now,
  };
}

describe("Settings → Admin → Remote access", () => {
  it("is for server admins only", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "GET", url: "/api/admin/connect" })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/admin/connect", headers: t.as("alice") })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/admin/connect/start", headers: t.as("alice") })).statusCode).toBe(403);
    const view = (await t.app.inject({ method: "GET", url: "/api/admin/connect", headers: t.as("admin") })).json();
    expect(view.status.state).toBe("off");
    expect(view.binary.version).toBe("2026.11.0");
  });

  it("asks for the password again before storing a tunnel token, and never sends it back", async () => {
    const t = await setup();
    const put = (payload: object) => t.app.inject({ method: "PUT", url: "/api/admin/connect", headers: t.as("admin"), payload });

    const refused = await put({ mode: "named", publicHostname: "ucch.example.com", tunnelToken: TOKEN });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe("REAUTH_REQUIRED");
    expect(t.saved).toHaveLength(0);

    await t.stepUp.mark("s-admin", new Date(t.now()));
    const ok = await put({ mode: "named", publicHostname: "UCCH.example.com", tunnelToken: TOKEN });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain(TOKEN);
    expect(ok.json().hasToken).toBe(true);
    expect(ok.json().settings.publicHostname).toBe("ucch.example.com");
    // Stored, but encrypted.
    expect(JSON.stringify(t.saved)).not.toContain(TOKEN);
    expect(JSON.stringify(t.audits)).not.toContain(TOKEN);

    // Five minutes later the proof has run out.
    t.advance(5 * 60_000 + 1);
    expect((await put({ tunnelToken: TOKEN })).statusCode).toBe(403);
    // Other settings need no password.
    expect((await put({ requireDeviceApproval: true })).statusCode).toBe(200);
  });

  it("refuses bad settings", async () => {
    const t = await setup();
    const put = (payload: object) => t.app.inject({ method: "PUT", url: "/api/admin/connect", headers: t.as("admin"), payload });
    expect((await put({ publicHostname: "https://ucch.example.com/x" })).statusCode).toBe(400);
    expect((await put({ mode: "everywhere" })).statusCode).toBe(400);
    expect((await put({ tunnelTokenEnc: "x" })).statusCode).toBe(400);
  });

  it("starts and stops the tunnel, and records both", async () => {
    const t = await setup();
    await t.app.inject({ method: "PUT", url: "/api/admin/connect", headers: t.as("admin"), payload: { mode: "quick" } });
    const started = await t.app.inject({ method: "POST", url: "/api/admin/connect/start", headers: t.as("admin") });
    expect(started.statusCode).toBe(200);
    expect(started.json().status.state).toBe("connected");
    expect(t.runtime.starts).toEqual([{ mode: "quick" }]);
    const stopped = await t.app.inject({ method: "POST", url: "/api/admin/connect/stop", headers: t.as("admin") });
    expect(stopped.json().status.state).toBe("off");
    expect(t.audits.map((a) => a.action)).toEqual(["connect.settings", "connect.start", "connect.stop"]);
    expect(t.notified).toContain("u-admin:connect");
  });

  it("will not start under DEV_AUTH_BYPASS, or with no admin who can sign in, or unconfigured", async () => {
    for (const [options, reason] of [
      [{ devBypass: true }, "dev_auth_bypass"],
      [{ adminCanSignIn: false }, "no_admin_login"],
    ] as const) {
      const t = await setup(options);
      await t.connect.update({ mode: "quick" });
      const response = await t.app.inject({ method: "POST", url: "/api/admin/connect/start", headers: t.as("admin") });
      expect(response.statusCode).toBe(409);
      expect(response.json().reason).toBe(reason);
      expect(t.runtime.starts).toHaveLength(0);
    }
    const t = await setup();
    await t.connect.update({ mode: "named", publicHostname: "ucch.example.com" });
    const response = await t.app.inject({ method: "POST", url: "/api/admin/connect/start", headers: t.as("admin") });
    expect(response.json().reason).toBe("not_configured");
  });

  it("signs out every remote device", async () => {
    const t = await setup();
    const response = await t.app.inject({ method: "POST", url: "/api/admin/connect/sign-out-remote", headers: t.as("admin") });
    expect(response.json()).toEqual({ signedOut: 3 });
  });
});

describe("pairing a device", () => {
  it("makes a one-time link with the token in the fragment", async () => {
    const t = await setup();
    const response = await t.app.inject({ method: "POST", url: "/api/account/pairings", headers: t.as("alice"), payload: { access: "read" } });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.url).toMatch(/^https:\/\/quiet-river-1234\.trycloudflare\.com\/pair#token-1-/);
    expect(body.access).toBe("read");
  });

  it("asks for the password again for a full-access link, unless the account has none", async () => {
    const t = await setup();
    const make = () => t.app.inject({ method: "POST", url: "/api/account/pairings", headers: t.as("alice"), payload: { access: "full" } });
    expect((await make()).json().code).toBe("REAUTH_REQUIRED");
    await t.stepUp.mark("s-alice", new Date(t.now()));
    expect((await make()).statusCode).toBe(200);

    const github = await setup({ passwords: false });
    expect((await github.app.inject({ method: "POST", url: "/api/account/pairings", headers: github.as("alice"), payload: {} })).statusCode).toBe(200);
  });

  it("gives a read-only session read-only links, whatever it asks for", async () => {
    const t = await setup();
    const response = await t.app.inject({ method: "POST", url: "/api/account/pairings", headers: t.as("reader"), payload: { access: "full" } });
    expect(response.json().access).toBe("read");
  });

  it("signs the new device in once, with a secure cookie over the tunnel", async () => {
    const t = await setup();
    const { url, id } = (await t.app.inject({ method: "POST", url: "/api/account/pairings", headers: t.as("alice"), payload: { access: "read" } })).json();
    const token = url.split("#")[1];
    const redeem = () =>
      t.app.inject({
        method: "POST",
        url: "/api/pair/redeem",
        payload: { token },
        headers: { "x-forwarded-proto": "https", "user-agent": "Phone" },
      });

    const first = await redeem();
    expect(first.statusCode).toBe(200);
    const set = String(first.headers["set-cookie"]);
    expect(set).toContain("ucch_session=session-token-1");
    expect(set).toContain("Secure");
    expect(t.sessions).toEqual([{ userId: "u-alice", scopes: ["read"], via: "pairing", ip: "127.0.0.1" }]);
    expect(t.pairings.rows.get(id)!.usedBy).toBe("hash(session-token-1)");
    expect(t.notified).toContain("u-alice:devices");

    const second = await redeem();
    expect(second.statusCode).toBe(400);
    expect(second.json().code).toBe("pairing_invalid");
    expect(t.sessions).toHaveLength(1);

    // The waiting dialog sees it used.
    const state = (await t.app.inject({ method: "GET", url: `/api/account/pairings/${id}`, headers: t.as("alice") })).json();
    expect(state.usedAt).not.toBeNull();
  });

  it("answers the same for an unknown and an expired link", async () => {
    const t = await setup();
    const { url } = (await t.app.inject({ method: "POST", url: "/api/account/pairings", headers: t.as("alice"), payload: { access: "read" } })).json();
    t.advance(5 * 60_000 + 1);
    const expired = await t.app.inject({ method: "POST", url: "/api/pair/redeem", payload: { token: url.split("#")[1] } });
    const unknown = await t.app.inject({ method: "POST", url: "/api/pair/redeem", payload: { token: "nothing-like-it-at-all-here" } });
    expect(expired.statusCode).toBe(400);
    expect(expired.json()).toEqual(unknown.json());
  });

  it("cancels an unused link, and only the account's own", async () => {
    const t = await setup();
    const { id } = (await t.app.inject({ method: "POST", url: "/api/account/pairings", headers: t.as("alice"), payload: { access: "read" } })).json();
    expect((await t.app.inject({ method: "DELETE", url: `/api/account/pairings/${id}`, headers: t.as("admin") })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "DELETE", url: `/api/account/pairings/${id}`, headers: t.as("alice") })).statusCode).toBe(200);
  });
});

describe("approving a new device", () => {
  it("lets a pending device do nothing but wait", async () => {
    const t = await setup();
    for (const [method, url] of [
      ["POST", "/api/account/pairings"],
      ["POST", "/api/account/devices/approve"],
      ["GET", "/api/admin/connect"],
    ] as const) {
      const response = await t.app.inject({ method, url, headers: t.as("pending"), payload: { code: "ABC123" } });
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toBe("device_pending");
    }
    const status = await t.app.inject({ method: "GET", url: "/api/auth/approval-status", headers: { cookie: "ucch_session=pending-token" } });
    expect(status.json().state).toBe("pending");
    expect(status.json().code).toBe("ABC123");
  });

  it("approves by code from another device of the same account only", async () => {
    const t = await setup();
    const approve = (who: string, code: string) =>
      t.app.inject({ method: "POST", url: "/api/account/devices/approve", headers: t.as(who), payload: { code } });
    expect((await approve("admin", "ABC123")).statusCode).toBe(404);
    expect((await approve("alice", "ABC123")).statusCode).toBe(200);
    expect(t.approvals).toEqual(["ABC123"]);
    expect(t.notified).toContain("u-alice:devices");
  });

  it("limits guessing codes", async () => {
    const t = await setup();
    const tries = [];
    for (let i = 0; i < 6; i++) {
      tries.push((await t.app.inject({ method: "POST", url: "/api/account/devices/approve", headers: t.as("alice"), payload: { code: `ZZZZ${i}0` } })).statusCode);
    }
    expect(tries).toEqual([404, 404, 404, 404, 404, 429]);
  });
});

describe("needsApproval", () => {
  it("holds back only what the gate covers", () => {
    expect(needsApproval({ requireDeviceApproval: false, approvalScope: "all" }, true)).toBe(false);
    expect(needsApproval({ requireDeviceApproval: true, approvalScope: "remote" }, false)).toBe(false);
    expect(needsApproval({ requireDeviceApproval: true, approvalScope: "remote" }, true)).toBe(true);
    expect(needsApproval({ requireDeviceApproval: true, approvalScope: "all" }, false)).toBe(true);
  });
});
