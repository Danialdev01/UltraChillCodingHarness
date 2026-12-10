import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerGateway, upstreamCall, type Upstream } from "./gateway.js";
import { DOCKER_TOKEN_HEADER, mintDockerToken } from "./token.js";

const SECRET = "g".repeat(40);
const P1 = "11111111-1111-4111-8111-111111111111";

let daemon: Server;
let gatewayServer: Server;
let gateway: Upstream;
const seen: { method: string; url: string; body: string; token: string | undefined }[] = [];

const containers: Record<string, { Id: string; Labels: Record<string, string> }> = {
  mine: { Id: "mine", Labels: { "ucch.project": P1 } },
  theirs: { Id: "theirs", Labels: { "ucch.project": "22222222-2222-4222-8222-222222222222" } },
  ucch: { Id: "ucch", Labels: { "com.docker.compose.project": "ucch" } },
};

beforeAll(async () => {
  daemon = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, body: Buffer.concat(chunks).toString(), token: req.headers[DOCKER_TOKEN_HEADER] as string | undefined });
      const inspect = req.url!.match(/^\/containers\/([^/]+)\/json$/);
      if (inspect) {
        const c = containers[inspect[1]!];
        if (!c) return res.writeHead(404).end("{}");
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ Id: c.Id, Config: { Labels: c.Labels } }));
      }
      if (req.url!.startsWith("/v1.47/containers/json")) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Object.values(containers)));
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
  const upstream = { host: "127.0.0.1", port: (daemon.address() as AddressInfo).port };
  gatewayServer = new DockerGateway({
    secret: SECRET,
    upstream,
    workspaceRoot: "/data/workspaces",
    dataRoot: "/data",
    hostDataPath: () => "/host/data",
    locked: () => ({ ids: new Set(), composeProject: "ucch" }),
    realpath: (p) => p,
  }).listen(0, "127.0.0.1");
  await new Promise<void>((r) => gatewayServer.once("listening", r));
  gateway = { host: "127.0.0.1", port: (gatewayServer.address() as AddressInfo).port };
});

afterAll(() => {
  daemon.close();
  gatewayServer.close();
});

const agentToken = mintDockerToken(SECRET, { role: "agent", projectId: P1, threadId: "t1", memoryMb: 1024, cpus: 1 });
const adminToken = mintDockerToken(SECRET, { role: "admin" });
const call = (method: string, path: string, body?: unknown, token: string | null = agentToken) =>
  upstreamCall(gateway, method, path, body, token ? { [DOCKER_TOKEN_HEADER]: token } : {});

describe("DockerGateway", () => {
  it("refuses a request without a valid token, and never forwards it", async () => {
    const before = seen.length;
    expect((await call("GET", "/v1.47/containers/json", undefined, null)).status).toBe(401);
    expect((await call("GET", "/v1.47/containers/json", undefined, "nope.nope")).status).toBe(401);
    expect(seen.length).toBe(before);
  });

  it("lists only the project's containers for an agent, all for the admin", async () => {
    const mine = JSON.parse((await call("GET", "/v1.47/containers/json?all=1")).body.toString()) as { Id: string }[];
    expect(mine.map((c) => c.Id)).toEqual(["mine"]);
    const all = JSON.parse((await call("GET", "/v1.47/containers/json?all=1", undefined, adminToken)).body.toString()) as { Id: string }[];
    expect(all).toHaveLength(3);
  });

  it("labels, caps and rewrites a create, and strips the token before the daemon", async () => {
    const answer = await call("POST", "/v1.47/containers/create?name=web", { Image: "nginx", HostConfig: { Binds: [`/data/workspaces/${P1}/site:/usr/share/nginx/html`] } });
    expect(answer.status).toBe(200);
    const forwarded = seen.at(-1)!;
    expect(forwarded.url).toBe("/v1.47/containers/create?name=web");
    expect(forwarded.token).toBeUndefined();
    const body = JSON.parse(forwarded.body) as { Labels: Record<string, string>; HostConfig: Record<string, unknown> };
    expect(body.Labels).toMatchObject({ "ucch.project": P1, "ucch.thread": "t1", "ucch.managed": "true" });
    expect(body.HostConfig).toMatchObject({ Memory: 1024 * 1024 * 1024, NanoCpus: 1e9, Binds: [`/host/data/workspaces/${P1}/site:/usr/share/nginx/html`] });
  });

  it("refuses a privileged create with the reason", async () => {
    const answer = await call("POST", "/v1.47/containers/create", { Image: "x", HostConfig: { Privileged: true } });
    expect(answer.status).toBe(403);
    expect(answer.body.toString()).toContain("privileged");
  });

  it("hides other projects' containers and locks UCCH's own", async () => {
    expect((await call("POST", "/v1.47/containers/mine/stop")).status).toBe(200);
    expect((await call("POST", "/v1.47/containers/theirs/stop")).status).toBe(404);
    expect((await call("GET", "/v1.47/containers/theirs/logs")).status).toBe(404);
    expect((await call("POST", "/v1.47/containers/ucch/stop", undefined, adminToken)).status).toBe(403);
    expect((await call("GET", "/v1.47/containers/ucch/logs", undefined, adminToken)).status).toBe(200);
  });

  it("refuses endpoints outside the allowed set", async () => {
    expect((await call("POST", "/v1.47/swarm/init", {})).status).toBe(403);
    expect((await call("POST", "/v1.47/containers/prune")).status).toBe(403);
  });
});
