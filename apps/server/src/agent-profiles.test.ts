import Fastify from "fastify";
import type { AntigravityLogin } from "@ucch/providers";
import { describe, expect, it, vi } from "vitest";
import { AgentProfiles, ProfileError, cleanLabel, contextAllowed, ESTIMATED_LIMIT_MS, isDefaultRow, limitedUntil, toView } from "./agent-profiles.js";
import { registerAgentProfileRoutes, type AgentProfileRouteDeps } from "./agent-profiles-routes.js";
import { AntigravityAuth, AntigravityLoginError } from "./antigravity-auth.js";
import { isDefaultProfile, profileKey } from "./profile-ref.js";

const row = (over: Record<string, unknown> = {}) =>
  ({
    id: "p1",
    subject: "u1",
    provider: "claude",
    label: "Work",
    context: "work",
    dirName: "claude-abc",
    authStatus: "signed_in",
    limitResetsAt: null,
    limitEstimated: false,
    lastUsedAt: null,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    ...over,
  }) as never;

describe("profiles", () => {
  it("know the Default account by its folder, which is the provider's own", () => {
    expect(isDefaultRow({ provider: "claude", dirName: "claude" })).toBe(true);
    expect(isDefaultRow({ provider: "claude", dirName: "claude-abc" })).toBe(false);
    expect(isDefaultProfile("codex", undefined)).toBe(true);
    expect(profileKey("u1", "claude", { id: "p1", dirName: "claude" })).toBe("u1");
    expect(profileKey("u1", "claude", { id: "p1", dirName: "claude-abc" })).toBe("u1/p1");
  });

  it("clean a label, and refuse an empty or overlong one", () => {
    expect(cleanLabel("  My   work  ")).toBe("My work");
    expect(cleanLabel("   ")).toBeNull();
    expect(cleanLabel("x".repeat(41))).toBeNull();
    expect(cleanLabel(3)).toBeNull();
  });

  it("are limited only while the reset time is ahead", () => {
    const now = Date.parse("2026-11-14T12:00:00Z");
    expect(limitedUntil(row({ limitResetsAt: new Date(now + 60_000) }), now)).not.toBeNull();
    expect(limitedUntil(row({ limitResetsAt: new Date(now - 60_000) }), now)).toBeNull();
    const view = toView(row({ limitResetsAt: new Date(now - 1), limitEstimated: true }), now);
    expect(view).toMatchObject({ limitedUntil: null, limitEstimated: false, isDefault: false, context: "work" });
    expect(ESTIMATED_LIMIT_MS).toBe(5 * 60 * 60_000);
  });

  it("match a project's required context, and anything when it asks for none", () => {
    expect(contextAllowed(null, "personal")).toBe(true);
    expect(contextAllowed("work", "work")).toBe(true);
    expect(contextAllowed("work", "personal")).toBe(false);
  });
});

// -- Antigravity pilot (plan11) --------------------------------------------------

const PILOT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROFILE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const URL = "https://accounts.google.com/o/oauth2/auth?response_type=code&state=s1";

/** A login process double: the link at once, and a code accepted when it is "good". */
function fakeLogin() {
  const written: string[] = [];
  let finish!: (result: { ok: true } | { ok: false; error: string }) => void;
  const done = new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => (finish = resolve));
  let cancelled = false;
  const login: AntigravityLogin = {
    url: Promise.resolve(URL),
    done,
    submit(answer) {
      if (cancelled || !/^[\w./~-]+$/.test(answer.trim())) return false;
      written.push(answer.trim());
      finish(answer.trim() === "good" ? { ok: true } : { ok: false, error: "Antigravity could not finish Google sign-in. Start sign-in again." });
      return true;
    },
    cancel() {
      cancelled = true;
      finish({ ok: false, error: "cancelled" });
    },
  };
  return { login, written, isCancelled: () => cancelled };
}

function auth(over: Partial<ConstructorParameters<typeof AntigravityAuth>[0]> = {}) {
  const logins: ReturnType<typeof fakeLogin>[] = [];
  const signedIn = vi.fn(async () => {});
  let now = 0;
  const service = new AntigravityAuth({
    eligible: (subject) => subject === PILOT,
    start: async () => {
      const made = fakeLogin();
      logins.push(made);
      return made.login;
    },
    signedIn,
    now: () => now,
    ttlMs: 60_000,
    ...over,
  });
  return { service, logins, signedIn, advance: (ms: number) => (now += ms) };
}

describe("Antigravity sign-in", () => {
  it("shows the owner the CLI's link and relays their code to that login process", async () => {
    const { service, logins, signedIn } = auth();
    const view = await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    expect(view.url).toBe(URL);
    await service.submit({ profileId: PROFILE, attemptId: view.attemptId, userId: PILOT, code: "good" });
    expect(logins[0]!.written).toEqual(["good"]);
    expect(signedIn).toHaveBeenCalledWith(PILOT, PROFILE);
    expect(service.current(PROFILE, PILOT)).toBeNull();
  });

  it("refuses anyone but the pilot user, and a workspace's subscription", async () => {
    const { service, logins } = auth();
    await expect(service.begin({ subject: OTHER, profileId: PROFILE, ownerUserId: OTHER })).rejects.toMatchObject({ code: "forbidden" });
    await expect(service.begin({ subject: "ws-x", profileId: PROFILE, ownerUserId: PILOT })).rejects.toMatchObject({ code: "forbidden" });
    expect(logins).toHaveLength(0);
  });

  it("rejects a code from another person or for another attempt, and never repeats the code", async () => {
    const { service, logins } = auth();
    const view = await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    await expect(service.submit({ profileId: PROFILE, attemptId: view.attemptId, userId: OTHER, code: "good" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(service.submit({ profileId: PROFILE, attemptId: "another", userId: PILOT, code: "good" })).rejects.toMatchObject({ code: "not_found" });
    const bad = await service.submit({ profileId: PROFILE, attemptId: view.attemptId, userId: PILOT, code: "has spaces!" }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(AntigravityLoginError);
    expect((bad as Error).message).not.toContain("has spaces");
    expect(logins[0]!.written).toEqual([]);
    expect(service.current(PROFILE, OTHER)).toBeNull();
  });

  it("allows one sign-in per profile: a second ends the first", async () => {
    const { service, logins } = auth();
    const first = await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    const second = await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    expect(logins[0]!.isCancelled()).toBe(true);
    await expect(service.submit({ profileId: PROFILE, attemptId: first.attemptId, userId: PILOT, code: "good" })).rejects.toMatchObject({ code: "not_found" });
    expect(service.current(PROFILE, PILOT)?.attemptId).toBe(second.attemptId);
  });

  it("expires a sign-in, ending its process", async () => {
    const { service, logins, advance } = auth();
    const view = await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    advance(60_001);
    await expect(service.submit({ profileId: PROFILE, attemptId: view.attemptId, userId: PILOT, code: "good" })).rejects.toMatchObject({ code: "not_found" });
    expect(logins[0]!.isCancelled()).toBe(true);
  });

  it("cancels on the owner's word only, and with a sign-out", async () => {
    const { service, logins } = auth();
    const view = await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    expect(service.cancel({ profileId: PROFILE, attemptId: view.attemptId, userId: OTHER })).toBe(false);
    expect(logins[0]!.isCancelled()).toBe(false);
    expect(service.cancel({ profileId: PROFILE, attemptId: view.attemptId, userId: PILOT })).toBe(true);
    expect(logins[0]!.isCancelled()).toBe(true);
    await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    service.cancelAll(PILOT);
    expect(logins[1]!.isCancelled()).toBe(true);
  });

  it("reports a code the CLI rejected", async () => {
    const { service, signedIn } = auth();
    const view = await service.begin({ subject: PILOT, profileId: PROFILE, ownerUserId: PILOT });
    await expect(service.submit({ profileId: PROFILE, attemptId: view.attemptId, userId: PILOT, code: "wrong" })).rejects.toMatchObject({ code: "failed" });
    expect(signedIn).not.toHaveBeenCalled();
  });
});

describe("Antigravity profiles", () => {
  const profiles = (eligible: boolean) =>
    new AgentProfiles(null as never, () => {}, async () => {}, (subject) => (eligible && subject === PILOT ? ["antigravity"] : []));

  it("exist for the pilot user only, and never more than the one", async () => {
    expect(profiles(true).providersOf(PILOT)).toEqual(["claude", "codex", "antigravity"]);
    expect(profiles(true).providersOf(OTHER)).toEqual(["claude", "codex"]);
    expect(profiles(false).providersOf(PILOT)).toEqual(["claude", "codex"]);
    await expect(profiles(true).list(OTHER, "antigravity")).resolves.toEqual([]);
    await expect(profiles(true).defaultFor(OTHER, "antigravity")).rejects.toBeInstanceOf(ProfileError);
    await expect(profiles(true).create(PILOT, "antigravity", { label: "Second" })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("Antigravity routes", () => {
  const pilotRow = {
    id: PROFILE,
    subject: PILOT,
    provider: "antigravity",
    label: "Default",
    context: "personal",
    dirName: "antigravity",
    authStatus: "signed_out",
    limitResetsAt: null,
    limitEstimated: false,
    lastUsedAt: null,
    warmupCron: null,
    warmupTimezone: null,
    warmupLastAt: null,
    warmupLastOk: null,
    warmupLastError: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  };

  async function app(options: { pilotEnabled?: boolean } = {}) {
    const { service, logins } = auth({ eligible: (subject) => options.pilotEnabled !== false && subject === PILOT });
    const quota = vi.fn(async (_subject: string, _profile: unknown, mode: string) => ({ provider: "antigravity" as const, status: "unavailable" as const, pending: true, mode }));
    const stopRuns = vi.fn(async () => {});
    const signOut = vi.fn(async () => {});
    const authStatus: string[] = [];
    const deps: AgentProfileRouteDeps = {
      principal: async (request) => {
        const who = request.headers["x-user"];
        return typeof who === "string" ? { userId: who } : null;
      },
      subjectFor: async (userId, workspaceId) => (workspaceId ? `ws-${workspaceId}` : userId),
      runSessionTimer: async () => ({ ok: true, error: null }),
      profiles: {
        owned: async (id: string, subject: string) => (id === PROFILE && subject === PILOT ? pilotRow : null),
        get: async (id: string) => (id === PROFILE ? pilotRow : null),
        list: async (subject: string, provider?: string) => (subject === PILOT && options.pilotEnabled !== false && (!provider || provider === "antigravity") ? [pilotRow] : []),
        setAuthStatus: async (_id: string, status: string) => {
          authStatus.push(status);
        },
      } as never,
      health: async () => ({ id: "antigravity", label: "Antigravity", installed: true, authenticated: false, authMode: "none", enabled: true, models: [] }),
      quota: async () => ({ provider: "antigravity", status: "unavailable" }),
      signOut,
      project: async () => null,
      allows: async () => false,
      setRequiredContext: async () => {},
      antigravity: {
        eligible: (subject) => options.pilotEnabled !== false && subject === PILOT,
        auth: service,
        quota: quota as never,
        stopRuns,
      },
    };
    const server = Fastify();
    registerAgentProfileRoutes(server, deps);
    await server.ready();
    return { server, logins, quota, stopRuns, signOut, authStatus };
  }

  it("let the pilot sign in from the browser", async () => {
    const { server, logins, authStatus } = await app();
    const started = await server.inject({ method: "POST", url: `/api/agent-profiles/${PROFILE}/antigravity-login`, headers: { "x-user": PILOT } });
    expect(started.statusCode).toBe(201);
    expect(started.headers["cache-control"]).toBe("no-store");
    const { login } = started.json() as { login: { attemptId: string; url: string } };
    expect(login.url).toBe(URL);
    const sent = await server.inject({
      method: "POST",
      url: `/api/agent-profiles/${PROFILE}/antigravity-login/${login.attemptId}/code`,
      headers: { "x-user": PILOT },
      payload: { code: "good" },
    });
    expect(sent.statusCode).toBe(204);
    expect(logins[0]!.written).toEqual(["good"]);
    expect(authStatus).toEqual(["signed_in"]);
  });

  it("give a second user nothing: no login, no code, no quota", async () => {
    const { server, logins, quota } = await app();
    const started = await server.inject({ method: "POST", url: `/api/agent-profiles/${PROFILE}/antigravity-login`, headers: { "x-user": PILOT } });
    const { login } = started.json() as { login: { attemptId: string } };
    for (const request of [
      { method: "POST" as const, url: `/api/agent-profiles/${PROFILE}/antigravity-login` },
      { method: "GET" as const, url: `/api/agent-profiles/${PROFILE}/antigravity-login` },
      { method: "POST" as const, url: `/api/agent-profiles/${PROFILE}/antigravity-login/${login.attemptId}/code`, payload: { code: "good" } },
      { method: "DELETE" as const, url: `/api/agent-profiles/${PROFILE}/antigravity-login/${login.attemptId}` },
      { method: "GET" as const, url: "/api/account/quotas/antigravity" },
      { method: "POST" as const, url: "/api/account/quotas/antigravity/refresh", payload: { mode: "manual" } },
    ]) {
      const response = await server.inject({ ...request, headers: { "x-user": OTHER } });
      expect(response.statusCode, request.url).toBe(404);
      expect(response.body).not.toContain("accounts.google.com");
    }
    expect(logins[0]!.written).toEqual([]);
    expect(logins[0]!.isCancelled()).toBe(false);
    expect(quota).not.toHaveBeenCalled();
  });

  it("refuse the pilot's own profile through a workspace, and everything once the pilot is off", async () => {
    const viaWorkspace = await app();
    const response = await viaWorkspace.server.inject({ method: "POST", url: `/api/agent-profiles/${PROFILE}/antigravity-login?workspace=w1`, headers: { "x-user": PILOT } });
    expect(response.statusCode).toBe(404);
    const off = await app({ pilotEnabled: false });
    for (const url of [`/api/agent-profiles/${PROFILE}/antigravity-login`, "/api/account/quotas/antigravity/refresh"]) {
      expect((await off.server.inject({ method: "POST", url, headers: { "x-user": PILOT }, payload: { mode: "auto" } })).statusCode).toBe(404);
    }
  });

  it("read the quota at once, and refresh it on request", async () => {
    const { server, quota } = await app();
    const cached = await server.inject({ method: "GET", url: "/api/account/quotas/antigravity", headers: { "x-user": PILOT } });
    expect(cached.json()).toMatchObject({ profileId: PROFILE, quota: { pending: true, mode: "cached" } });
    const refreshed = await server.inject({ method: "POST", url: "/api/account/quotas/antigravity/refresh", headers: { "x-user": PILOT }, payload: { mode: "manual" } });
    expect(refreshed.json()).toMatchObject({ quota: { mode: "manual" } });
    expect((await server.inject({ method: "POST", url: "/api/account/quotas/antigravity/refresh", headers: { "x-user": PILOT }, payload: { mode: "now" } })).statusCode).toBe(400);
    expect(quota).toHaveBeenCalledTimes(2);
  });

  it("sign out by ending the profile's runs and sign-ins first", async () => {
    const { server, logins, stopRuns, signOut, authStatus } = await app();
    await server.inject({ method: "POST", url: `/api/agent-profiles/${PROFILE}/antigravity-login`, headers: { "x-user": PILOT } });
    const response = await server.inject({ method: "DELETE", url: `/api/agent-profiles/${PROFILE}/credentials`, headers: { "x-user": PILOT } });
    expect(response.statusCode).toBe(204);
    expect(logins[0]!.isCancelled()).toBe(true);
    expect(stopRuns).toHaveBeenCalledWith(PILOT);
    expect(signOut).toHaveBeenCalledWith(PILOT, "antigravity", { id: PROFILE, dirName: "antigravity" });
    expect(authStatus).toEqual(["signed_out"]);
  });
});
