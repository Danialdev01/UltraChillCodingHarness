import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { projects } from "@ucch/db";
import type { DelegateRequest } from "@ucch/protocol";
import type { Principal } from "../auth.js";
import { TEST_DATABASE_AVAILABLE } from "../runs/test-db.js";
import { readable, readPlace, registerPlaceGate } from "./place-read.js";
import { dropTemplate, pair } from "./test-support.js";

describe("what may be read of a computer's folder", () => {
  it("is a fixed list, with the query each read has", () => {
    expect(readable("file", { path: "a.ts", session: "x", other: "y" })).toEqual({ path: "a.ts" });
    expect(readable("git/commits/abc123/diff", { path: "a" })).toEqual({ path: "a" });
    for (const route of ["file/raw", "../env", "git/../env", "env", "git/pulls", "files/", "threads", "git/commits/../../env", "file\n"]) expect(readable(route, {})).toBeNull();
  });
});

let world: Awaited<ReturnType<typeof pair>> | null = null;
const NODE = "device-1";
let nativeId = "";
let hash = "";
let asked: string[] = [];
let grants: { projectId: string | null; remoteApproval: boolean }[] = [];
let who: Partial<Principal> | null = null;
let online = true;
let owner: string | null = null;

async function setUp() {
  world = await pair();
  const { laptop, server } = world;
  nativeId = await server.addNative(laptop, NODE);
  hash = (await server.db.select().from(projects).where(eq(projects.id, nativeId)))[0]!.hash;
  asked = [];
  grants = [{ projectId: laptop.projectId, remoteApproval: true }];
  who = { userId: server.userId };
  online = true;
  owner = server.userId;
  const there = Fastify();
  there.get("/*", async (request, reply) => {
    asked.push(request.url);
    if (request.url.includes("huge")) return reply.send("x".repeat(7 * 1024 * 1024));
    return { from: "laptop" };
  });
  const read = (input: DelegateRequest<"delegate.read">) =>
    readPlace({ app: there, db: laptop.db, service: { finder: laptop.finder, records: laptop.records, grants: { list: async () => grants } } as never, userId: laptop.userId, owner: () => owner, headers: {} }, input);
  const app = Fastify();
  app.decorateRequest("cookies", null as never);
  registerPlaceGate(app, {
    db: server.db,
    service: { client: server.client },
    nodes: {
      store: { getNode: async () => ({ name: "laptop", ownerUserId: server.userId }) },
      registry: { channel: () => (online ? { call: async (_method, params) => read(params as never) } : null), has: () => true },
    },
    principal: async () => who as Principal | null,
    project: async (h, userId) => (h === hash && userId !== "stranger" ? { id: nativeId } : null),
  });
  app.all("/api/projects/:hash/*", async () => ({ from: "main" }));
  return app;
}
type App = Awaited<ReturnType<typeof setUp>>;

describe.runIf(TEST_DATABASE_AVAILABLE)("the page of a project on a computer", { timeout: 60_000 }, () => {
  let app: App;
  beforeEach(async () => { app = await setUp(); }, 60_000);
  afterEach(async () => {
    await world?.close();
    world = null;
  });
  afterAll(dropTemplate);
  const get = async (route: string) => {
    const reply = await app.inject({ method: "GET", url: `/api/projects/${hash}/${route}` });
    return { status: reply.statusCode, body: reply.json() as { from?: string; error?: string; code?: string } };
  };

  it("reads files and changes there, for its owner, by the project's address there", async () => {
    expect(await get("file?path=src%2Fa.ts&evil=1")).toEqual({ status: 200, body: { from: "laptop" } });
    const [local] = await world!.laptop.db.select({ hash: projects.hash }).from(projects).where(eq(projects.id, world!.laptop.projectId));
    expect(asked).toEqual([`/api/projects/${local!.hash}/file?path=src%2Fa.ts`]);
    expect((await get("git/status")).body.from).toBe("laptop");
    // What has nothing to do with the folder is main's.
    expect((await get("threads")).body.from).toBe("main");
  });

  it("sends no secrets, nothing too large, and changes nothing", async () => {
    for (const path of [".env", "a/../.env", ".ssh/id_rsa"]) expect((await get(`file?path=${encodeURIComponent(path)}`)).status).toBe(403);
    expect((await get("git/diff?path=.env")).status).toBe(403);
    expect(asked).toEqual([]);
    expect((await get("file?path=huge")).status).toBe(413);
    for (const [method, route] of [["PUT", "file"], ["POST", "git/commit"], ["GET", "file/raw?path=a"], ["POST", "env/vars"]] as const) {
      const reply = await app.inject({ method, url: `/api/projects/${hash}/${route}` });
      expect([route, reply.statusCode, reply.json().code]).toEqual([route, 409, "on_computer"]);
    }
  });

  it("answers nobody else, not an API key, and not without permission", async () => {
    who = { userId: "someone-else" };
    expect((await get("files")).status).toBe(403);
    who = { userId: "stranger" };
    expect((await get("files")).status).toBe(404);
    who = { userId: world!.server.userId, apiKey: { id: "k", access: "full" } as never };
    expect((await get("files")).status).toBe(403);
    who = null;
    expect((await get("files")).status).toBe(401);
    who = { userId: world!.server.userId };
    grants = [];
    expect((await get("files")).status).toBe(403);
    grants = [{ projectId: null, remoteApproval: true }];
    owner = "another-account";
    expect((await get("files")).status).toBe(409);
    expect(asked).toEqual([]);
    online = false;
    expect(await get("files")).toMatchObject({ status: 503, body: { code: "computer_offline" } });
  });
});
