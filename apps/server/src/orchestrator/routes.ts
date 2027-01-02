import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, asc, desc, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { projects, threads, workspaces, type Database } from "@ucch/db";
import type { OrchestratorRow } from "@ucch/protocol/plain";
import type { EnquiryService } from "../enquiries.js";
import { awaitsPerson } from "../open-asks.js";
import type { OrchestratorService } from "./service.js";

const BUSY = ["queued", "running", "paused", "cancelling"];
const NATIVE = "Not available for a project that lives on a computer";

/** The sidebar's Orchestrator tab: each project, its Orchestrator, and the staff sessions under it. */
export async function orchestratorRows(db: Database, enquiries: Pick<EnquiryService, "counts">, workspaceId: string): Promise<OrchestratorRow[]> {
  const [listed, sessions, waiting] = await Promise.all([
    db.select({ id: projects.id, hash: projects.hash, name: projects.name, stack: projects.stack, location: projects.location })
      .from(projects).where(and(eq(projects.workspaceId, workspaceId), ne(projects.stage, "archive"))).orderBy(asc(projects.name)),
    db.select({
      id: threads.id, hash: threads.hash, title: threads.title, status: threads.status, role: threads.role, projectId: threads.projectId,
      asks: threads.openAsks, state: threads.staffState, provider: threads.provider, lastActivityAt: threads.lastActivityAt,
    })
      .from(threads).innerJoin(projects, eq(projects.id, threads.projectId))
      .where(and(eq(projects.workspaceId, workspaceId), isNull(threads.archivedAt), isNull(threads.parentThreadId), or(isNotNull(threads.role), isNotNull(threads.orchestratorThreadId))))
      .orderBy(desc(threads.lastActivityAt)).limit(1000),
    enquiries.counts(workspaceId),
  ]);
  return listed.map(({ location, ...project }) => {
    const own = sessions.filter((session) => session.projectId === project.id);
    const head = own.find((session) => session.role === "orchestrator");
    return {
      project: { ...project, unavailable: location === "native" ? NATIVE : null },
      orchestrator: head ? { id: head.id, hash: head.hash, working: BUSY.includes(head.status), lastActivityAt: head.lastActivityAt.toISOString() } : null,
      waiting: waiting.get(project.id) ?? 0,
      staff: own.filter((session) => !session.role).map(({ id, hash, title, status, state, provider, asks, lastActivityAt }) => ({
        id, hash, title, status, state, provider, awaiting: awaitsPerson(asks, BUSY.includes(status)), lastActivityAt: lastActivityAt.toISOString(),
      })),
    };
  });
}

export function registerOrchestratorRoutes<P extends { id: string; workspaceId?: string | null | undefined; mode?: string | undefined }>(app: FastifyInstance, deps: {
  db: Database;
  orchestrators: Pick<OrchestratorService, "open">;
  enquiries: EnquiryService;
  userFor(request: FastifyRequest): Promise<string | null>;
  canView(workspaceId: string, userId: string): Promise<boolean>;
  projectFor(request: { cookies: Record<string, string | undefined>; params: { hash: string } }): Promise<P | null>;
  canWrite(project: P): boolean;
}): void {
  const kindOf = async (workspaceId: string | null | undefined) =>
    workspaceId ? (await deps.db.select({ kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1))[0]?.kind : undefined;

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/orchestrators", async (request, reply) => {
    const userId = await deps.userFor(request);
    if (!userId) return reply.code(401).send({ error: "unauthorized" });
    const { id } = request.params;
    if (!z.string().uuid().safeParse(id).success || !(await deps.canView(id, userId))) return reply.code(404).send({ error: "workspace not found" });
    return { orchestrators: (await kindOf(id)) === "project" ? await orchestratorRows(deps.db, deps.enquiries, id) : [] };
  });

  // Opening it is what makes it, the first time.
  app.post<{ Params: { hash: string } }>("/api/projects/:hash/orchestrator", async (request, reply) => {
    const project = await deps.projectFor(request);
    const userId = await deps.userFor(request);
    if (!project || !userId) return reply.code(404).send({ error: "project not found" });
    if (project.mode === "native") return reply.code(409).send({ error: NATIVE });
    if ((await kindOf(project.workspaceId)) !== "project") return reply.code(409).send({ error: "only a project has an Orchestrator" });
    const [made] = await deps.db.select({ hash: threads.hash }).from(threads).where(and(eq(threads.projectId, project.id), eq(threads.role, "orchestrator"))).limit(1);
    if (made) return made;
    if (!deps.canWrite(project)) return reply.code(403).send({ error: "you cannot start this project's Orchestrator" });
    const opened = await deps.orchestrators.open(project.id, userId);
    return "error" in opened ? reply.code(409).send(opened) : { hash: opened.hash };
  });
}
