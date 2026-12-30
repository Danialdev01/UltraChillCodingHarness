import { apiKeys } from "@ucch/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_KEY_PREFIX, ApiKeyLimiter, apiKeyRefusal, ApiKeyStore, bearerApiKey, isApiKeyToken } from "./api-keys.js";
import { AuthService } from "./auth.js";
import type { Config } from "./config.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";


const token = `${API_KEY_PREFIX}${"a".repeat(43)}`;

describe("bearerApiKey", () => {
  it("takes a ucch_pat_ token from a Bearer header", () => {
    expect(bearerApiKey(`Bearer ${token}`)).toBe(token);
    expect(bearerApiKey(`bearer   ${token}`)).toBe(token);
  });
  it("ignores other schemes and other tokens", () => {
    expect(bearerApiKey(undefined)).toBeUndefined();
    expect(bearerApiKey(`Basic ${token}`)).toBeUndefined();
    expect(bearerApiKey("Bearer sk-something-else-entirely-long")).toBeUndefined();
    expect(bearerApiKey(`Bearer ${API_KEY_PREFIX}short`)).toBeUndefined();
  });
  it("knows its own tokens", () => {
    expect(isApiKeyToken(token)).toBe(true);
    expect(isApiKeyToken("session-cookie-value")).toBe(false);
  });
});

describe("apiKeyRefusal", () => {
  it("lets a write key CRUD ordinary routes", () => {
    for (const method of ["GET", "POST", "PATCH", "DELETE"]) expect(apiKeyRefusal(method, "/api/projects/:hash/tasks", "write")).toBeNull();
    expect(apiKeyRefusal("PUT", "/api/settings/default-model", "write")).toBeNull();
    expect(apiKeyRefusal("POST", "/api/projects/:hash/env/vars", "write")).toBeNull();
  });

  it("keeps a read key to reads", () => {
    expect(apiKeyRefusal("GET", "/api/workspaces", "read")).toBeNull();
    expect(apiKeyRefusal("GET", "/api/v1/events", "read")).toBeNull();
    for (const route of ["/api/workspaces", "/api/ws-ticket", "/api/v1/commands"]) expect(apiKeyRefusal("POST", route, "read")).toMatch(/read-only/);
  });

  it("refuses account, sign-in, admin, server and key management to every key", () => {
    for (const route of ["/api/account/keys", "/api/auth/logout", "/api/admin/users", "/api/api-keys", "/api/api-keys/:id", "/api/webhooks", "/api/server/resources", "/api/nodes/device/approve", "/api/usage-report"]) {
      expect(apiKeyRefusal("GET", route, "write"), route).toMatch(/cannot manage/);
      expect(apiKeyRefusal("POST", route, "write"), route).toMatch(/cannot manage/);
    }
  });

  it("lets a key read AI limits, and not change them", () => {
    for (const route of ["/api/account/quotas", "/api/account/quotas/accounts", "/api/account/openrouter/quota"]) {
      expect(apiKeyRefusal("GET", route, "read")).toBeNull();
      expect(apiKeyRefusal("POST", route, "write")).toMatch(/cannot manage/);
    }
  });

  it("refuses stored secrets to every key", () => {
    const refused = [
      ["POST", "/api/projects/:hash/env/vars/:varId/reveal"],
      ["POST", "/api/projects/:hash/env/requests/:id/approve"],
      ["POST", "/api/projects/:hash/env/requests/:id/deny"],
      ["DELETE", "/api/projects/:hash/env/grants/:id"],
      ["POST", "/api/projects/:hash/env/unlock"],
      ["PUT", "/api/projects/:hash/env/project-key"],
      ["PUT", "/api/settings/github"],
      ["PUT", "/api/settings/claude-token"],
      ["DELETE", "/api/providers/:id/credentials"],
      ["PATCH", "/api/agent-profiles/:id"],
    ] as const;
    for (const [method, route] of refused) expect(apiKeyRefusal(method, route, "write"), route).toMatch(/stored secrets/);
  });
});

describe("ApiKeyLimiter", () => {
  it("counts each key by the minute, and says how long to wait", () => {
    const limiter = new ApiKeyLimiter(2);
    expect([limiter.take("a", 0), limiter.take("a", 1), limiter.take("a", 30_000), limiter.take("b", 30_000)]).toEqual([null, null, 30, null]);
    expect(limiter.take("a", 60_000)).toBeNull();
  });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("a key's life", () => {
  let test: TestDatabase;
  beforeAll(async () => {
    test = await openTestDatabase();
  }, 120_000);
  afterAll(() => test?.close());

  async function made(expiresAt: Date | null = null) {
    const { userId } = await seedThread(test.db);
    const store = new ApiKeyStore(test.db);
    const auth = new AuthService(test.db, { DEV_AUTH_BYPASS: false } as Config, store);
    const ended: string[] = [];
    auth.onSessionsEnded((ids) => ended.push(...ids));
    const key = await store.create(userId, { name: "k", access: "write", expiresAt });
    if ("error" in key) throw new Error(key.error);
    return { userId, store, auth, ended, token: key.token, id: key.key.id };
  }

  it("ends what it holds open when it is revoked, its tickets too", async () => {
    const { auth, store, ended, token, id, userId } = await made();
    const principal = await auth.resolveSession(token);
    expect(principal).toMatchObject({ userId, apiKey: { id, access: "write" } });
    const { ticket } = auth.issueTicket(principal!);
    expect(await store.revoke(userId, id)).toBe(true);
    expect(ended).toEqual([`apikey:${id}`]);
    expect(await auth.resolveSession(token)).toBeNull();
    expect(await auth.redeemTicket(ticket)).toBeNull();
  });

  it("does not work while its account is suspended, at once, and does again after", async () => {
    const { auth, ended, token, id, userId } = await made();
    expect(await auth.resolveSession(token)).not.toBeNull();
    await auth.setSuspended(userId, true);
    expect(ended).toContain(`apikey:${id}`);
    expect(await auth.resolveSession(token)).toBeNull();
    expect(await auth.sessionActive(`apikey:${id}`)).toBe(false);
    await auth.setSuspended(userId, false);
    expect(await auth.resolveSession(token)).not.toBeNull();
  });

  it("ends when its time is up", async () => {
    const { auth, store, ended, token, id } = await made(new Date(Date.now() + 60_000));
    expect(await auth.resolveSession(token)).not.toBeNull();
    store.sweepExpired();
    expect(ended).toEqual([]);
    store.sweepExpired(Date.now() + 61_000);
    expect(ended).toEqual([`apikey:${id}`]);
    await test.db.update(apiKeys).set({ expiresAt: new Date(0) }).where(eq(apiKeys.id, id));
    expect(await auth.resolveSession(token)).toBeNull();
  });
});
