import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { nodes, projects, threads, turns, users, workspaces, type Database, type OpenAsks } from "@ucch/db";
import { LIMIT_STOP_REASONS } from "@ucch/protocol";
import { awaitsPerson } from "./open-asks.js";

/** One session as the sidebar lists it, with its project. */
export interface WorkspaceSessionRow {
  id: string;
  hash: string | null;
  title: string;
  status: string;
  provider: string | null;
  /** The model its latest turn ran on; null before its first turn. */
  model: string | null;
  /**
   * How its latest turn ended: `done`, `failed` (an error, or cut off by a
   * limit), `stopped` (cancelled); null before its first turn.
   */
  lastTurn: "done" | "failed" | "stopped" | null;
  /** It waits for a person: an approval, questions, a plan, a choice. */
  awaiting: boolean;
  /** Its subagents still running, which may outlive its turn. */
  activeAgents: number;
  branch: string | null;
  baseBranch: string | null;
  worktreeState: string | null;
  /** Read-only: it moved to another computer or the cloud, or is on its way (plan17 D8). */
  sealed: boolean;
  pinned: boolean;
  archivedAt: Date | null;
  lastActivityAt: Date;
  createdAt: Date;
  createdByUserId: string | null;
  project: { id: string; hash: string; name: string; mode?: string; homeNodeId?: string | null; stack: string | null };
}

export const SidebarMode = z.enum(["sessions", "orchestrator"]);
export type SidebarMode = z.infer<typeof SidebarMode>;

/**
 * Every session in a workspace, newest activity first, and the workspace's
 * projects (the empty ones too, for the grouped view). The Tasks board's
 * threads are its own and left out, as the project sidebar leaves them out.
 */
export async function listWorkspaceSessions(
  db: Database,
  workspaceId: string,
  { archived = false }: { archived?: boolean } = {},
): Promise<{
  sessions: WorkspaceSessionRow[];
  projects: { id: string; hash: string; name: string; mode?: string; homeNodeId?: string | null; stack: string | null; lastActiveAt: Date | null }[];
}> {
  const latestModel = sql<string | null>`(
    select ${turns.model} from ${turns}
    where ${turns.threadId} = ${threads.id}
    order by ${turns.seq} desc limit 1
  )`;
  const lastTurn = sql<"done" | "failed" | "stopped" | null>`(
    select case
      when ${turns.error} is not null then 'failed'
      when ${turns.stopReason} = 'cancelled' then 'stopped'
      when ${turns.stopReason} in ('paused', 'interrupted') then 'stopped'
      when ${inArray(turns.stopReason, [...LIMIT_STOP_REASONS])} or ${turns.stopReason} like 'error%' then 'failed'
      else 'done'
    end
    from ${turns}
    where ${turns.threadId} = ${threads.id}
    order by ${turns.seq} desc limit 1
  )`;
  const rows = await db
    .select({
      id: threads.id,
      hash: threads.hash,
      title: threads.title,
      status: threads.status,
      /** Why it waits to continue by itself (plan6): the server's memory or CPU, a restart, or a provider that failed. Null for none. */
      pausedFor: sql<"memory" | "cpu" | "restart" | "provider" | null>`case when ${threads.scheduledResume} ->> 'reason' in ('memory', 'cpu', 'restart', 'provider') then ${threads.scheduledResume} ->> 'reason' end`,
      openAsks: threads.openAsks,
      provider: threads.provider,
      profileId: threads.profileId,
      model: latestModel,
      lastTurn,
      // Background subagents outlive the turn that sent them: while any is
      // out, an idle session is still working. A busy child session counts
      // too: one sent on again by a message after a restart marked its run
      // failed is working all the same. Qualified by hand, as in
      // `runningCount` (workspaces.ts).
      activeAgents: sql<number>`(
        select count(*)::int from (
          select r."child_thread_id" as id from "agent_runs" r
          where r."parent_thread_id" = "threads"."id" and r."status" = 'running'
          union
          select c."id" from "threads" c
          where c."parent_thread_id" = "threads"."id" and c."status" in ('queued', 'running', 'cancelling', 'paused')
        ) busy
      )`,
      branch: threads.branch,
      baseBranch: threads.baseBranch,
      worktreeState: threads.worktreeState,
      settleState: threads.settleState,
      settleError: threads.settleError,
      settleConflicts: threads.settleConflicts,
      settleBaseBranch: threads.settleBaseBranch,
      mergeCommitSha: threads.mergeCommitSha,
      settledAt: threads.settledAt,
      sealed: sql<boolean>`${threads.sealedBy} is not null`,
      pinned: threads.pinned,
      archivedAt: threads.archivedAt,
      lastActivityAt: threads.lastActivityAt,
      createdAt: threads.createdAt,
      createdByUserId: threads.createdByUserId,
      projectId: projects.id,
      projectHash: projects.hash,
      projectName: projects.name,
      projectMode: projects.location,
      projectHomeNodeId: projects.homeNodeId,
      projectHomeNodeName: nodes.name,
      projectStack: projects.stack,
      projectBaseBranch: projects.defaultBranch,
      projectRepoUrl: projects.repoUrl,
    })
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    // A native project's device, by name, for the card's device chip.
    .leftJoin(nodes, eq(nodes.id, projects.homeNodeId))
    // A subagent's session is its parent's, not one of the sidebar's.
    .where(
      and(
        eq(projects.workspaceId, workspaceId),
        isNull(threads.parentThreadId),
        // An Orchestrator and the sessions it started are in their own tab (plan20).
        isNull(threads.role),
        isNull(threads.orchestratorThreadId),
        archived ? undefined : isNull(threads.archivedAt),
      ),
    )
    .orderBy(desc(threads.lastActivityAt))
    // Far more than a sidebar shows at once; the list is windowed.
    .limit(2000);

  const projectRows = await db
    .select({
      id: projects.id,
      hash: projects.hash,
      name: projects.name,
      stack: projects.stack,
      mode: projects.location,
      homeNodeId: projects.homeNodeId,
      homeNodeName: nodes.name,
      lastActiveAt: projects.lastActiveAt,
      baseBranch: projects.defaultBranch,
      repoUrl: projects.repoUrl,
    })
    .from(projects)
    .leftJoin(nodes, eq(nodes.id, projects.homeNodeId))
    .where(eq(projects.workspaceId, workspaceId));

  return {
    // Every session is listed. Hiding by title ("Task: …") also hid ordinary
    // sessions auto-titled from a first message like "# Task: …", so a
    // running session could drop out of the sidebar mid-turn.
    sessions: rows
      .map(({ projectId, projectHash, projectName, projectMode, projectHomeNodeId, projectHomeNodeName, projectStack, projectBaseBranch, projectRepoUrl, openAsks, ...row }) => ({
        ...row,
        awaiting: isAwaiting(row, openAsks),
        project: {
          id: projectId,
          hash: projectHash,
          name: projectName,
          mode: projectMode,
          homeNodeId: projectHomeNodeId,
          homeNodeName: projectHomeNodeName,
          stack: projectStack,
          baseBranch: projectBaseBranch,
          repo: repoLabel(projectRepoUrl),
        },
      })),
    projects: projectRows.map(({ repoUrl, ...row }) => ({ ...row, repo: repoLabel(repoUrl) })),
  };
}

/** A settled or archived session left with an unanswered plan is done with: nobody is asked any more. */
function isAwaiting(row: { status: string; settleState: string | null; archivedAt: Date | null }, asks: OpenAsks | null): boolean {
  const inTurn = ["queued", "running", "paused", "cancelling"].includes(row.status);
  return (inTurn || (row.settleState !== "settled" && !row.archivedAt)) && awaitsPerson(asks, inTurn);
}

/**
 * Every token a session's turns were billed for -- input, output and both
 * cache kinds, as `project_stats.tokens` counts them -- its subagents'
 * sessions included, at any depth. A turn's usage arrives when it ends, so
 * one under way is not in it yet. Null when the workspace has no such session.
 */
export async function sessionTokens(db: Database, workspaceId: string, threadId: string): Promise<number | null> {
  const [row] = await db.execute<{ found: boolean; tokens: number | string }>(sql`
    with recursive tree as (
      select th.id from threads th join projects p on p.id = th.project_id
      where th.id = ${threadId} and p.workspace_id = ${workspaceId}
      union
      select c.id from threads c join tree on c.parent_thread_id = tree.id
    )
    select
      exists (select 1 from tree) as found,
      (
        select coalesce(sum(
          (tu.usage ->> 'inputTokens')::double precision
          + (tu.usage ->> 'outputTokens')::double precision
          + (tu.usage ->> 'cacheReadInputTokens')::double precision
          + (tu.usage ->> 'cacheCreationInputTokens')::double precision
        ), 0)
        from turns tu join tree on tree.id = tu.thread_id
      ) as tokens
  `);
  return row?.found ? Number(row.tokens) : null;
}

export interface SessionRouteDeps {
  db: Database;
  principal: (request: FastifyRequest) => Promise<{ userId: string } | null>;
  /** Whether the caller is a member of the workspace (any role). */
  canView: (workspaceId: string, userId: string) => Promise<boolean>;
  /** Whether a started turn of the thread is held back by the server's limits (a tool call waits for room). */
  held?: (threadId: string) => boolean;
}

/**
 * `GET /api/workspaces/:id/sessions` for the sidebar, and the account's
 * sidebar mode (`GET`/`PUT /api/account/sidebar-mode`), mirrored from the
 * browser so a second device opens the same way.
 */
export function registerSessionRoutes(app: FastifyInstance, deps: SessionRouteDeps): void {
  app.get<{ Params: { id: string }; Querystring: { archived?: string } }>(
    "/api/workspaces/:id/sessions",
    async (request, reply) => {
      const principal = await deps.principal(request);
      if (!principal) return reply.code(401).send({ error: "unauthorized" });
      if (!z.string().uuid().safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "workspace not found" });
      }
      // Not yours and not there read the same.
      if (!(await deps.canView(request.params.id, principal.userId))) {
        return reply.code(404).send({ error: "workspace not found" });
      }
      const [workspace] = await deps.db
        .select({ name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, request.params.id))
        .limit(1);
      const listed = await listWorkspaceSessions(deps.db, request.params.id, {
        archived: request.query.archived === "1",
      });
      // A turn held back by the server's limits is open but not running:
      // queued, as its card says live (`agent.queued` with `held`).
      const held = deps.held;
      const sessions = held
        ? listed.sessions.map((session) => (session.status === "running" && held(session.id) ? { ...session, status: "queued" } : session))
        : listed.sessions;
      return { workspaceName: workspace?.name ?? null, ...listed, sessions };
    },
  );

  // Apart from the list, which is read again at every turn's end: the sum
  // over a session's turns is only made when its preview is opened.
  app.get<{ Params: { id: string; threadId: string } }>(
    "/api/workspaces/:id/sessions/:threadId/usage",
    async (request, reply) => {
      const principal = await deps.principal(request);
      if (!principal) return reply.code(401).send({ error: "unauthorized" });
      const params = z.object({ id: z.string().uuid(), threadId: z.string().uuid() }).safeParse(request.params);
      if (!params.success || !(await deps.canView(params.data.id, principal.userId))) {
        return reply.code(404).send({ error: "session not found" });
      }
      const tokens = await sessionTokens(deps.db, params.data.id, params.data.threadId);
      if (tokens === null) return reply.code(404).send({ error: "session not found" });
      return { tokens };
    },
  );

  app.get("/api/account/sidebar-mode", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const [row] = await deps.db
      .select({ mode: users.sidebarMode })
      .from(users)
      .where(eq(users.id, principal.userId))
      .limit(1);
    // "projects" was the tab Orchestrator replaced: saved before, it reads as Sessions.
    const mode = SidebarMode.safeParse(row?.mode === "projects" ? "sessions" : row?.mode);
    return { mode: mode.success ? mode.data : null };
  });

  app.put("/api/account/sidebar-mode", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const parsed = z.object({ mode: z.preprocess((mode) => (mode === "projects" ? "sessions" : mode), SidebarMode) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "mode is sessions or orchestrator" });
    await deps.db.update(users).set({ sidebarMode: parsed.data.mode }).where(eq(users.id, principal.userId));
    return { mode: parsed.data.mode };
  });
}

/**
 * Where a project's repository lives, for a label: `host/owner/name` with no
 * scheme, credentials or `.git`. Null for a project with no remote.
 */
export function repoLabel(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`.replace(/\.git$/, "").replace(/\/$/, "");
  } catch {
    // scp-style `git@host:owner/name.git`
    const match = /^[^@\s]+@([^:\s]+):(.+?)(?:\.git)?$/.exec(url);
    return match ? `${match[1]}/${match[2]}` : null;
  }
}
