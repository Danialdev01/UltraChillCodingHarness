/** The ranges Settings → Admin → Usage reports over. Zod-free, for `@ucch/protocol/plain`. */
export const USAGE_RANGES = ["today", "7d", "30d", "month"] as const;
export type UsageRangeId = (typeof USAGE_RANGES)[number];
