import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { projects, projectTasks, threads, workspaces, type Database } from "@ucch/db";
import { PROJECT_CARD_LIMITS, PROJECT_STAGES, isCardLink, isProjectStage, type ProjectCard, type ProjectStage } from "@ucch/protocol/plain";
import { awaitsPerson } from "./open-asks.js";

const BUSY = ["queued", "running", "paused", "cancelling"];

/**
 * The Projects page (plan20): every project of a workspace with its stage,
 * the card's own fields, its tasks counted and what its sessions are doing.
 */
export async function projectBoard(db: Database, workspaceId: string): Promise<ProjectCard[]> {
  const [rows, counted, live] = await Promise.all([
    db
      .select({
        id: projects.id, hash: projects.hash, name: projects.name, stack: projects.stack, location: projects.location,
        stage: projects.stage, position: projects.stagePosition, type: projects.projectType,
        description: projects.description, goal: projects.goal, linkLabel: projects.linkLabel, linkUrl: projects.linkUrl,
      })
      .from(projects)
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(asc(projects.stagePosition), asc(projects.name)),
    db
      .select({
        projectId: projectTasks.projectId,
        total: sql<number>`(count(*) filter (where ${projectTasks.stage} <> 'canceled'))::int`,
        done: sql<number>`(count(*) filter (where ${projectTasks.stage} = 'done'))::int`,
      })
      .from(projectTasks)
      .innerJoin(projects, eq(projects.id, projectTasks.projectId))
      .where(eq(projects.workspaceId, workspaceId))
      .groupBy(projectTasks.projectId),
    db
      .select({ projectId: threads.projectId, status: threads.status, settleState: threads.settleState, asks: threads.openAsks })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .where(and(
        eq(projects.workspaceId, workspaceId),
        isNull(threads.parentThreadId),
        isNull(threads.archivedAt),
        sql`(${threads.status} <> 'idle' or ${threads.openAsks} is not null)`,
      )),
  ]);
  const tasks = new Map(counted.map((row) => [row.projectId, { done: row.done, total: row.total }]));
  const sessions = new Map<string, { running: number; waiting: number }>();
  for (const row of live) {
    const entry = sessions.get(row.projectId) ?? { running: 0, waiting: 0 };
    const inTurn = BUSY.includes(row.status);
    if (inTurn) entry.running++;
    if ((inTurn || row.settleState !== "settled") && awaitsPerson(row.asks, inTurn)) entry.waiting++;
    sessions.set(row.projectId, entry);
  }
  return rows.map(({ linkLabel, linkUrl, ...row }) => ({
    ...row,
    location: row.location as ProjectCard["location"],
    stage: isProjectStage(row.stage) ? row.stage : "ongoing",
    link: linkUrl ? { label: linkLabel ?? "", url: linkUrl } : null,
    tasks: tasks.get(row.id) ?? { done: 0, total: 0 },
    ...(sessions.get(row.id) ?? { running: 0, waiting: 0 }),
  }));
}

/**
 * Puts a card in a stage, above another one, and numbers that stage's cards
 * afresh: new projects all start at the same place, so there is no room
 * between two of them to put a third.
 */
export async function placeCard(db: Database, projectId: string, to: { stage?: ProjectStage | undefined; before?: string | null | undefined }): Promise<void> {
  await db.transaction(async (tx) => {
    const [own] = await tx.select({ workspaceId: projects.workspaceId, stage: projects.stage }).from(projects).where(eq(projects.id, projectId));
    if (!own?.workspaceId) return;
    // Locked in one order, so two people's moves go one after the other.
    await tx.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, own.workspaceId)).orderBy(asc(projects.id)).for("update");
    const stage = to.stage ?? own.stage;
    const order = (await tx.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.workspaceId, own.workspaceId), eq(projects.stage, stage)))
      .orderBy(asc(projects.stagePosition), asc(projects.name))).map((row) => row.id).filter((id) => id !== projectId);
    const at = to.before === undefined ? 0 : to.before === null ? -1 : order.indexOf(to.before);
    order.splice(at === -1 ? order.length : at, 0, projectId);
    for (const [position, id] of order.entries()) {
      await tx.update(projects).set({ stagePosition: position, ...(id === projectId ? { stage } : {}) }).where(eq(projects.id, id));
    }
  });
}

const line = (max: number) => z.string().trim().max(max);

const BoardPatch = z.object({
  stage: z.enum(PROJECT_STAGES).optional(),
  /** The card it goes above in its stage; null for the foot. Left out, a move puts it on top. */
  before: z.string().uuid().nullable().optional(),
  type: line(PROJECT_CARD_LIMITS.type).nullable().optional(),
  description: line(PROJECT_CARD_LIMITS.description).optional(),
  goal: line(PROJECT_CARD_LIMITS.goal).optional(),
  link: z.object({
    label: line(PROJECT_CARD_LIMITS.linkLabel),
    url: z.string().trim().refine(isCardLink, "a link starts with http:// or https://"),
  }).nullable().optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, "nothing to change");

type HashRequest = { cookies: Record<string, string | undefined>; params: { hash: string } };

export function registerProjectBoardRoutes<P extends { id: string; workspaceId?: string | null | undefined }>(
  app: FastifyInstance,
  deps: {
    db: Database;
    principal(request: FastifyRequest): Promise<{ userId: string } | null>;
    canView(workspaceId: string, userId: string): Promise<boolean>;
    projectFor(request: HashRequest): Promise<P | null>;
    canWrite(project: P): boolean;
    /** Every open Projects page of the workspace reads it again. */
    changed(workspaceId: string): void;
  },
): void {
  app.get<{ Params: { id: string } }>("/api/workspaces/:id/project-board", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const { id } = request.params;
    if (!z.string().uuid().safeParse(id).success || !(await deps.canView(id, principal.userId))) {
      return reply.code(404).send({ error: "workspace not found" });
    }
    const [workspace] = await deps.db.select({ kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, id)).limit(1);
    if (workspace?.kind !== "project") return { projects: [] };
    return { projects: await projectBoard(deps.db, id) };
  });

  app.patch<{ Params: { hash: string } }>("/api/projects/:hash/board", async (request, reply) => {
    const project = await deps.projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (!deps.canWrite(project)) return reply.code(403).send({ error: "you cannot change this project" });
    const body = BoardPatch.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "invalid change" });
    const { stage, before, type, link, ...text } = body.data;
    const fields = {
      ...text,
      ...(type !== undefined ? { projectType: type || null } : {}),
      ...(link !== undefined ? { linkLabel: link?.label || null, linkUrl: link?.url ?? null } : {}),
    };
    if (Object.keys(fields).length) await deps.db.update(projects).set(fields).where(eq(projects.id, project.id));
    if (stage !== undefined || before !== undefined) await placeCard(deps.db, project.id, { stage, before });
    if (project.workspaceId) deps.changed(project.workspaceId);
    return reply.code(204).send();
  });
}
