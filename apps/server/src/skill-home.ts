import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { events, projects, threads, workspaces, type Database } from "@ucch/db";
import type { Command } from "@ucch/protocol";
import type { Principal } from "./auth.js";
import type { EngineResult } from "./engine.js";
import type { SkillHome, SkillProject } from "./skill-folders.js";
import type { WorkspaceService } from "./workspaces.js";

/**
 * The hidden workspace (kind `skills`) and its one project, per account:
 * created on first use, the way a session workspace's session is -- an
 * empty project with no repository. Callers serialise per person
 * (`SkillLibrary`), so there is only ever one.
 */

export interface SkillHomeDeps {
  db: Database;
  workspaces: Pick<WorkspaceService, "create">;
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  /** Resolves once queued project folders have been made. */
  projectsReady(): Promise<void>;
}

const internal = (userId: string): Principal => ({ userId, sessionId: "skills", scopes: ["read", "write", "exec"], internal: true });

export function skillHome(deps: SkillHomeDeps): SkillHome {
  const { db } = deps;

  const workspaceOf = async (userId: string) => {
    const [row] = await db
      .select({ id: workspaces.id, hash: workspaces.hash })
      .from(workspaces)
      .where(and(eq(workspaces.ownerUserId, userId), eq(workspaces.kind, "skills")))
      .orderBy(asc(workspaces.createdAt))
      .limit(1);
    return row ?? null;
  };
  const projectOf = async (workspaceId: string) => {
    const [row] = await db
      .select({ id: projects.id, hash: projects.hash })
      .from(projects)
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(asc(projects.createdAt))
      .limit(1);
    return row ?? null;
  };
  const find = async (userId: string): Promise<SkillProject | null> => {
    const workspace = await workspaceOf(userId);
    const project = workspace && (await projectOf(workspace.id));
    return workspace && project
      ? { workspaceId: workspace.id, workspaceHash: workspace.hash, projectId: project.id, projectHash: project.hash }
      : null;
  };

  return {
    find,
    async ensure(userId) {
      let workspace = await workspaceOf(userId);
      if (!workspace) {
        const created = await deps.workspaces.create(userId, "Skills", "skills");
        if ("conflict" in created) throw new Error("could not create the skills workspace");
        workspace = { id: created.id, hash: created.hash };
      }
      if (!(await projectOf(workspace.id))) {
        const result = await deps.dispatch(internal(userId), { type: "project.create", workspaceId: workspace.id, name: "Skills" });
        if (!result.ok) throw new Error(`could not create the skills project: ${result.message}`);
      }
      const project = (await find(userId))!;
      await deps.projectsReady();
      // The folder's first commit is made before anything is written into it.
      const [cloned] = await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.projectId, project.projectId), eq(events.type, "project.cloned")))
        .limit(1);
      if (!cloned) throw new Error("the skills project's folder could not be made");
      return project;
    },
    async ownerOf(projectId) {
      const [row] = await db
        .select({ userId: workspaces.ownerUserId })
        .from(projects)
        .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
        .where(and(eq(projects.id, projectId), eq(workspaces.kind, "skills")))
        .limit(1);
      return row?.userId ?? null;
    },
    async session(userId, project) {
      const [latest] = await db
        .select({ hash: threads.hash })
        .from(threads)
        .where(
          and(
            eq(threads.projectId, project.projectId),
            isNull(threads.parentThreadId),
            isNull(threads.archivedAt),
            sql`${threads.settleState} is distinct from 'settled'`,
          ),
        )
        .orderBy(desc(threads.lastActivityAt))
        .limit(1);
      if (latest?.hash) return latest.hash;
      const result = await deps.dispatch(internal(userId), { type: "thread.create", projectId: project.projectId });
      if (!result.ok) throw new Error(`could not start a skills session: ${result.message}`);
      const created = result.events.find((e) => e.event.type === "thread.created")?.event;
      if (created?.type !== "thread.created" || !created.hash) throw new Error("the skills session was not created");
      return created.hash;
    },
  };
}
