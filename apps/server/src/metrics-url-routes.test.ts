import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Database } from "@ucch/db";
import { maskSecrets } from "./log-redact.js";
import { Registry } from "./metrics.js";
import { MemorySnapshotStore, MetricsHistory } from "./metrics-history.js";
import { MetricsUrlStore, registerMetricsUrlRoutes } from "./metrics-url-routes.js";

const KEY = "a".repeat(64);

/** A server_settings row in memory: `load` reads it, `#save` writes it. */
function fakeDb() {
  let metrics: unknown = {};
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ metrics }] }) }) }),
    insert: () => ({
      values: (v: { metrics: unknown }) => ({
        onConflictDoUpdate: async () => {
          metrics = v.metrics;
        },
      }),
    }),
  } as unknown as Database;
  return { db, stored: () => metrics };
}

async function setup(options: { admin?: boolean; secretKey?: string } = {}) {
  const { db, stored } = fakeDb();
  const store = new MetricsUrlStore(db, "secretKey" in options ? options.secretKey : KEY);
  await store.load();
  const registry = new Registry();
  registry.histogram("http_request_seconds", "HTTP", [0.1, 1], ["route", "method", "status"]).observe({ route: "/api/x", method: "GET", status: "200" }, 0.05);
  const history = new MetricsHistory({ store: new MemorySnapshotStore(), registry, bootId: "b", startedAt: Date.now() - 1000 });
  const audits: string[] = [];
  const server = Fastify();
  server.decorateRequest("cookies", null as never);
  server.addHook("onRequest", async (request) => {
    (request as unknown as { cookies: object }).cookies = {};
  });
  registerMetricsUrlRoutes(server, {
    store,
    history,
    registry,
    bootId: "b",
    startedAt: Date.now() - 1000,
    build: null,
    principalFor: async () => ({ userId: "u1" }),
    isAdmin: async () => options.admin ?? true,
    audit: async (_user, action) => void audits.push(action),
  });
  return { server, store, audits, stored };
}

describe("the live-metrics URL", () => {
  it("is off until made, and a 404 at any path meanwhile", async () => {
    const { server } = await setup();
    expect((await server.inject({ url: "/api/admin/metrics-url" })).json()).toMatchObject({ enabled: false, path: null });
    expect((await server.inject({ url: `/${"x".repeat(43)}/metric` })).statusCode).toBe(404);
  });

  it("serves the digest at the made path, the Prometheus text with format=prom, and one window on request", async () => {
    const { server, audits } = await setup();
    const made = (await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).json();
    expect(made.path).toMatch(/^\/[A-Za-z0-9_-]{43}\/metric$/);
    expect(audits).toEqual(["metrics_url.rotate"]);

    const res = await server.inject({ url: made.path });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(Object.keys(body.windows)).toEqual(["5m", "1h", "24h", "boot"]);
    expect(body.windows.boot.http.requests).toBe(1);

    expect((await server.inject({ url: `${made.path}?format=prom` })).body).toContain("http_request_seconds_bucket");
    expect(Object.keys((await server.inject({ url: `${made.path}?window=1h` })).json().windows)).toEqual(["1h"]);
    expect((await server.inject({ url: `${made.path}?window=7d` })).statusCode).toBe(400);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    expect(Object.keys((await server.inject({ url: `${made.path}?since=${since}` })).json().windows)).toEqual(["custom"]);
  });

  it("answers a wrong secret exactly as a missing page", async () => {
    const { server } = await setup();
    await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" });
    const wrong = await server.inject({ url: `/${"A".repeat(43)}/metric` });
    const missing = await server.inject({ url: "/nothing-here" });
    expect(wrong.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
  });

  it("retires the old path on rotation and every path on disable", async () => {
    const { server, store } = await setup();
    const first = (await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).json().path;
    const second = (await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).json().path;
    expect(second).not.toBe(first);
    expect((await server.inject({ url: first })).statusCode).toBe(404);
    expect((await server.inject({ url: second })).statusCode).toBe(200);
    expect(store.view().path).toBe(second);

    expect((await server.inject({ method: "DELETE", url: "/api/admin/metrics-url" })).json().enabled).toBe(false);
    expect((await server.inject({ url: second })).statusCode).toBe(404);
  });

  it("tells a server admin where agent turns' time went", async () => {
    const { server } = await setup();
    const body = (await server.inject({ url: "/api/admin/turn-timing" })).json();
    expect(Object.keys(body.windows)).toEqual(["1h", "24h"]);
    expect(body.windows["1h"].time.model.count).toBe(0);
    const denied = await setup({ admin: false });
    expect((await denied.server.inject({ url: "/api/admin/turn-timing" })).statusCode).toBe(403);
  });

  it("is managed by server admins only", async () => {
    const { server } = await setup({ admin: false });
    expect((await server.inject({ url: "/api/admin/metrics-url" })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url: "/api/admin/metrics-url" })).statusCode).toBe(403);
  });

  it("keeps only the hash without SECRET_KEY, so the path is shown once", async () => {
    const { server, stored } = await setup({ secretKey: undefined });
    const made = (await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).json();
    expect(made.path).toBeTruthy();
    expect(JSON.stringify(stored())).not.toContain(made.path.split("/")[1]);
    expect((await server.inject({ url: "/api/admin/metrics-url" })).json()).toMatchObject({ enabled: true, path: null, revealable: false });
    expect((await server.inject({ url: made.path })).statusCode).toBe(200);
  });

  it("is masked in log text", () => {
    const secret = "Ab_-".repeat(10) + "xyz";
    expect(maskSecrets(`GET /${secret}/metric?window=1h`)).toBe("GET /<redacted>/metric?window=1h");
  });
});
