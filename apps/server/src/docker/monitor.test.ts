import { describe, expect, it } from "vitest";
import { attribute, cpuPercentOf, demuxLogs, DockerMonitor, memoryOf } from "./monitor.js";
import { DOCKER_TOKEN_HEADER, verifyDockerToken } from "./token.js";
import type { upstreamCall } from "./gateway.js";

const SECRET = "k".repeat(40);

function fakeDaemon(routes: Record<string, unknown>, calls: string[] = []): typeof upstreamCall {
  return async (_up, method, path, _body, headers) => {
    calls.push(`${method} ${path}`);
    expect(verifyDockerToken(SECRET, headers?.[DOCKER_TOKEN_HEADER])).toEqual({ role: "admin" });
    const key = `${method} ${path}`;
    if (!(key in routes)) return { status: 404, headers: {}, body: Buffer.from("{}") };
    const value = routes[key];
    return { status: 200, headers: {}, body: Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)) };
  };
}

const list = [
  { Id: "self1", Names: ["/ucch-ucch-1"], Image: "ucch", State: "running", Status: "Up", Created: 1, Labels: { "com.docker.compose.project": "ucch" } },
  {
    Id: "pg1",
    Names: ["/ucch-pg-dev"],
    Image: "postgres:16",
    State: "running",
    Status: "Up 3 hours",
    Created: 2,
    Labels: { "ucch.managed": "true", "ucch.project": "p1", "ucch.thread": "t1" },
    Ports: [{ IP: "0.0.0.0", PrivatePort: 5432, PublicPort: 5432, Type: "tcp" }],
  },
  { Id: "old1", Names: ["/stray"], Image: "node", State: "exited", Status: "Exited (0)", Created: 3, Labels: {} },
  { Id: "gw1", Names: ["/docker-gateway"], Image: "ucch", State: "exited", Status: "Exited (0)", Created: 4, Labels: {}, Mounts: [{ Type: "volume", Name: "ucch-data" }] },
];

const stats = {
  cpu_stats: { cpu_usage: { total_usage: 2_000 }, system_cpu_usage: 20_000, online_cpus: 4 },
  precpu_stats: { cpu_usage: { total_usage: 1_000 }, system_cpu_usage: 10_000 },
  memory_stats: { usage: 3_000, limit: 10_000, stats: { inactive_file: 1_000 } },
};

const routes = {
  "GET /containers/json?all=1": list,
  "GET /containers/self1/json": {
    Id: "self1",
    State: { StartedAt: "2026-12-10T00:00:00Z" },
    Config: { Labels: { "com.docker.compose.project": "ucch" } },
    Mounts: [{ Type: "volume", Name: "ucch-data", Destination: "/data" }],
  },
  "GET /containers/pg1/json": { Id: "pg1", State: { StartedAt: "2026-12-10T01:00:00Z" }, Config: { Labels: {} } },
  "GET /containers/self1/stats?stream=false": stats,
  "GET /containers/pg1/stats?stream=false": stats,
  "POST /containers/pg1/stop?t=10": {},
};

describe("DockerMonitor", () => {
  it("lists containers with attribution, stats and UCCH's own locked", async () => {
    const monitor = new DockerMonitor({ gatewayUrl: "tcp://gw:2375", secret: SECRET, workspaceRoot: "/data/workspaces", self: "self1", call: fakeDaemon(routes) });
    const result = await monitor.list();
    expect(result.connected).toBe(true);
    const byId = Object.fromEntries(result.containers.map((c) => [c.id, c]));
    expect(byId.self1).toMatchObject({ locked: true, source: "ucch" });
    expect(byId.pg1).toMatchObject({
      locked: false,
      source: "session",
      projectId: "p1",
      threadId: "t1",
      name: "ucch-pg-dev",
      cpuPercent: 40,
      memoryBytes: 2_000,
      memoryLimitBytes: 10_000,
      startedAt: "2026-12-10T01:00:00Z",
      ports: ["0.0.0.0:5432->5432/tcp"],
    });
    expect(byId.old1).toMatchObject({ source: "host", startedAt: null, cpuPercent: null });
    expect(byId.gw1).toMatchObject({ locked: true, source: "ucch" });
    expect((await monitor.forProject("p1")).containers.map((c) => c.id)).toEqual(["pg1"]);
  });

  it("refuses to touch a locked container or remove a running one", async () => {
    const monitor = new DockerMonitor({ gatewayUrl: "tcp://gw:2375", secret: SECRET, workspaceRoot: "/data/workspaces", self: "self1", call: fakeDaemon(routes) });
    await expect(monitor.action("self1", "stop")).rejects.toMatchObject({ status: 409 });
    await expect(monitor.action("pg1", "remove")).rejects.toMatchObject({ status: 409 });
  });

  it("stops what a session started", async () => {
    const calls: string[] = [];
    const monitor = new DockerMonitor({ gatewayUrl: "tcp://gw:2375", secret: SECRET, workspaceRoot: "/data/workspaces", self: "self1", call: fakeDaemon(routes, calls) });
    expect(await monitor.stopThread("t1")).toBe(1);
    expect(calls).toContain("POST /containers/pg1/stop?t=10");
  });

  it("reports a gateway that does not answer", async () => {
    const monitor = new DockerMonitor({
      gatewayUrl: "tcp://gw:2375",
      secret: SECRET,
      workspaceRoot: "/data/workspaces",
      call: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(await monitor.list()).toMatchObject({ connected: false, containers: [] });
  });
});

describe("helpers", () => {
  it("reads CPU and memory as docker stats does", () => {
    expect(cpuPercentOf(stats)).toBe(40);
    expect(cpuPercentOf({})).toBeNull();
    expect(memoryOf(stats)).toEqual({ used: 2_000, limit: 10_000 });
  });

  it("demultiplexes log frames, and leaves TTY output as it is", () => {
    const frame = (stream: number, text: string) => {
      const body = Buffer.from(text);
      const head = Buffer.alloc(8);
      head[0] = stream;
      head.writeUInt32BE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    expect(demuxLogs(Buffer.concat([frame(1, "out\n"), frame(2, "err\n")]))).toBe("out\nerr\n");
    expect(demuxLogs(Buffer.from("plain tty output\n"))).toBe("plain tty output\n");
  });

  it("attributes an unlabelled compose stack to the project its folder is in", () => {
    expect(attribute({ "com.docker.compose.project.working_dir": "/data/workspaces/22222222-2222-4222-8222-222222222222" }, false, "/data/workspaces")).toMatchObject({ source: "project", projectId: "22222222-2222-4222-8222-222222222222" });
    expect(attribute({}, false, "/data/workspaces").source).toBe("host");
  });
});
