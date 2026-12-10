import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { DockerContainer } from "@ucch/protocol";
import { registerDockerRoutes } from "./docker-routes.js";
import { DockerActionError, type DockerMonitor } from "./docker/monitor.js";

const container = (over: Partial<DockerContainer>): DockerContainer => ({
  id: "c1",
  name: "c1",
  image: "x",
  state: "running",
  status: "Up",
  createdAt: "2026-12-10T00:00:00Z",
  startedAt: "2026-12-10T00:00:00Z",
  cpuPercent: 1,
  memoryBytes: 1,
  memoryLimitBytes: 2,
  ports: [],
  source: "project",
  projectId: "p1",
  threadId: null,
  userId: null,
  composeProject: null,
  locked: false,
  ...over,
});

function app(options: { admin: boolean; monitor?: Partial<DockerMonitor> | null; signedIn?: boolean }) {
  const actions: string[] = [];
  const monitor =
    options.monitor === null
      ? null
      : ({
          list: async () => ({ connected: true, containers: [container({}), container({ id: "c2", projectId: "p2" })] }),
          forProject: async (projectId: string) => ({ connected: true, containers: [container({ projectId })] }),
          action: async (id: string, action: string) => {
            if (id === "locked") throw new DockerActionError("UCCH's own", 409);
            actions.push(`${action} ${id}`);
          },
          logs: async () => "hello\n",
          ...options.monitor,
        } as unknown as DockerMonitor);
  const server = Fastify();
  server.decorateRequest("cookies", null as never);
  registerDockerRoutes(server, {
    monitor,
    principalFor: async () => (options.signedIn === false ? null : { userId: "u1" }),
    isAdmin: async () => options.admin,
    projectFor: async (hash) => (hash === "h1" ? { id: "p1" } : null),
  });
  return { server, actions };
}

describe("docker routes", () => {
  it("lists every container for an admin, and refuses anyone else", async () => {
    const admin = app({ admin: true });
    const res = await admin.server.inject({ method: "GET", url: "/api/server/docker/containers" });
    expect(res.json()).toMatchObject({ connected: true, canControl: true, containers: [{ id: "c1" }, { id: "c2" }] });
    expect((await app({ admin: false }).server.inject({ method: "GET", url: "/api/server/docker/containers" })).statusCode).toBe(403);
    expect((await app({ admin: true, signedIn: false }).server.inject({ method: "GET", url: "/api/server/docker/containers" })).statusCode).toBe(401);
  });

  it("lets only an admin act on a container, never on a locked one", async () => {
    const { server, actions } = app({ admin: true });
    expect((await server.inject({ method: "POST", url: "/api/server/docker/containers/c1/restart" })).statusCode).toBe(200);
    expect(actions).toEqual(["restart c1"]);
    expect((await server.inject({ method: "POST", url: "/api/server/docker/containers/locked/stop" })).statusCode).toBe(409);
    expect((await server.inject({ method: "POST", url: "/api/server/docker/containers/c1/explode" })).statusCode).toBe(400);
    expect((await app({ admin: false }).server.inject({ method: "POST", url: "/api/server/docker/containers/c1/stop" })).statusCode).toBe(403);
  });

  it("shows a project's containers to whoever can open it, controls only to an admin", async () => {
    const member = app({ admin: false });
    const res = await member.server.inject({ method: "GET", url: "/api/projects/h1/docker/containers" });
    expect(res.json()).toMatchObject({ canControl: false, containers: [{ projectId: "p1" }] });
    expect((await member.server.inject({ method: "GET", url: "/api/projects/nope/docker/containers" })).statusCode).toBe(404);
  });

  it("says Docker is not connected when the gateway is not configured", async () => {
    const { server } = app({ admin: true, monitor: null });
    expect((await server.inject({ method: "GET", url: "/api/server/docker/containers" })).json()).toMatchObject({ connected: false, containers: [] });
    expect((await server.inject({ method: "POST", url: "/api/server/docker/containers/c1/stop" })).statusCode).toBe(503);
  });

  it("reads logs for an admin", async () => {
    const { server } = app({ admin: true });
    expect((await server.inject({ method: "GET", url: "/api/server/docker/containers/c1/logs?tail=50" })).json()).toEqual({ logs: "hello\n" });
  });
});
