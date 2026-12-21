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
    db,
    logs: { read: async (query) => ({ entries: [{ time: null, service: "server" as const, level: query.level, message: query.text ?? "" }], nextUntil: null, missing: [], truncated: false }) },
    containerLogs: async (id) => `${id} up\nDB_PASSWORD=hunter22`,
    system: async () => ({ host: {} }),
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

  it("keeps logs and production data closed until an admin opens them", async () => {
    const { server, audits } = await setup();
    const open = (access: string) => server.inject({ method: "POST", url: "/api/admin/metrics-url/access", payload: { access } });
    expect((await open("full")).statusCode).toBe(409);
    const { path } = (await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).json();
    for (const page of ["logs", "errors", "data", "data/users", "system"]) {
      expect((await server.inject({ url: `${path}/${page}` })).statusCode).toBe(403);
      expect((await server.inject({ url: `/${"A".repeat(43)}/metric/${page}` })).statusCode).toBe(404);
    }
    expect((await server.inject({ url: path })).json().more).toContain("are off");

    expect((await open("everything")).statusCode).toBe(400);
    expect((await open("full")).json()).toMatchObject({ enabled: true, access: "full", path });
    expect(audits).toContain("metrics_url.access");
    expect((await server.inject({ url: path })).json().more["/logs"]).toBeTruthy();
    expect((await server.inject({ url: `${path}/system` })).json()).toEqual({ host: {} });
    expect((await server.inject({ url: `${path}/logs?level=warn&q=boom` })).json().entries[0]).toMatchObject({ level: "warn", message: "boom" });
    expect((await server.inject({ url: `${path}/logs?level=loud` })).statusCode).toBe(400);
    expect((await server.inject({ url: `${path}/logs?service=mail` })).statusCode).toBe(400);
    expect((await server.inject({ url: `${path}/logs?container=app` })).json().lines).toEqual(["app up", "DB_PASSWORD=<redacted>"]);
    expect((await server.inject({ method: "POST", url: `${path}/data/users` })).statusCode).toBe(404);

    // Rotating keeps the choice; turning the URL off forgets it.
    expect((await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).json().access).toBe("full");
    await server.inject({ method: "DELETE", url: "/api/admin/metrics-url" });
    expect((await server.inject({ method: "POST", url: "/api/admin/metrics-url/rotate" })).json().access).toBe("metrics");
  });

  it("lets only an admin open them", async () => {
    const { server } = await setup({ admin: false });
    expect((await server.inject({ method: "POST", url: "/api/admin/metrics-url/access", payload: { access: "full" } })).statusCode).toBe(403);
  });

  it("claims the pages under the URL from the web app, and only those", async () => {
    const { store } = await setup();
    const { path } = await store.rotate();
    expect(store.matches(`${path}/data/turns`)).toBe(true);
    expect(store.matches(`${path}s`)).toBe(false);
    expect(store.matches(`/${"A".repeat(43)}/metric/data`)).toBe(false);
  });

  it("is masked in log text", () => {
    const secret = "Ab_-".repeat(10) + "xyz";
    expect(maskSecrets(`GET /${secret}/metric?window=1h`)).toBe("GET /<redacted>/metric?window=1h");
  });
});
