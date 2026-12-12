import type { FastifyInstance } from "fastify";
import { DOCKER_CONTAINER_ACTIONS, type DockerContainer, type DockerContainerAction, type DockerContainersView } from "@ucch/protocol";
import { DockerActionError, type DockerMonitor } from "./docker/monitor.js";

/**
 * Docker containers on the host (documentation/architecture.md, "Docker
 * gateway"):
 *
 * - `GET /api/server/docker/containers`: every one, for a server admin
 *   (Admin → Servers).
 * - `POST /api/server/docker/containers/:id/:action`: start, stop, restart
 *   or remove one; admins only, never UCCH's own.
 * - `GET /api/server/docker/containers/:id/logs`: its last lines; admins only.
 * - `GET /api/projects/:hash/docker/containers`: one project's, for anyone
 *   who can open the project (the session sidebar). Controls are an admin's.
 */
export interface DockerRouteDeps {
  /** Null when the gateway is not configured. */
  monitor: DockerMonitor | null;
  principalFor(cookies: Record<string, string | undefined>): Promise<{ userId: string } | null>;
  isAdmin(userId: string): Promise<boolean>;
  /** The project a hash names, when the user can open it. */
  projectFor(hash: string, userId: string): Promise<{ id: string } | null>;
  /** Names each container's project and session (`docker/describe.ts`). */
  describe?(containers: DockerContainer[]): Promise<DockerContainer[]>;
}

const NOT_CONFIGURED = "Docker is not connected: the Docker gateway is not configured on this server (DOCKER_GATEWAY_URL and DOCKER_GATEWAY_SECRET).";
const CONTAINER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function registerDockerRoutes(app: FastifyInstance, deps: DockerRouteDeps): void {
  const described = async (containers: DockerContainer[]) => (deps.describe ? deps.describe(containers) : containers);
  const admin = async (cookies: Record<string, string | undefined>) => {
    const principal = await deps.principalFor(cookies);
    if (!principal) return { status: 401 as const };
    if (!(await deps.isAdmin(principal.userId))) return { status: 403 as const };
    return { status: 200 as const, userId: principal.userId };
  };

  app.get("/api/server/docker/containers", async (request, reply) => {
    const who = await admin(request.cookies);
    if (who.status !== 200) return reply.code(who.status).send({ error: who.status === 401 ? "unauthorized" : "only a server admin can see the server's containers" });
    if (!deps.monitor) return { connected: false, reason: NOT_CONFIGURED, containers: [], canControl: true } satisfies DockerContainersView;
    const result = await deps.monitor.list();
    return { ...result, containers: await described(result.containers), canControl: true } satisfies DockerContainersView;
  });

  app.post<{ Params: { id: string; action: string } }>("/api/server/docker/containers/:id/:action", async (request, reply) => {
    const who = await admin(request.cookies);
    if (who.status !== 200) return reply.code(who.status).send({ error: who.status === 401 ? "unauthorized" : "only a server admin can control containers" });
    const { id, action } = request.params;
    if (!CONTAINER_ID.test(id)) return reply.code(400).send({ error: "invalid container id" });
    if (!DOCKER_CONTAINER_ACTIONS.includes(action as DockerContainerAction)) return reply.code(400).send({ error: "unknown action" });
    if (!deps.monitor) return reply.code(503).send({ error: NOT_CONFIGURED });
    try {
      await deps.monitor.action(id, action as DockerContainerAction);
    } catch (error) {
      if (error instanceof DockerActionError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
    request.log.info({ userId: who.userId, container: id, action }, "docker container action");
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { tail?: string } }>("/api/server/docker/containers/:id/logs", async (request, reply) => {
    const who = await admin(request.cookies);
    if (who.status !== 200) return reply.code(who.status).send({ error: who.status === 401 ? "unauthorized" : "only a server admin can read container logs" });
    if (!CONTAINER_ID.test(request.params.id)) return reply.code(400).send({ error: "invalid container id" });
    if (!deps.monitor) return reply.code(503).send({ error: NOT_CONFIGURED });
    const tail = Number(request.query.tail ?? 200);
    try {
      return { logs: await deps.monitor.logs(request.params.id, Number.isFinite(tail) ? tail : 200) };
    } catch (error) {
      if (error instanceof DockerActionError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });

  app.get<{ Params: { hash: string }; Querystring: { thread?: string } }>("/api/projects/:hash/docker/containers", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const project = await deps.projectFor(request.params.hash, principal.userId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const canControl = await deps.isAdmin(principal.userId);
    if (!deps.monitor) return { connected: false, reason: NOT_CONFIGURED, containers: [], canControl } satisfies DockerContainersView;
    const thread = request.query.thread;
    const result = await deps.monitor.forProject(project.id, thread && /^[0-9a-f-]{36}$/i.test(thread) ? thread : undefined);
    return { ...result, containers: await described(result.containers), canControl } satisfies DockerContainersView;
  });
}
