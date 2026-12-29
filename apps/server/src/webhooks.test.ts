import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { threads, users, webhookDeliveries, webhooks, workspaceMembers } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "./auth.js";
import { EventBus } from "./bus.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";
import { registerWebhookRoutes } from "./webhooks-routes.js";
import { FAILURES_BEFORE_PAUSE, noticeOf, RETRY_DELAYS_MS, WEBHOOK_EVENTS, WebhookService, webhookUrlRefusal, type WebhookOptions } from "./webhooks.js";

const ID = "44444444-4444-4444-8444-444444444444";

describe("webhookUrlRefusal", () => {
  it("takes public https addresses only", () => {
    expect(webhookUrlRefusal("https://example.com/hook?x=1", true)).toBeNull();
    for (const url of ["nonsense", "http://example.com", "ftp://example.com", "https://me:pw@example.com", "https://127.0.0.1/x", "https://10.0.0.8", "https://[::1]/", "https://169.254.169.254/latest"]) {
      expect(webhookUrlRefusal(url, true), url).not.toBeNull();
    }
    expect(webhookUrlRefusal("http://127.0.0.1:9000/x", false)).toBeNull();
    expect(webhookUrlRefusal("http://10.0.0.8/x", false)).not.toBeNull();
  });
});

describe("noticeOf", () => {
  it("never carries what was said", () => {
    const notices = [
      { type: "thread.created", threadId: ID, projectId: ID, title: "SECRET" },
      { type: "agent.turn_failed", threadId: ID, turnId: ID, error: "SECRET" },
      { type: "agent.permission_requested", threadId: ID, turnId: ID, requestId: "r", toolUseId: null, toolName: "Bash", input: "SECRET", description: "SECRET" },
      { type: "agent.choice_requested", threadId: ID, requestId: "r", kind: "provider_down", title: "SECRET", detail: "SECRET", options: [] },
      { type: "run.waiting", threadId: ID, runId: ID, reason: "provider", detail: "SECRET", at: "" },
      { type: "run.finished", threadId: ID, runId: ID, status: "done", summary: "SECRET", at: "" },
      { type: "review.failed", projectId: ID, reviewId: ID, threadId: null, error: "SECRET" },
    ].map((event) => noticeOf(event as unknown as DomainEvent));
    expect(notices.every(Boolean)).toBe(true);
    expect(JSON.stringify(notices)).not.toContain("SECRET");
    expect(noticeOf({ type: "user.message", threadId: ID, text: "SECRET" } as DomainEvent)).toBeNull();
  });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("webhooks", () => {
  let test: TestDatabase;
  let server: Server;
  let url: string;
  let received: { headers: IncomingHttpHeaders; body: string }[];
  let respond: () => number;
  let now: number;
  let me: Awaited<ReturnType<typeof seedThread>>;
  let service: WebhookService;
  let errors: unknown[];

  beforeAll(async () => {
    test = await openTestDatabase();
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        const status = respond();
        res.writeHead(status, status === 302 ? { location: "/elsewhere" } : {}).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  }, 120_000);
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await test?.close();
  });

  const make = (over: Partial<WebhookOptions> = {}) =>
    new WebhookService(test.db, { secretKey: "ab".repeat(32), production: false, origin: "https://ucch.test", now: () => now, onError: (error) => errors.push(error), ...over });
  beforeEach(async () => {
    received = [];
    errors = [];
    respond = () => 200;
    now = Date.now();
    me = await seedThread(test.db);
    service = make();
  });
  afterEach(async () => {
    await service.stop();
    await test.db.delete(webhooks);
    expect(errors).toEqual([]);
  });

  async function hook(over: Partial<Parameters<WebhookService["create"]>[1]> = {}) {
    const made = await service.create(me.userId, { name: "app", url, events: [...WEBHOOK_EVENTS], workspaceId: null, ...over });
    if ("error" in made) throw new Error(made.error);
    return { id: made.webhook.id, secret: made.secret };
  }
  const event = (over: Record<string, unknown> = {}) =>
    ({ projectId: me.projectId, threadId: me.threadId, event: { type: "turn.started", threadId: me.threadId, turnId: ID, model: "m", ...over } as unknown as DomainEvent });
  const rows = (id: string) => test.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, id));
  const settled = async (id: string, check: (row: typeof webhookDeliveries.$inferSelect) => boolean) =>
    expect.poll(async () => (await rows(id)).every(check), { timeout: 5_000, interval: 15 }).toBe(true);

  it("tells of what happened, signed, with where it was", async () => {
    const { id, secret } = await hook();
    const bus = new EventBus();
    service.start(bus);
    bus.publish({ seq: 1, ...event() });
    await expect.poll(() => received.length).toBe(1);
    const [{ headers, body }] = received as [(typeof received)[number]];
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(headers["ucch-signature"]))!;
    expect(createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")).toBe(v1);
    const notice = JSON.parse(body);
    expect(notice).toMatchObject({ event: "turn.started", workspaceId: me.workspaceId, project: { id: me.projectId, name: "p" }, session: { id: me.threadId }, data: { turnId: ID, model: "m" } });
    expect(notice.url).toMatch(/^https:\/\/ucch\.test\/ws\w+\/p\/pr\w+\/th\w+$/);
    expect(headers["ucch-delivery"]).toBe(notice.id);
    await settled(id, (row) => row.status === "delivered" && row.attempts === 1 && row.responseStatus === 200);
    expect(JSON.stringify(await service.list(me.userId))).not.toContain(secret);
  });

  it("goes only to who asked, may see it, and is not suspended; and not for subagents", async () => {
    const wanted = await hook({ workspaceId: me.workspaceId });
    const deaf = await hook({ events: ["run.finished"] });
    const other = await seedThread(test.db);
    const theirs = await service.create(other.userId, { name: "x", url, events: ["turn.started"], workspaceId: null });
    expect(await service.create(other.userId, { name: "x", url, events: ["turn.started"], workspaceId: me.workspaceId })).toHaveProperty("error");
    await service.enqueue(event());
    expect([(await rows(wanted.id)).length, (await rows(deaf.id)).length]).toEqual([1, 0]);
    expect(await rows((theirs as { webhook: { id: string } }).webhook.id)).toEqual([]);
    await settled(wanted.id, (row) => row.status === "delivered");

    await test.db.update(threads).set({ parentThreadId: ID }).where(eq(threads.id, me.threadId));
    await service.enqueue(event());
    await test.db.update(threads).set({ parentThreadId: null }).where(eq(threads.id, me.threadId));
    await test.db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, me.userId));
    await service.enqueue(event());
    expect(await rows(wanted.id)).toHaveLength(1);
  });

  it("tries again on its schedule, with the same id, then gives up", async () => {
    respond = () => 500;
    const { id } = await hook();
    await service.enqueue(event());
    for (const [i, wait] of RETRY_DELAYS_MS.entries()) {
      await settled(id, (row) => row.attempts === i + 1 && row.status === "pending" && row.error === "it answered 500");
      now += wait - 1_000;
      await service.pump();
      expect(received).toHaveLength(i + 1);
      now += 1_000;
      await service.pump();
    }
    await settled(id, (row) => row.status === "failed" && row.attempts === 8);
    expect(new Set(received.map((r) => r.headers["ucch-delivery"])).size).toBe(1);
    expect(RETRY_DELAYS_MS.reduce((a, b) => a + b) / 3_600_000).toBeCloseTo(23.6, 1);

    respond = () => 204;
    const [row] = await rows(id);
    await service.resend(me.userId, id, row!.id);
    await settled(id, (r) => r.status === "delivered");
    expect((await test.db.select().from(webhooks).where(eq(webhooks.id, id)))[0]!.failures).toBe(0);
  });

  it("pauses after too many failures in a row, and starts clean when turned on", async () => {
    respond = () => 500;
    const { id } = await hook();
    await test.db.update(webhooks).set({ failures: FAILURES_BEFORE_PAUSE - 1 }).where(eq(webhooks.id, id));
    await test.db.insert(webhookDeliveries).values([
      { webhookId: id, event: "turn.started", payload: "{}", attempts: 7, nextAttemptAt: new Date(now) },
      { webhookId: id, event: "turn.started", payload: "{}", nextAttemptAt: new Date(now + 60_000) },
    ]);
    await service.pump();
    await settled(id, (row) => row.status === "failed");
    expect((await service.list(me.userId))[0]).toMatchObject({ enabled: false, pausedReason: expect.stringContaining("Paused") });
    await service.enqueue(event());
    expect(await rows(id)).toHaveLength(2);
    expect(await service.update(me.userId, id, { enabled: true })).toMatchObject({ enabled: true, pausedReason: null });
  });

  it("sends what an earlier process left, once each however often it looks", async () => {
    const { id } = await hook();
    await test.db.insert(webhookDeliveries).values(Array.from({ length: 30 }, (_v, i) => ({ webhookId: id, event: "turn.started", payload: JSON.stringify({ i }), nextAttemptAt: new Date(now - 1) })));
    service = make();
    service.start(new EventBus());
    await Promise.all(Array.from({ length: 10 }, () => service.pump()));
    await settled(id, (row) => row.status === "delivered");
    expect(received).toHaveLength(30);
  });

  it("does not tell someone who lost the project since", async () => {
    const { id } = await hook();
    await test.db.insert(webhookDeliveries).values({ webhookId: id, event: "turn.started", projectId: me.projectId, payload: "{}", nextAttemptAt: new Date(now) });
    await test.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, me.userId));
    await service.pump();
    await settled(id, (row) => row.status === "failed" && /no longer open/.test(row.error!));
    expect(received).toEqual([]);
  });

  it("does not follow a redirect, nor go to a name that is private", async () => {
    respond = () => 302;
    const { id } = await hook();
    expect(await service.test(me.userId, id)).toMatchObject({ status: "failed", responseStatus: 302, error: expect.stringContaining("redirect") });
    expect(received).toHaveLength(1);
    await service.stop();
    service = make({ production: true, resolve: async () => ["10.0.0.8"] });
    await test.db.update(webhooks).set({ url: "https://inside.example.com/" }).where(eq(webhooks.id, id));
    expect(await service.test(me.userId, id)).toMatchObject({ status: "failed", responseStatus: null, error: expect.stringContaining("private") });
  });

  it("forgets old deliveries, and needs a key to keep secrets", async () => {
    const { id } = await hook();
    const old = new Date(now - 15 * 24 * 3_600_000);
    await test.db.insert(webhookDeliveries).values([
      { webhookId: id, event: "a", payload: "{}", status: "delivered", createdAt: old },
      { webhookId: id, event: "b", payload: "{}", status: "pending", createdAt: old, nextAttemptAt: new Date(now + 1e6) },
      { webhookId: id, event: "c", payload: "{}", status: "failed" },
    ]);
    await service.sweep();
    expect((await rows(id)).map((row) => row.event).sort()).toEqual(["b", "c"]);
    expect(await make({ secretKey: undefined }).create(me.userId, { name: "x", url, events: ["turn.started"], workspaceId: null })).toMatchObject({ error: expect.stringContaining("SECRET_KEY") });
  });

  it("is managed by its owner, signed in, and by no key", async () => {
    const { id, secret } = await hook();
    let principal: Principal | null = { userId: me.userId, sessionId: "s", scopes: ["admin"] };
    const app = Fastify();
    registerWebhookRoutes(app, { principal: async () => principal, webhooks: service });
    const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", path = "", payload?: object) => {
      const response = await app.inject({ method, url: `/api/webhooks${path}`, ...(payload ? { payload } : {}) });
      return { status: response.statusCode, body: response.json() };
    };
    expect((await call("GET")).body).toMatchObject({ available: true, webhooks: [{ id, enabled: true }] });
    expect((await call("POST", "", { name: "n", url: "http://10.0.0.8", events: ["turn.started"] })).status).toBe(409);
    expect((await call("POST", "", { name: "n", url, events: [] })).status).toBe(400);
    expect(await call("PATCH", `/${id}`, { enabled: false })).toMatchObject({ status: 200, body: { webhook: { enabled: false } } });
    const rotated = await call("POST", `/${id}/secret`);
    expect(rotated.body.secret).toMatch(/^whsec_/);
    expect(rotated.body.secret).not.toBe(secret);
    expect((await call("POST", `/${id}/test`)).body.delivery).toMatchObject({ status: "delivered" });
    expect((await call("GET", `/${id}/deliveries`)).body.deliveries).toHaveLength(1);
    expect((await call("DELETE", "/not-an-id")).status).toBe(404);

    const { userId } = await seedThread(test.db);
    principal = { userId, sessionId: "s", scopes: ["admin"] };
    for (const [method, path] of [["PATCH", ""], ["DELETE", ""], ["POST", "/secret"], ["POST", "/test"], ["GET", "/deliveries"]] as const) {
      expect((await call(method, `/${id}${path}`, method === "PATCH" ? { name: "z" } : undefined)).status, path).toBe(404);
    }
    principal = { userId: me.userId, sessionId: "apikey:x", scopes: ["read", "write", "exec"], apiKey: { id: "x", access: "write" } };
    expect((await call("GET")).status).toBe(401);
    principal = { userId: me.userId, sessionId: "s", scopes: ["admin"] };
    expect((await call("DELETE", `/${id}`)).status).toBe(200);
    await app.close();
  });
});
