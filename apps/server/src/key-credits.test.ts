import { describe, expect, it } from "vitest";
import { anonRouterCredits, openRouterCredits } from "./key-credits.js";
import { anonBalance, checkBalanceKeyFormat, checkBalanceKeyLive } from "./model-keys.js";

const at = "2026-11-29T00:00:00.000Z";

describe("an OpenRouter key's credits", () => {
  const quota = { label: null, usageUsd: 3, freeTier: false };

  it("is what the key's own cap leaves, when it has one", () => {
    const credits = openRouterCredits({ ...quota, limitUsd: 10, limitRemainingUsd: 7, credits: { totalUsd: 50, usedUsd: 1 } }, "Work", at);
    expect(credits).toMatchObject({ status: "ok", label: "Key limit", remainingUsd: 7, totalUsd: 10, keyName: "Work" });
  });

  it("is the account's balance when the key has no cap", () => {
    const credits = openRouterCredits({ ...quota, limitUsd: null, limitRemainingUsd: null, credits: { totalUsd: 20, usedUsd: 12.5 } }, null, at);
    expect(credits).toMatchObject({ label: "Credits", remainingUsd: 7.5, totalUsd: 20 });
  });

  it("has no amount when nothing limits the key", () => {
    const credits = openRouterCredits({ ...quota, limitUsd: null, limitRemainingUsd: null, credits: null }, null, at);
    expect(credits).toMatchObject({ label: "No limit", remainingUsd: null, totalUsd: null });
  });
});

describe("an AnonRouter balance", () => {
  it("reads available_usd with the management key", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ account_id: "acct_1", available_usd: 42.5, reserved_usd: 1, updated_at: at }));
    };
    const balance = await anonBalance("arm_secret", fetchImpl);
    expect(calls).toEqual([{ url: "https://control.anonrouter.ai/v1/balance", auth: "Bearer arm_secret" }]);
    expect(anonRouterCredits(balance, "Private", at)).toMatchObject({ status: "ok", label: "Balance", remainingUsd: 42.5, totalUsd: null });
  });

  it("says when the key is refused, without echoing the body", async () => {
    const refused = async () => new Response("arm_secret is invalid", { status: 401 });
    await expect(anonBalance("arm_secret", refused)).rejects.toThrow(/rejected the balance key \(HTTP 401\)/);
    expect(await checkBalanceKeyLive("arm_secret", refused)).toMatchObject({ ok: false, error: expect.stringMatching(/rejected/) });
  });

  it("takes only management keys", () => {
    expect(checkBalanceKeyFormat("arm_abcdefgh12345678")).toBeNull();
    expect(checkBalanceKeyFormat("ar_abcdefgh12345678")).toMatch(/inference key/);
    expect(checkBalanceKeyFormat("sk-or-v1-abc")).toMatch(/arm_/);
  });
});
