import { and, eq, exists } from "drizzle-orm";
import { projects, workspaceMembers, type Database } from "@ucch/db";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hasLocalSecret, LOCAL_SECRET_HEADER } from "../native-shell.js";
import type { DeviceRouteDeps } from "./device-routes.js";

function owner(db: Database, userId: string) {
  return exists(db.select({ id: workspaceMembers.workspaceId }).from(workspaceMembers).where(and(
    eq(workspaceMembers.workspaceId, projects.workspaceId),
    eq(workspaceMembers.userId, userId),
    eq(workspaceMembers.role, "owner"),
  )));
}

/** A standalone device stub has no main workspace. If main also holds a
 * project row, never let a device stub override its mode or permissions. */
export async function permitsRemoteProject(db: Database, userId: string, nodeId: string, projectId: string) {
  const [row] = await db.select({
    location: projects.location, home: projects.homeNodeId, enabled: projects.remoteControl,
    ownsWorkspace: owner(db, userId),
  }).from(projects).where(eq(projects.id, projectId));
  return !row || (row.location === "native" && row.home === nodeId && row.enabled && row.ownsWorkspace === true);
}

/** Consent is changed inside the desktop only. Main consumes the flag
 * published by the personal node through projects.stub. */
export function registerRemoteProjectSettings(app: FastifyInstance, deps: {
  principal: DeviceRouteDeps["principal"];
  secret: string;
  setting(userId: string, hash: string, enabled?: boolean): Promise<boolean | undefined>;
}) {
  app.route<{ Params: { hash: string } }>({
    method: ["GET", "PATCH"],
    url: "/api/projects/:hash/remote-control",
    async handler(req, reply) {
      reply.header("Cache-Control", "no-store");
      if (!deps.secret || !hasLocalSecret(deps.secret, req.headers[LOCAL_SECRET_HEADER])) {
        return reply.code(403).send({ error: "desktop only" });
      }
      const p = await deps.principal(req);
      if (!p) return reply.code(401).send({ error: "unauthorized" });
      if (p.pending || p.apiKey || !p.scopes.includes("write") || !p.scopes.includes("exec")) {
        return reply.code(403).send({ error: "forbidden" });
      }
      let next: boolean | undefined;
      if (req.method === "PATCH") {
        const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(req.body);
        if (!parsed.success) return reply.code(400).send({ error: "expected enabled flag" });
        next = parsed.data.enabled;
      }
      const enabled = await deps.setting(p.userId, req.params.hash, next);
      if (enabled === undefined) return reply.code(404).send({ error: "native project not found" });
      return { enabled };
    },
  });
}

/** Off for now: local projects are not shown on the web, so asking for it on leaves it off. */
export function remoteProjectSetting(db: Database) {
  return async (userId: string, hash: string, enabled?: boolean) => {
    const eligible = and(eq(projects.hash, hash), eq(projects.location, "native"), owner(db, userId));
    const fields = { enabled: projects.remoteControl };
    const [row] = enabled === undefined
      ? await db.select(fields).from(projects).where(eligible)
      : await db.update(projects).set({ remoteControl: false }).where(eligible).returning(fields);
    return row?.enabled;
  };
}
