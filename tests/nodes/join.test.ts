import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeDoctorReport, NodeStatusFile } from "../../packages/protocol/src/index.js";
import { runCommand } from "../../apps/headless/src/cli.js";
import { HeadlessNode } from "../../apps/headless/src/node.js";
import { readStatus, statusPath } from "../../apps/headless/src/status.js";
import { registerDeviceRoutes } from "../../apps/server/src/nodes/device-routes.js";
import { NodeRegistry } from "../../apps/server/src/nodes/registry.js";
import { registerNodeRoutes, type NodeRouteDeps } from "../../apps/server/src/nodes/routes.js";
import { MemoryNodeStore } from "../../apps/server/src/nodes/store.js";
import { configFor } from "./harness.js";

const Fastify = createRequire(join(import.meta.dirname, "../../apps/server/package.json"))("fastify") as typeof import("fastify").default;

/** `ucch-node up` end to end (plan17 Phase 4): main's real routes on a port, a real node, and the installed script with a pretend Docker. */
describe("a server that joins without a token", () => {
  let dir: string;
  let app: ReturnType<typeof Fastify>;
  let store: MemoryNodeStore;
  let registry: NodeRegistry;
  let url: string;
  const nodes: HeadlessNode[] = [];
  const logs: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-join-"));
    store = new MemoryNodeStore();
    registry = new NodeRegistry({ store, mainVersion: "0" });
    app = Fastify();
    const principal = async () => ({ userId: "admin", sessionId: "s", scopes: [] as never });
    registerDeviceRoutes(app, { store, registry, principal, mainUrl: () => url, audit: async () => {}, servers: { isAdmin: async () => true, steppedUp: async () => true } });
    registerNodeRoutes(app, {
      store,
      registry,
      principal,
      isAdmin: async () => true,
      hasPassword: async () => false,
      stepUp: { get: async () => null } as unknown as NodeRouteDeps["stepUp"],
      mainUrl: () => url,
      image: null,
      distDir: null,
      audit: async () => {},
    });
    app.server.on("upgrade", (request, socket, head) => void registry.handleUpgrade(request, socket as never, head));
    url = await app.listen({ port: 0, host: "127.0.0.1" });
  });
  afterEach(async () => {
    for (const n of nodes.splice(0)) await n.stop();
    registry.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
    logs.length = 0;
  });

  const boot = (options: { fetch?: typeof fetch } = {}) => {
    const config = { ...configFor(join(dir, "node"), "vps-1"), mainUrl: url, kind: "server" as const };
    const node = new HeadlessNode(config, { log: (m) => logs.push(m), minDelayMs: 20, maxDelayMs: 50, ...options });
    nodes.push(node);
    return { node, config, started: node.start(), status: () => readStatus(statusPath(config)) };
  };
  const code = async (n: ReturnType<typeof boot>) => {
    await vi.waitFor(async () => expect((await n.status())?.approval?.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/), 5_000);
    return (await n.status())!.approval!.code;
  };
  const decide = (action: "approve" | "deny", userCode: string) => fetch(`${url}/api/nodes/device/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: userCode }) });

  it("shows a code, connects once an admin approves it, and says so", async () => {
    const n = boot();
    const userCode = await code(n);
    const waiting = (await n.status())!;
    expect(waiting).toMatchObject({ state: "waiting_approval", nodeId: null, approval: { url: `${url}/pair?device=${userCode}` } });
    expect((await decide("approve", userCode)).status).toBe(200);
    await n.started;
    await vi.waitFor(async () => expect((await n.status())?.state).toBe("connected"), 5_000);

    const [row] = (await store.listNodes()).filter((x) => x.id !== "local");
    expect(row).toMatchObject({ name: "vps-1", kind: "server", ownerUserId: null, availability: "always_on" });
    expect(registry.isOnline(row!.id)).toBe(true);

    // `status --json` against its schema, and `wait` and `doctor` against the same running node.
    const said: string[] = [];
    expect(await runCommand({ command: "status", json: true }, (t) => said.push(t), n.config)).toBe(0);
    expect(NodeStatusFile.parse(JSON.parse(said[0]!))).toMatchObject({ state: "connected", nodeId: row!.id, name: "vps-1" });
    said.length = 0;
    await runCommand({ command: "doctor", json: true }, (t) => said.push(t), { ...n.config, diskReserveBytes: 0 });
    const report = NodeDoctorReport.parse(JSON.parse(said[0]!));
    expect(Object.fromEntries(report.checks.map((c) => [c.id, c.status]))).toEqual({ dns: "ok", tls: "warn", main: "ok", clock: "ok", websocket: "ok", version: "ok", disk: "ok", link: "ok" });

    // Its key is kept: the next start connects without asking.
    await nodes.pop()!.stop();
    expect((await n.status())?.state).toBe("stopped");
    const again = boot();
    await again.started;
    await vi.waitFor(async () => expect((await again.status())?.state).toBe("connected"), 5_000);
    expect((await store.listNodes()).filter((x) => x.kind === "server" && x.id !== "local")).toHaveLength(1);
  }, 30_000);

  it("stays up and does not ask again when an admin turns it down", async () => {
    const n = boot();
    const denied = expect(n.started).rejects.toThrow(/turned this server down/);
    expect((await decide("deny", await code(n))).status).toBe(200);
    await denied;
    expect((await n.status())?.state).toBe("denied");
  }, 30_000);

  it("joins as a new server after main removed it", async () => {
    const first = boot();
    await decide("approve", await code(first));
    await first.started;
    const [row] = (await store.listNodes()).filter((x) => x.id !== "local");
    await vi.waitFor(() => expect(registry.isOnline(row!.id)).toBe(true), 5_000);
    await store.updateNode(row!.id, { status: "revoked" });
    registry.disconnect(row!.id, "revoked");
    // It hears that it is revoked on its next contact.
    await vi.waitFor(async () => expect((await first.status())?.state).toBe("revoked"), 10_000);
    await nodes.pop()!.stop();

    const second = boot();
    await decide("approve", await code(second));
    await second.started;
    await vi.waitFor(async () => expect((await second.status())?.state).toBe("connected"), 5_000);
    expect((await second.status())!.nodeId).not.toBe(row!.id);
  }, 30_000);

  it("can be stopped while it waits", async () => {
    const n = boot();
    await code(n);
    await nodes.pop()!.stop();
    await n.started;
    expect((await n.status())?.state).toBe("stopped");
  });

  // -- The script ------------------------------------------------------------------

  /** A machine with `docker`, `curl`, `sudo` and `id` that only record what they were asked, over a real folder. */
  const machine = async () => {
    const bin = join(dir, "bin");
    const home = join(dir, "opt");
    await mkdir(bin, { recursive: true });
    const command = async (name: string, body: string) => {
      await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${dir}/calls"\n${body}\n`);
      await chmod(join(bin, name), 0o755);
    };
    await command("sudo", 'exec "$@"');
    await command(
      "docker",
      `case "$*" in
  "version"*) [ -f "${dir}/docker-down" ] && exit 1; echo 27.0 ;;
  *" ps -q"*) [ -f "${dir}/stopped" ] || echo abc ;;
  *"grep -q UCCH_NODE_COMMAND"*) [ -f "${dir}/old" ] && exit 3; echo /app/headless.mjs ;;
  *"headless.mjs status"*) echo '{"state":"connecting"}'; exit 1 ;;
esac`,
    );
    const script = join(dir, "ucch-node");
    await writeFile(script, await (await fetch(`${url}/api/nodes/dist/ucch-node`)).text());
    const run = (args: string[], input = "") =>
      new Promise<{ code: number; out: string; err: string; calls: string }>((resolve, reject) => {
        const child = execFile("sh", [script, ...args], { env: { PATH: `${bin}:${process.env.PATH}`, UCCH_NODE_DIR: home } }, (error, out, err) => {
          void readFile(join(dir, "calls"), "utf8")
            .catch(() => "")
            .then(async (calls) => {
              await rm(join(dir, "calls"), { force: true });
              resolve({ code: error ? Number(error.code) : 0, out, err, calls });
            });
        });
        // A command that asks nothing may be gone before its input is written.
        child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE") reject(error);
        });
        child.stdin!.end(input);
      });
    const install = async () => {
      await mkdir(join(home, "build"), { recursive: true });
      await writeFile(join(home, "docker-compose.yml"), "services: {}\n");
      await writeFile(join(home, ".env"), "UCCH_MAIN_URL=https://main.example\n");
    };
    return { run, install, home, command };
  };

  it("names Docker as the problem, in words and as the same JSON as the other checks", async () => {
    const { run, install } = await machine();
    await install();
    await writeFile(join(dir, "docker-down"), "");
    const said = await run(["doctor"]);
    expect(said.code).toBe(1);
    expect(said.out).toMatch(/FAIL {2}Docker {5}Docker is installed but not running/);
    const json = await run(["doctor", "--json"]);
    expect(NodeDoctorReport.parse(JSON.parse(json.out)).checks).toEqual([expect.objectContaining({ id: "docker", status: "fail" })]);
  });

  it("asks the running node, or a throwaway container when it is stopped, and passes the exit code on", async () => {
    const { run, install } = await machine();
    expect((await run(["status"])).err).toContain("run: ucch-node up");
    await install();
    const status = await run(["status", "--json"]);
    expect(status).toMatchObject({ code: 1, out: '{"state":"connecting"}\n' });
    expect(status.calls).toMatch(/exec -T -e UCCH_DOCTOR_DOCKER= node node \/app\/headless.mjs status --json/);
    await writeFile(join(dir, "stopped"), "");
    expect((await run(["doctor"])).calls).toMatch(/run --rm --no-deps -T -e UCCH_DOCTOR_DOCKER=27.0 node node \/app\/headless.mjs doctor/);
    // A build from before these commands would start a second node: it is never asked.
    await writeFile(join(dir, "old"), "");
    const old = await run(["status"]);
    expect(old.err).toContain("ucch-node update");
    expect(old.calls).not.toContain("headless.mjs status");
  });

  it("keeps the data on uninstall unless told otherwise, and then removes only its own files", async () => {
    const { run, install, home } = await machine();
    await install();
    await writeFile(join(home, "mine.txt"), "keep");
    expect((await run(["uninstall"], "n\n")).calls).toMatch(/ down\n/);
    expect(await readFile(join(home, ".env"), "utf8")).toContain("UCCH_MAIN_URL");
    expect((await run(["uninstall"])).calls).not.toContain("down -v");
    expect((await run(["uninstall"], "y\n")).calls).toContain("down -v");
    await expect(readFile(join(home, ".env"))).rejects.toThrow();
    expect(await readFile(join(home, "mine.txt"), "utf8")).toBe("keep");
  });

  it("installs from main without a token when there is nothing yet, and refuses another main later", async () => {
    const { run, install, command } = await machine();
    await command("curl", `echo 'echo "INSTALLER $* in $UCCH_NODE_DIR"'`);
    const up = await run(["up", "--main", "https://ucch.example.com/", "--name", "vps 1", "-y"]);
    expect(up.calls).toContain("curl -fsSL https://ucch.example.com/api/nodes/install.sh");
    expect(up.out).toBe(`INSTALLER -y --name vps 1 in ${join(dir, "opt")}\n`);
    expect((await run(["up", "--main", "ucch.example.com"])).err).toContain("needs an address");
    await install();
    expect((await run(["up", "--main", "https://other.example.com"])).err).toContain("belongs to https://main.example");
  });
});
