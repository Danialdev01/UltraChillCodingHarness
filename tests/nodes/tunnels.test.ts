import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { connect, createServer as tcpServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_NODE_ID } from "../../packages/protocol/src/index.js";
import { DevDbRelay } from "../../apps/headless/src/dev-db.js";
import { devDatabaseHandlers } from "../../apps/server/src/nodes/dev-db.js";
import { PreviewTunnels } from "../../apps/server/src/nodes/preview-tunnel.js";
import { PreviewBindings } from "../../apps/server/src/preview-bindings.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/** Previews of dev servers on a worker, and main's development databases reached from one. */

const A = "aaaaaaaa-0000-4000-8000-000000000011";
const B = "bbbbbbbb-0000-4000-8000-000000000012";

let h: Harness;
let vps: HarnessNode;
let bindings: PreviewBindings;
let tunnels: PreviewTunnels;
let scratch: string;
let db: Server;
let dbPort: number;
let allowed = true;
const children: ChildProcess[] = [];

/** A dev server as a process of its own in the project's folder on the worker: HTTP, and an upgrade that echoes. */
async function devServer(projectId: string, host: string): Promise<{ port: number; stop: () => Promise<void> }> {
  const cwd = join(vps.node.config.workspaceRoot, projectId);
  await mkdir(cwd, { recursive: true });
  const child = spawn(process.execPath, ["-e", `
    const s = require("http").createServer((q, r) => { let n = 0; q.on("data", (c) => (n += c.length)); q.on("end", () => r.end(q.url === "/big" ? "x".repeat(3000000) : "${projectId} " + q.url + " " + n)); });
    s.on("upgrade", (q, k) => { k.write("HTTP/1.1 101 Switching Protocols\\r\\nconnection: upgrade\\r\\nupgrade: echo\\r\\n\\r\\n"); k.pipe(k); });
    s.listen(0, "${host}", () => console.log(s.address().port));`], { cwd, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const [line] = (await once(child.stdout!, "data")) as [Buffer];
  return { port: Number(String(line)), stop: async () => { child.kill("SIGKILL"); await once(child, "exit"); } };
}
const get = (host: string, port: number, path = "/", body?: string) =>
  new Promise<string>((resolve, reject) => {
    const r = request({ host, port, path, method: body ? "POST" : "GET" }, (res) => {
      let out = "";
      res.on("data", (c) => (out += c)).on("end", () => resolve(out)).on("error", reject);
    });
    r.on("error", (e) => reject(new Error(`${path}: ${e.message}`)));
    r.end(body);
  });

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "ucch-tunnel-"));
  db = tcpServer((s) => void s.pipe(s));
  await new Promise<void>((r) => db.listen(0, "127.0.0.1", r));
  dbPort = (db.address() as AddressInfo).port;
  h = await createHarness({
    handlers: () => devDatabaseHandlers({ postgresql: { engine: "postgresql", host: "127.0.0.1", port: dbPort, username: "u", password: "p", database: null } }, async () => allowed),
  });
  vps = await h.addNode("vps-1");
  bindings = new PreviewBindings(join(scratch, "hosts"), h.mainRoot);
  tunnels = new PreviewTunnels({
    registry: h.registry,
    host: (p) => bindings.host(p),
    // The "worker" is this machine too: main's own look would find its servers.
    local: async (_p, port) => ({ hosts: [], port }),
    // With main among them the tunnel takes a port of its own: here, on one
    // machine, the same port would be the worker's and lead back to itself.
    serversOf: async () => [LOCAL_NODE_ID, vps.id],
  });
});
afterAll(async () => {
  await tunnels.close();
  for (const c of children) c.kill("SIGKILL");
  db.close();
  await h.close();
  await rm(scratch, { recursive: true, force: true });
});

describe.runIf(process.platform === "linux")("previews of a worker's dev server", () => {
  it("carries pages, uploads, big files and upgraded sockets, and notices it stop", async () => {
    const dev = await devServer(A, "127.0.0.1");
    const target = await tunnels.target(A, dev.port);
    expect(target.hosts).toEqual([bindings.host(A)]);
    const [host] = target.hosts as [string];
    expect(await get(host, target.port, "/x")).toBe(`${A} /x 0`);
    expect(await get(host, target.port, "/up", "y".repeat(2_000_000))).toBe(`${A} /up 2000000`);
    expect(await get(host, target.port, "/big")).toHaveLength(3_000_000);
    expect(await Promise.all(Array.from({ length: 20 }, (_, i) => get(host, target.port, `/${i}`)))).toEqual(Array.from({ length: 20 }, (_, i) => `${A} /${i} 0`));

    const echoed = await new Promise<string>((resolve, reject) => {
      const r = request({ host, port: target.port, headers: { connection: "upgrade", upgrade: "echo" } });
      r.on("upgrade", (_res, socket) => {
        socket.on("data", (d) => { resolve(String(d)); socket.destroy(); });
        socket.write("hot reload");
      });
      r.on("error", reject);
      r.end();
    });
    expect(echoed).toBe("hot reload");

    await dev.stop();
    await new Promise((r) => setTimeout(r, 2_100));
    expect((await tunnels.target(A, dev.port)).hosts).toEqual([]);
  }, 30_000);

  it("never reaches another project's server, nor one that is no project's", async () => {
    const other = await devServer(B, "127.0.0.1");
    expect((await tunnels.target(A, other.port)).hosts).toEqual([]);
    const stray = createServer((_q, r) => r.end("secret"));
    await new Promise<void>((r) => stray.listen(0, "127.0.0.1", r));
    const port = (stray.address() as AddressInfo).port;
    expect((await tunnels.target(A, port)).hosts).toEqual([]);
    // Asked for directly, the worker itself refuses.
    const call = h.registry.channel(vps.id)!.open("tcp.connect", { projectId: A, host: bindings.host(A), port });
    expect(await call.result).toEqual({ open: false });
    
    await expect(h.registry.channel(vps.id)!.call("tcp.connect", { projectId: A, host: "10.0.0.1", port })).rejects.toThrow();
    stray.close();
    await other.stop();
  }, 30_000);

  it("finds a session's dev server on a worker without taking main's port", async () => {
    const dev = await devServer(B, bindings.host(B));
    const target = await tunnels.target(B, dev.port);
    expect(target.port).not.toBe(dev.port);
    expect(await get(target.hosts[0]!, target.port)).toBe(`${B} / 0`);
    await dev.stop();
  }, 30_000);
});

describe("development databases from a worker", () => {
  const ask = (port: number) =>
    new Promise<string>((resolve) => {
      const s = connect(port, "127.0.0.1", () => s.write("select 1"));
      let got = "";
      s.on("data", (d) => { got += d; s.end(); });
      s.on("error", () => {});
      s.on("close", () => resolve(got));
    });

  it("reach main's server for an engine something there uses, and nothing else", async () => {
    const relay = new DevDbRelay(() => vps.node.channel, () => {}, { postgresql: 0, mysql: 0 });
    const ports = await relay.listen();
    allowed = true;
    expect(await ask(ports.postgresql!)).toBe("select 1");
    // Not configured, not allowed, not an engine.
    expect(await ask(ports.mysql!)).toBe("");
    allowed = false;
    expect(await ask(ports.postgresql!)).toBe("");
    await expect(vps.node.channel!.call("devdb.connect", { engine: "redis" } as never)).rejects.toThrow();
    await relay.close();
  });
});
