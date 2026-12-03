import { describe, expect, it } from "vitest";
import type { Database } from "@ucch/db";
import { accountAreaAllows, normalizeAccountAccess } from "@ucch/protocol";
import { AccountAccessService, areaOfRoute } from "./account-access.js";

/** Every query resolves to `rows`. */
function fakeDb(rows: () => unknown[]) {
  let reads = 0;
  const chain = (): unknown =>
    new Proxy(
      {},
      {
        get(_t, key) {
          if (key === "then") {
            reads++;
            return (resolve: (v: unknown) => void) => resolve(rows());
          }
          return () => chain();
        },
      },
    );
  return { db: { select: () => chain() } as unknown as Database, reads: () => reads };
}

describe("normalizeAccountAccess", () => {
  it("reads anything left out as full, so an untouched account keeps everything", () => {
    expect(normalizeAccountAccess({})).toEqual({ terminal: "full", database: "full", knowledge: "full", resources: "full", chat: true });
    expect(normalizeAccountAccess(null).chat).toBe(true);
    expect(normalizeAccountAccess({ terminal: "none", database: "bogus", chat: false })).toMatchObject({
      terminal: "none",
      database: "full",
      chat: false,
    });
  });

  it("lets view read but not change, and none do neither", () => {
    const access = normalizeAccountAccess({ knowledge: "view", resources: "none" });
    expect(accountAreaAllows(access, "knowledge", "view")).toBe(true);
    expect(accountAreaAllows(access, "knowledge", "full")).toBe(false);
    expect(accountAreaAllows(access, "resources", "view")).toBe(false);
    expect(accountAreaAllows(access, "terminal", "full")).toBe(true);
  });
});

describe("areaOfRoute", () => {
  it("files each area's routes under it, reads by method", () => {
    expect(areaOfRoute("GET", "/api/workspaces/:id/ssh-hosts")).toEqual({ area: "terminal", need: "view" });
    expect(areaOfRoute("POST", "/api/ssh-hosts/:id/terminals")).toEqual({ area: "terminal", need: "full" });
    expect(areaOfRoute("POST", "/api/remote-chats/:chatId/stop")).toEqual({ area: "terminal", need: "full" });
    expect(areaOfRoute("GET", "/api/database-connections/:id/db/:db/tables")).toEqual({ area: "database", need: "view" });
    expect(areaOfRoute("POST", "/api/workspaces/:id/database-connections")).toEqual({ area: "database", need: "full" });
    expect(areaOfRoute("PATCH", "/api/workspaces/:id/notes/:noteId")).toEqual({ area: "knowledge", need: "full" });
    expect(areaOfRoute("GET", "/api/workspaces/:id/knowledge/:baseId/search")).toEqual({ area: "knowledge", need: "view" });
    expect(areaOfRoute("DELETE", "/api/workspaces/:id/resources/:storeId")).toEqual({ area: "resources", need: "full" });
    expect(areaOfRoute("POST", "/api/projects/:hash/file/from-resource")).toEqual({ area: "resources", need: "view" });
  });

  it("leaves everything else alone", () => {
    expect(areaOfRoute("GET", "/api/workspaces/:id/members")).toBeNull();
    expect(areaOfRoute("POST", "/api/projects/:hash/file")).toBeNull();
    expect(areaOfRoute("GET", "/api/workspaces/:id/notesy")).toBeNull();
    expect(areaOfRoute("GET", undefined)).toBeNull();
  });
});

describe("AccountAccessService", () => {
  it("caps an account by what is stored, and refuses chat when it is off", async () => {
    const { db } = fakeDb(() => [{ access: { database: "view", chat: false } }]);
    const service = new AccountAccessService(db, async () => false);
    expect(await service.allows("u1", "database", "view")).toBe(true);
    expect(await service.allows("u1", "database", "full")).toBe(false);
    expect(await service.chatRefusal("u1")).toMatch(/may not start sessions or send messages/);
  });

  it("never caps a server admin", async () => {
    const { db } = fakeDb(() => [{ access: { terminal: "none", chat: false } }]);
    const service = new AccountAccessService(db, async () => true);
    expect(await service.allows("u1", "terminal", "full")).toBe(true);
    expect(await service.chatRefusal("u1")).toBeNull();
  });

  it("reuses a read until told the account changed", async () => {
    let stored: unknown = { knowledge: "full" };
    const { db, reads } = fakeDb(() => [{ access: stored }]);
    const service = new AccountAccessService(db, async () => false);
    expect(await service.allows("u1", "knowledge", "full")).toBe(true);
    stored = { knowledge: "none" };
    expect(await service.allows("u1", "knowledge", "view")).toBe(true);
    expect(reads()).toBe(1);
    service.forget("u1");
    expect(await service.allows("u1", "knowledge", "view")).toBe(false);
  });
});
