import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { serverSettings, users } from "@ucch/db";
import { parseServerAddress, type ServerAddress } from "@ucch/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { webOrigin } from "./config.js";
import { verifyPassword } from "./password.js";
import { AddressProbes, probeFailure, ServerAddressStore } from "./server-address.js";
import { isServerAdmin, registerServerSettingsRoutes, ServerSettingsStore } from "./server-settings-routes.js";
import { FirstSetup, registerSetupRoutes } from "./setup-routes.js";
import { openTestDatabase, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";

const address = (input: string): ServerAddress => {
  const parsed = parseServerAddress(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.address;
};

type TestConfig = ConstructorParameters<typeof ServerAddressStore>[1] & ConstructorParameters<typeof FirstSetup>[1];
const blank = (over: Partial<TestConfig> = {}): TestConfig => ({
  ADDRESS_FROM_ENV: false,
  PUBLIC_WEB_ORIGIN: undefined,
  ROOT_DOMAIN: "ucch.localhost",
  PUBLIC_SCHEME: "http",
  PUBLIC_PREVIEW_PORT: undefined,
  UCCH_NATIVE: undefined,
  DEV_AUTH_BYPASS: false,
  DEFAULT_USER_EMAIL: undefined,
  DEFAULT_USER_PASSWORD: undefined,
  ...over,
});
const ENV = { ADDRESS_FROM_ENV: true, ROOT_DOMAIN: "ucch.example.com", PUBLIC_SCHEME: "https" } as const;

describe.skipIf(!TEST_DATABASE_AVAILABLE)("first setup", () => {
  let test: TestDatabase;
  beforeAll(async () => {
    test = await openTestDatabase();
  }, 120_000);
  afterAll(async () => {
    await test?.close();
  });
  beforeEach(async () => {
    await test.db.delete(serverSettings);
    await test.db.delete(users);
  });

  /** A server as it is after a start with this environment. */
  async function boot(config = blank()) {
    const store = new ServerAddressStore(test.db, config);
    await store.load();
    const setup = new FirstSetup(test.db, config, store);
    await setup.load();
    const probes = new AddressProbes();
    const created: string[] = [];
    const app = Fastify();
    app.decorateRequest("cookies", null as never);
    await app.register(rateLimit, { global: false });
    registerSetupRoutes(app, { setup, probes, accountCreated: async (id) => void created.push(id) });
    const settings = new ServerSettingsStore(test.db);
    registerServerSettingsRoutes(app, {
      db: test.db,
      store: settings,
      address: store,
      probes,
      adminEmails: [],
      principalFor: async () => {
        const [user] = await test.db.select({ id: users.id }).from(users).limit(1);
        return user ? { userId: user.id } : null;
      },
      live: () => ({ cpuPercent: null, cores: null, memoryPercent: null, memoryUsedBytes: null, memoryLimitBytes: null, holding: false, sampledAt: null, history: [] }),
    });
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload, headers: { origin: "http://10.1.2.3:3000", host: "10.1.2.3:3000" } });
    return { config, store, setup, app, created, post };
  }
  const account = { email: "Me@Example.com", password: "a-long-password" };

  it("is asked for on an empty server with no address, and by nobody else", async () => {
    expect((await boot()).setup.state).toEqual({ required: true, needsAccount: true });
    expect((await boot(blank({ PUBLIC_SCHEME: "https" }))).setup.required).toBe(true);
    expect((await boot(blank(ENV))).setup.required).toBe(false);
    expect((await boot(blank({ UCCH_NATIVE: "1" }))).setup.required).toBe(false);
    expect((await boot(blank({ DEV_AUTH_BYPASS: true }))).setup.required).toBe(false);
    await test.db.insert(users).values({ login: "someone" });
    expect((await boot()).setup.required).toBe(false);
  });

  it("leaves a server set up by its environment exactly as it was", async () => {
    await test.db.insert(users).values({ login: "someone" });
    await test.db.insert(serverSettings).values({ id: "server", address: { origin: "https://elsewhere.example.org" } });
    const { config, store, setup, app } = await boot(blank(ENV));
    expect(config).toEqual(blank(ENV));
    expect(webOrigin(config)).toBe("https://ucch.example.com");
    expect([...store.allowedOrigins()]).toEqual(["https://ucch.example.com"]);
    for (const path of ["/", "/login", "/abc"]) expect(setup.redirectFor("GET", path)).toBeNull();
    expect(setup.originAllowed("/api/setup", "https://evil.example", "evil.example")).toBe(false);
    expect(store.source).toBe("environment");
    await test.db.update(users).set({ isServerAdmin: true });
    expect((await app.inject({ method: "PATCH", url: "/api/server/address", payload: { origin: "other.example.com" } })).statusCode).toBe(409);
  });

  it("needs the code", async () => {
    const { post, setup } = await boot();
    for (const code of ["", "WRONG", "AAAA-AAAA-AAAA"]) {
      expect((await post("/api/setup", { code, origin: "ucch.example.com", ...account })).statusCode).toBe(403);
      expect((await post("/api/setup/check", { code, origin: "ucch.example.com" })).statusCode).toBe(403);
    }
    expect(setup.required).toBe(true);
    expect(await test.db.select().from(users)).toHaveLength(0);
  });

  it("limits guesses", async () => {
    const { post } = await boot();
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await post("/api/setup", { code: "x", origin: "a.example.com", ...account })).statusCode);
    expect(codes.at(-1)).toBe(429);
  });

  it("saves the address, makes the admin and closes", async () => {
    const { post, setup, config, store, created } = await boot();
    const code = setup.code!.toLowerCase().replaceAll("-", " ");
    expect(setup.redirectFor("GET", "/login")).toBe("/setup");
    const done = await post("/api/setup", { code, origin: "ucch.example.org:8443", ...account });
    expect(done.json()).toEqual({ origin: "https://ucch.example.org:8443" });
    const [user] = await test.db.select().from(users);
    expect(user).toMatchObject({ email: "me@example.com", login: "me", isServerAdmin: true });
    expect(await verifyPassword(account.password, user!.passwordHash!)).toBe(true);
    expect(created).toEqual([user!.id]);
    expect(await isServerAdmin(test.db, [], user!.id)).toBe(true);
    expect(config).toMatchObject({ PUBLIC_WEB_ORIGIN: "https://ucch.example.org:8443", ROOT_DOMAIN: "ucch.example.org", PUBLIC_SCHEME: "https", PUBLIC_PREVIEW_PORT: 8443 });
    // The page it was done on may still be used until a restart.
    expect(store.allowedOrigins()).toContain("http://10.1.2.3:3000");
    expect(setup.redirectFor("GET", "/setup")).toBe("/login");
    expect((await post("/api/setup", { code, origin: "evil.example.com", ...account })).statusCode).toBe(409);

    const again = await boot();
    expect(again.setup.required).toBe(false);
    expect(again.store.setupDone).toBe(true);
    expect(webOrigin(again.config)).toBe("https://ucch.example.org:8443");
    // ROOT_DOMAIN added later wins: the way back in from a wrong address.
    expect(webOrigin((await boot(blank(ENV))).config)).toBe("https://ucch.example.com");
  });

  it("lets one of two people finish", async () => {
    const { post, setup } = await boot();
    const results = await Promise.all(["a", "b"].map((name) => post("/api/setup", { code: setup.code!, origin: `${name}.example.com`, email: `${name}@example.com`, password: "a-long-password" })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await test.db.select().from(users)).toHaveLength(1);
  });

  it("makes the environment's account when it names one", async () => {
    const { post, setup } = await boot(blank({ DEFAULT_USER_EMAIL: "Owner@example.com", DEFAULT_USER_PASSWORD: "from-the-environment" }));
    expect(setup.state.needsAccount).toBe(false);
    expect((await post("/api/setup", { code: setup.code!, origin: "ucch.example.com" })).statusCode).toBe(200);
    const [user] = await test.db.select().from(users);
    expect(user?.email).toBe("owner@example.com");
  });

  it("asks for an account and a valid address", async () => {
    const { post, setup } = await boot();
    const code = setup.code!;
    expect((await post("/api/setup", { code, origin: "ucch.example.com" })).statusCode).toBe(400);
    expect((await post("/api/setup", { code, origin: "ucch.example.com/app", ...account })).statusCode).toBe(400);
    expect((await post("/api/setup", { code, origin: "ucch.example.com", email: "me@example.com", password: "short" })).statusCode).toBe(400);
    expect(setup.required).toBe(true);
  });

  it("accepts posts only from the page's own host, to setup alone", async () => {
    const { setup } = await boot();
    expect(setup.originAllowed("/api/setup", "https://my.example.com", "my.example.com")).toBe(true);
    expect(setup.originAllowed("/api/setup", "https://evil.example.com", "my.example.com")).toBe(false);
    expect(setup.originAllowed("/api/auth/login", "https://my.example.com", "my.example.com")).toBe(false);
    expect(setup.originAllowed("/api/setupx", "https://my.example.com", "my.example.com")).toBe(false);
  });

  it("lets an admin change the address of a server that has none in its environment", async () => {
    await test.db.insert(users).values({ login: "admin", isServerAdmin: true });
    const { app, config, store } = await boot();
    const before = webOrigin(config);
    const changed = await app.inject({ method: "PATCH", url: "/api/server/address", payload: { origin: "ucch.example.net" } });
    expect(changed.json()).toEqual({ origin: "https://ucch.example.net", source: "saved", canEdit: true });
    expect(store.allowedOrigins()).toContain(before);
    const [row] = await test.db.select().from(serverSettings).where(eq(serverSettings.id, "server"));
    expect(row?.address).toEqual({ origin: "https://ucch.example.net" });
    expect((await boot()).store.setupDone).toBe(false);
  });
});

describe("address probes", () => {
  let server: Server;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    server = createServer(handler!);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return address(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  };

  it("knows its own server from another", async () => {
    const probes = new AddressProbes();
    const own = await listen((req, res) => {
      if (!probes.handleRequest(req, res)) res.writeHead(404).end();
    });
    expect(await probes.check(own)).toEqual({ origin: own.origin, app: "ok", preview: null });
    expect((await new AddressProbes().check(own)).app).toBe("other");
  });

  it("says why an address did not answer", async () => {
    const closed = await listen(() => {});
    await new Promise((resolve) => server.close(resolve));
    expect((await new AddressProbes().check(closed)).app).toBe("refused");
    const cause = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });
    expect(probeFailure(cause("ENOTFOUND"))).toBe("dns");
    expect(probeFailure(cause("DEPTH_ZERO_SELF_SIGNED_CERT"))).toBe("certificate");
    expect(probeFailure(new DOMException("late", "TimeoutError"))).toBe("timeout");
    expect(probeFailure(cause("EWHAT"))).toBe("failed");
  });
});
