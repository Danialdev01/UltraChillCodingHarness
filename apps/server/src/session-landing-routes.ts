import type { FastifyInstance, FastifyReply } from "fastify";
import { GitLandBody, GitLandingBranchBody, GitLandingFixBody, type GitLandingResult, type GitStatus } from "@ucch/protocol";
import { GitError } from "./git-exec.js";
import { GitRefError } from "./git.js";
import { SettleRefusedError } from "./project-git.js";
import { SessionLanding } from "./session-landing.js";
import type { SessionRecord } from "./session-lifecycle.js";
import type { ProjectSummary } from "./workspaces.js";

type LandingRequest = { cookies: Record<string, string | undefined>; params: { hash: string }; query?: unknown };

const STAFF_ONLY_MERGES = "This session works for the Orchestrator, so its work can only be merged into its own branch for now.";

export interface SessionLandingRouteDeps {
  landing: SessionLanding;
  /** The caller's project for `:hash`, or null. */
  projectFor(request: LandingRequest): Promise<ProjectSummary | null>;
  canWrite(project: ProjectSummary): boolean;
  /** The session `?session=` names by its folder; `hash` picks one of several that share it. */
  sessionFor(projectId: string, tree: string, hash?: string): Promise<SessionRecord | null>;
  userFor(request: LandingRequest): Promise<string | null>;
  /** The folder's status, read again after a change. */
  fresh(session: SessionRecord): Promise<GitStatus>;
  /** Pushes a branch of the project, and says so. */
  push(project: ProjectSummary, branch: string): Promise<void>;
}

/**
 * A session's work and the branch it is for, under
 * `/api/projects/:hash/git/landing?session=`. Reading changes nothing;
 * everything else needs the right to change the project.
 */
export function registerSessionLandingRoutes(app: FastifyInstance, deps: SessionLandingRouteDeps): void {
  const { landing } = deps;
  const url = "/api/projects/:hash/git/landing";
  type Route = { Params: { hash: string }; Querystring: unknown; Body: unknown };

  /** The project and session of a request, or null with the refusal sent. */
  async function target(request: LandingRequest, reply: FastifyReply, write: boolean, hash?: string): Promise<{ project: ProjectSummary; session: SessionRecord } | null> {
    const refuse = (code: number, error: string) => {
      void reply.code(code).send({ error });
      return null;
    };
    const project = await deps.projectFor(request);
    if (!project) return refuse(404, "project not found");
    if (write && !deps.canWrite(project)) return refuse(403, "you cannot change this project");
    const query = request.query as { session?: unknown } | undefined;
    const session = typeof query?.session === "string" ? await deps.sessionFor(project.id, query.session, hash) : null;
    if (!session) return refuse(404, "session not found");
    if (!SessionLanding.applies(session)) return refuse(409, "this session works in the project's own folder, so there is nothing to merge");
    return { project, session };
  }

  async function change(reply: FastifyReply, session: SessionRecord, work: () => Promise<unknown>): Promise<GitLandingResult | FastifyReply> {
    // Its Orchestrator keeps track of this work: on another branch, or pushed, it would lose it.
    if (await landing.staff(session)) return reply.code(409).send({ error: STAFF_ONLY_MERGES });
    return perform(reply, session, work);
  }

  async function perform(reply: FastifyReply, session: SessionRecord, work: () => Promise<unknown>): Promise<GitLandingResult | FastifyReply> {
    try {
      await work();
    } catch (error) {
      if (error instanceof GitRefError) return reply.code(400).send({ error: error.message });
      if (error instanceof SettleRefusedError) return reply.code(409).send({ error: error.message });
      if (error instanceof GitError) return reply.code(409).send({ error: error.stderr.trim() || error.message });
      throw error;
    }
    const status = await deps.fresh(session);
    // It may work for another branch now.
    const now = (await deps.sessionFor(session.projectId, session.hash)) ?? session;
    return { landing: await landing.state(now), status };
  }

  app.get<Route>(url, async (request, reply) => {
    const found = await target(request, reply, false);
    return found ? landing.state(found.session) : reply;
  });

  app.post<Route>(url, async (request, reply) => {
    const body = GitLandBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    const found = await target(request, reply, true);
    if (!found) return reply;
    // The button on staff work. Pressed twice, the second finds it merged and does nothing.
    if (body.data.byPerson) return perform(reply, found.session, () => landing.mergeStaff(found.session));
    if (body.data.update) return change(reply, found.session, () => landing.land(found.session, { update: true }));
    // Opening the changes asks for this: for staff work it only answers how it stands.
    return perform(reply, found.session, () => landing.land(found.session));
  });

  app.post<Route>(`${url}/branch`, async (request, reply) => {
    const body = GitLandingBranchBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "a branch name is required" });
    const found = await target(request, reply, true);
    if (!found) return reply;
    return change(reply, found.session, () => (body.data.create ? landing.saveAs(found.session, body.data.name) : landing.switchTo(found.session, body.data.name)));
  });

  app.post<Route>(`${url}/fix`, async (request, reply) => {
    const body = GitLandingFixBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "bad request" });
    const userId = await deps.userFor(request);
    if (!userId) return reply.code(401).send({ error: "unauthorized" });
    const found = await target(request, reply, true, body.data.session);
    if (!found) return reply;
    return change(reply, found.session, () => landing.fix(found.session, userId));
  });

  app.post<Route>(`${url}/push`, async (request, reply) => {
    const found = await target(request, reply, true);
    if (!found) return reply;
    return change(reply, found.session, async () => deps.push(found.project, (await landing.state(found.session)).branch));
  });
}
