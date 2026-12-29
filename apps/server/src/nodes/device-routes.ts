import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  DeviceSignInRequest,
  NODE_PROTOCOL,
  UpdatePersonalDevice,
  type DeviceSignInPoll,
  type DeviceSignInStarted,
  type PendingDeviceSignIn,
  type PersonalDevice,
} from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { DEVICE_SIGN_IN_INTERVAL_S, DEVICE_SIGN_IN_TTL_MS, isEd25519PublicKey, normalizeUserCode } from "../connect/pairing.js";
import type { NodeRegistry } from "./registry.js";
import { REAUTH, type NodeAuditEntry } from "./routes.js";
import type { NodeRow, NodeStore } from "./store.js";
import type { NativeStore } from "./native-store.js";

/**
 * UCCH Native sign-in and Account → Devices (plan14 §1, D12).
 *
 * - `POST /api/nodes/device/start`: the desktop, not signed in, sends the
 *   Ed25519 key it made and gets a secret device code plus a short user code.
 * - The person opens `/pair?device=<userCode>` in a browser that is already
 *   signed in, sees what is asking (`GET /api/nodes/device/pending`), and
 *   approves or denies it. Approving registers a personal node they own;
 *   no admin and no join token are involved.
 * - `POST /api/nodes/device/poll`: the desktop's answer, handed out once.
 * A headless server signs in the same way with `kind: "server"` (plan17 D9,
 * `ucch-node up`), except that only a server admin may see, approve or deny
 * it, and the node belongs to nobody.
 * - `/api/account/device-nodes`: the person's own desktops: list, rename,
 *   remote-control default, and sign out (revoke the key and drop the link).
 */

export interface DeviceRouteDeps {
  store: NodeStore;
  registry: NodeRegistry;
  principal: (request: FastifyRequest) => Promise<Principal | null>;
  mainUrl: () => string;
  audit: (entry: NodeAuditEntry) => Promise<void>;
  changed?: () => void;
  now?: () => number;
  /** Who may let a server into the fleet, and whether they just proved it is them (plan17 D9). Absent: nobody may. */
  servers?: { isAdmin(userId: string): Promise<boolean>; steppedUp(principal: Principal): Promise<boolean> };
  /** Native usage and project stubs (plan14 §4); absent in tests that do not need them. */
  native?: NativeStore;
}

const PollBody = z.object({ deviceCode: z.string().min(1).max(128) }).strict();
const CodeBody = z.object({ code: z.string().min(1).max(32) }).strict();

/** `https://main` → `wss://main/api/nodes/ws`. */
export function nodeWsUrl(mainUrl: string): string {
  const url = new URL("/api/nodes/ws", mainUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
}

export function personalDevice(node: NodeRow, online: boolean): PersonalDevice {
  return {
    id: node.id,
    name: node.name,
    label: node.deviceLabel,
    os: node.os,
    arch: node.arch,
    appVersion: node.appVersion,
    shellVersion: node.shellVersion,
    protocol: node.protocol,
    outdated: node.protocol !== null && node.protocol < NODE_PROTOCOL,
    status: node.status,
    online,
    lastSeenAt: node.lastSeenAt?.toISOString() ?? null,
    remoteControlDefault: node.remoteControlDefault,
    createdAt: node.createdAt.toISOString(),
  };
}

export function registerDeviceRoutes(app: FastifyInstance, deps: DeviceRouteDeps): void {
  const signedIn = async (request: FastifyRequest, reply: FastifyReply): Promise<Principal | null> => {
    const principal = await deps.principal(request);
    if (!principal) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (principal.pending) {
      void reply.code(403).send({ error: "device_pending" });
      return null;
    }
    return principal;
  };

  /**
   * The waiting sign-in under this code, if the caller may decide it;
   * otherwise the refusal is sent. A server's reads as an admin's business to
   * everyone else, without saying which server it is.
   */
  const decidable = async (principal: Principal, code: string, reply: FastifyReply) => {
    const row = await deps.store.findDeviceSignIn(code);
    if (!row) {
      void reply.code(404).send({ error: "That code is unknown, already used or expired. Start again on the machine that showed it." });
      return null;
    }
    const kind = row.device.kind ?? "personal";
    if (kind === "server" && !(await deps.servers?.isAdmin(principal.userId))) {
      void reply.code(403).send({ error: "This code adds a server. Only a server admin can approve it." });
      return null;
    }
    return { row, kind };
  };

  /** One of the caller's own personal nodes, or the refusal is sent. Someone else's reads as missing. */
  const ownNode = async (principal: Principal, id: string, reply: FastifyReply): Promise<NodeRow | null> => {
    const node = await deps.store.getNode(id);
    if (!node || node.kind !== "personal" || node.ownerUserId !== principal.userId) {
      void reply.code(404).send({ error: "no such device" });
      return null;
    }
    return node;
  };

  // -- The desktop's side (not signed in) ----------------------------------------

  app.post("/api/nodes/device/start", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = DeviceSignInRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid sign-in" });
    const body = parsed.data;
    const kind = body.kind ?? "personal";
    if (kind === "server" && !deps.servers) return reply.code(404).send({ error: "this UCCH does not take servers" });
    if (!isEd25519PublicKey(body.publicKey)) return reply.code(400).send({ error: "publicKey must be a raw Ed25519 key in base64" });
    let started: Awaited<ReturnType<NodeStore["startDeviceSignIn"]>>;
    try {
      started = await deps.store.startDeviceSignIn({
        publicKey: body.publicKey,
        ttlMs: DEVICE_SIGN_IN_TTL_MS,
        device: {
          name: body.name,
          label: body.label ?? null,
          os: body.os,
          arch: body.arch,
          hostname: body.hostname ?? null,
          appVersion: body.appVersion ?? null,
          shellVersion: body.shellVersion ?? null,
          ip: request.ip ?? null,
          kind,
        },
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "this device's key is already signed in; make a new key to sign in again" });
      throw error;
    }
    const url = new URL("/pair", deps.mainUrl());
    url.searchParams.set("device", started.userCode);
    reply.header("cache-control", "no-store");
    const answer: DeviceSignInStarted = {
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      verificationUrl: url.toString(),
      expiresAt: started.expiresAt.toISOString(),
      interval: DEVICE_SIGN_IN_INTERVAL_S,
      kind,
    };
    return answer;
  });

  app.post("/api/nodes/device/poll", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = PollBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "deviceCode is required" });
    const claim = await deps.store.claimDeviceSignIn(parsed.data.deviceCode);
    reply.header("cache-control", "no-store");
    // Unknown, expired and already answered all read the same.
    if (!claim) return reply.code(410).send({ error: "this sign-in expired; start again" });
    if (claim.status !== "approved") return claim satisfies DeviceSignInPoll;
    const mainUrl = deps.mainUrl();
    const answer: DeviceSignInPoll = { status: "approved", nodeId: claim.node.id, name: claim.node.name, mainUrl, wsUrl: nodeWsUrl(mainUrl), protocol: NODE_PROTOCOL };
    return answer;
  });

  // -- The approving browser (signed in) -----------------------------------------

  app.get<{ Querystring: { code?: string } }>("/api/nodes/device/pending", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const found = await decidable(principal, normalizeUserCode(request.query.code ?? "") ?? "", reply);
    if (!found) return;
    const { row, kind } = found;
    const d = row.device;
    const answer: PendingDeviceSignIn = {
      userCode: row.userCode,
      name: d.name,
      label: d.label,
      os: d.os,
      arch: d.arch,
      hostname: d.hostname,
      appVersion: d.appVersion,
      ip: d.ip,
      expiresAt: row.expiresAt.toISOString(),
      kind,
    };
    return answer;
  });

  app.post("/api/nodes/device/approve", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const parsed = CodeBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "code is required" });
    const found = await decidable(principal, parsed.data.code, reply);
    if (!found) return;
    // The same proof as a join token: it lets a machine into the fleet.
    if (found.kind === "server" && !(await deps.servers!.steppedUp(principal))) return reply.code(403).send(REAUTH);
    const node = await deps.store.approveDeviceSignIn(parsed.data.code, principal.userId, found.kind);
    if (!node) return reply.code(404).send({ error: "That code is unknown, already used or expired." });
    if (found.kind === "server") {
      await deps.audit({
        userId: principal.userId,
        action: "node.join",
        targetType: "node",
        targetId: node.id,
        summary: `Approved server “${node.name}”`,
        details: { os: node.os, arch: node.arch, askedFrom: found.row.device.ip, ip: request.ip },
      });
      deps.changed?.();
      return { server: { id: node.id, name: node.name } };
    }
    await deps.audit({
      userId: principal.userId,
      action: "node.device_sign_in",
      targetType: "node",
      targetId: node.id,
      summary: `Signed in UCCH Native on “${node.name}”`,
      details: { os: node.os, arch: node.arch, label: node.deviceLabel, ip: request.ip },
    });
    deps.changed?.();
    return { device: personalDevice(node, false) };
  });

  app.post("/api/nodes/device/deny", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const parsed = CodeBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "code is required" });
    if (!(await decidable(principal, parsed.data.code, reply))) return;
    const ok = await deps.store.denyDeviceSignIn(parsed.data.code, principal.userId);
    if (!ok) return reply.code(404).send({ error: "That code is unknown, already used or expired." });
    return { ok: true };
  });

  // -- Account → Devices -------------------------------------------------------

  app.get("/api/account/device-nodes", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const rows = await deps.store.listOwnedNodes(principal.userId);
    return { devices: rows.filter((n) => n.status !== "revoked").map((n) => personalDevice(n, deps.registry.isOnline(n.id))) };
  });

  app.patch<{ Params: { id: string } }>("/api/account/device-nodes/:id", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const parsed = UpdatePersonalDevice.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid change" });
    const node = await ownNode(principal, request.params.id, reply);
    if (!node) return;
    if (node.status === "revoked") return reply.code(409).send({ error: "this device was signed out" });
    const patch = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
    const updated = (await deps.store.updateNode(node.id, patch)) ?? node;
    deps.changed?.();
    return { device: personalDevice(updated, deps.registry.isOnline(updated.id)) };
  });

  /** Account → Usage's per-device split of Native work (plan14 §4): the last `days` days. */
  app.get<{ Querystring: { days?: string } }>("/api/account/device-usage", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const days = Math.min(366, Math.max(1, Number(request.query.days) || 30));
    const since = new Date((deps.now ?? Date.now)() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const owned = new Map((await deps.store.listOwnedNodes(principal.userId)).map((n) => [n.id, n.name]));
    const totals = deps.native ? await deps.native.usageByDevice(principal.userId, since) : [];
    return { since, devices: totals.map((t) => ({ ...t, name: owned.get(t.nodeId) ?? "a removed device" })) };
  });

  /** The caller's Native projects, from the stubs their devices keep on main. */
  app.get("/api/account/native-projects", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const owned = (await deps.store.listOwnedNodes(principal.userId)).filter((n) => n.status !== "revoked");
    const stubs = deps.native ? await deps.native.stubsOf(owned.map((n) => n.id)) : [];
    const byId = new Map(owned.map((n) => [n.id, n]));
    return {
      projects: stubs.map((s) => ({
        projectId: s.projectId,
        name: s.name,
        remoteControl: s.remoteControl,
        device: { id: s.nodeId, name: byId.get(s.nodeId)?.name ?? "", online: deps.registry.isOnline(s.nodeId) },
        updatedAt: s.updatedAt.toISOString(),
      })),
    };
  });

  /** Sign out device: revoke the key, so its next contact is refused and it wipes its cached logins (plan14 §8). */
  app.delete<{ Params: { id: string } }>("/api/account/device-nodes/:id", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const node = await ownNode(principal, request.params.id, reply);
    if (!node) return;
    if (node.status !== "revoked") {
      await deps.store.updateNode(node.id, { status: "revoked" });
      deps.registry.disconnect(node.id, "signed out by its owner");
      await deps.audit({
        userId: principal.userId,
        action: "node.device_sign_out",
        targetType: "node",
        targetId: node.id,
        summary: `Signed out UCCH Native on “${node.name}”`,
        details: { ip: request.ip },
      });
      deps.changed?.();
    }
    return { ok: true };
  });
}
