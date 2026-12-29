import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { Command, MessageMode, ProviderId, ReasoningEffort } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import type { EngineResult } from "../engine.js";
import type { EventStreams } from "./event-stream.js";
import { openApiDocument } from "./openapi.js";
import { PUBLIC_API_PREFIX } from "./rewrite.js";
import { isSessionCursor, SESSION_STATUSES, type PublicSessions } from "./sessions.js";

/**
 * The public API's own routes, under `/api/v1` (documentation/api.md): what
 * the app does over its WebSocket -- run agents, follow them live -- as plain
 * HTTP for another application. Everything else under `/api/v1` is the app's
 * own REST route of the same name (`rewrite.ts`).
 *
 * Every change is a command to the engine, as a click in the app is, so
 * roles, limits and the activity log hold here without being said again.
 */
export interface PublicApiDeps {
  /** The app's address, for links and the API description. */
  origin: string;
  principal(request: FastifyRequest): Promise<Principal | null>;
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  sessions: PublicSessions;
  streams: EventStreams;
  /** The project with this hash, when the person may open it. */
  projectByHash(hash: string, userId: string): Promise<{ id: string } | null>;
  /** Every project the person may open, or those of one workspace; null for a workspace that is not theirs. */
  projectIds(userId: string, workspaceId?: string): Promise<string[] | null>;
  canAccessProject(userId: string, projectId: string): Promise<boolean>;
  /** The person's AI usage today. */
  usageToday(userId: string, timeZone: string): Promise<{ costUsd: number; requests: number; tokens: number }>;
  /** How long a new session's folder may take before its first prompt is given up on. */
  worktreeWaitMs?: number;
}

const Prompt = z
  .object({
    text: z.string().min(1).max(200_000),
    provider: ProviderId.optional(),
    model: z.string().min(1).max(200).optional(),
    effort: ReasoningEffort.optional(),
    mode: MessageMode.optional(),
  })
  .strict();
const NewSession = z
  .object({
    title: z.string().max(200).optional(),
    /** Gives the session a branch and folder of its own, forked from this branch. */
    baseBranch: z.string().min(1).max(250).optional(),
    prompt: Prompt.optional(),
  })
  .strict();
const PermissionReply = z.object({
  behavior: z.enum(["allow", "deny"]),
  message: z.string().max(2_000).optional(),
  scope: z.enum(["once", "session"]).optional(),
});
const ChoiceReply = z.object({
  optionId: z.string().min(1).max(100),
  model: z.string().min(1).max(200).optional(),
  at: z.string().datetime().optional(),
});

const seq = z.coerce.number().int().min(0).max(2_147_483_647);
const Page = z
  .object({ after: seq.optional(), before: seq.optional(), limit: z.coerce.number().int().min(1).max(500).default(100) })
  .refine((page) => page.after === undefined || page.before === undefined, "use after or before, not both");
const ListQuery = z.object({
  workspace: z.string().uuid().optional(),
  project: z.string().min(1).max(64).optional(),
  status: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(z.enum(SESSION_STATUSES)))
    .optional(),
  archived: z.enum(["0", "1"]).optional(),
  cursor: z.string().refine(isSessionCursor, "not a cursor this API gave").optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const StreamQuery = z
  .object({
    workspace: z.string().uuid().optional(),
    project: z.string().min(1).max(64).optional(),
    session: z.string().uuid().optional(),
    types: z
      .string()
      .max(2_000)
      .transform((value) => value.split(",").map((type) => type.trim()).filter(Boolean))
      .optional(),
    after: seq.optional(),
  })
  .refine((query) => [query.workspace, query.project, query.session].filter(Boolean).length <= 1, "name one of workspace, project or session")
  .refine((query) => query.after === undefined || query.session, "after needs a session");

type Code = Extract<EngineResult, { ok: false }>["code"] | "rate_limited";
const STATUS: Record<Code, number> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
};

const fail = (reply: FastifyReply, code: Code, error: string) => reply.code(STATUS[code]).send({ error, code });

/** The body or query, or null once the caller has been told what is wrong with it. */
function read<S extends z.ZodTypeAny>(schema: S, value: unknown, reply: FastifyReply): z.output<S> | null {
  const parsed = schema.safeParse(value ?? {});
  if (parsed.success) return parsed.data as z.output<S>;
  const issue = parsed.error.issues[0];
  const where = issue?.path.join(".");
  void fail(reply, "invalid", issue ? `${where ? `${where}: ` : ""}${issue.message}` : "invalid request");
  return null;
}

type WithId = { Params: { id: string } };

export function registerPublicApiRoutes(app: FastifyInstance, deps: PublicApiDeps): void {
  const v1 = PUBLIC_API_PREFIX;

  async function caller(request: FastifyRequest, reply: FastifyReply): Promise<Principal | null> {
    const principal = await deps.principal(request);
    if (principal && !principal.pending) return principal;
    void fail(reply, "unauthorized", "send an API key: Authorization: Bearer ucch_pat_...");
    return null;
  }

  /** The caller and the session they named, or null once they have been answered. A session that is not theirs reads as absent. */
  async function opened(request: FastifyRequest<WithId>, reply: FastifyReply) {
    const principal = await caller(request, reply);
    if (!principal) return null;
    const id = z.string().uuid().safeParse(request.params.id);
    const session = id.success ? await deps.sessions.get(principal.userId, id.data) : null;
    if (session) return { principal, session };
    void fail(reply, "not_found", "session not found");
    return null;
  }

  async function run(reply: FastifyReply, principal: Principal, command: unknown, status = 200) {
    // Through the same schema the socket uses: nothing reaches the engine unchecked.
    const parsed = Command.safeParse(command);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return fail(reply, "invalid", issue ? `${issue.path.join(".") || "command"}: ${issue.message}` : "invalid command");
    }
    const result = await deps.dispatch(principal, parsed.data);
    if (!result.ok) return fail(reply, result.code, result.message);
    return reply.code(status).send({ ok: true, events: result.events });
  }

  app.get(`${v1}/openapi.json`, async () => openApiDocument(deps.origin));

  app.get<{ Querystring: { tz?: string } }>(`${v1}/status`, async (request, reply) => {
    const principal = await caller(request, reply);
    if (!principal) return reply;
    const [status, usage] = await Promise.all([
      deps.sessions.status(principal.userId),
      deps.usageToday(principal.userId, request.query.tz ?? "UTC"),
    ]);
    return { ...status, usageToday: usage, time: new Date().toISOString() };
  });

  app.get(`${v1}/sessions`, async (request, reply) => {
    const principal = await caller(request, reply);
    if (!principal) return reply;
    const query = read(ListQuery, request.query, reply);
    if (!query) return reply;
    const { workspace, archived, ...filter } = query;
    return deps.sessions.list(principal.userId, { ...filter, workspaceId: workspace, archived: archived === "1" });
  });

  app.post<{ Params: { hash: string } }>(`${v1}/projects/:hash/sessions`, async (request, reply) => {
    const principal = await caller(request, reply);
    if (!principal) return reply;
    const project = await deps.projectByHash(request.params.hash, principal.userId);
    if (!project) return fail(reply, "not_found", "project not found");
    const body = read(NewSession, request.body, reply);
    if (!body) return reply;
    const { prompt, ...options } = body;
    const command = Command.safeParse({ type: "thread.create", projectId: project.id, ...options });
    if (!command.success) return fail(reply, "invalid", command.error.issues[0]?.message ?? "invalid session");
    const result = await deps.dispatch(principal, command.data);
    if (!result.ok) return fail(reply, result.code, result.message);
    const created = result.events.find(({ event }) => event.type === "thread.created")?.event;
    if (created?.type !== "thread.created") return fail(reply, "internal", "the session was not created");

    // The session exists whatever becomes of its prompt, so a refusal is
    // told beside it: a caller that saw only an error would make another.
    let sent: { sent: true } | { sent: false; error: string; code: Code } | undefined;
    if (prompt) {
      const ready = await worktreeReady(principal.userId, created.threadId);
      if (ready !== true) sent = { sent: false, code: "conflict", error: ready };
      else {
        const send = await deps.dispatch(principal, { type: "thread.send", threadId: created.threadId, ...prompt } as Command);
        sent = send.ok ? { sent: true } : { sent: false, code: send.code, error: send.message };
      }
    }
    const session = await deps.sessions.get(principal.userId, created.threadId);
    return reply.code(201).send({ session, ...(sent ? { prompt: sent } : {}) });
  });

  /** True once a session with its own folder may be prompted, else why not. */
  async function worktreeReady(userId: string, id: string): Promise<true | string> {
    const until = Date.now() + (deps.worktreeWaitMs ?? 60_000);
    for (;;) {
      const session = await deps.sessions.get(userId, id);
      if (!session) return "the session is gone";
      if (session.worktreeState === "error") return "the session's folder could not be made";
      if (session.worktreeState !== "creating") return true;
      if (Date.now() >= until) return "the session's folder is still being made; send the prompt again in a moment";
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  app.get<WithId>(`${v1}/sessions/:id`, async (request, reply) => {
    const found = await opened(request, reply);
    return found ? { session: found.session } : reply;
  });

  app.get<WithId>(`${v1}/sessions/:id/messages`, async (request, reply) => {
    const found = await opened(request, reply);
    if (!found) return reply;
    const page = read(Page, request.query, reply);
    return page ? deps.sessions.messages(found.session.id, page) : reply;
  });

  app.get<WithId>(`${v1}/sessions/:id/events`, async (request, reply) => {
    const found = await opened(request, reply);
    if (!found) return reply;
    const page = read(Page, request.query, reply);
    return page ? deps.sessions.events(found.session.id, page) : reply;
  });

  app.post<WithId>(`${v1}/sessions/:id/messages`, async (request, reply) => {
    const found = await opened(request, reply);
    if (!found) return reply;
    const prompt = read(Prompt, request.body, reply);
    if (!prompt) return reply;
    return run(reply, found.principal, { type: "thread.send", threadId: found.session.id, ...prompt }, 202);
  });

  app.post<WithId>(`${v1}/sessions/:id/cancel`, async (request, reply) => {
    const found = await opened(request, reply);
    if (!found) return reply;
    return run(reply, found.principal, { type: "thread.cancel", threadId: found.session.id }, 202);
  });

  app.post<{ Params: { id: string; requestId: string } }>(`${v1}/sessions/:id/permissions/:requestId`, async (request, reply) => {
    const found = await opened(request, reply);
    if (!found) return reply;
    const { requestId } = request.params;
    const answer = read(PermissionReply, request.body, reply);
    if (!answer) return reply;
    if (!found.session.pending.permissions.some((ask) => ask.requestId === requestId)) {
      return fail(reply, "not_found", "no such request is waiting; it was answered, or its turn has ended");
    }
    return run(reply, found.principal, { type: "thread.permission_reply", threadId: found.session.id, requestId, ...answer });
  });

  app.post<{ Params: { id: string; requestId: string } }>(`${v1}/sessions/:id/choices/:requestId`, async (request, reply) => {
    const found = await opened(request, reply);
    if (!found) return reply;
    const { requestId } = request.params;
    const answer = read(ChoiceReply, request.body, reply);
    if (!answer) return reply;
    if (!found.session.pending.choices.some((ask) => ask.requestId === requestId)) {
      return fail(reply, "not_found", "no such choice is waiting; it was answered, or the session has moved on");
    }
    return run(reply, found.principal, { type: "thread.choice_reply", threadId: found.session.id, requestId, ...answer });
  });

  app.post(`${v1}/commands`, async (request, reply) => {
    const principal = await caller(request, reply);
    return principal ? run(reply, principal, request.body) : reply;
  });

  app.get(`${v1}/events`, async (request, reply) => {
    const principal = await caller(request, reply);
    if (!principal) return reply;
    const query = read(StreamQuery, request.query, reply);
    if (!query) return reply;
    const { userId, sessionId } = principal;

    let projects: () => Promise<readonly string[]>;
    if (query.session) {
      const session = await deps.sessions.get(userId, query.session);
      if (!session) return fail(reply, "not_found", "session not found");
      projects = async () => ((await deps.canAccessProject(userId, session.project.id)) ? [session.project.id] : []);
    } else if (query.project) {
      const project = await deps.projectByHash(query.project, userId);
      if (!project) return fail(reply, "not_found", "project not found");
      projects = async () => ((await deps.canAccessProject(userId, project.id)) ? [project.id] : []);
    } else {
      if (query.workspace && !(await deps.projectIds(userId, query.workspace))) return fail(reply, "not_found", "workspace not found");
      projects = async () => (await deps.projectIds(userId, query.workspace)) ?? [];
    }
    if (deps.streams.full(sessionId)) return fail(reply, "rate_limited", "this key already has its limit of event streams open");

    const last = request.headers["last-event-id"];
    const resume = query.session && typeof last === "string" && /^\d{1,9}$/.test(last) ? Number(last) : (query.after ?? null);
    reply.hijack();
    try {
      await deps.streams.open(reply.raw, { userId, sessionId, threadId: query.session ?? null, projects, types: query.types ?? null, after: resume });
    } catch (error) {
      request.log.warn({ err: error }, "an event stream failed");
      if (!reply.raw.headersSent) reply.raw.statusCode = 500;
      reply.raw.end();
    }
    return reply;
  });
}
