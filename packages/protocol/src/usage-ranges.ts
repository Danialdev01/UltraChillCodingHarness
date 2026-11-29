/** The ranges Settings → Admin → Usage reports over. Zod-free, for `@ucch/protocol/plain`. */
export const USAGE_RANGES = ["today", "7d", "30d", "month"] as const;
export type UsageRangeId = (typeof USAGE_RANGES)[number];

/**
 * Which turns the report counts, by who pays for them: `api` the turns
 * billed to an OpenRouter key (the native loop and OMP), `subscription` the
 * Claude Code and Codex turns run on a person's or workspace's plan.
 */
export const USAGE_BILLING = ["all", "api", "subscription"] as const;
export type UsageBillingId = (typeof USAGE_BILLING)[number];
/** The providers whose turns a subscription pays for. */
export const SUBSCRIPTION_PROVIDERS = ["claude", "codex"] as const;
