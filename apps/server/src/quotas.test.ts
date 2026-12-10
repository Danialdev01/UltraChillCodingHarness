import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AntigravityUsageError, type AntigravityUsage } from "@ucch/providers";
import { AntigravityQuotaTracker, antigravityWindows, cliWindows, openRouterWindows } from "./quotas.js";

describe("CLI usage readings", () => {
  it("labels the windows and clamps them to the bar", () => {
    expect(cliWindows([
      { id: "session", usedPercent: 130, resetsAt: "2026-09-14T05:00:00.313Z", minutes: 300 },
      { id: "weekly", usedPercent: 49, resetsAt: null },
    ])).toEqual([
      { id: "session", label: "Session (5h)", usedPercent: 100, resetsAt: "2026-09-14T05:00:00.313Z" },
      { id: "weekly", label: "Weekly", usedPercent: 49, resetsAt: null },
    ]);
    expect(cliWindows([{ id: "session", usedPercent: 1, resetsAt: null, minutes: 60 }])[0]?.label).toBe("Session (1h)");
  });
});

describe("OpenRouter spend", () => {
  const base = { label: null, usageUsd: 3, limitUsd: null, limitRemainingUsd: null, freeTier: false, credits: null };

  it("prefers the key's own cap", () => {
    expect(
      openRouterWindows({ ...base, limitUsd: 10, limitRemainingUsd: 7, credits: { totalUsd: 100, usedUsd: 50 } }),
    ).toEqual([{ id: "spend", label: "Key limit", usedPercent: 30, resetsAt: null, detail: "$3.00 of $10.00" }]);
  });

  it("falls back to the balance, and says when there is neither", () => {
    expect(openRouterWindows({ ...base, credits: { totalUsd: 20, usedUsd: 25 } })).toEqual([
      { id: "spend", label: "Credits", usedPercent: 100, resetsAt: null, detail: "$20.00 of $20.00" },
    ]);
    expect(openRouterWindows(base)).toEqual([
      { id: "spend", label: "Spend", usedPercent: 0, resetsAt: null, detail: "$3.00 spent; no limit on this key" },
    ]);
  });
});

// The compliance rule (Claude Code legal and compliance): the harness never
// reads a CLI's sign-in, and never calls a vendor with its token.
it("never reads a CLI's credentials or calls a vendor's usage endpoint", async () => {
  const source = await readFile(join(import.meta.dirname, "quotas.ts"), "utf8");
  for (const forbidden of [".credentials.json", "auth.json", "api.anthropic.com", "chatgpt.com", "accessToken", "access_token"]) {
    expect(source).not.toContain(forbidden);
  }
});

// -- Antigravity (plan11) -------------------------------------------------------

describe("Antigravity quota indicator", () => {
  const scope = { subject: "u1", profileId: "p1", node: "local" };
  const usage = (remaining = 0.75): AntigravityUsage => ({
    buckets: [
      { id: "g5", group: "Gemini models", window: "session", label: "5-hour", remainingFraction: remaining, resetsAt: "2026-12-10T15:00:00.000Z" },
      { id: "gw", group: "Gemini models", window: "weekly", label: "Weekly", remainingFraction: 0.4, resetsAt: "2026-12-14T00:00:00.000Z" },
      { id: "c5", group: "Claude and GPT models", window: "session", label: "5-hour", remainingFraction: 1, resetsAt: null },
    ],
  });

  /** A fake clock and a fake CLI whose answers the test hands out one by one. */
  function harness() {
    let now = Date.parse("2026-12-10T12:00:00Z");
    let state = "in:1.5.30";
    const calls: { resolve(value: AntigravityUsage): void; reject(error: Error): void; signal: AbortSignal }[] = [];
    const tracker = new AntigravityQuotaTracker(
      {
        usage: (_scope, signal) => new Promise((resolve, reject) => calls.push({ resolve, reject, signal })),
        state: async () => state,
      },
      () => now,
    );
    const settle = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    return {
      tracker,
      calls,
      advance: (ms: number) => {
        now += ms;
      },
      setState: (next: string) => {
        state = next;
      },
      now: () => now,
      /** Starts a read, answers the CLI call it makes with `answer`, and returns the reading. */
      async answered(mode: "auto" | "manual", answer: AntigravityUsage | Error) {
        const before = calls.length;
        const read = tracker.read(scope, mode);
        await settle();
        expect(calls.length).toBe(before + 1);
        const call = calls.at(-1)!;
        if (answer instanceof Error) call.reject(answer);
        else call.resolve(answer);
        return read;
      },
      settle,
    };
  }

  it("reads nothing before the first success, and says it is loading", async () => {
    const h = harness();
    expect(await h.tracker.read(scope, "cached")).toEqual({ provider: "antigravity", status: "unavailable", pending: true });
    expect(h.calls).toHaveLength(0);
  });

  it("keeps groups, and five-hour and weekly limits, apart", async () => {
    const h = harness();
    const quota = await h.answered("auto", usage());
    expect(quota).toMatchObject({ status: "ok", stale: false, checkedAt: "2026-12-10T12:00:00.000Z" });
    if (quota.status !== "ok") throw new Error("expected a reading");
    expect(quota.windows.map((w) => [w.id, w.label, Math.round(w.usedPercent), w.detail])).toEqual([
      ["session", "Gemini models · 5-hour", 25, "75% left"],
      ["weekly", "Gemini models · Weekly", 60, "40% left"],
      ["session", "Claude and GPT models · 5-hour", 0, "100% left"],
    ]);
    expect(antigravityWindows(usage())[0]).toMatchObject({ group: "Gemini models" });
  });

  it("runs one CLI ask for concurrent tabs", async () => {
    const h = harness();
    const reads = [h.tracker.read(scope, "auto"), h.tracker.read(scope, "auto"), h.tracker.read(scope, "manual")];
    await h.settle();
    expect(h.calls).toHaveLength(1);
    h.calls[0]!.resolve(usage());
    const results = await Promise.all(reads);
    expect(results.every((r) => r.status === "ok")).toBe(true);
  });

  it("asks automatically at most once a minute, and not before the last success is a minute old", async () => {
    const h = harness();
    await h.answered("auto", usage());
    h.advance(59_000);
    await h.tracker.read(scope, "auto");
    expect(h.calls).toHaveLength(1);
    h.advance(1_000);
    expect(await h.answered("auto", usage(0.5))).toMatchObject({ status: "ok", checkedAt: new Date(h.now()).toISOString() });
  });

  it("lets Refresh skip the success's minute once the last ask is 30 seconds old", async () => {
    const h = harness();
    await h.answered("auto", usage());
    h.advance(29_000);
    await h.tracker.read(scope, "manual");
    expect(h.calls).toHaveLength(1);
    h.advance(1_000);
    await h.answered("manual", usage(0.6));
    expect(h.calls).toHaveLength(2);
  });

  it("backs off after failures, from a minute doubling to fifteen, counting failed asks, and keeps the last reading stale", async () => {
    const h = harness();
    await h.answered("auto", usage());
    const checkedAt = new Date(h.now()).toISOString();
    h.advance(60_000);
    const failed = await h.answered("auto", new AntigravityUsageError("transient", "Could not read Antigravity limits."));
    expect(failed).toMatchObject({ status: "ok", stale: true, checkedAt, error: "Could not read Antigravity limits.", lastAttemptAt: new Date(h.now()).toISOString() });
    expect(failed.retryAt).toBe(new Date(h.now() + 60_000).toISOString());

    // Within the backoff neither an automatic ask nor Refresh runs.
    h.advance(45_000);
    await h.tracker.read(scope, "auto");
    await h.tracker.read(scope, "manual");
    expect(h.calls).toHaveLength(2);

    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const retryAt = Date.parse((await h.tracker.read(scope, "cached")).retryAt!);
      delays.push(retryAt - Date.parse((await h.tracker.read(scope, "cached")).lastAttemptAt!));
      h.advance(retryAt - h.now());
      await h.answered("auto", new AntigravityUsageError("transient", "down"));
    }
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
  });

  it("honours a longer retry delay the CLI asks for", async () => {
    const h = harness();
    const failed = await h.answered("auto", new AntigravityUsageError("transient", "busy", 300_000));
    expect(failed.retryAt).toBe(new Date(h.now() + 300_000).toISOString());
  });

  it("stops asking while signed out, until the profile's state changes, and drops the old login's reading", async () => {
    const h = harness();
    await h.answered("auto", usage());
    h.advance(60_000);
    h.setState("out:1.5.30");
    const signedOut = await h.answered("auto", new AntigravityUsageError("auth", "Sign in with Google to see Antigravity limits."));
    expect(signedOut).toMatchObject({ status: "no_auth", needs: "Sign in with Google to see Antigravity limits." });
    h.advance(20 * 60_000);
    await h.tracker.read(scope, "auto");
    await h.tracker.read(scope, "manual");
    expect(h.calls).toHaveLength(2);
    h.setState("in:1.5.30");
    expect(await h.answered("auto", usage())).toMatchObject({ status: "ok" });
  });

  it("says what is needed when the CLI cannot report usage, and keeps the indicator", async () => {
    const h = harness();
    const old = await h.answered("auto", new AntigravityUsageError("capability", "Update Antigravity to 1.5.22 or later to see its quota."));
    expect(old).toMatchObject({ status: "unavailable", needs: "Update Antigravity to 1.5.22 or later to see its quota." });
    h.advance(10 * 60_000);
    await h.tracker.read(scope, "manual");
    expect(h.calls).toHaveLength(1);
  });

  it("marks a reading stale once it has outlived its lifetime, keeping its time", async () => {
    const h = harness();
    await h.answered("auto", usage());
    h.advance(5 * 60_000 + 1);
    expect(await h.tracker.read(scope, "cached")).toMatchObject({ status: "ok", stale: true, checkedAt: "2026-12-10T12:00:00.000Z" });
  });

  it("discards a late answer from before a sign-out or re-authentication, and shows quota as unknown", async () => {
    const h = harness();
    await h.answered("auto", usage());
    h.advance(60_000);
    const read = h.tracker.read(scope, "auto");
    await h.settle();
    const late = h.calls.at(-1)!;
    h.tracker.forget("u1");
    expect(late.signal.aborted).toBe(true);
    late.resolve(usage(0.1));
    await read;
    expect(await h.tracker.read(scope, "cached")).toEqual({ provider: "antigravity", status: "unavailable", pending: true });
  });

  it("keeps each owner, profile and node apart", async () => {
    const h = harness();
    await h.answered("auto", usage());
    expect(await h.tracker.read({ ...scope, subject: "u2" }, "cached")).toMatchObject({ pending: true });
    expect(await h.tracker.read({ ...scope, profileId: "p2" }, "cached")).toMatchObject({ pending: true });
    expect(await h.tracker.read({ ...scope, node: "node-b" }, "cached")).toMatchObject({ pending: true });
  });
});
