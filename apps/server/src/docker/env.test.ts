import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { terminalEnv } from "../terminals.js";
import { dockerEnvFor } from "./env.js";
import { DOCKER_TOKEN_HEADER, verifyDockerToken } from "./token.js";

const SECRET = "e".repeat(40);

describe("dockerEnvFor", () => {
  it("points Docker at the gateway with a token naming the project and session", () => {
    const root = mkdtempSync(join(tmpdir(), "ucch-docker-"));
    const env = dockerEnvFor({ gatewayUrl: "tcp://docker-gateway:2375", secret: SECRET, root, caller: { role: "agent", projectId: "p1", threadId: "t1", memoryMb: 2048, cpus: 2 } });
    expect(env.DOCKER_HOST).toBe("tcp://docker-gateway:2375");
    const config = JSON.parse(readFileSync(join(env.DOCKER_CONFIG!, "config.json"), "utf8")) as { HttpHeaders: Record<string, string> };
    expect(verifyDockerToken(SECRET, config.HttpHeaders[DOCKER_TOKEN_HEADER])).toEqual({ role: "agent", projectId: "p1", threadId: "t1", memoryMb: 2048, cpus: 2 });
    expect(statSync(join(env.DOCKER_CONFIG!, "config.json")).mode & 0o077).toBe(0);
  });

  it("keeps what else the config holds (a docker login), and drops a context", () => {
    const root = mkdtempSync(join(tmpdir(), "ucch-docker-"));
    const first = dockerEnvFor({ gatewayUrl: "http://gw:2375", secret: SECRET, root, caller: { role: "agent", projectId: "p1" } });
    const file = join(first.DOCKER_CONFIG!, "config.json");
    writeFileSync(file, JSON.stringify({ auths: { "ghcr.io": { auth: "x" } }, currentContext: "elsewhere" }));
    dockerEnvFor({ gatewayUrl: "http://gw:2375", secret: SECRET, root, caller: { role: "agent", projectId: "p1" } });
    const config = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(config.auths).toEqual({ "ghcr.io": { auth: "x" } });
    expect(config.currentContext).toBeUndefined();
    expect(first.DOCKER_HOST).toBe("tcp://gw:2375");
  });
});

describe("terminalEnv and Docker", () => {
  it("never passes on the gateway secret or the server's own Docker settings", () => {
    const env = terminalEnv({ PATH: "/bin", DOCKER_GATEWAY_SECRET: "s", DOCKER_HOST: "unix:///var/run/docker.sock", DOCKER_CONTEXT: "x", DOCKER_CONFIG: "/root/.docker" });
    expect(env.DOCKER_GATEWAY_SECRET).toBeUndefined();
    expect(env.DOCKER_HOST).toBeUndefined();
    expect(env.DOCKER_CONTEXT).toBeUndefined();
    expect(env.DOCKER_CONFIG).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });
});
