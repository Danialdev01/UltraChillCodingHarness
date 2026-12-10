import { describe, expect, it } from "vitest";
import {
  checkBuild,
  checkCreate,
  checkExec,
  checkVolumeCreate,
  isLocked,
  LABEL,
  ownedBy,
  rewriteBindSource,
  routeOf,
  stripVersion,
  volumesOf,
  type PolicyContext,
} from "./policy.js";
import { mintDockerToken, verifyDockerToken, type DockerCaller } from "./token.js";
import { realpathExisting } from "./gateway.js";

const agent: DockerCaller = { role: "agent", projectId: "p1", threadId: "t1", userId: "u1", memoryMb: 2048, cpus: 2 };
const admin: DockerCaller = { role: "admin" };

const ctx = (over: Partial<PolicyContext> = {}): PolicyContext => ({
  projectRoots: ["/data/workspaces/p1", "/data/workspaces/.worktrees/p1"],
  dataRoot: "/data",
  hostDataPath: "/var/lib/docker/volumes/ucch_ucch-data/_data",
  realpath: (p) => p,
  ...over,
});

describe("docker tokens", () => {
  const secret = "s".repeat(40);

  it("round-trips a caller", () => {
    expect(verifyDockerToken(secret, mintDockerToken(secret, agent))).toEqual(agent);
    expect(verifyDockerToken(secret, mintDockerToken(secret, admin))).toEqual(admin);
  });

  it("refuses a token signed with another secret, tampered, or malformed", () => {
    const token = mintDockerToken(secret, agent);
    expect(verifyDockerToken("x".repeat(40), token)).toBeNull();
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ r: "admin" })).toString("base64url");
    expect(verifyDockerToken(secret, `${forged}.${sig}`)).toBeNull();
    expect(verifyDockerToken(secret, `${body}`)).toBeNull();
    expect(verifyDockerToken(secret, undefined)).toBeNull();
  });

  it("refuses an agent token with no project", () => {
    expect(verifyDockerToken(secret, mintDockerToken(secret, { role: "agent" }))).toBeNull();
  });
});

describe("checkCreate", () => {
  it("labels the container, replacing any ucch.* it set itself", () => {
    const result = checkCreate({ Image: "nginx", Labels: { a: "b", [LABEL.project]: "someone-else" } }, agent, ctx());
    expect(result.ok && result.value.Labels).toEqual({
      a: "b",
      [LABEL.managed]: "true",
      [LABEL.project]: "p1",
      [LABEL.thread]: "t1",
      [LABEL.user]: "u1",
    });
  });

  it("caps memory and CPU only when the container sets none", () => {
    const capped = checkCreate({ Image: "x" }, agent, ctx());
    expect(capped.ok && capped.value.HostConfig).toMatchObject({ Memory: 2048 * 1024 * 1024, MemorySwap: 2048 * 1024 * 1024, NanoCpus: 2e9 });
    const own = checkCreate({ Image: "x", HostConfig: { Memory: 512, CpuQuota: 50000 } }, agent, ctx());
    expect(own.ok && own.value.HostConfig).toEqual({ Memory: 512, CpuQuota: 50000 });
  });

  it.each([
    [{ Privileged: true }, "privileged"],
    [{ PidMode: "host" }, "PidMode"],
    [{ NetworkMode: "host" }, "NetworkMode"],
    [{ NetworkMode: "container:ucch" }, "NetworkMode"],
    [{ IpcMode: "host" }, "IpcMode"],
    [{ UsernsMode: "host" }, "UsernsMode"],
    [{ Devices: [{ PathOnHost: "/dev/sda" }] }, "devices"],
    [{ DeviceRequests: [{ Count: -1 }] }, "GPUs"],
    [{ CapAdd: ["SYS_ADMIN"] }, "SYS_ADMIN"],
    [{ CapAdd: ["ALL"] }, "ALL"],
    [{ SecurityOpt: ["apparmor=unconfined"] }, "security option"],
    [{ SecurityOpt: ["label=disable"] }, "security option"],
    [{ VolumesFrom: ["ucch"] }, "volumes_from"],
    [{ Runtime: "nvidia" }, "runtime"],
    [{ Binds: ["/:/host"] }, "outside this project"],
    [{ Binds: ["/var/run/docker.sock:/var/run/docker.sock"] }, "outside this project"],
    [{ Binds: ["/data/workspaces/p1/../p2:/src"] }, "outside this project"],
    [{ Binds: ["/data/workspaces/p10:/src"] }, "outside this project"],
    [{ Mounts: [{ Type: "bind", Source: "/etc", Target: "/etc" }] }, "outside this project"],
    [{ Mounts: [{ Type: "volume", Source: "v", VolumeOptions: { DriverConfig: { Options: { device: "/", o: "bind" } } } }] }, "device"],
  ])("refuses %j", (host, reason) => {
    const result = checkCreate({ Image: "x", HostConfig: host }, agent, ctx());
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(reason);
  });

  it("allows the default capabilities and no-new-privileges", () => {
    expect(checkCreate({ HostConfig: { CapAdd: ["NET_BIND_SERVICE", "CAP_CHOWN"], SecurityOpt: ["no-new-privileges"] } }, agent, ctx()).ok).toBe(true);
  });

  it("rewrites project binds to the data volume on the host, and leaves named volumes", () => {
    const result = checkCreate(
      {
        HostConfig: {
          Binds: ["/data/workspaces/p1/src:/app/src:ro", "pgdata:/var/lib/postgresql/data", "/data/workspaces/.worktrees/p1/abc:/w"],
          Mounts: [{ Type: "bind", Source: "/data/workspaces/p1", Target: "/p" }, { Type: "tmpfs", Target: "/tmp" }],
        },
      },
      agent,
      ctx(),
    );
    expect(result.ok && result.value.HostConfig).toMatchObject({
      Binds: [
        "/var/lib/docker/volumes/ucch_ucch-data/_data/workspaces/p1/src:/app/src:ro",
        "pgdata:/var/lib/postgresql/data",
        "/var/lib/docker/volumes/ucch_ucch-data/_data/workspaces/.worktrees/p1/abc:/w",
      ],
      Mounts: [{ Type: "bind", Source: "/var/lib/docker/volumes/ucch_ucch-data/_data/workspaces/p1", Target: "/p" }, { Type: "tmpfs", Target: "/tmp" }],
    });
  });

  it("refuses a bind through a symlink that leaves the project", () => {
    const result = rewriteBindSource("/data/workspaces/p1/escape", ctx({ realpath: (p) => (p.endsWith("escape") ? "/etc" : p) }));
    expect(result.ok).toBe(false);
  });

  it("refuses binds when the host path of the data volume is unknown", () => {
    expect(checkCreate({ HostConfig: { Binds: ["/data/workspaces/p1:/w"] } }, agent, ctx({ hostDataPath: null })).ok).toBe(false);
    expect(checkCreate({ HostConfig: { Binds: ["named:/w"] } }, agent, ctx({ hostDataPath: null })).ok).toBe(true);
  });

  it("lets the admin token through unchanged", () => {
    const body = { HostConfig: { Privileged: true } };
    expect(checkCreate(body, admin, ctx())).toEqual({ ok: true, value: body });
  });
});

describe("other checks", () => {
  it("refuses a privileged exec, a host-network build and a device volume", () => {
    expect(checkExec({ Privileged: true }, agent).ok).toBe(false);
    expect(checkExec({ Cmd: ["sh"] }, agent).ok).toBe(true);
    expect(checkBuild(new URLSearchParams("networkmode=host"), agent).ok).toBe(false);
    expect(checkBuild(new URLSearchParams("t=app"), agent).ok).toBe(true);
    expect(checkVolumeCreate({ DriverOpts: { type: "none", o: "bind", device: "/" } }, agent).ok).toBe(false);
    const volume = checkVolumeCreate({ Name: "v" }, agent);
    expect(volume.ok && volume.value.Labels).toMatchObject({ [LABEL.project]: "p1" });
  });

  it("owns only the caller's project", () => {
    expect(ownedBy({ [LABEL.project]: "p1" }, agent)).toBe(true);
    expect(ownedBy({ [LABEL.project]: "p2" }, agent)).toBe(false);
    expect(ownedBy({}, agent)).toBe(false);
    expect(ownedBy({}, admin)).toBe(true);
  });

  it("locks UCCH's own containers by id or compose project", () => {
    const locked = { ids: new Set(["abc123"]), composeProject: "ucch" };
    expect(isLocked({ id: "abc123def", labels: {} }, locked)).toBe(true);
    expect(isLocked({ id: "zzz", labels: { "com.docker.compose.project": "ucch" } }, locked)).toBe(true);
    expect(isLocked({ id: "zzz", labels: { "com.docker.compose.project": "other" } }, locked)).toBe(false);
  });

  it("locks whatever mounts UCCH's data volume, compose or not (Dokploy)", () => {
    const locked = { ids: new Set<string>(), composeProject: null, volume: "ucch-data" };
    expect(isLocked({ id: "app", labels: {}, volumes: volumesOf([{ Type: "volume", Name: "ucch-data" }]) }, locked)).toBe(true);
    expect(isLocked({ id: "dev", labels: {}, volumes: volumesOf([{ Type: "volume", Name: "pgdata" }, { Type: "bind" }]) }, locked)).toBe(false);
  });
});

describe("routeOf", () => {
  it("strips the API version", () => {
    expect(stripVersion("/v1.47/containers/json")).toBe("/containers/json");
    expect(stripVersion("/containers/json")).toBe("/containers/json");
  });

  it("classifies requests", () => {
    expect(routeOf("GET", "/containers/json", agent)).toEqual({ kind: "list-containers" });
    expect(routeOf("POST", "/containers/create", agent)).toEqual({ kind: "create-container" });
    expect(routeOf("GET", "/containers/abc/logs", agent)).toEqual({ kind: "container", id: "abc", mutate: false });
    expect(routeOf("POST", "/containers/abc/stop", agent)).toEqual({ kind: "container", id: "abc", mutate: true });
    expect(routeOf("DELETE", "/containers/abc", agent)).toEqual({ kind: "container", id: "abc", mutate: true });
    expect(routeOf("POST", "/containers/abc/exec", agent)).toEqual({ kind: "container", id: "abc", mutate: true, exec: true });
    expect(routeOf("POST", "/exec/e1/start", agent)).toEqual({ kind: "exec", id: "e1" });
    expect(routeOf("POST", "/images/create", agent)).toEqual({ kind: "allow" });
    expect(routeOf("POST", "/build", agent)).toEqual({ kind: "build" });
    expect(routeOf("POST", "/containers/prune", agent).kind).toBe("deny");
    expect(routeOf("POST", "/containers/prune", admin).kind).toBe("allow");
    expect(routeOf("POST", "/swarm/init", agent).kind).toBe("deny");
    expect(routeOf("POST", "/plugins/pull", agent).kind).toBe("deny");
  });
});

describe("realpathExisting", () => {
  it("resolves the part that exists and keeps the rest", () => {
    const real = (p: string) => {
      if (p === "/data/workspaces/p1") return "/data/workspaces/p1";
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    };
    expect(realpathExisting("/data/workspaces/p1/new/dir", real)).toBe("/data/workspaces/p1/new/dir");
  });
});
