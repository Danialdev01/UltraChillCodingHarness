import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Database } from "@ucch/db";
import { ROLE_PERMISSIONS, type WorkspaceRole } from "@ucch/protocol";
import { ServerSettingsStore } from "../server-settings-routes.js";
import { registerCodeIndexRoutes } from "./routes.js";
import type { CodeIndexService } from "./service.js";

const WS = "00000000-0000-4000-8000-0000000000aa";
const P1 = "11111111-1111-4111-8111-111111111111";

/** Every query resolves to `rows()`; writes are recorded. */
function fakeDb(rows: () => unknown[]) {
  const writes: unknown[] = [];
  const chain = (): unknown =>
    new Proxy(
      {},
      {
        get(_t, key) {
          if (key === "then") return (resolve: (v: unknown) => void) => resolve(rows());
          return () => chain();
        },
      },
    );
  const db = {
    select: () => chain(),
    insert: () => ({ values: (v: unknown) => ({ onConflictDoUpdate: async () => void writes.push(v) }) }),
  } as unknown as Database;
  return { db, writes };
}

function app(options: { role: WorkspaceRole | null; admin?: boolean; rows?: () => unknown[] }) {
  const { db, writes } = fakeDb(options.rows ?? (() => (options.admin ? [{ role: "owner", flagged: true, agentSettings: {}, id: P1 }] : [{ agentSettings: {}, id: P1 }])));
  const store = new ServerSettingsStore(db);
  const indexed: string[] = [];
  const service = {
    unavailable: () => null,
    workspaceStatus: async (id: string) => ({ workspaceId: id, available: true, enabled: true, linkProjects: true, linkable: true, projects: [] }),
    links: async () => ({ links: [], truncated: false }),
    index: async (projectId: string) => void indexed.push(projectId),
    indexWorkspace: async (workspaceId: string) => void indexed.push(`all:${workspaceId}`),
    live: async () => ({ available: true, version: "0.12.1", unavailableReason: null, diskBytes: 10, queue: { queued: 0, running: 0, held: false }, states: {} }),
  } as unknown as CodeIndexService;
  const server = Fastify();
  server.decorateRequest("cookies", null as never);
  registerCodeIndexRoutes(server, {
    db,
    service,
    store,
    adminEmails: [],
    principalFor: async () => ({ userId: "u1" }),
    workspaceAllows: async (_ws, _u, permission) => (options.role ? ROLE_PERMISSIONS[options.role].includes(permission) : false),
  });
  return { server, store, writes, indexed };
}

describe("the code index routes", () => {
  it("show a workspace's status to anyone who can see it, and nobody else", async () => {
    expect((await app({ role: "viewer" }).server.inject({ method: "GET", url: `/api/workspaces/${WS}/code-index` })).statusCode).toBe(200);
    expect((await app({ role: null }).server.inject({ method: "GET", url: `/api/workspaces/${WS}/code-index` })).statusCode).toBe(404);
    expect((await app({ role: null }).server.inject({ method: "GET", url: `/api/workspaces/${WS}/code-index/links` })).statusCode).toBe(404);
  });

  it("reindex for a member, not a viewer", async () => {
    const viewer = app({ role: "viewer" });
    expect((await viewer.server.inject({ method: "POST", url: `/api/workspaces/${WS}/code-index/reindex`, payload: {} })).statusCode).toBe(403);
    expect(viewer.indexed).toEqual([]);
    const member = app({ role: "member" });
    expect((await member.server.inject({ method: "POST", url: `/api/workspaces/${WS}/code-index/reindex`, payload: { projectId: P1 } })).statusCode).toBe(200);
    expect((await member.server.inject({ method: "POST", url: `/api/workspaces/${WS}/code-index/reindex`, payload: {} })).statusCode).toBe(200);
    expect(member.indexed).toEqual([P1, `all:${WS}`]);
    expect((await member.server.inject({ method: "POST", url: `/api/workspaces/${WS}/code-index/reindex`, payload: { repo_path: "/" } })).statusCode).toBe(400);
  });

  it("refuse a reindex when the workspace or its project is not found", async () => {
    const member = app({ role: "member", rows: () => [{ agentSettings: {} }].filter(() => false) });
    const res = await member.server.inject({ method: "POST", url: `/api/workspaces/${WS}/code-index/reindex`, payload: { projectId: P1 } });
    expect(res.statusCode).toBe(404);
    expect(member.indexed).toEqual([]);
  });

  it("let a server admin change the settings, field by field", async () => {
    const admin = app({ role: "owner", admin: true });
    const res = await admin.server.inject({ method: "PATCH", url: "/api/server/code-index", payload: { maxRssMb: 4096, providers: { codex: false } } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ canEdit: true, settings: { maxRssMb: 4096, providers: { native: true, claude: true, codex: false, omp: true } } });
    expect(admin.store.codeIndex.providers.codex).toBe(false);
    expect((await admin.server.inject({ method: "PATCH", url: "/api/server/code-index", payload: { concurrency: 9 } })).statusCode).toBe(400);
    expect((await admin.server.inject({ method: "PATCH", url: "/api/server/code-index", payload: { bogus: true } })).statusCode).toBe(400);
  });

  it("refuse the settings to someone who administers nothing", async () => {
    const member = app({ role: "member", rows: () => [] });
    expect((await member.server.inject({ method: "PATCH", url: "/api/server/code-index", payload: { enabled: false } })).statusCode).toBe(403);
    expect((await member.server.inject({ method: "GET", url: "/api/server/code-index" })).json()).toMatchObject({ canEdit: false, live: { version: "0.12.1" } });
  });
});
