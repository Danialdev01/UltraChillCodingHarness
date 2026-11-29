import type { ModelKeyKind } from "./model-keys.js";
import type { AnonBalance } from "./model-keys.js";
import type { KeyQuota } from "./openrouter.js";

/**
 * What a model key has left to spend, for the session card beside the chat.
 *
 * Money, not a percent: a pay-as-you-go key has no window that resets, and
 * "how much is left" is the figure that decides whether a long turn is worth
 * starting. `remainingUsd` is null when the key has no limit of any kind.
 */
export type KeyCredits =
  | {
      status: "ok";
      kind: ModelKeyKind;
      keyName: string | null;
      /** "Key limit", "Credits", "Balance" or "No limit": which figure this is. */
      label: string;
      remainingUsd: number | null;
      /** What the limit or balance started from, when the vendor says; the bar's whole. */
      totalUsd: number | null;
      checkedAt: string;
    }
  /** No key to read with: no OpenRouter key, or an AnonRouter key without a balance key. */
  | { status: "no_key"; kind: ModelKeyKind; keyName: string | null }
  | { status: "unavailable"; kind: ModelKeyKind; keyName: string | null; error: string };

/**
 * An OpenRouter key's standing as credits left: the tighter of its own cap
 * and the account's balance, as the quota card reads it (`openRouterWindows`).
 */
export function openRouterCredits(quota: KeyQuota, keyName: string | null, checkedAt: string): KeyCredits {
  const base = { status: "ok" as const, kind: "openrouter" as const, keyName, checkedAt };
  if (quota.limitUsd !== null && quota.limitUsd > 0) {
    const remaining = quota.limitRemainingUsd ?? Math.max(0, quota.limitUsd - quota.usageUsd);
    return { ...base, label: "Key limit", remainingUsd: Math.max(0, remaining), totalUsd: quota.limitUsd };
  }
  if (quota.credits && quota.credits.totalUsd > 0) {
    const remaining = Math.max(0, quota.credits.totalUsd - quota.credits.usedUsd);
    return { ...base, label: "Credits", remainingUsd: remaining, totalUsd: quota.credits.totalUsd };
  }
  return { ...base, label: "No limit", remainingUsd: null, totalUsd: null };
}

/**
 * An AnonRouter balance as credits left. Prepaid, so there is no whole to
 * draw a bar against: the reserved amount is still the account's, and is
 * counted as left.
 */
export function anonRouterCredits(balance: AnonBalance, keyName: string | null, checkedAt: string): KeyCredits {
  return {
    status: "ok",
    kind: "anonrouter",
    keyName,
    label: "Balance",
    remainingUsd: Math.max(0, balance.availableUsd),
    totalUsd: null,
    checkedAt,
  };
}
