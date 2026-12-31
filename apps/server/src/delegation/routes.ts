import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { projects, users, type Database } from "@ucch/db";
import { AgentPermissionMode, DelegationAccess, isFinalDelegation, type SessionDelegation } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { hasLocalSecret, LOCAL_SECRET_HEADER } from "../native-shell.js";
import type { ProjectGit } from "../project-git.js";
import type { DelegationService } from "./service.js";
import type { HostRow, OriginRow } from "./store.js";

/**
 * The screens of delegated work (plan17 D5 and Phase 6).
 *
 * - `/api/native/delegation...`: a computer's own settings and requests. Only
 *   the desktop app's window reaches them: they need the secret of this
 *   launch, so nothing on the web can allow work on a computer.
 * - `/api/account/device-nodes/:id/grants`: the web reads what a computer
 *   allows, and can take it away. It cannot add.
 * - `/api/projects/:hash/computer-sessions`: a new session on the caller's
 *   own computer. `/api/sessions/:hash/delegation`: how such a session is.
 */

const GrantBody = z
  .object({
    projectId: z.string().uuid().nullable(),
    access: DelegationAccess,
    askEachTime: z.boolean(),
    /** Until it is taken away, instead of ending when it is not used. */
    keep: z.boolean().optional(),
    maxConcurrent: z.number().int().min(1).max(8),
  })
  .strict();
const SessionBody = z.object({ nodeId: z.string().uuid(), text: z.string().trim().min(1).max(60_000), title: z.string().trim().max(200).optional(), model: z.string().min(1).max(200).optional(), provider: z.string().min(1).max(40).optional() }).strict();
const NativeProject = z.object({ workspaceId: z.string().uuid(), nodeId: z.string().uuid(), name: z.string().trim().min(1).max(100), defaultBranch: z.string().min(1).max(255).optional() }).strict();
const Adopt = z.object({ nodeId: z.string().uuid(), sessions: z.array(z.object({ threadId: z.string().uuid(), title: z.string().trim().min(1).max(200) }).strict()).min(1).max(100) }).strict();
const Uuid = z.string().uuid();

export type PrincipalOf = (request: FastifyRequest) => Promise<Principal | null>;

/** A signed-in person who may act; the refusal is sent otherwise. */
export async function person(principalOf: PrincipalOf, request: FastifyRequest, reply: FastifyReply): Promise<Principal | null> {
  reply.header("cache-control", "no-store");
  const principal = await principalOf(request);
  if (!principal) {
    void reply.code(401).send({ error: "unauthorized" });
    return null;
  }
  // An API key is not the person: it may not reach into their computer.
  if (principal.pending || principal.apiKey || !principal.scopes.includes("exec") || !principal.scopes.includes("write")) {
    void reply.code(403).send({ error: "forbidden" });
    return null;
  }
  return principal;
}

export function registerComputerRoutes(
  app: FastifyInstance,
  deps: { db: Database; service: DelegationService; secret: string | undefined; principal: PrincipalOf; signedIn(): boolean; enabled: boolean },
): void {
  const { service, db } = deps;
  const grants = service.grants!;
  const mine = async (request: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    if (!deps.secret || !hasLocalSecret(deps.secret, request.headers[LOCAL_SECRET_HEADER])) {
      void reply.code(403).send({ error: "desktop only" });
      return false;
    }
    return (await person(deps.principal, request, reply)) !== null;
  };
  /** Allowing something takes the shell's own word, given after its system dialog: the page's requests carry the first secret, never this one. */
  const confirmed = (request: FastifyRequest) => hasLocalSecret(deps.secret!, request.headers["x-ucch-picker"]);
  const shown = (row: HostRow) => ({
    id: row.id,
    title: row.title,
    kind: row.kind,
    state: row.state,
    access: row.access,
    project: row.data.project?.name ?? "",
    projectId: row.projectId,
    from: row.data.from ?? null,
    bytes: row.data.bytes ?? null,
    until: row.data.consentUntil ?? null,
    hash: row.remoteHash,
    startedAt: row.data.startedAt ?? null,
  });

  app.get("/api/native/delegation", async (request, reply) => {
    if (!(await mine(request, reply))) return;
    const { waiting, running } = await service.hosted();
    const local = await db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.location, "native")).orderBy(asc(projects.name)).limit(1_000);
    return { enabled: deps.enabled, signedIn: deps.signedIn(), grants: await grants.list(), projects: local, waiting: waiting.map(shown), running: running.map(shown) };
  });
  app.get("/api/native/delegation/projects", async (request, reply) => {
    if (!(await mine(request, reply))) return;
    return { projects: await service.projectsHere() };
  });
  app.post("/api/native/delegation/grants", async (request, reply) => {
    if (!(await mine(request, reply))) return;
    if (!confirmed(request)) return reply.code(403).send({ error: "Allow this in the dialog UCCH shows." });
    const body = GrantBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "invalid" });
    if (!deps.signedIn()) return reply.code(409).send({ error: "Sign in to your cloud account first." });
    const grant = await grants.allow({ projectId: body.data.projectId, access: body.data.access, askEachTime: body.data.askEachTime, maxConcurrent: body.data.maxConcurrent, remoteApproval: true, ...(body.data.keep ? { keep: true } : {}) });
    return grant ? { grant } : reply.code(404).send({ error: "That project is not on this computer." });
  });
  app.delete<{ Params: { id: string } }>("/api/native/delegation/grants/:id", async (request, reply) => {
    if (!(await mine(request, reply))) return;
    if (!Uuid.safeParse(request.params.id).success || !(await grants.revoke([request.params.id]))) return reply.code(404).send({ error: "It was already taken away." });
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/native/delegation/requests/:id", async (request, reply) => {
    if (!(await mine(request, reply))) return;
    const body = z.object({ allow: z.boolean() }).strict().safeParse(request.body);
    if (!body.success || !Uuid.safeParse(request.params.id).success) return reply.code(400).send({ error: "expected allow" });
    if (body.data.allow && !confirmed(request)) return reply.code(403).send({ error: "Allow this in the dialog UCCH shows." });
    return (await service.host.decide(request.params.id, body.data.allow)) ? { ok: true } : reply.code(409).send({ error: "This request is no longer waiting." });
  });
  app.post("/api/native/delegation/stop", async (request, reply) => {
    if (!(await mine(request, reply))) return;
    const body = z.object({ id: Uuid.optional() }).strict().safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "invalid" });
    await service.host.stopHere(body.data.id);
    return { ok: true };
  });
}

/** What a session's own page says of the machine it runs on. */
export function sessionDelegation(row: OriginRow, online: boolean, mine: boolean): SessionDelegation {
  const { result } = row.data;
  return {
    id: row.id,
    kind: row.kind,
    machine: row.peerName ?? "another machine",
    state: row.state,
    access: row.access,
    online,
    mine,
    message: row.error,
    task: row.remoteThreadId ? null : (row.data.task?.slice(0, 2_000) ?? null),
    queued: isFinalDelegation(row.state) ? [] : [...(row.remoteThreadId || !row.data.task ? [] : [row.data.task]), ...(row.data.outbox ?? []).flatMap((item) => (item.type === "send" ? [item.text] : []))].map((text) => text.slice(0, 2_000)),
    files: result ? result.files.length + result.moreFiles : 0,
    branch: result?.bundle && row.state === "done" ? (row.data.branch ?? null) : null,
    base: result?.base ?? null,
  };
}

export function registerDelegationRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    service: DelegationService;
    principal: PrincipalOf;
    projectGit: ProjectGit;
    /** The project, when the caller may start a session in it. */
    project(principal: Principal, hash: string): Promise<{ id: string; defaultBranch: string; mode: string; homeNodeId: string | null } | null>;
    /** Adds a project whose folder is on a computer of the caller's, in a workspace they may add to. */
    createNative(principal: Principal, input: { workspaceId: string; name: string; homeNodeId: string; defaultBranch?: string | undefined }): Promise<{ id: string; hash: string; workspaceHash: string } | { error: string; status: number }>;
    /** Whether a synced project has a folder on that computer. */
    syncedTo(projectId: string, nodeId: string): Promise<boolean>;
    /** Whether the caller may see the session, and may write in it. */
    session(principal: Principal, hash: string): Promise<{ id: string; write: boolean } | null>;
    online(nodeId: string | null): boolean;
    audit(entry: { userId: string; action: string; targetId: string; summary: string }): Promise<unknown>;
  },
): void {
  const { service, db } = deps;
  const ownComputer = async (principal: Principal, id: string) => (await service.computers(principal.userId)).find((node) => node.id === id) ?? null;

  app.get("/api/account/computers", async (request, reply) => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return;
    return { computers: (await service.computers(principal.userId)).map(({ id, name, online, delegates, places, abilities, harnesses }) => ({ id, name, online, delegates, places, abilities, harnesses })) };
  });
  app.get<{ Params: { id: string } }>("/api/account/device-nodes/:id/grants", async (request, reply) => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return;
    const node = await ownComputer(principal, request.params.id);
    return node ? { grants: (await service.published?.list(node.id)) ?? [] } : reply.code(404).send({ error: "no such device" });
  });
  app.post<{ Params: { id: string } }>("/api/account/device-nodes/:id/grants", async (request, reply) => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return;
    const body = z.object({ revoke: Uuid }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Work on a computer can only be allowed in UCCH on that computer. Here it can only be taken away." });
    const node = await ownComputer(principal, request.params.id);
    if (!node || !(await service.revokeGrant(node.id, body.data.revoke))) return reply.code(404).send({ error: "It was already taken away." });
    await deps.audit({ userId: principal.userId, action: "delegation.grant_revoked", targetId: node.id, summary: `Took away what the cloud may do on “${node.name}”` });
    return { ok: true };
  });

  app.post<{ Params: { hash: string } }>("/api/projects/:hash/computer-sessions", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return;
    const body = SessionBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "invalid" });
    const project = await deps.project(principal, request.params.hash);
    if (!project) return reply.code(404).send({ error: "no such project" });
    const node = await ownComputer(principal, body.data.nodeId);
    if (!node) return reply.code(404).send({ error: "That computer is not yours, or was signed out." });
    if (!node.delegates) return reply.code(409).send({ error: `UCCH on ${node.name} needs an update before it can run sessions from here.` });
    const [owner] = await db.select({ mode: users.agentPermissionMode, ownBranch: users.sessionBranches }).from(users).where(eq(users.id, principal.userId)).limit(1);
    const mode = AgentPermissionMode.safeParse(owner?.mode);
    if (project.mode === "native" && project.homeNodeId !== node.id) return reply.code(409).send({ error: "This project's folder is on another computer." });
    // Its own folder is there: worked in as it is, with nothing to copy.
    if (project.mode === "native" || (project.mode === "sync" && node.places && (await deps.syncedTo(project.id, node.id)))) {
      if (!node.places) return reply.code(409).send({ error: `UCCH on ${node.name} needs an update before it can run sessions from here.` });
      const placed = await service.client.startPlace({
        projectId: project.id,
        userId: principal.userId,
        machine: { nodeId: node.id, name: node.name },
        title: body.data.title || body.data.text.split("\n")[0]!.slice(0, 80),
        text: body.data.text,
        provider: body.data.provider,
        model: body.data.model,
        access: mode.success ? mode.data : "strict",
        ownBranch: owner?.ownBranch === true,
      });
      if ("error" in placed) return reply.code(409).send({ error: placed.error });
      return reply.code(201).send({ hash: placed.hash, threadId: placed.threadId });
    }
    const repo = deps.projectGit.repo(project.id);
    const sha = await deps.projectGit.commitOf(project.id, project.defaultBranch);
    if (!sha) return reply.code(409).send({ error: "This project has no commit to start from yet." });
    const started = await service.client.startSession({
      projectId: project.id,
      userId: principal.userId,
      machine: { nodeId: node.id, name: node.name },
      title: body.data.title || body.data.text.split("\n")[0]!.slice(0, 80),
      text: body.data.text,
      provider: body.data.provider,
      model: body.data.model,
      access: mode.success ? mode.data : "strict",
      repo,
      sha,
    });
    if ("error" in started) return reply.code(409).send({ error: started.error });
    return reply.code(201).send({ hash: started.hash, threadId: started.threadId });
  });

  /** A project whose folder is on the caller's computer: an entry here, and nothing of its files. */
  app.post("/api/account/native-projects", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return;
    const body = NativeProject.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "invalid" });
    const node = await ownComputer(principal, body.data.nodeId);
    if (!node) return reply.code(404).send({ error: "That computer is not yours, or was signed out." });
    const made = await deps.createNative(principal, { workspaceId: body.data.workspaceId, name: body.data.name, homeNodeId: node.id, defaultBranch: body.data.defaultBranch });
    return "error" in made ? reply.code(made.status).send({ error: made.error }) : reply.code(201).send(made);
  });
  /** Chats that are in such a project's folder already, shown here too from their first message on. */
  app.post<{ Params: { hash: string } }>("/api/projects/:hash/computer-sessions/adopt", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return;
    const body = Adopt.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "invalid" });
    const project = await deps.project(principal, request.params.hash);
    const node = project ? await ownComputer(principal, body.data.nodeId) : null;
    if (!project || !node || project.mode === "cloud") return reply.code(404).send({ error: "no such project on that computer" });
    const [owner] = await db.select({ mode: users.agentPermissionMode }).from(users).where(eq(users.id, principal.userId)).limit(1);
    const mode = AgentPermissionMode.safeParse(owner?.mode);
    const known = new Set((await service.records.origin.ofProject(project.id)).flatMap((row) => [row.remoteThreadId, row.data.adopt]));
    const added: string[] = [];
    for (const { threadId, title } of body.data.sessions) {
      if (known.has(threadId)) continue;
      const placed = await service.client.startPlace({ projectId: project.id, userId: principal.userId, machine: { nodeId: node.id, name: node.name }, title, access: mode.success ? mode.data : "strict", ownBranch: false, adopt: threadId });
      if ("error" in placed) return reply.code(409).send({ error: placed.error, added });
      added.push(placed.hash);
    }
    return { added };
  });

  app.get<{ Params: { hash: string } }>("/api/sessions/:hash/delegation", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const principal = await deps.principal(request);
    if (!principal || principal.pending) return reply.code(401).send({ error: "unauthorized" });
    const session = await deps.session(principal, request.params.hash);
    if (!session) return reply.code(404).send({ error: "no such session" });
    const row = await service.records.origin.ofThread(session.id);
    return { delegation: row ? sessionDelegation(row, deps.online(row.peerNodeId), row.ownerUserId === principal.userId) : null };
  });
  /** Ends a session on a computer: its changes come back as a branch. */
  app.post<{ Params: { hash: string } }>("/api/sessions/:hash/delegation/finish", async (request, reply) => {
    const principal = await person(deps.principal, request, reply);
    if (!principal) return;
    const session = await deps.session(principal, request.params.hash);
    const row = session?.write ? await service.records.origin.ofThread(session.id) : null;
    // A session that moves has its own way to stop (`move-routes.ts`).
    if (!row || row.kind === "move" || row.kind === "place") return reply.code(404).send({ error: "no such session" });
    if (row.ownerUserId !== principal.userId) return reply.code(403).send({ error: `Only the person who started it can finish it on ${row.peerName}.` });
    if (isFinalDelegation(row.state)) return reply.code(409).send({ error: "It is already over." });
    await service.client.cancel(row.id);
    return { ok: true };
  });
}
