import { readFile } from "node:fs/promises";
import { arch as osArch, cpus, platform, release, totalmem, uptime } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CreateJoinToken, LOCAL_NODE_ID, NODE_PROTOCOL, NODE_RELEASE, NodeJoinRequest, UpdateNode, type NodeCapacity, type NodeReleaseInfo, type NodeSummary } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { STEP_UP_TTL_MS, type StepUpStore } from "../step-up.js";
import { nodeCommandPs1, nodeCommandSh } from "./node-command.js";
import { approvalCommand, installPs1, installSh, instructions, nodeCompose, updaterScript, type InstallContext } from "./install.js";
import type { NodeRegistry } from "./registry.js";
import { JOIN_TOKEN_TTL_MS, type NodeRow, type NodeStore } from "./store.js";
import { PROJECT_CAPABILITIES, rank, type PlacementCandidate } from "./placement.js";
import type { NodeConsoles } from "./console.js";

/**
 * Every node as placement sees it: main's own capacity measured here, the
 * others' from their heartbeats. People's personal devices are not among
 * them (plan14 §1): they never hold a workspace or its copy, and the picker
 * must not show one person's desktop to another.
 */
export async function placementCandidates(store: NodeStore, registry: NodeRegistry, localCapacity?: () => Promise<NodeCapacity | null>): Promise<(PlacementCandidate & { version: string | null })[]> {
  const rows = await store.listNodes();
  return Promise.all(
    rows
      .filter((n) => n.status !== "revoked" && n.kind !== "personal")
      .map(async (n) => {
        const live = registry.state(n.id);
        const capacity = n.id === LOCAL_NODE_ID ? ((await localCapacity?.()) ?? null) : live?.metrics ? (({ inflight: _i, journalLag: _j, ...c }) => c)(live.metrics) : n.capacity;
        return { id: n.id, name: n.name, status: n.status, availability: n.availability, labels: n.labels, online: registry.isOnline(n.id), capabilities: n.capabilities, capacity, version: live?.version ?? n.version, kind: n.kind, weight: n.placementWeight, measuredAt: n.id === LOCAL_NODE_ID ? Date.now() : live?.metrics ? live.lastBeat : null };
      }),
  );
}

/**
 * Admin → Servers, and the two doors a node comes in by
 * (plan10 C2):
 *
 *   admin   /api/admin/nodes...           list, mint join tokens, rename, drain, disable, revoke, update
 *   public  /api/nodes/join               spends a join token, once
 *   public  /api/nodes/install.sh|.ps1    the one-line installer, for an open token only
 *   public  /api/nodes/compose.yml, dist  what the installer fetches to build the node
 *
 * The WebSocket itself is the registry's (`/api/nodes/ws`).
 */

export interface NodeAuditEntry {
  userId: string | null;
  action: "node.join" | "node.join_token" | "node.update" | "node.drain" | "node.disable" | "node.enable" | "node.revoke" | "node.self_update" | "node.restart" | "node.console" | "node.device_sign_in" | "node.device_sign_out";
  targetType: "node";
  targetId: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface NodeRouteDeps {
  store: NodeStore;
  registry: NodeRegistry;
  principal(request: FastifyRequest): Promise<(Principal & { pending?: boolean }) | null>;
  isAdmin(userId: string): Promise<boolean>;
  hasPassword(userId: string): Promise<boolean>;
  stepUp: StepUpStore;
  /** Main's origin as nodes dial it. */
  mainUrl(): string;
  /** A registry image for nodes to pull; null: the installer builds one from `distDir`. */
  image: string | null;
  /** Where the image keeps `headless.mjs`, `Dockerfile.node` and the runtime package.json. */
  distDir: string | null;
  audit(entry: NodeAuditEntry): Promise<void>;
  /** Main's own disk, memory and load, for the `local` node in the picker. */
  localCapacity?: () => Promise<NodeCapacity | null>;
  /** Whether this account may make workspaces: who sees the server picker. */
  canCreateWorkspaces?: (userId: string) => Promise<boolean>;
  /**
   * For the picker of a new project (by workspace) or session (by project):
   * the server it goes on with none chosen, or null when this account may
   * not create one there.
   */
  placeFor?: (kind: "project" | "session", id: string, userId: string) => Promise<{ nodeId: string } | null>;
  diskReserveBytes?: number;
  /** Main's release: a node on another one is offered an update (plan10 B8). */
  mainVersion?: string;
  /** Server consoles (plan10 C8). */
  consoles?: NodeConsoles;
  /** The Servers page changed: tell the admins' tabs. */
  changed?(): void;
  now?: () => number;
}

const DIST_FILES: Record<string, { file: string; type: string }> = {
  Dockerfile: { file: "Dockerfile.node", type: "text/plain; charset=utf-8" },
  "package.json": { file: "package.json", type: "application/json" },
  "headless.mjs": { file: "headless.mjs", type: "text/javascript; charset=utf-8" },
};

function thin<T>(points: T[], max: number): T[] {
  if (points.length <= max) return points;
  const step = points.length / max;
  return Array.from({ length: max }, (_, i) => points[Math.min(points.length - 1, Math.floor((i + 1) * step) - 1)]!);
}

export const REAUTH = { code: "REAUTH_REQUIRED", error: "Confirm your password to continue." };

export function summarize(node: NodeRow, registry: NodeRegistry, workspaces: number): NodeSummary {
  const live = registry.state(node.id);
  const { inflight: _i, journalLag: _j, ...liveCapacity } = live?.metrics ?? ({} as Record<string, never>);
  return {
    id: node.id,
    name: node.name,
    hostname: node.hostname,
    os: node.os,
    arch: node.arch,
    status: node.status,
    availability: node.availability,
    labels: node.labels,
    version: live?.version ?? node.version,
    capacity: live?.metrics ? (liveCapacity as NodeSummary["capacity"]) : node.capacity,
    online: registry.isOnline(node.id),
    lastSeenAt: (live ? new Date(live.lastBeat) : node.lastSeenAt)?.toISOString() ?? null,
    workspaces,
    local: node.id === LOCAL_NODE_ID,
    kind: node.kind,
    ownerUserId: node.ownerUserId,
    placementWeight: node.placementWeight,
  };
}

/** Within five minutes of `POST /api/account/reauth`; an account with no password has nothing to prove. */
export function stepUpCheck(deps: Pick<NodeRouteDeps, "hasPassword" | "stepUp" | "now">): (principal: Principal) => Promise<boolean> {
  return async (principal) => {
    if (!(await deps.hasPassword(principal.userId))) return true;
    const at = await deps.stepUp.get(principal.sessionId);
    return Boolean(at && (deps.now ?? Date.now)() - at.getTime() <= STEP_UP_TTL_MS);
  };
}

export function registerNodeRoutes(app: FastifyInstance, deps: NodeRouteDeps): void {
  const now = deps.now ?? Date.now;
  const insecure = () => deps.mainUrl().startsWith("http://");

  const admin = async (request: FastifyRequest, reply: FastifyReply): Promise<Principal | null> => {
    const principal = await deps.principal(request);
    if (!principal) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (principal.pending) {
      void reply.code(403).send({ error: "device_pending" });
      return null;
    }
    if (!(await deps.isAdmin(principal.userId))) {
      void reply.code(403).send({ error: "only a server admin can manage servers" });
      return null;
    }
    return principal;
  };

  const steppedUp = stepUpCheck(deps);

  const context = (token: string, name: string): InstallContext => ({ mainUrl: deps.mainUrl(), token, name, image: deps.image, insecure: insecure() });

  /**
   * The node named in the URL, a remote one unless `local` is allowed;
   * otherwise the refusal is sent. `serverOnly` refuses a personal device:
   * an admin may disable or revoke someone's desktop, but not open a shell
   * on it, update, restart or reconfigure it.
   */
  const nodeOf = async (id: string, reply: FastifyReply, allowLocal = false, serverOnly = false): Promise<NodeRow | null> => {
    const node = await deps.store.getNode(id);
    if (!node) {
      void reply.code(404).send({ error: "no such server" });
      return null;
    }
    if (node.id === LOCAL_NODE_ID && !allowLocal) {
      void reply.code(409).send({ error: "this is the main server itself" });
      return null;
    }
    if (node.status === "revoked") {
      void reply.code(409).send({ error: "this server was revoked; add it again with a new join token" });
      return null;
    }
    if (serverOnly && node.kind === "personal") {
      void reply.code(409).send({ error: "this is a person's own device; only its owner manages it, under Settings → Account → Devices" });
      return null;
    }
    return node;
  };

  // -- Admin → Servers --------------------------------------------

  app.get("/api/admin/nodes", async (request, reply) => {
    if (!(await admin(request, reply))) return;
    const rows = await deps.store.listNodes();
    const counts = await Promise.all(rows.map((n) => deps.store.workspaceCountOn(n.id)));
    return {
      nodes: rows.map((n, i) => ({
        ...summarize(n, deps.registry, counts[i]!),
        // The last hour, thinned to 60 points: enough for a sparkline (plan10 B7).
        history: thin(deps.registry.state(n.id)?.history ?? [], 60),
      })),
      mainUrl: deps.mainUrl(),
      mainVersion: deps.mainVersion ?? null,
      insecure: insecure(),
      approvalCommand: approvalCommand(deps.mainUrl()),
    };
  });

  app.post("/api/admin/nodes/join-tokens", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    const parsed = CreateJoinToken.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid server" });
    // A join token lets a machine into the fleet: the same proof as revealing a key.
    if (!(await steppedUp(principal))) return reply.code(403).send(REAUTH);
    const minted = await deps.store.createJoinToken({ ...parsed.data, createdBy: principal.userId, ttlMs: JOIN_TOKEN_TTL_MS });
    if (!minted) return reply.code(429).send({ error: "Five join tokens are already open. Use one, or wait for them to expire." });
    await deps.audit({
      userId: principal.userId,
      action: "node.join_token",
      targetType: "node",
      targetId: minted.id,
      summary: `Created a join token for server “${parsed.data.name}”`,
      details: { name: parsed.data.name, availability: parsed.data.availability, labels: parsed.data.labels, expiresAt: minted.expiresAt.toISOString() },
    });
    reply.header("cache-control", "no-store");
    return instructions(context(minted.token, parsed.data.name), minted.expiresAt);
  });

  app.patch<{ Params: { id: string } }>("/api/admin/nodes/:id", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    const parsed = UpdateNode.strict().safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid change" });
    const node = await nodeOf(request.params.id, reply, true, true);
    if (!node) return;
    const patch = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
    if (node.id === LOCAL_NODE_ID && Object.keys(patch).some((k) => k !== "name" && k !== "labels" && k !== "placementWeight")) {
      return reply.code(409).send({ error: "the main server's availability and address are fixed" });
    }
    const updated = await deps.store.updateNode(node.id, patch);
    await deps.audit({
      userId: principal.userId,
      action: "node.update",
      targetType: "node",
      targetId: node.id,
      summary: `Changed server “${node.name}” (${Object.keys(patch).join(", ") || "nothing"})`,
      details: patch,
    });
    deps.changed?.();
    return summarize(updated!, deps.registry, await deps.store.workspaceCountOn(node.id));
  });

  /** drain, disable and enable: a status change, and for disable a disconnect. */
  const statusAction = (action: "drain" | "disable" | "enable") =>
    app.post<{ Params: { id: string } }>(`/api/admin/nodes/:id/${action}`, async (request, reply) => {
      const principal = await admin(request, reply);
      if (!principal) return;
      const node = await nodeOf(request.params.id, reply);
      if (!node) return;
      if (node.kind === "personal" && action === "drain") return reply.code(409).send({ error: "a personal device holds no workspaces to drain" });
      const status = action === "drain" ? "draining" : action === "disable" ? "disabled" : "active";
      const updated = await deps.store.updateNode(node.id, { status });
      if (action === "disable") deps.registry.disconnect(node.id, "disabled by an admin");
      const verb = { drain: "Drained", disable: "Disabled", enable: "Enabled" }[action];
      await deps.audit({ userId: principal.userId, action: `node.${action}`, targetType: "node", targetId: node.id, summary: `${verb} server “${node.name}”` });
      deps.changed?.();
      return summarize(updated!, deps.registry, await deps.store.workspaceCountOn(node.id));
    });
  statusAction("drain");
  statusAction("disable");
  statusAction("enable");

  app.post<{ Params: { id: string } }>("/api/admin/nodes/:id/revoke", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    const node = await nodeOf(request.params.id, reply);
    if (!node) return;
    if (!(await steppedUp(principal))) return reply.code(403).send(REAUTH);
    // Revoking is final and nothing is copied off first: work that is only there is named, and confirmed.
    const hosted = await deps.store.hostedOn(node.id);
    const count = hosted.projects.length + hosted.sessions.length;
    if (count && !(request.body as { confirmHosted?: unknown } | null)?.confirmHosted) {
      return reply.code(409).send({
        code: "hosts_work",
        error: `“${node.name}” still holds ${hosted.projects.length} project${hosted.projects.length === 1 ? "" : "s"} and ${hosted.sessions.length} session${hosted.sessions.length === 1 ? "" : "s"}. Move or settle them first: they cannot be reached once it is revoked.`,
      });
    }
    await deps.registry.revoke(node.id);
    await deps.audit({ userId: principal.userId, action: "node.revoke", targetType: "node", targetId: node.id, summary: `Revoked server “${node.name}”` });
    deps.changed?.();
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/admin/nodes/:id/update", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    const node = await nodeOf(request.params.id, reply, false, true);
    if (!node) return;
    const channel = deps.registry.channel(node.id);
    if (!channel) return reply.code(409).send({ error: `Server “${node.name}” is offline.` });
    const result = await channel.call("node.update", {}, { deadlineMs: 30_000 }).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
    if ("error" in result) return reply.code(502).send({ error: result.error });
    await deps.audit({
      userId: principal.userId,
      action: "node.self_update",
      targetType: "node",
      targetId: node.id,
      summary: result.started ? `Started an update of server “${node.name}”` : `Asked server “${node.name}” to update; it needs the command run by hand`,
      details: result,
    });
    return result;
  });


  /** One server's page: its summary, the last hour of capacity, system details and the workspaces on it (plan10 I6, B7, C8). */
  app.get<{ Params: { id: string } }>("/api/admin/nodes/:id", async (request, reply) => {
    if (!(await admin(request, reply))) return;
    const node = await nodeOf(request.params.id, reply, true);
    if (!node) return;
    const live = deps.registry.state(node.id);
    let info: Record<string, unknown> | null = null;
    let infoError: string | null = null;
    if (node.id === LOCAL_NODE_ID) {
      info = { os: platform(), release: release(), arch: osArch(), cpus: cpus().length, memTotal: totalmem(), uptime: uptime(), version: deps.mainVersion ?? null, docker: null };
    } else {
      const channel = deps.registry.channel(node.id);
      if (channel) {
        info = await channel.call("node.info", {}, { deadlineMs: 8_000 }).catch((error: unknown) => {
          infoError = error instanceof Error ? error.message : String(error);
          return null;
        });
      } else infoError = "offline";
    }
    const workspaces = await deps.store.workspacesOn(node.id);
    const drop = deps.registry.lastDrop(node.id);
    return {
      node: summarize(node, deps.registry, workspaces.length),
      mainVersion: deps.mainVersion ?? null,
      history: live?.history ?? [],
      info,
      infoError,
      workspaces,
      hosted: await deps.store.hostedOn(node.id),
      directUrl: node.directUrl,
      capabilities: node.capabilities,
      since: live ? new Date(live.since).toISOString() : null,
      rttMs: live?.rttMs ?? null,
      lastDrop: drop ? { at: new Date(drop.at).toISOString(), reason: drop.reason, detail: drop.detail } : null,
    };
  });

  app.post<{ Params: { id: string } }>("/api/admin/nodes/:id/restart", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    const node = await nodeOf(request.params.id, reply, false, true);
    if (!node) return;
    const channel = deps.registry.channel(node.id);
    if (!channel) return reply.code(409).send({ error: `Server “${node.name}” is offline.` });
    const result = await channel.call("node.restart", {}, { deadlineMs: 10_000 }).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
    if ("error" in result) return reply.code(502).send({ error: result.error });
    await deps.audit({ userId: principal.userId, action: "node.restart", targetType: "node", targetId: node.id, summary: `Restarted server “${node.name}”` });
    return { ok: true };
  });

  /**
   * A ticket for the server console (plan10 C8): admin, the `exec` scope and a
   * fresh step-up. The socket itself is `/api/admin/nodes/console?ticket=`.
   */
  app.post<{ Params: { id: string } }>("/api/admin/nodes/:id/console", async (request, reply) => {
    const principal = await admin(request, reply);
    if (!principal) return;
    if (!principal.scopes.includes("exec")) return reply.code(403).send({ error: "this sign-in cannot open shells (no exec scope)" });
    const node = await nodeOf(request.params.id, reply, false, true);
    if (!node) return;
    if (!deps.consoles) return reply.code(404).send({ error: "server consoles are not available" });
    if (!(await steppedUp(principal))) return reply.code(403).send(REAUTH);
    if (!deps.registry.channel(node.id)) return reply.code(409).send({ error: `Server “${node.name}” is offline.` });
    reply.header("cache-control", "no-store");
    return deps.consoles.mint(node.id, principal.userId);
  });

  // -- The server picker (plan10 D2) --------------------------------------------

  /**
   * The servers a new workspace (or its backup copy) can go on, best first:
   * name, status, availability, disk and memory -- nothing an admin keeps to
   * themselves (no hostnames, keys or versions).
   */
  app.get<{ Querystring: { role?: string; primary?: string; labels?: string; for?: string; workspaceId?: string; projectId?: string } }>("/api/nodes/choices", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    // For a project or a session: whoever may create one there may see where it could go.
    const work = request.query.for === "project" || request.query.for === "session" ? request.query.for : null;
    let current: string | null = null;
    if (work) {
      const of = work === "project" ? request.query.workspaceId : request.query.projectId;
      const place = of ? await deps.placeFor?.(work, of, principal.userId) : null;
      if (!place) return reply.code(404).send({ error: `${work === "project" ? "workspace" : "project"} not found` });
      current = place.nodeId;
    } else if (deps.canCreateWorkspaces && !(await deps.canCreateWorkspaces(principal.userId))) return reply.code(403).send({ error: "your account cannot create workspaces" });
    const role = request.query.role === "secondary" ? "secondary" : "primary";
    const candidates = await placementCandidates(deps.store, deps.registry, deps.localCapacity);
    const ranked = rank(candidates, {
      role,
      exclude: role === "secondary" ? (request.query.primary ?? null) : null,
      ...(work ? { weigh: "work" as const, capabilities: PROJECT_CAPABILITIES } : {}),
      labels: request.query.labels ? request.query.labels.split(",").filter(Boolean) : [],
      ...(deps.diskReserveBytes !== undefined ? { diskReserveBytes: deps.diskReserveBytes } : {}),
    });
    const byId = new Map(candidates.map((c) => [c.id, c]));
    return {
      role,
      /** Where it goes with none chosen: the workspace's server, or for a session the project's. */
      current,
      choices: ranked.map((r) => {
        const c = byId.get(r.nodeId)!;
        return {
          id: c.id,
          name: c.name,
          local: c.id === LOCAL_NODE_ID,
          online: c.online,
          status: c.status,
          availability: c.availability,
          labels: c.labels,
          capacity: c.capacity ? { diskTotal: c.capacity.diskTotal, diskFree: c.capacity.diskFree, memTotal: c.capacity.memTotal, memFree: c.capacity.memFree, cpus: c.capacity.cpus, load1: c.capacity.load1 } : null,
          score: r.score,
          reasons: r.reasons,
          blocked: r.blocked ?? null,
        };
      }),
    };
  });

  // -- What a node calls --------------------------------------------------------

  app.post("/api/nodes/join", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = NodeJoinRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid join" });
    const { token, ...node } = parsed.data;
    let row: NodeRow | null;
    try {
      row = await deps.store.joinWithToken(token, node);
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "this node's key has already joined" });
      throw error;
    }
    // One answer for unknown, used and expired: a guesser learns nothing.
    if (!row) return reply.code(401).send({ error: "that join token is unknown, already used or expired" });
    await deps.audit({
      userId: null,
      action: "node.join",
      targetType: "node",
      targetId: row.id,
      summary: `Server “${row.name}” joined (${node.hostname}, ${node.os}/${node.arch})`,
      details: { hostname: node.hostname, os: node.os, arch: node.arch, version: node.version, ip: request.ip },
    });
    deps.changed?.();
    return { nodeId: row.id, status: row.status };
  });

  const script = (kind: "sh" | "ps1") =>
    app.get<{ Querystring: { token?: string } }>(`/api/nodes/install.${kind}`, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
      const token = request.query.token ?? "";
      const open = token ? await deps.store.findOpenToken(token) : null;
      reply.header("cache-control", "no-store");
      // No token at all (`ucch-node up`): the server asks, and an admin approves it in the browser.
      if (!token) return reply.type("text/plain; charset=utf-8").send(kind === "sh" ? installSh(context("", "")) : installPs1(context("", "")));
      if (!open) {
        // Still a script, so `curl … | sh` says why instead of running an HTML page.
        const message = "This install link's join token is unknown, already used or expired. Create a new one in Admin → Servers.";
        return reply
          .code(410)
          .type("text/plain; charset=utf-8")
          .send(kind === "sh" ? `#!/bin/sh\necho ${JSON.stringify(message)} >&2\nexit 1\n` : `throw ${JSON.stringify(message)}\n`);
      }
      const ctx = context(token, open.name);
      return reply.type("text/plain; charset=utf-8").send(kind === "sh" ? installSh(ctx) : installPs1(ctx));
    });
  script("sh");
  script("ps1");

  app.get<{ Querystring: { image?: string } }>("/api/nodes/compose.yml", async (request, reply) => {
    const image = request.query.image === "1" ? (deps.image ?? "ucch-headless:local") : null;
    return reply.type("text/yaml; charset=utf-8").send(nodeCompose({ image }));
  });

  app.get("/api/nodes/release", async (): Promise<NodeReleaseInfo> => ({ release: NODE_RELEASE, protocol: NODE_PROTOCOL }));

  app.get<{ Params: { file: string } }>("/api/nodes/dist/:file", async (request, reply) => {
    if (request.params.file === "update.sh") return reply.type("text/plain; charset=utf-8").send(updaterScript());
    if (request.params.file === "ucch-node") return reply.type("text/plain; charset=utf-8").send(nodeCommandSh(deps.mainUrl()));
    if (request.params.file === "ucch-node.ps1") return reply.type("text/plain; charset=utf-8").send(nodeCommandPs1(deps.mainUrl()));
    const entry = DIST_FILES[request.params.file];
    if (!entry) return reply.code(404).send({ error: "not found" });
    if (!deps.distDir) return reply.code(404).send({ error: "this server has no node build to hand out; set UCCH_HEADLESS_IMAGE or run the image" });
    const body = await readFile(join(deps.distDir, entry.file)).catch(() => null);
    if (!body) return reply.code(404).send({ error: `${entry.file} is missing from ${deps.distDir}` });
    return reply.type(entry.type).send(body);
  });
}
