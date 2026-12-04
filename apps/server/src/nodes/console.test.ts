import { EventEmitter } from "node:events";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MemoryStepUpStore } from "../step-up.js";
import { NodeConsoles, type ConsoleOpened } from "./console.js";
import { registerNodeRoutes, type NodeAuditEntry } from "./routes.js";
import type { PtyLike } from "../../../headless/src/services/pty.js";
import { createHarness, type Harness, type HarnessNode } from "../../../../tests/nodes/harness.js";

/**
 * The server console (plan10 C8): only an admin with the `exec` scope and a
 * fresh step-up gets a ticket, the ticket works once, and the shell runs in
 * the node's data folder.
 */

const ADMIN = { userId: "admin", sessionId: "s-admin", scopes: ["read", "write", "exec", "admin"] as never };
const READONLY_ADMIN = { userId: "admin", sessionId: "s-ro", scopes: ["read", "admin"] as never };
const MEMBER = { userId: "member", sessionId: "s-member", scopes: ["read", "write", "exec"] as never };

let h: Harness;
let vps: HarnessNode;
let app: FastifyInstance;
let port: number;
const spawned: { file: string; args: string[]; cwd: string }[] = [];
const opened: ConsoleOpened[] = [];
const audits: NodeAuditEntry[] = [];
const stepUp = new MemoryStepUpStore();

function fakePty(file: string, args: string[], options: { cwd: string }): PtyLike {
  spawned.push({ file, args, cwd: options.cwd });
  const events = new EventEmitter();
  setTimeout(() => events.emit("data", `welcome to ${options.cwd}\r\n`), 5);
  return {
    pid: 4242,
    write: (data) => {
      if (data.includes("exit")) events.emit("exit", { exitCode: 0 });
      else events.emit("data", `echo:${data}`);
    },
    resize: (cols, rows) => events.emit("data", `size:${cols}x${rows}`),
    kill: () => events.emit("exit", { exitCode: 0, signal: 15 }),
    onData: (l) => {
      events.on("data", l);
      return () => events.off("data", l);
    },
    onExit: (l) => {
      events.on("exit", l);
      return () => events.off("exit", l);
    },
  };
}

beforeAll(async () => {
  h = await createHarness();
  vps = await h.addNode("vps-1", { ptySpawn: fakePty });
  const consoles = new NodeConsoles({ registry: h.registry, onOpen: (o) => opened.push(o) });
  app = Fastify();
  registerNodeRoutes(app, {
    store: h.store,
    registry: h.registry,
    principal: async (request) => ({ admin: ADMIN, ro: READONLY_ADMIN, member: MEMBER })[String(request.headers["x-user"])] ?? null,
    isAdmin: async (userId) => userId === "admin",
    hasPassword: async () => true,
    stepUp,
    mainUrl: () => "https://main.example",
    image: null,
    distDir: null,
    audit: async (entry) => {
      audits.push(entry);
    },
    consoles,
    mainVersion: "0.1.0",
  });
  app.server.on("upgrade", (request, socket, head) => {
    if (!consoles.handleUpgrade(request, socket as never, head)) socket.destroy();
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
});

afterAll(async () => {
  await app.close();
  await h.close();
});

const ticketFor = (user: string, nodeId = vps.id) => app.inject({ method: "POST", url: `/api/admin/nodes/${nodeId}/console`, headers: { "x-user": user } });

function connect(ticket: string): Promise<{ ws: WebSocket; text: () => string; until: (needle: string) => Promise<void>; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/admin/nodes/console?ticket=${encodeURIComponent(ticket)}&cols=90&rows=20`);
    let out = "";
    const waiters: (() => void)[] = [];
    ws.on("message", (d) => {
      out += d.toString();
      for (const w of waiters.splice(0)) w();
    });
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("open", () =>
      resolve({
        ws,
        text: () => out,
        closed,
        until: async (needle) => {
          const deadline = Date.now() + 3000;
          while (!out.includes(needle)) {
            if (Date.now() > deadline) throw new Error(`no “${needle}” in ${JSON.stringify(out)}`);
            await new Promise<void>((r) => {
              waiters.push(r);
              setTimeout(r, 100);
            });
          }
        },
      }),
    );
    ws.on("unexpected-response", (_req, res) => reject(new Error(`refused: ${res.statusCode}`)));
    ws.on("error", reject);
  });
}

describe("server console", () => {
  it("is refused to non-admins, to sign-ins without exec, and without a fresh password", async () => {
    expect((await ticketFor("member")).statusCode).toBe(403);
    expect((await ticketFor("nobody")).statusCode).toBe(401);
    expect((await ticketFor("ro")).statusCode).toBe(403);
    const stale = await ticketFor("admin");
    expect(stale.statusCode).toBe(403);
    expect(stale.json().code).toBe("REAUTH_REQUIRED");
  });

  it("opens a shell in the node's data folder, with input and resize, and audits it", async () => {
    await stepUp.mark(ADMIN.sessionId, new Date());
    const res = await ticketFor("admin");
    expect(res.statusCode).toBe(200);
    const { ticket } = res.json() as { ticket: string };
    const c = await connect(ticket);
    await c.until(`welcome to ${vps.dataDir}`);
    expect(spawned.at(-1)?.cwd).toBe(vps.dataDir);
    c.ws.send(JSON.stringify({ t: "input", data: "ls\r" }));
    await c.until("echo:ls");
    c.ws.send(JSON.stringify({ t: "resize", cols: 120, rows: 40 }));
    await c.until("size:120x40");
    c.ws.send(JSON.stringify({ t: "input", data: "exit\r" }));
    expect(await c.closed).toBe(1000);
    expect(opened).toEqual([expect.objectContaining({ nodeId: vps.id, userId: "admin" })]);

    // A ticket is spent by its first use.
    await expect(connect(ticket)).rejects.toThrow(/401/);
  });

  it("refuses the main server itself and an offline node", async () => {
    await stepUp.mark(ADMIN.sessionId, new Date());
    expect((await ticketFor("admin", "local")).statusCode).toBe(409);
    vps.disconnect();
    try {
      expect((await ticketFor("admin")).statusCode).toBe(409);
    } finally {
      await vps.connect();
    }
  });

  it("refuses a console on a node that does not offer one", async () => {
    const channel = h.registry.channel(vps.id)!;
    // Workspace terminals stay jailed: the plain pty.open never leaves the workspace root.
    const call = channel.open("pty.open", { ptyId: "p-escape", argv: ["sh"], cwd: "../..", env: {}, cols: 80, rows: 24 }, { deadlineMs: 5000 });
    call.input.end();
    await expect(call.result).rejects.toMatchObject({ code: expect.stringMatching(/EJAIL|EINVAL/) });
  });
});

describe("server page", () => {
  it("shows system details, workspaces and a capacity history", async () => {
    h.store.addWorkspace("ws-on-vps", { primaryNodeId: vps.id });
    h.store.names.set("ws-on-vps", "Client site");
    await vps.node.heartbeat(vps.node.channel!);
    await new Promise((r) => setTimeout(r, 50));
    const res = await app.inject({ method: "GET", url: `/api/admin/nodes/${vps.id}`, headers: { "x-user": "admin" } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.info).toMatchObject({ version: expect.any(String), cpus: expect.any(Number) });
    expect(body.workspaces).toEqual([expect.objectContaining({ workspaceId: "ws-on-vps", name: "Client site", role: "primary" })]);
    expect(body.history.length).toBeGreaterThan(0);
    const list = await app.inject({ method: "GET", url: "/api/admin/nodes", headers: { "x-user": "admin" } });
    expect(list.json().mainVersion).toBe("0.1.0");
    expect(list.json().nodes.find((n: { id: string }) => n.id === vps.id).history.length).toBeGreaterThan(0);
  });

  it("restarts a node, audited", async () => {
    let restarted = 0;
    const original = process.exit;
    // The node answers, then exits for its restart policy to bring it back.
    process.exit = (() => {
      restarted++;
    }) as never;
    try {
      const res = await app.inject({ method: "POST", url: `/api/admin/nodes/${vps.id}/restart`, headers: { "x-user": "admin" } });
      expect(res.statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 300));
      expect(restarted).toBe(1);
      expect(audits.some((a) => a.action === "node.restart")).toBe(true);
    } finally {
      process.exit = original;
    }
  });
});
