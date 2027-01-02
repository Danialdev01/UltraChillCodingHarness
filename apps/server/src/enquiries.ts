import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { envUseRequests, events, projects, threads, workspaceMembers, workspaces, type Database, type OpenAsk } from "@ucch/db";
import { planQuestionsIn, proposedPlanIn, type DomainEvent, type Enquiry, type EnquiryAsk } from "@ucch/protocol";
import type { EnvUseRequest } from "@ucch/protocol/plain";

/**
 * What sessions wait on a person for (plan20), with all a card needs to be
 * answered away from the session: beside the project's Orchestrator, or
 * from the Tasks Inbox. Read from the same `open_asks` the chat's own card
 * and the sidebar's mark come from, so answered in one place is answered in
 * both. Nothing is stored here: an answer goes to the session it is for.
 */
export class EnquiryService {
  constructor(
    private readonly db: Database,
    private readonly env: { pending(projectId: string): Promise<EnvUseRequest[]> },
  ) {}

  /** A project's, oldest first. */
  ofProject(projectId: string): Promise<Enquiry[]> {
    return this.#read(eq(projects.id, projectId));
  }

  /** Every project's the person is a member of. */
  ofPerson(userId: string): Promise<Enquiry[]> {
    const mine = this.db.select({ id: workspaceMembers.workspaceId }).from(workspaceMembers).where(eq(workspaceMembers.userId, userId));
    return this.#read(inArray(projects.workspaceId, mine));
  }

  /** How many wait in each of a workspace's projects. */
  async counts(workspaceId: string): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const { project } of await this.#read(eq(projects.workspaceId, workspaceId))) counts.set(project.id, (counts.get(project.id) ?? 0) + 1);
    return counts;
  }

  async #read(where: SQL): Promise<Enquiry[]> {
    const rows = await this.db
      .select({
        id: threads.id, hash: threads.hash, title: threads.title, status: threads.status, role: threads.role,
        staffOf: threads.orchestratorThreadId, asks: threads.openAsks,
        hasEnv: sql<boolean>`exists (select 1 from ${envUseRequests} where ${envUseRequests.threadId} = ${threads.id} and ${envUseRequests.status} = 'pending')`,
        projectId: projects.id, projectHash: projects.hash, projectName: projects.name, location: projects.location,
        workspaceHash: workspaces.hash, workspaceName: workspaces.name, kind: workspaces.kind,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .leftJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(and(
        where,
        isNull(threads.parentThreadId),
        isNull(threads.archivedAt),
        sql`${threads.settleState} is distinct from 'settled'`,
        or(isNotNull(threads.openAsks), sql`exists (select 1 from ${envUseRequests} where ${envUseRequests.threadId} = ${threads.id} and ${envUseRequests.status} = 'pending')`),
      ))
      .limit(200);

    const envByThread = new Map<string, EnvUseRequest[]>();
    for (const projectId of new Set(rows.filter((row) => row.hasEnv).map((row) => row.projectId))) {
      for (const request of await this.env.pending(projectId)) envByThread.set(request.threadId, [...(envByThread.get(request.threadId) ?? []), request]);
    }

    const found = await Promise.all(rows.map(async (row) => {
      const session = { id: row.id, hash: row.hash, title: row.title, staff: row.staffOf !== null, orchestrator: row.role === "orchestrator" };
      const project = {
        id: row.projectId, hash: row.projectHash, name: row.projectName, workspaceHash: row.workspaceHash, workspaceName: row.workspaceName,
        quick: row.kind === "session",
        orchestrated: row.kind === "project" && row.location !== "native",
      };
      const inTurn = ["queued", "running", "paused", "cancelling"].includes(row.status);
      // As the chat shows them: a plan, or how to go on, is a question once the turn is over.
      const open = (row.asks?.open ?? []).filter((ask) => !inTurn || (ask.kind !== "plan" && ask.kind !== "limit"));
      const asks = await Promise.all(open.map((ask) => this.#ask(row.id, ask)));
      return [
        ...asks.flat(),
        ...(envByThread.get(row.id) ?? []).map((request) => ({ id: request.id, ask: { kind: "env" as const, request }, summary: `Use ${request.variables.map((v) => v.name).join(", ")}`, askedAt: request.createdAt })),
      ].map((entry): Enquiry => ({ ...entry, id: `${row.id}:${entry.id}`, session, project }));
    }));
    return found.flat().sort((a, b) => a.askedAt.localeCompare(b.askedAt));
  }

  /** One open ask with its content, read back from the session's log. None when the log no longer has it. */
  async #ask(threadId: string, open: OpenAsk): Promise<{ id: string; ask: EnquiryAsk; summary: string; askedAt: string }[]> {
    const last = async (type: DomainEvent["type"], where: SQL) => {
      const [row] = await this.db.select({ payload: events.payload, at: events.createdAt }).from(events)
        .where(and(eq(events.threadId, threadId), eq(events.type, type), where)).orderBy(desc(events.seq)).limit(1);
      return row ? { event: row.payload, at: row.at.toISOString() } : null;
    };
    const requested = sql`${events.payload} ->> 'requestId' = ${open.id}`;
    if (open.kind === "permission") {
      const row = await last("agent.permission_requested", requested);
      if (row?.event.type !== "agent.permission_requested") return [];
      const { requestId, turnId, toolUseId, toolName, input, description } = row.event;
      return [{ id: open.id, ask: { kind: "permission", prompt: { requestId, turnId, toolUseId, toolName, input, description } }, summary: description || `Allow ${toolName}?`, askedAt: row.at }];
    }
    if (open.kind === "choice" || open.kind === "limit") {
      const row = await last("agent.choice_requested", requested);
      if (row?.event.type !== "agent.choice_requested") return [];
      const { type: _type, threadId: _thread, ...choice } = row.event;
      return [{ id: open.id, ask: { kind: "choice", choice }, summary: choice.title, askedAt: row.at }];
    }
    if (open.kind === "run") {
      const row = await last("run.waiting", sql`${events.payload} ->> 'runId' = ${open.id}`);
      return [{ id: open.id, ask: { kind: "run" }, summary: "A paused run needs you", askedAt: row?.at ?? new Date(0).toISOString() }];
    }
    // The turn's last words that asked: a plan wins over questions, as in the chat.
    const said = await this.db.select({ payload: events.payload, at: events.createdAt }).from(events)
      .where(and(eq(events.threadId, threadId), eq(events.type, "agent.message"), sql`${events.payload} ->> 'turnId' = ${open.id}`))
      .orderBy(desc(events.seq)).limit(20);
    for (const { payload, at } of said) {
      if (payload.type !== "agent.message") continue;
      const text = payload.content.map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : "")).join("");
      const plan = proposedPlanIn(text);
      if (plan) return [{ id: open.id, ask: { kind: "plan", turnId: open.id, plan }, summary: "A plan is ready", askedAt: at.toISOString() }];
      const questions = planQuestionsIn(text);
      if (!questions) continue;
      const asked = await last("user.message", sql`true`);
      const draft = asked?.event.type === "user.message" && asked.event.plan === "draft";
      return [{ id: open.id, ask: { kind: "questions", turnId: open.id, questions, draft }, summary: questions[0]!.question, askedAt: at.toISOString() }];
    }
    return [];
  }
}

export function registerEnquiryRoutes(app: FastifyInstance, deps: {
  enquiries: EnquiryService;
  userFor(request: FastifyRequest): Promise<string | null>;
  projectFor(request: { cookies: Record<string, string | undefined>; params: { hash: string } }): Promise<{ id: string } | null>;
}): void {
  app.get("/api/enquiries", async (request, reply) => {
    const userId = await deps.userFor(request);
    if (!userId) return reply.code(401).send({ error: "unauthorized" });
    return { enquiries: await deps.enquiries.ofPerson(userId) };
  });

  app.get<{ Params: { hash: string } }>("/api/projects/:hash/enquiries", async (request, reply) => {
    const project = await deps.projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    return { enquiries: await deps.enquiries.ofProject(project.id) };
  });
}
