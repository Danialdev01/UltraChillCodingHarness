import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Database } from "@ucch/db";
import { AddressProbes, type ServerAddressStore } from "./server-address.js";
import { registerServerSettingsRoutes, ServerSettingsStore } from "./server-settings-routes.js";

/** Every query resolves to `rows`; writes are recorded. */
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

async function app(options: { member: boolean; adminEmails?: string[]; email?: string; rows?: unknown[]; signedOut?: boolean; stopBackground?: (id: string, userId: string) => Promise<boolean> }) {
  const { db, writes } = fakeDb(() => options.rows ?? (options.adminEmails ? [{ email: options.email ?? null }] : options.member ? [{ flagged: true, n: 0 }] : []));
  const store = new ServerSettingsStore(db);
  const server = Fastify();
  server.decorateRequest("cookies", null as never);
  registerServerSettingsRoutes(server, {
    db,
    store,
    address: { origin: "https://ucch.test", source: "environment" } as ServerAddressStore,
    probes: new AddressProbes(),
    principalFor: async () => (options.signedOut ? null : { userId: "u1" }),
    stopBackground: options.stopBackground,
    adminEmails: options.adminEmails ?? [],
    live: () => ({ cpuPercent: 12, cores: 4, memoryPercent: 40, memoryUsedBytes: 4, memoryLimitBytes: 10, holding: false, sampledAt: null, history: [] }),
  });
  return { server, store, writes };
}

describe("/api/server/resources", () => {
  it("lets a server admin change the limits, and keeps them", async () => {
    const { server, store, writes } = await app({ member: true });
    const res = await server.inject({ method: "PATCH", url: "/api/server/resources", payload: { enabled: true, cpuLimitPercent: 70 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ canEdit: true, settings: { enabled: true, cpuLimitPercent: 70, memoryLimitPercent: 85 }, live: { cpuPercent: 12 } });
    expect(store.resources.cpuLimitPercent).toBe(70);
    expect(writes).toHaveLength(1);
  });

  it("refuses someone who administers nothing, and an invalid value", async () => {
    const { server } = await app({ member: false });
    expect((await server.inject({ method: "PATCH", url: "/api/server/resources", payload: { enabled: true } })).statusCode).toBe(403);
    expect((await server.inject({ method: "PATCH", url: "/api/server/resources", payload: { cpuLimitPercent: 500 } })).statusCode).toBe(400);
    expect((await server.inject({ method: "PATCH", url: "/api/server/resources", payload: { bogus: 1 } })).statusCode).toBe(400);
    const read = await server.inject({ method: "GET", url: "/api/server/resources" });
    expect(read.json()).toMatchObject({ canEdit: false, settings: { enabled: false } });
  });

  it("does not make a workspace owner a server admin", async () => {
    // Every query answers this row: an account that owns a workspace but is not
    // flagged, on a server where someone else already is an admin.
    const { server } = await app({ member: false, rows: [{ email: "dev@example.com", flagged: false, id: "someone-else", role: "owner" }] });
    expect((await server.inject({ method: "PATCH", url: "/api/server/resources", payload: { enabled: true } })).statusCode).toBe(403);
  });

  it("with SERVER_ADMIN_EMAILS set, only those accounts may change them", async () => {
    const admin = await app({ member: true, adminEmails: ["ops@example.com"], email: "OPS@example.com" });
    expect((await admin.server.inject({ method: "PATCH", url: "/api/server/resources", payload: { enabled: true } })).statusCode).toBe(200);
    const other = await app({ member: true, adminEmails: ["ops@example.com"], email: "dev@example.com" });
    expect((await other.server.inject({ method: "PATCH", url: "/api/server/resources", payload: { enabled: true } })).statusCode).toBe(403);
  });
});

describe("POST /api/server/background/:id/stop", () => {
  const stop = { method: "POST", url: "/api/server/background/50-7000/stop" } as const;

  it("stops for a server admin only, and says when it is already gone", async () => {
    const asked: string[] = [];
    const stopBackground = async (id: string, userId: string) => {
      asked.push(`${userId} ${id}`);
      return asked.length === 1;
    };
    expect((await (await app({ member: true, signedOut: true, stopBackground })).server.inject(stop)).statusCode).toBe(401);
    expect((await (await app({ member: false, stopBackground })).server.inject(stop)).statusCode).toBe(403);
    expect(asked).toEqual([]);
    const { server } = await app({ member: true, stopBackground });
    expect((await server.inject(stop)).json()).toEqual({ ok: true });
    expect((await server.inject(stop)).statusCode).toBe(404);
    expect(asked).toEqual(["u1 50-7000", "u1 50-7000"]);
  });
});
