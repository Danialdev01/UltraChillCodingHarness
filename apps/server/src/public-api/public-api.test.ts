import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { projects, threads, workspaceMembers } from "@ucch/db";
import type { Command, DomainEvent, Scope } from "@ucch/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ProjectAccess } from "../access.js";
import { apiKeyRefusal, type ApiKeyAccess } from "../api-keys.js";
import type { Principal } from "../auth.js";
import { EventBus } from "../bus.js";
import type { EngineResult } from "../engine.js";
import { EventStore } from "../eventstore.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "../runs/test-db.js";
import { EventStreams, MAX_STREAMS_PER_CALLER } from "./event-stream.js";
import { DESCRIBED, openApiDocument } from "./openapi.js";
import { rewritePublicApi } from "./rewrite.js";
import { registerPublicApiRoutes } from "./routes.js";
import { PublicSessions } from "./sessions.js";

describe("rewritePublicApi", () => {
  it("answers its own routes and passes the rest to the app's", () => {
    for (const url of ["/api/v1/status", "/api/v1/sessions?limit=1", "/api/v1/sessions/x/events", "/api/v1/openapi.json"]) expect(rewritePublicApi("GET", url)).toBe(url);
    expect(rewritePublicApi("POST", "/api/v1/projects/abc/sessions")).toBe("/api/v1/projects/abc/sessions");
    expect(rewritePublicApi("DELETE", "/api/v1/projects/abc/sessions/def?discard=1")).toBe("/api/projects/abc/sessions/def?discard=1");
    expect(rewritePublicApi("GET", "/api/v1/workspaces?x=1")).toBe("/api/workspaces?x=1");
    expect(rewritePublicApi("GET", "/api/v1/statuses")).toBe("/api/statuses");
    for (const url of ["/api/workspaces", "/api/v1x/y", "/", "/api/v1"]) expect(rewritePublicApi("GET", url)).toBe(url);
  });

  it("cannot be used to reach a refused route, however the address is written", async () => {
    const app = Fastify({ rewriteUrl: (request) => rewritePublicApi(request.method, request.url ?? "/") });
    app.addHook("onRequest", async (request, reply) => {
      const route = request.routeOptions.url;
      const refusal = route ? apiKeyRefusal(request.method, route, "write") : null;
      if (refusal) return reply.code(403).send({ error: refusal });
    });
    app.get("/api/account/keys", async () => "secret");
    app.get("/api/account/quotas", async () => "limits");
    for (const url of ["/api/account/keys", "/api/%61ccount/keys", "/api/v1/account/keys", "/api/v1/%61ccount/k%65ys", "/api/account/keys?x=/api/account/quotas"]) {
      expect((await app.inject({ url })).statusCode, url).toBe(403);
    }
    expect((await app.inject({ url: "/api/v1/account/quotas" })).body).toBe("limits");
    await app.close();
  });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("the public API", () => {
  let test: TestDatabase;
  let app: FastifyInstance;
  let base: string;
  let bus: EventBus;
  let store: EventStore;
  let streams: EventStreams;
  let me: Awaited<ReturnType<typeof seedThread>>;
  let other: Awaited<ReturnType<typeof seedThread>>;
  let access: ApiKeyAccess;
  let active: boolean;
  let answer: (command: Command) => EngineResult | Promise<EngineResult>;
  let sent: Command[];
  const turnId = randomUUID();

  beforeAll(async () => {
    test = await openTestDatabase();
    bus = new EventBus();
    store = new EventStore(test.db, bus);
    const sessions = new PublicSessions(test.db, () => "https://ucch.test/");
    const projectAccess = new ProjectAccess(test.db);
    streams = new EventStreams({ bus, sessions, active: async () => active, heartbeatMs: 40, recheckMs: 60 });
    app = Fastify();
    registerPublicApiRoutes(app, {
      origin: "https://ucch.test",
      principal: async (request): Promise<Principal | null> => {
        const userId = request.headers["x-user"];
        const scopes: Scope[] = access === "read" ? ["read"] : ["read", "write", "exec"];
        return typeof userId === "string" ? { userId, sessionId: `apikey:${userId}`, scopes, apiKey: { id: userId, access } } : null;
      },
      dispatch: async (_principal, command) => {
        sent.push(command);
        return answer(command);
      },
      sessions,
      streams,
      projectByHash: async (hash, userId) => {
        const [row] = await test.db.select({ id: projects.id }).from(projects).where(eq(projects.hash, hash));
        return row && (await projectAccess.canAccessProject(userId, row.id)) ? row : null;
      },
      projectIds: async (userId, workspaceId) => {
        if (workspaceId && !(await projectAccess.canAccessWorkspace(userId, workspaceId))) return null;
        const rows = await test.db
          .select({ id: projects.id })
          .from(projects)
          .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, projects.workspaceId), eq(workspaceMembers.userId, userId)));
        return rows.map(({ id }) => id);
      },
      canAccessProject: (userId, projectId) => projectAccess.canAccessProject(userId, projectId),
      usageToday: async () => ({ costUsd: 1.5, requests: 2, tokens: 30 }),
      worktreeWaitMs: 300,
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/v1`;
  }, 120_000);
  afterAll(async () => {
    streams?.closeAll();
    await app?.close();
    await test?.close();
  });
  beforeEach(async () => {
    me = await seedThread(test.db);
    other = await seedThread(test.db);
    access = "write";
    active = true;
    sent = [];
    answer = () => ({ ok: true, events: [] });
  });

  const call = async (method: "GET" | "POST", path: string, body?: unknown, user: string | null = me.userId) => {
    const response = await app.inject({ method, url: `/api/v1${path}`, headers: user ? { "x-user": user } : {}, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: response.statusCode, body: response.json() };
  };
  const append = (events: DomainEvent[], at = me) => store.append({ projectId: at.projectId, threadId: at.threadId }, events);
  const says = (text: string, at = me): DomainEvent => ({ type: "user.message", threadId: at.threadId, text }) as DomainEvent;
  const replies = (text: string): DomainEvent =>
    ({ type: "agent.message", threadId: me.threadId, turnId, content: [{ type: "text", text }, { type: "tool_use", name: "Bash", input: {} }] }) as DomainEvent;
  const asks = (requestId: string): DomainEvent =>
    ({ type: "agent.permission_requested", threadId: me.threadId, turnId, requestId, toolUseId: null, toolName: "Bash", input: { command: "ls" }, description: null }) as DomainEvent;
  const status = (value: string, id = me.threadId) => test.db.update(threads).set({ status: value }).where(eq(threads.id, id));

  it("wants a key, and hides what is another's", async () => {
    expect(await call("GET", "/sessions", undefined, null)).toMatchObject({ status: 401, body: { code: "unauthorized" } });
    const listed = await call("GET", "/sessions");
    expect(listed.body.sessions.map((s: { id: string }) => s.id)).toEqual([me.threadId]);
    for (const path of ["", "/messages", "/events"]) expect((await call("GET", `/sessions/${other.threadId}${path}`)).status).toBe(404);
    for (const [path, body] of [["/messages", { text: "hi" }], ["/cancel", {}], ["/permissions/r", { behavior: "allow" }]] as const) {
      expect((await call("POST", `/sessions/${other.threadId}${path}`, body)).status).toBe(404);
    }
    expect((await call("GET", `/events?session=${other.threadId}`)).status).toBe(404);
    expect((await call("GET", `/events?workspace=${other.workspaceId}`)).status).toBe(404);
    expect((await call("GET", "/sessions/not-an-id")).status).toBe(404);
    expect(sent).toEqual([]);
  });

  it("pages sessions without missing or repeating one, even at the same moment", async () => {
    const at = new Date("2026-01-01T00:00:00.123Z");
    await test.db.insert(threads).values(Array.from({ length: 5 }, (_v, i) => ({ projectId: me.projectId, hash: `${me.threadId.slice(0, 8)}${i}`, lastActivityAt: at })));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { body }: { body: { sessions: { id: string }[]; nextCursor: string | null } } = await call("GET", `/sessions?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...body.sessions.map((s) => s.id));
      cursor = body.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    expect((await call("GET", "/sessions?cursor=nonsense")).status).toBe(400);
    expect((await call("GET", "/sessions?status=sleeping")).status).toBe(400);
  });

  it("says what a session waits for, until it is answered or its turn ends", async () => {
    await status("running");
    await append([asks("a"), asks("b"), { type: "agent.permission_resolved", threadId: me.threadId, turnId, requestId: "a", behavior: "allow" } as unknown as DomainEvent]);
    expect((await call("GET", `/sessions/${me.threadId}`)).body.session).toMatchObject({
      waiting: true,
      status: "running",
      url: expect.stringMatching(/^https:\/\/ucch\.test\/ws\w+\/p\/pr\w+\/th\w+$/),
      pending: { permissions: [{ requestId: "b", toolName: "Bash", input: { command: "ls" } }], choices: [] },
    });
    expect((await call("GET", "/status")).body).toMatchObject({ running: 1, queued: 0, waiting: 1, usageToday: { costUsd: 1.5 } });

    expect((await call("POST", `/sessions/${me.threadId}/permissions/a`, { behavior: "allow" })).status).toBe(404);
    expect((await call("POST", `/sessions/${me.threadId}/permissions/b`, { behavior: "maybe" })).status).toBe(400);
    expect((await call("POST", `/sessions/${me.threadId}/permissions/b`, { behavior: "deny", message: "no" })).status).toBe(200);
    expect(sent).toEqual([{ type: "thread.permission_reply", threadId: me.threadId, requestId: "b", behavior: "deny", message: "no" }]);

    await append([{ type: "agent.turn_failed", threadId: me.threadId, turnId, error: "x" } as DomainEvent]);
    expect((await call("GET", `/sessions/${me.threadId}`)).body.session.waiting).toBe(false);
  });

  it("keeps a choice open after its turn", async () => {
    await append([{ type: "agent.choice_requested", threadId: me.threadId, requestId: "c", kind: "provider_down", title: "Go on?", options: [] } as unknown as DomainEvent]);
    expect((await call("GET", "/status")).body).toMatchObject({ running: 0, waiting: 1 });
    expect((await call("POST", `/sessions/${me.threadId}/choices/c`, { optionId: "retry" })).status).toBe(200);
    expect(sent[0]).toMatchObject({ type: "thread.choice_reply", requestId: "c", optionId: "retry" });
  });

  it("gives messages without the tools, and pages both ways", async () => {
    await append([says("one"), replies("two"), asks("x"), says("three")]);
    const { body } = await call("GET", `/sessions/${me.threadId}/messages`);
    expect(body.messages.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([["user", "one"], ["agent", "two"], ["user", "three"]]);
    const newest = (await call("GET", `/sessions/${me.threadId}/messages?limit=1`)).body;
    expect(newest).toMatchObject({ messages: [{ text: "three" }], hasMore: true });
    expect((await call("GET", `/sessions/${me.threadId}/messages?limit=5&before=${newest.firstSeq}`)).body).toMatchObject({ messages: [{ text: "one" }, { text: "two" }], hasMore: false });
    const events = (await call("GET", `/sessions/${me.threadId}/events?after=${body.firstSeq}&limit=2`)).body;
    expect(events.events.map((e: { event: DomainEvent }) => e.event.type)).toEqual(["agent.message", "agent.permission_requested"]);
    expect(events.hasMore).toBe(true);
    expect((await call("GET", `/sessions/${me.threadId}/events?after=1&before=2`)).status).toBe(400);
  });

  it("passes on what the engine says, and checks commands first", async () => {
    expect((await call("POST", `/sessions/${me.threadId}/messages`, { text: "go", provider: "claude", effort: "high" })).status).toBe(202);
    expect(sent).toEqual([{ type: "thread.send", threadId: me.threadId, text: "go", provider: "claude", effort: "high" }]);
    expect((await call("POST", `/sessions/${me.threadId}/messages`, { text: "go", images: [] })).status).toBe(400);
    expect((await call("POST", "/commands", { type: "no.such" })).status).toBe(400);
    expect(sent).toHaveLength(1);
    for (const [code, http] of [["forbidden", 403], ["conflict", 409], ["not_found", 404], ["invalid", 400]] as const) {
      answer = () => ({ ok: false, code, message: "because" });
      expect(await call("POST", "/commands", { type: "thread.cancel", threadId: me.threadId })).toEqual({ status: http, body: { error: "because", code } });
    }
  });

  it("starts a session with its prompt, once its folder is there", async () => {
    const [project] = await test.db.select().from(projects).where(eq(projects.id, me.projectId));
    const made = randomUUID();
    answer = async (command) => {
      if (command.type !== "thread.create") return { ok: true, events: [] };
      await test.db.insert(threads).values({ id: made, projectId: me.projectId, hash: made.slice(0, 12), worktreeState: "creating" });
      setTimeout(() => void test.db.update(threads).set({ worktreeState: "ready" }).where(eq(threads.id, made)).then(() => {}), 50);
      return { ok: true, events: [{ id: "1", projectId: me.projectId, threadId: made, seq: 0, createdAt: "", event: { type: "thread.created", threadId: made, projectId: me.projectId, title: "t" } }] };
    };
    const { status: code, body } = await call("POST", `/projects/${project!.hash}/sessions`, { baseBranch: "main", prompt: { text: "go" } });
    expect([code, body.session.id, body.prompt]).toEqual([201, made, { sent: true }]);
    expect(sent.map((c) => c.type)).toEqual(["thread.create", "thread.send"]);

    // The session stands though its prompt does not.
    await test.db.delete(threads).where(eq(threads.id, made));
    const create = answer;
    answer = async (command) => (command.type === "thread.send" ? { ok: false, code: "forbidden", message: "no credits" } : create(command));
    const refused = await call("POST", `/projects/${project!.hash}/sessions`, { prompt: { text: "go" } });
    expect(refused).toMatchObject({ status: 201, body: { session: { id: made }, prompt: { sent: false, code: "forbidden", error: "no credits" } } });

    const [theirs] = await test.db.select().from(projects).where(eq(projects.id, other.projectId));
    expect((await call("POST", `/projects/${theirs!.hash}/sessions`, {})).status).toBe(404);
  });

  /** Reads a stream until `enough`, the end, or three seconds. */
  async function listen(query: string, headers: Record<string, string> = {}) {
    const abort = new AbortController();
    const response = await fetch(`${base}/events${query}`, { headers: { "x-user": me.userId, ...headers }, signal: abort.signal });
    const reader = response.body!.getReader();
    let text = "";
    let ended = false;
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      ended = true;
    })().catch(() => {});
    const items = () =>
      text
        .split("\n\n")
        .filter((block) => block.includes("data: "))
        .map((block) => ({ id: /^id: (\d+)$/m.exec(block)?.[1], ...JSON.parse(/^data: (.*)$/m.exec(block)![1]!) }));
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      items,
      text: () => text,
      ended: () => ended,
      until: (enough: () => boolean) => expect.poll(enough, { timeout: 3_000, interval: 10 }).toBe(true),
      stop: async () => {
        abort.abort();
        await pump;
      },
    };
  }

  it("streams every project the person may open, and nobody else's, live", async () => {
    access = "read";
    const stream = await listen("?types=user.message,agent.*");
    expect([stream.status, stream.type]).toEqual([200, "text/event-stream; charset=utf-8"]);
    await stream.until(() => stream.text().includes("connected"));
    await append([says("theirs", other)], other);
    await append([says("mine")]);
    await append([{ type: "thread.cancel_requested", threadId: me.threadId } as DomainEvent, asks("q")]);
    await stream.until(() => stream.items().length >= 2);
    expect(stream.items().map((i) => [i.event.type, i.sessionId, i.id])).toEqual([
      ["user.message", me.threadId, undefined],
      ["agent.permission_requested", me.threadId, undefined],
    ]);
    await stream.until(() => stream.text().includes(": ping"));
    await stream.stop();
  });

  it("resumes a session's stream with no gap and no repeat while more is written", async () => {
    await append(Array.from({ length: 1_200 }, (_v, i) => says(`m${i}`)));
    const writing = (async () => {
      for (let i = 0; i < 20; i++) await append([says(`live${i}`)]);
    })();
    const stream = await listen(`?session=${me.threadId}`, { "last-event-id": "99" });
    await writing;
    await stream.until(() => stream.items().some((i) => i.event.text === "live19"));
    const ids = stream.items().map((i) => Number(i.id));
    expect(ids).toEqual(Array.from({ length: 1_220 - 100 }, (_v, i) => 100 + i));
    await stream.stop();
  }, 30_000);

  it("streams an answer as it is written to its session alone, and never what somebody types", async () => {
    const one = await listen(`?session=${me.threadId}`);
    const all = await listen("");
    await all.until(() => all.text().includes("connected") && one.text().includes("connected"));
    const publish = (event: unknown) => bus.publish({ seq: null, projectId: me.projectId, threadId: me.threadId, event: event as DomainEvent });
    publish({ type: "agent.text_delta", threadId: me.threadId, turnId, text: "he" });
    publish({ type: "composer.changed", projectId: me.projectId, threadId: me.threadId });
    await append([says("end")]);
    await one.until(() => one.items().length >= 2);
    await all.until(() => all.items().length >= 1);
    expect(one.items().map((i) => i.event.type)).toEqual(["agent.text_delta", "user.message"]);
    expect(all.items().map((i) => i.event.type)).toEqual(["user.message"]);
    await Promise.all([one.stop(), all.stop()]);
  });

  it("closes when the key ends, the person loses the project, or the key stops working", async () => {
    const byKey = await listen("");
    streams.closeSessions([`apikey:${me.userId}`]);
    await byKey.until(byKey.ended);

    const byAccess = await listen(`?session=${me.threadId}`);
    await test.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, me.userId));
    await byAccess.until(byAccess.ended);

    const checked = await listen("");
    active = false;
    await checked.until(checked.ended);
  });

  it("holds a key to its number of streams", async () => {
    const held = await Promise.all(Array.from({ length: MAX_STREAMS_PER_CALLER }, () => listen("")));
    expect(await call("GET", "/events")).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    await held[0]!.stop();
    await expect.poll(() => streams.full(`apikey:${me.userId}`)).toBe(false);
    await Promise.all(held.map((stream) => stream.stop()));
  });

  it("drops a client that does not read", async () => {
    let unsent = 0;
    let destroyed = false;
    const res = { on: () => res, off: () => res, writeHead: () => res, end: () => res, write: (text: string) => (unsent += text.length) < 0, get writableLength() { return unsent; }, destroy: () => { destroyed = true; } };
    await streams.open(res as never, { userId: me.userId, sessionId: "slow", threadId: null, projects: async () => [me.projectId], types: null, after: null });
    for (let i = 0; i < 6; i++) bus.publish({ seq: i, projectId: me.projectId, threadId: me.threadId, event: says("x".repeat(1024 * 1024)) });
    expect(destroyed).toBe(true);
    expect(bus.watching({ name: "project", projectId: me.projectId })).toBe(false);
  });

  it("describes each of its routes, and only routes there are", async () => {
    const own = new Set<string>();
    const probe = Fastify();
    probe.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) if (method !== "HEAD") own.add(`${method} ${route.url.replace("/api/v1", "")}`);
    });
    registerPublicApiRoutes(probe, {} as never);
    const described = DESCRIBED.map((key) => key.replace(/\{(\w+)\}/g, ":$1"));
    expect([...own].filter((route) => !described.includes(route))).toEqual([]);

    const folder = join(import.meta.dirname, "..");
    const source = readdirSync(folder).filter((name) => /routes\.ts$|^index\.ts$/.test(name)).map((name) => readFileSync(join(folder, name), "utf8")).join("\n");
    const missing = described.filter((route) => {
      if (own.has(route)) return false;
      const [method, path] = route.split(" ") as [string, string];
      // Staging is registered for both words at once.
      const written = path.replace(/\/git\/(un)?stage$/, "/git/${action}").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return !new RegExp(`app\\.${method.toLowerCase()}(<[^(]*>)?\\(\\s*["\`]/api${written}["\`]`).test(source);
    });
    expect(missing).toEqual([]);

    const document = (await call("GET", "/openapi.json", undefined, null)).body;
    expect(document.servers).toEqual([{ url: "https://ucch.test/api/v1" }]);
    expect(document).toEqual(JSON.parse(JSON.stringify(openApiDocument("https://ucch.test"))));
    const ids = Object.values(document.paths as Record<string, Record<string, { operationId: string }>>).flatMap((path) => Object.values(path).map((o) => o.operationId));
    expect(new Set(ids).size).toBe(ids.length);
    for (const [, name] of JSON.stringify(document).matchAll(/#\/components\/schemas\/(\w+)/g)) expect(document.components.schemas).toHaveProperty(name!);
    await probe.close();
  });
});
