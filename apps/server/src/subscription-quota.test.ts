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
    service.record("member", [{ id: "weekly", usedPercent: 38, resetsAt: "2026-09-15T22:00:00.000Z" }]);
    // The turn only spoke of the weekly window: the session one is kept.
    expect(await service.get("member", "claude")).toMatchObject({ status: "ok", windows: [{ id: "session", usedPercent: 42 }, { id: "weekly", usedPercent: 38 }] });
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
    expect(await service.get("member", "claude")).toEqual(first);
    const fresh = new SubscriptionQuotaService(src);
    expect(await fresh.get("member", "claude")).toMatchObject({ status: "unavailable", error: "throttled" });
    vi.spyOn(Date, "now").mockReturnValue(now + 60_001 + 15_001);
    fail = false;
    expect(await fresh.get("member", "claude")).toMatchObject({ status: "ok" });
  });
});
