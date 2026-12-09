import type { AgentProfile } from "@ucch/db";
import { isDefaultRow, toRef, type ProfileProvider } from "./agent-profiles.js";
import type { KeyCredits } from "./key-credits.js";
import type { ModelKeyKind, ModelKeyMeta } from "./model-keys.js";
import type { ProfileRef } from "./profile-ref.js";
import type { SessionQuota } from "./quotas.js";

/**
 * Every account's usage, for the icon rail's meter: each Claude Code and
 * Codex subscription account (`agent_profiles`) and each OpenRouter and
 * AnonRouter key (`model_keys`), grouped by vendor.
 *
 * `/api/account/quotas` stays as it is -- one reading per harness, the
 * Default account's -- because the Tasks board's auto-run and the session
 * card ask it that question. This one answers "how is each of my accounts
 * doing", which is what someone with two Claude logins and a work key
 * glances at before picking one.
 */

export type AccountQuotaGroup = "claude" | "codex" | "openrouter" | "anonrouter";

export interface SubscriptionAccountQuota {
  id: string;
  label: string;
  isDefault: boolean;
  quota: SessionQuota;
}

export interface KeyAccountQuota {
  id: string;
  label: string;
  isDefault: boolean;
  credits: KeyCredits;
}

export interface AccountQuotas {
  claude: SubscriptionAccountQuota[];
  codex: SubscriptionAccountQuota[];
  openrouter: KeyAccountQuota[];
  anonrouter: KeyAccountQuota[];
}

export interface AccountQuotaDeps {
  profiles(userId: string): Promise<AgentProfile[]>;
  subscriptionQuota(userId: string, provider: ProfileProvider, profile: ProfileRef): Promise<SessionQuota>;
  keys(userId: string): Promise<ModelKeyMeta[]>;
  /** A key's credits (cached by the caller); `default` is the account's own OpenRouter key from before named keys. */
  keyCredits(userId: string, keyId: string): Promise<KeyCredits>;
  /** Whether the account still has the pre-named-keys OpenRouter key on its row. */
  hasLegacyOpenRouterKey(userId: string): Promise<boolean>;
}

export async function accountQuotasFor(userId: string, deps: AccountQuotaDeps): Promise<AccountQuotas> {
  const [profiles, keys] = await Promise.all([deps.profiles(userId), deps.keys(userId)]);

  const subscription = (provider: ProfileProvider) =>
    Promise.all(
      profiles
        .filter((row) => row.provider === provider)
        .map(async (row): Promise<SubscriptionAccountQuota> => {
          const base = { id: row.id, label: row.label, isDefault: isDefaultRow(row) };
          // A named account its login says is signed out is not asked: asking
          // starts its CLI, and the answer is already known.
          if (row.authStatus === "signed_out" && !base.isDefault) {
            return { ...base, quota: { provider, status: "no_auth" } };
          }
          try {
            return { ...base, quota: await deps.subscriptionQuota(userId, provider, toRef(row)) };
          } catch (error) {
            return { ...base, quota: { provider, status: "unavailable", error: error instanceof Error ? error.message : String(error) } };
          }
        }),
    );

  const keyed = (kind: ModelKeyKind) =>
    Promise.all(
      keys
        .filter((key) => key.kind === kind)
        .map(async (key): Promise<KeyAccountQuota> => ({
          id: key.id,
          label: key.name,
          isDefault: key.isDefault,
          credits: await deps.keyCredits(userId, key.id),
        })),
    );

  const [claude, codex, openrouter, anonrouter] = await Promise.all([
    subscription("claude"),
    subscription("codex"),
    keyed("openrouter"),
    keyed("anonrouter"),
  ]);

  // An account that set its OpenRouter key before keys had names: that key
  // is still what it bills, so it is still an account to show.
  if (openrouter.length === 0 && (await deps.hasLegacyOpenRouterKey(userId))) {
    openrouter.push({ id: "default", label: "Account key", isDefault: true, credits: await deps.keyCredits(userId, "default") });
  }

  return { claude, codex, openrouter, anonrouter };
}
