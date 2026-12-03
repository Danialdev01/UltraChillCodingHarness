import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ConnectSettingsPatch, PairingCreate, type LiveResource, type Scope, type SessionVia } from "@ucch/protocol";
import type { ApprovalStatus, Principal } from "../auth.js";
import { STEP_UP_TTL_MS, SlidingWindow, type StepUpStore } from "../step-up.js";
import { ConnectRefusedError, type ConnectService } from "./connect-service.js";
import type { PairingService } from "./pairing.js";

/**
 * UCCH Connect's HTTP surface (plan9 §C, §D, §E):
 *
 *   Settings → Admin → Remote access    /api/admin/connect[...]
 *   pairing a device                    /api/account/pairings[...], /api/pair/redeem
 *   approving a new device              /api/account/devices/approve, /api/account/devices/:id/approve
 *   a pending device waiting            /api/auth/approval-status
 */

export interface ConnectAuditEntry {
  userId: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  summary: string;
  details?: Record<string, unknown>;
}

export interface ConnectRouteDeps {
  connect: ConnectService;
  pairings: PairingService;
  principal(request: FastifyRequest): Promise<Principal | null>;
  isAdmin(userId: string): Promise<boolean>;
  auth: {
    createSession(
      userId: string,
      scopes: Scope[],
      device: { userAgent?: string | null; ip?: string | null },
      options: { via?: SessionVia; pending?: boolean },
    ): Promise<string>;
    sessionIdOf(token: string): string;
    approveDevice(userId: string, match: { code: string } | { device: string }): Promise<boolean>;
    approvalStatus(token: string | undefined): Promise<ApprovalStatus>;
    revokeRemoteSessions(): Promise<number>;
    isSuspended(userId: string): Promise<boolean>;
    hasPassword(userId: string): Promise<boolean>;
  };
  stepUp: StepUpStore;
  /** The session cookie as this request's browser needs it: `Secure` over https, the tunnel's included. */
  setSessionCookie(request: FastifyRequest, reply: FastifyReply, token: string): void;
  sessionToken(request: FastifyRequest): string | undefined;
  /** The visitor's address (`clientIp`), the tunnel's visitors included. */
  clientIp(request: FastifyRequest): string;
  /** Whether the tunnel carried this request. */
  viaTunnel(request: FastifyRequest): boolean;
  /** Where a pairing link points: the tunnel while it is up, else the server's public origin. */
  pairingOrigin(): { origin: string; reachableRemotely: boolean };
  audit(entry: ConnectAuditEntry): Promise<void>;
  notify(userId: string, resource: LiveResource): void;
  now?: () => number;
}

const ApproveBody = z.object({ code: z.string().trim().min(4).max(16) }).strict();
const RedeemBody = z.object({ token: z.string().min(1).max(256) }).strict();

export function registerConnectRoutes(app: FastifyInstance, deps: ConnectRouteDeps): void {
  const now = deps.now ?? Date.now;
  const approveLimit = new SlidingWindow(5, 60_000, now);

  /** A signed-in, approved device, or an answer has been sent. */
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

  const admin = async (request: FastifyRequest, reply: FastifyReply): Promise<Principal | null> => {
    const principal = await signedIn(request, reply);
    if (!principal) return null;
    if (!(await deps.isAdmin(principal.userId))) {
      void reply.code(403).send({ error: "only a server admin can change remote access" });
      return null;
    }
    return principal;
  };

  /**
   * Proof this session still knows the account's password, within the last
   * five minutes (`POST /api/account/reauth`). An account with no password
   * -- GitHub only -- has nothing to prove it with, and is let through.
   */
  const steppedUp = async (principal: Principal): Promise<boolean> => {
    if (!(await deps.auth.hasPassword(principal.userId))) return true;
    const at = await deps.stepUp.get(principal.sessionId);
    return Boolean(at && now() - at.getTime() <= STEP_UP_TTL_MS);
  };
  const REAUTH = { code: "REAUTH_REQUIRED", error: "Confirm your password to continue." };

  // -- Settings → Admin → Remote access --------------------------------------

  app.get("/api/admin/connect", async (request, reply) => {
    if (!(await admin(request, reply))) return;
    return deps.connect.view();
  });

  app.put("/api/admin/connect", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    const parsed = ConnectSettingsPatch.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid settings" });
    const patch = parsed.data;
    // A token puts the server on someone's domain: the same proof as revealing a key.
    if (patch.tunnelToken && !(await steppedUp(principal))) return reply.code(403).send(REAUTH);
    try {
      await deps.connect.update(patch);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
    const changed = Object.keys(patch).map((key) => (key === "tunnelToken" ? "tunnel token" : key));
    await deps.audit({
      userId: principal.userId,
      action: "connect.settings",
      targetType: "server",
      summary: `Changed remote access settings (${changed.join(", ") || "nothing"})`,
      // Never the token itself.
      details: { ...patch, ...(patch.tunnelToken !== undefined ? { tunnelToken: patch.tunnelToken ? "set" : "removed" } : {}) },
    });
    return deps.connect.view();
  });

  app.post("/api/admin/connect/start", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    try {
      await deps.connect.start();
    } catch (error) {
      if (error instanceof ConnectRefusedError) {
        return reply.code(409).send({ error: error.message, reason: error.reason });
      }
      throw error;
    }
    await deps.audit({
      userId: principal.userId,
      action: "connect.start",
      targetType: "server",
      summary: `Turned on remote access (${deps.connect.settings.mode} tunnel)`,
    });
    deps.notify(principal.userId, "connect");
    return deps.connect.view();
  });

  app.post("/api/admin/connect/stop", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    await deps.connect.stop();
    await deps.audit({ userId: principal.userId, action: "connect.stop", targetType: "server", summary: "Turned off remote access" });
    deps.notify(principal.userId, "connect");
    return deps.connect.view();
  });

  /** Every session that came through the tunnel or a pairing link, on every account. */
  app.post("/api/admin/connect/sign-out-remote", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    const signedOut = await deps.auth.revokeRemoteSessions();
    await deps.audit({
      userId: principal.userId,
      action: "connect.sign_out_remote",
      targetType: "server",
      summary: `Signed out ${signedOut} remote ${signedOut === 1 ? "device" : "devices"}`,
    });
    return { signedOut };
  });

  // -- Pairing ----------------------------------------------------------------

  app.post("/api/account/pairings", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const parsed = PairingCreate.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid pairing" });
    // A read-only session can hand out read-only links, and nothing more.
    const access = principal.scopes.includes("write") ? parsed.data.access : "read";
    if (access === "full" && !(await steppedUp(principal))) return reply.code(403).send(REAUTH);
    const made = await deps.pairings.create({
      userId: principal.userId,
      sessionId: principal.sessionId,
      access,
      label: parsed.data.label ?? null,
    });
    if (!made) return reply.code(429).send({ error: "Too many open pairing links. Cancel one or wait a few minutes." });
    const { origin, reachableRemotely } = deps.pairingOrigin();
    await deps.audit({
      userId: principal.userId,
      action: "device.pairing_created",
      targetType: "device_pairing",
      targetId: made.id,
      summary: `Made a ${access === "full" ? "full access" : "read-only"} pairing link`,
    });
    return {
      id: made.id,
      // The token in the fragment: browsers never send it to a server.
      url: `${origin}/pair#${made.token}`,
      access,
      expiresAt: made.expiresAt.toISOString(),
      reachableRemotely,
    };
  });

  app.get<{ Params: { id: string } }>("/api/account/pairings/:id", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const pairing = await deps.pairings.get(principal.userId, request.params.id);
    if (!pairing) return reply.code(404).send({ error: "no such pairing link" });
    return pairing;
  });

  app.delete<{ Params: { id: string } }>("/api/account/pairings/:id", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    if (!(await deps.pairings.cancel(principal.userId, request.params.id))) {
      return reply.code(404).send({ error: "that link was already used or cancelled" });
    }
    return { ok: true };
  });

  app.post(
    "/api/pair/redeem",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const parsed = RedeemBody.safeParse(request.body);
      const invalid = { error: "This pairing link is not valid any more. Make a new one on your other device.", code: "pairing_invalid" };
      if (!parsed.success) return reply.code(400).send(invalid);
      const pairing = await deps.pairings.redeem(parsed.data.token);
      if (!pairing) return reply.code(400).send(invalid);
      if (await deps.auth.isSuspended(pairing.userId)) {
        return reply.code(403).send({ error: "this account is suspended; ask the server's admin to restore it" });
      }
      const agent = request.headers["user-agent"];
      // Approved from the start: the link itself came from an approved device.
      const token = await deps.auth.createSession(
        pairing.userId,
        pairing.scopes,
        { userAgent: typeof agent === "string" ? agent : null, ip: deps.clientIp(request) },
        { via: "pairing" },
      );
      await deps.pairings.markUsedBy(pairing.id, deps.auth.sessionIdOf(token));
      deps.setSessionCookie(request, reply, token);
      await deps.audit({
        userId: pairing.userId,
        action: "device.paired",
        targetType: "device_pairing",
        targetId: pairing.id,
        summary: `Signed in a device with a pairing link${pairing.label ? ` (${pairing.label})` : ""}`,
        details: { viaTunnel: deps.viaTunnel(request) },
      });
      deps.notify(pairing.userId, "devices");
      return { ok: true };
    },
  );

  // -- Approving new devices --------------------------------------------------

  app.get("/api/auth/approval-status", async (request) => {
    return deps.auth.approvalStatus(deps.sessionToken(request));
  });

  const approved = async (principal: Principal, how: string): Promise<{ ok: true }> => {
    await deps.audit({ userId: principal.userId, action: "device.approved", targetType: "session", summary: `Approved a new device ${how}` });
    deps.notify(principal.userId, "devices");
    return { ok: true };
  };

  app.post("/api/account/devices/approve", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    const parsed = ApproveBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter the code the new device shows." });
    const wait = approveLimit.retryAfter(principal.userId);
    if (wait > 0) return reply.code(429).header("retry-after", String(wait)).send({ error: "Too many tries. Wait a minute." });
    if (!(await deps.auth.approveDevice(principal.userId, { code: parsed.data.code }))) {
      approveLimit.hit(principal.userId);
      return reply.code(404).send({ error: "No device is waiting with that code. It may have expired." });
    }
    return approved(principal, "by its code");
  });

  app.post<{ Params: { id: string } }>("/api/account/devices/:id/approve", async (request, reply) => {
    const principal = await signedIn(request, reply);
    if (!principal) return;
    if (!(await deps.auth.approveDevice(principal.userId, { device: request.params.id }))) {
      return reply.code(404).send({ error: "That device is not waiting any more." });
    }
    return approved(principal, "from the Devices list");
  });
}

/**
 * Whether a sign-in has to wait for approval: the gate is on, and it covers
 * this request -- every sign-in, or only those the tunnel carried.
 */
export function needsApproval(
  settings: { requireDeviceApproval: boolean; approvalScope: "remote" | "all" },
  viaTunnel: boolean,
): boolean {
  if (!settings.requireDeviceApproval) return false;
  return settings.approvalScope === "all" || viaTunnel;
}
