import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { WebSocket, WebSocketServer } from "ws";
import { describe, expect, it } from "vitest";
import { projectUrl } from "@ucch/protocol";
import { PreviewBindings, previewCommand } from "./preview-bindings.js";
import { PreviewGateway } from "./preview.js";

const a = "aaaaaaaa-0000-4000-8000-000000000001";
const b = "bbbbbbbb-0000-4000-8000-000000000002";

async function listen(server: Server, host: string, port = 0) {
  server.listen(port, host);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

it("binds existing framework buttons to the project without changing unrelated commands", () => {
  const host = "127.32.1.5";
  expect(previewCommand("php artisan serve --host=0.0.0.0 --port=8000", host)).toBe("php artisan serve --host=127.32.1.5 --port=8000");
  expect(previewCommand("php artisan serve --host=127.0.0.1 --port=8000", host)).toContain("--host=127.32.1.5");
  expect(previewCommand("php artisan octane:start --server=swoole --host=0.0.0.0 --port=8000 --watch", host)).toContain("--host=127.32.1.5");
  expect(previewCommand("pnpm exec next dev -H 0.0.0.0 -p 3000", host)).toContain("-H 127.32.1.5");
  expect(previewCommand("npx vite --host 0.0.0.0 --port 5173", host)).toContain("--host 127.32.1.5");
  expect(previewCommand("echo --host=0.0.0.0", host)).toBe("echo --host=0.0.0.0");
});

describe.runIf(process.platform === "linux")("project preview bindings", () => {
  it("keeps an address across restarts and skips an already claimed address", async () => {
    const root = await mkdtemp(join(tmpdir(), "preview-binding-"));
    try {
      const first = new PreviewBindings(join(root, "first"), root).host(a);
      await symlink(b, join(root, first));
      const host = new PreviewBindings(root, root).host(a);
      expect(host).not.toBe(first);
      expect(new PreviewBindings(root, root).host(a)).toBe(host);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("routes simultaneous HTTP, WebSocket and status requests by project even on the same port", async () => {
    const root = await mkdtemp(join(tmpdir(), "preview-routing-"));
    const bindings = new PreviewBindings(root, root);
    const servers: Server[] = [];
    const app = (id: string) => {
      const server = createServer((_req, res) => res.end(id));
      servers.push(server);
      new WebSocketServer({ server }).on("connection", (ws) => ws.send(id));
      return server;
    };
    try {
      const port = await listen(app(a), bindings.host(a));
      await listen(app(b), bindings.host(b), port);
      const projects = [a, b].map((id) => ({ id, userId: "owner", previewPort: port, hash: id.slice(0, 8) + "1234" }));
      const gateway = new PreviewGateway({
        rootDomain: "preview.test", scheme: "http", webOrigin: "http://preview.test", devBypass: true,
        authorize: async () => true, log: { error: () => {} },
        resolve: async (hash) => projects.find((p) => p.hash === hash) ?? null,
        target: (project, requested) => bindings.target(project.id, requested),
      });
      const edge = createServer((req, res) => gateway.handleRequest(req, res));
      servers.push(edge);
      edge.on("upgrade", (req, socket, head) => gateway.handleUpgrade(req, socket, head));
      const edgePort = await listen(edge, "127.0.0.1");
      const hosts = projects.map((p) => new URL(projectUrl(p.hash, port, "preview.test", "http")).host);
      expect(hosts[0]).not.toEqual(hosts[1]);
      const get = (host: string) => new Promise<string>((resolve, reject) => {
        request({ host: "127.0.0.1", port: edgePort, headers: { host } }, (res) => {
          let body = "";
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve(res.statusCode === 200 ? body : String(res.statusCode)));
        }).on("error", reject).end();
      });
      expect(await Promise.all(hosts.map(get))).toEqual([a, b]);
      for (const [i, host] of hosts.entries()) {
        const ws = new WebSocket(`ws://127.0.0.1:${edgePort}/hmr`, { headers: { host } });
        try {
          expect(String((await once(ws, "message"))[0])).toBe(projects[i]!.id);
        } finally { ws.terminate(); }
      }
      servers[0]!.close();
      expect(await gateway.listening(projects[0]!, port)).toBe(false);
      expect(await gateway.listening(projects[1]!, port)).toBe(true);
      expect(await Promise.all(hosts.map(get))).toEqual(["502", b]);
    } finally {
      for (const server of servers) server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["0.0.0.0", "127.0.0.1", "::1"])("never borrows a %s listener from a different project", async (address) => {
    const root = await mkdtemp(join(tmpdir(), "preview-legacy-"));
    const cwd = join(root, a);
    await mkdir(cwd);
    const child = spawn(process.execPath, ["-e", 'const s=require("net").createServer();s.listen(0,process.argv[1],()=>console.log(s.address().port))', address], { cwd });
    try {
      const port = Number((await once(child.stdout, "data"))[0]);
      const bindings = new PreviewBindings(root, root);
      expect((await bindings.target(b, port)).hosts).toEqual([]);
      expect((await bindings.target(a, port)).hosts).toEqual([address === "::1" ? "::1" : "127.0.0.1"]);
    } finally {
      child.kill();
      await rm(root, { recursive: true, force: true });
    }
  });
});
