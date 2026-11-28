import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it } from "vitest";
import { ROLE_PERMISSIONS, type WorkspaceRole } from "@ucch/protocol";
import { registerWorkspaceNoteRoutes } from "./workspace-notes-routes.js";
import type { NotesService } from "./notes.js";

const WS = "00000000-0000-4000-8000-000000000001";
const ROOT_ID = "00000000-0000-4000-8000-0000000000aa";
const PAGE = "00000000-0000-4000-8000-0000000000bb";
const roles: Record<string, WorkspaceRole> = { owner: "owner", member: "member", viewer: "viewer" };

function build() {
  const changed: (string | null)[] = [];
  const owners: unknown[] = [];
  const page = { id: PAGE, parentId: ROOT_ID, title: "Targets", icon: null, cover: null, position: 0, updatedAt: new Date().toISOString() };
  const notes = {
    async ensureRoot(owner: unknown) {
      owners.push(owner);
      return { id: ROOT_ID };
    },
    async list(owner: unknown) {
      owners.push(owner);
      return [page];
    },
    async create(owner: unknown) {
      owners.push(owner);
      return { ...page, content: { type: "doc" } };
    },
    async search() {
      return [{ id: PAGE, title: "Targets", snippet: "2026 revenue" }];
    },
    async graph() {
      return { nodes: [], edges: [] };
    },
    async tags() {
      return [];
    },
    async remove() {
      return [];
    },
  } as unknown as NotesService;
  const app = Fastify();
  void app.register(cookie);
  registerWorkspaceNoteRoutes(app, {
    principalFor: async (cookies) => (cookies.who ? { userId: cookies.who } : null),
    workspaceAllows: async (ws, userId, permission) => {
      const role = roles[userId];
      return ws === WS && role !== undefined && ROLE_PERMISSIONS[role].includes(permission);
    },
    workspaceName: async () => "Acme",
    notes,
    assetsDir: "/nonexistent",
    maxImageBytes: 1024,
    audit: async () => undefined,
    changed: (_ws, noteId) => changed.push(noteId),
  });
  return { app, changed, owners };
}

const as = (who: string) => ({ cookie: `who=${who}` });

describe("workspace notes routes", () => {
  it("hides the workspace from the signed-out and from strangers", async () => {
    const { app } = build();
    expect((await app.inject({ url: `/api/workspaces/${WS}/notes` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/workspaces/${WS}/notes`, headers: as("stranger") })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/workspaces/not-a-uuid/notes`, headers: as("owner") })).statusCode).toBe(404);
  });

  it("lets a viewer read the tree, search and graph, scoped to the workspace", async () => {
    const { app, owners } = build();
    const tree = await app.inject({ url: `/api/workspaces/${WS}/notes`, headers: as("viewer") });
    expect(tree.statusCode).toBe(200);
    expect(tree.json()).toMatchObject({ rootId: ROOT_ID, notes: [{ id: PAGE }] });
    expect(owners.every((o) => JSON.stringify(o) === JSON.stringify({ workspaceId: WS }))).toBe(true);
    const search = await app.inject({ url: `/api/workspaces/${WS}/notes/search?q=revenue`, headers: as("viewer") });
    expect(search.json().hits).toHaveLength(1);
    expect((await app.inject({ url: `/api/workspaces/${WS}/notes/graph`, headers: as("viewer") })).statusCode).toBe(200);
  });

  it("refuses a viewer's writes with 403 and changes nothing", async () => {
    const { app, changed } = build();
    const create = await app.inject({ method: "POST", url: `/api/workspaces/${WS}/notes`, headers: as("viewer"), payload: { parentId: ROOT_ID } });
    expect(create.statusCode).toBe(403);
    const del = await app.inject({ method: "DELETE", url: `/api/workspaces/${WS}/notes/${PAGE}`, headers: as("viewer") });
    expect(del.statusCode).toBe(403);
    expect(changed).toEqual([]);
  });

  it("lets a member create a page and tells the catalog", async () => {
    const { app, changed } = build();
    const res = await app.inject({ method: "POST", url: `/api/workspaces/${WS}/notes`, headers: as("member"), payload: { parentId: ROOT_ID, title: "Targets" } });
    expect(res.statusCode).toBeLessThan(300);
    expect(changed).toContain(PAGE);
  });

  it("rejects an empty search", async () => {
    const { app } = build();
    expect((await app.inject({ url: `/api/workspaces/${WS}/notes/search?q=`, headers: as("viewer") })).statusCode).toBe(400);
  });
});
