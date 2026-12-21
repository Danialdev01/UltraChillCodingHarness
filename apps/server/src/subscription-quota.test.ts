import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimitsAuthError } from "@ucch/providers";
import { SubscriptionQuotaService, type QuotaSource } from "./quotas.js";

afterEach(() => { vi.restoreAllMocks(); });

const reading = { windows: [{ id: "session" as const, usedPercent: 42, resetsAt: null, minutes: 300 }], limited: false };

function source(overrides: Partial<QuotaSource> = {}): QuotaSource {
  return { rateLimits: vi.fn(async () => reading), signedIn: vi.fn(async () => true), ...overrides };
}

describe("subscription quotas", () => {
  it("asks Codex itself, coalesces lookups, caches for a minute, and separates billing subjects", async () => {
    const src = source();
    const service = new SubscriptionQuotaService(src);
    const [first, second] = await Promise.all([service.get("member", "codex"), service.get("member", "codex")]);
    expect(first).toBe(second);
    expect(first).toMatchObject({ status: "ok", windows: [{ usedPercent: 42, label: "Session (5h)" }] });
    await service.get("member", "codex");
    expect(src.rateLimits).toHaveBeenCalledTimes(1);
    await service.get("ws-dedicated", "codex");
    expect(src.rateLimits).toHaveBeenCalledTimes(2);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_001);
    await service.get("member", "codex");
    expect(src.rateLimits).toHaveBeenCalledTimes(3);
  });

  it("reports Codex as unavailable when the CLI cannot say, and no_auth when signed out", async () => {
    const failing = new SubscriptionQuotaService(source({ rateLimits: async () => { throw new Error("timed out"); } }));
    expect(await failing.get("member", "codex")).toEqual({ provider: "codex", status: "unavailable", error: "timed out" });
    const out = new SubscriptionQuotaService(source({ signedIn: async () => false }));
    expect(await out.get("member", "codex")).toEqual({ provider: "codex", status: "no_auth" });
  });

  it("believes the CLI over a stale status check when it refuses for want of a login", async () => {
    let refuse = false;
    const service = new SubscriptionQuotaService(source({ rateLimits: async () => {
      if (refuse) throw new RateLimitsAuthError("codex account authentication required to read rate limits");
      return reading;
    } }));
    expect((await service.get("member", "codex")).status).toBe("ok");
    refuse = true;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
    // Not the kept reading: it belongs to the login that is gone.
    expect(await service.get("member", "codex")).toEqual({ provider: "codex", status: "no_auth" });
  });

  it("asks Claude Code outside a turn, and a turn's reading refreshes it without asking", async () => {
    const src = source();
    const service = new SubscriptionQuotaService(src);
    expect(await service.get("member", "claude")).toMatchObject({ status: "ok", windows: [{ id: "session", usedPercent: 42 }] });
    expect(src.rateLimits).toHaveBeenCalledWith("member", "claude", undefined);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_001);
    service.record("member", "claude", [
      { id: "session", usedPercent: 43, resetsAt: null },
      { id: "weekly", usedPercent: 38, resetsAt: new Date(now + 86_400_000).toISOString() },
    ]);
    expect(await service.get("member", "claude")).toMatchObject({ status: "ok", windows: [{ id: "session", usedPercent: 43 }, { id: "weekly", usedPercent: 38 }] });
    expect(src.rateLimits).toHaveBeenCalledTimes(1);
    service.forget("member");
    await service.get("member", "claude");
    expect(src.rateLimits).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good reading when a later ask fails, and retries a failure sooner", async () => {
    let fail = false;
    const src = source({ rateLimits: vi.fn(async () => { if (fail) throw new Error("throttled"); return reading; }) });
    const service = new SubscriptionQuotaService(src);
    const first = await service.get("member", "claude");
    fail = true;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_001);
    // Still shown, and said to be old.
    expect(await service.get("member", "claude")).toEqual({ ...first, stale: true, error: "throttled", lastAttemptAt: expect.any(String) });
    const fresh = new SubscriptionQuotaService(src);
    expect(await fresh.get("member", "claude")).toMatchObject({ status: "unavailable", error: "throttled" });
    vi.spyOn(Date, "now").mockReturnValue(now + 60_001 + 15_001);
    fail = false;
    expect(await fresh.get("member", "claude")).toMatchObject({ status: "ok" });
  });

  it("never answers Codex with Claude's reading, though both are the Default account", async () => {
    const service = new SubscriptionQuotaService(source({ rateLimits: async (_subject, provider) => ({
      limited: false, windows: [{ id: "session", usedPercent: provider === "claude" ? 80 : 5, resetsAt: null }],
    }) }));
    const [claude, codex] = await Promise.all([service.get("member", "claude"), service.get("member", "codex")]);
    expect(claude).toMatchObject({ provider: "claude", windows: [{ usedPercent: 80 }] });
    expect(codex).toMatchObject({ provider: "codex", windows: [{ usedPercent: 5 }] });
    service.record("member", "codex", [{ id: "session", usedPercent: 9, resetsAt: null }]);
    expect(await service.get("member", "claude")).toMatchObject({ windows: [{ usedPercent: 80 }] });
    expect(await service.get("member", "codex")).toMatchObject({ windows: [{ usedPercent: 9 }] });
  });

  it("asks again as soon as a window resets, and empties it when the CLI cannot be asked", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const rateLimits = vi.fn<QuotaSource["rateLimits"]>(async () => ({ limited: true, windows: [
      { id: "session", usedPercent: 100, resetsAt: new Date(now + 10_000).toISOString() },
      { id: "weekly", usedPercent: 46, resetsAt: new Date(now + 86_400_000).toISOString() },
    ] }));
    const service = new SubscriptionQuotaService(source({ rateLimits }));
    expect(await service.get("member", "claude")).toMatchObject({ limited: true, windows: [{ usedPercent: 100 }, { usedPercent: 46 }] });
    clock.mockReturnValue(now + 9_000);
    await service.get("member", "claude");
    expect(rateLimits).toHaveBeenCalledTimes(1);
    rateLimits.mockRejectedValue(new Error("throttled"));
    clock.mockReturnValue(now + 11_000);
    const after = await service.get("member", "claude");
    expect(rateLimits).toHaveBeenCalledTimes(2);
    expect(after).toMatchObject({ stale: true, windows: [{ id: "session", usedPercent: 0, resetsAt: null }, { id: "weekly", usedPercent: 46 }] });
    expect(after).not.toHaveProperty("limited");
  });

  it("does not let a turn's partial reading hold the other window at an old figure", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const src = source({ rateLimits: vi.fn(async () => ({ limited: false, windows: [
      { id: "session" as const, usedPercent: 42, resetsAt: null }, { id: "weekly" as const, usedPercent: 10, resetsAt: null },
    ] })) });
    const service = new SubscriptionQuotaService(src);
    await service.get("member", "claude");
    clock.mockReturnValue(now + 50_000);
    service.record("member", "claude", [{ id: "session", usedPercent: 60, resetsAt: null }]);
    expect(await service.get("member", "claude")).toMatchObject({ windows: [{ usedPercent: 60 }, { usedPercent: 10 }] });
    clock.mockReturnValue(now + 60_001);
    await service.get("member", "claude");
    expect(src.rateLimits).toHaveBeenCalledTimes(2);
  });

  it("discards an ask that a sign-out or a refused turn overtook", async () => {
    const answers: ((percent: number) => void)[] = [];
    const service = new SubscriptionQuotaService(source({ rateLimits: () => new Promise((resolve) => {
      answers.push((usedPercent) => resolve({ limited: false, windows: [{ id: "session", usedPercent, resetsAt: null }] }));
    }) }));
    const asked = service.get("member", "codex");
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    service.forget("member");
    answers[0]!(77);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!(3);
    expect(await asked).toMatchObject({ windows: [{ usedPercent: 3 }] });
    service.refused("member", "codex");
    const next = service.get("member", "codex");
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]!(100);
    expect(await next).toMatchObject({ windows: [{ usedPercent: 100 }] });
  });

  it("lifts a kept limit once the CLI says there is room, but not just after a refusal", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const hasRoom = vi.fn();
    let limited: boolean | null = false;
    const service = new SubscriptionQuotaService(source({ hasRoom, rateLimits: async () => ({ ...reading, limited }) }));
    service.refused("member", "codex");
    await service.get("member", "codex");
    expect(hasRoom).not.toHaveBeenCalled();
    limited = null; // The CLI does not say: percentages alone do not lift it.
    clock.mockReturnValue(now + 6 * 60_000);
    await service.get("member", "codex");
    expect(hasRoom).not.toHaveBeenCalled();
    limited = false;
    clock.mockReturnValue(now + 8 * 60_000);
    await service.get("member", "codex");
    expect(hasRoom).toHaveBeenCalledWith("member", "codex", undefined);
  });
});
