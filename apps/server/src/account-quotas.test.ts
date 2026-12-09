import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@ucch/db";
import { accountQuotasFor, type AccountQuotaDeps } from "./account-quotas.js";
import type { ModelKeyMeta } from "./model-keys.js";

const USER = "11111111-1111-4111-8111-111111111111";

function profile(id: string, provider: "claude" | "codex", label: string, dirName: string, authStatus = "signed_in"): AgentProfile {
  return { id, provider, label, dirName, authStatus, subject: USER } as unknown as AgentProfile;
}

function key(id: string, kind: "openrouter" | "anonrouter", name: string, isDefault = false): ModelKeyMeta {
  return { id, kind, name, prefix: "", last4: "", isDefault, balanceKeyLast4: null, createdAt: "", lastUsedAt: null };
}

function deps(overrides: Partial<AccountQuotaDeps> = {}): AccountQuotaDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    profiles: async () => [
      profile("a", "claude", "Default", "claude"),
      profile("b", "claude", "Work", "claude-1", "signed_out"),
      profile("c", "codex", "Default", "codex"),
    ],
    subscriptionQuota: async (_u, provider, ref) => {
      asked.push(ref.id);
      return { provider, status: "ok", windows: [], checkedAt: "" };
    },
    keys: async () => [key("k1", "openrouter", "Main", true), key("k2", "anonrouter", "Anon")],
    keyCredits: async (_u, id) => ({ status: "no_key", kind: id === "k2" ? "anonrouter" : "openrouter", keyName: id }),
    hasLegacyOpenRouterKey: async () => true,
    ...overrides,
  };
}

describe("accountQuotasFor", () => {
  it("groups every account and key by vendor", async () => {
    const d = deps();
    const result = await accountQuotasFor(USER, d);
    expect(result.claude.map((a) => [a.label, a.isDefault])).toEqual([["Default", true], ["Work", false]]);
    expect(result.codex).toHaveLength(1);
    expect(result.openrouter.map((a) => a.id)).toEqual(["k1"]);
    expect(result.anonrouter.map((a) => a.label)).toEqual(["Anon"]);
  });

  it("does not ask a named account that is signed out", async () => {
    const d = deps();
    const result = await accountQuotasFor(USER, d);
    expect(d.asked).not.toContain("b");
    expect(result.claude[1]!.quota.status).toBe("no_auth");
  });

  it("shows the pre-named-keys OpenRouter key when there are no named ones", async () => {
    const result = await accountQuotasFor(USER, deps({ keys: async () => [] }));
    expect(result.openrouter.map((a) => a.id)).toEqual(["default"]);
  });

  it("keeps one failing account from blanking the rest", async () => {
    const result = await accountQuotasFor(
      USER,
      deps({ subscriptionQuota: async (_u, provider, ref) => {
        if (ref.id === "a") throw new Error("boom");
        return { provider, status: "ok", windows: [], checkedAt: "" };
      } }),
    );
    expect(result.claude[0]!.quota.status).toBe("unavailable");
    expect(result.codex[0]!.quota.status).toBe("ok");
  });
});
