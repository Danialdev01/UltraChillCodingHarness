import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { readAgentSettings, ServerCodeIndexSettingsPatch, type ServerCodeIndexView, type WorkspacePermission } from "@ucch/protocol";
import { eq } from "drizzle-orm";
import { workspaces, type Database } from "@ucch/db";
import { isServerAdmin, type ServerSettingsStore } from "../server-settings-routes.js";
import { projectInWorkspace, type CodeIndexService } from "./service.js";

type Principal = { userId: string };

export interface CodeIndexRouteDeps {
  db: Database;
  service: CodeIndexService;
  store: ServerSettingsStore;
  adminEmails: readonly string[];
  principalFor(cookies: Record<string, string | undefined>): Promise<Principal | null>;
  workspaceAllows(workspaceId: string, userId: string, permission: WorkspacePermission): Promise<boolean>;
}

const Reindex = z.object({ projectId: z.string().uuid().optional() }).strict();

/**
 * The code index's HTTP surface (plan7 §7).
 *
 *   GET   /api/workspaces/:id/code-index          the workspace's index status (anyone who sees it)
 *   POST  /api/workspaces/:id/code-index/reindex  one project, or all (`project.write`)
 *   GET   /api/workspaces/:id/code-index/links    cross-project links (anyone who sees it)
 *   GET   /api/server/code-index                  the admin card (anyone signed in)
 *   PATCH /api/server/code-index                  its settings (a server admin)
 *
 * A workspace the caller cannot see is a 404, as everywhere else.
 */
export function registerCodeIndexRoutes(app: FastifyInstance, deps: CodeIndexRouteDeps): void {
  async function allowed(
    request: { cookies: Record<string, string | undefined> },
    reply: FastifyReply,
    workspaceId: string,
    permission: WorkspacePermission,
  ): Promise<Principal | null> {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) {
      void reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (!(await deps.workspaceAllows(workspaceId, principal.userId, "workspace.view"))) {
      void reply.code(404).send({ error: "workspace not found" });
      return null;
    }
    if (permission !== "workspace.view" && !(await deps.workspaceAllows(workspaceId, principal.userId, permission))) {
      void reply.code(403).send({ error: "your role in this workspace cannot do that" });
      return null;
    }
    return principal;
  }

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/code-index", async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return reply;
    const status = await deps.service.workspaceStatus(request.params.id);
    if (!status) return reply.code(404).send({ error: "workspace not found" });
    return status;
  });

  app.post<{ Params: { id: string } }>("/api/workspaces/:id/code-index/reindex", async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "project.write"))) return reply;
    const parsed = Reindex.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid body" });
    const unavailable = deps.service.unavailable();
    if (unavailable) return reply.code(409).send({ error: `The code index is unavailable: ${unavailable}.` });
    const [workspace] = await deps.db
      .select({ agentSettings: workspaces.agentSettings })
      .from(workspaces)
      .where(eq(workspaces.id, request.params.id))
      .limit(1);
    if (!workspace) return reply.code(404).send({ error: "workspace not found" });
    if (!readAgentSettings(workspace.agentSettings).codeIndex.enabled) {
      return reply.code(409).send({ error: "The code index is off in this workspace." });
    }
    const { projectId } = parsed.data;
    if (projectId) {
      if (!(await projectInWorkspace(deps.db, projectId, request.params.id))) return reply.code(404).send({ error: "project not found" });
      await deps.service.index(projectId, "manual");
    } else {
      await deps.service.indexWorkspace(request.params.id, "manual");
    }
    return deps.service.workspaceStatus(request.params.id);
  });

  app.get<{ Params: { id: string } }>("/api/workspaces/:id/code-index/links", async (request, reply) => {
    if (!(await allowed(request, reply, request.params.id, "workspace.view"))) return reply;
    const status = await deps.service.workspaceStatus(request.params.id);
    if (!status) return reply.code(404).send({ error: "workspace not found" });
    if (!status.available || !status.enabled || !status.linkProjects || !status.linkable) return { links: [], truncated: false };
    try {
      return await deps.service.links(request.params.id);
    } catch (error) {
      return reply.code(503).send({ error: `The code index could not answer: ${error instanceof Error ? error.message : String(error)}` });
    }
  });

  const view = async (userId: string): Promise<ServerCodeIndexView> => ({
    settings: deps.store.codeIndex,
    canEdit: await isServerAdmin(deps.db, deps.adminEmails, userId),
    live: await deps.service.live(),
  });

  app.get("/api/server/code-index", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    return view(principal.userId);
  });

  app.patch("/api/server/code-index", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const parsed = ServerCodeIndexSettingsPatch.strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid settings" });
    if (!(await isServerAdmin(deps.db, deps.adminEmails, principal.userId))) {
      return reply.code(403).send({ error: "only a server admin can change the code index" });
    }
    await deps.store.setCodeIndex(parsed.data);
    return view(principal.userId);
  });
}
