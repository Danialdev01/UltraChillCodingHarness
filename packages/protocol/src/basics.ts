import { z } from "zod";

/**
 * The schemas the events, the commands and the zod-free modules (`plain.ts`)
 * all name. Imports no other module of this package, so none of them has to
 * import another for these.
 */

/**
 * Which backend answers a turn.
 *
 * `native` is the harness's own loop against OpenRouter. `claude` and `codex`
 * are the vendors' CLIs, run as processes and billed to the person's own
 * subscription. `omp` is the oh-my-pi agent, also a process, billed to the
 * workspace's OpenRouter key like `native`, which it replaces. `antigravity`
 * is Google's Antigravity CLI (`agy acp`), spoken to over the Agent Client
 * Protocol and billed to the pilot user's own Google entitlement (plan11);
 * it is enabled for one configured user only. Every provider
 * normalises into the same events below: the browser never needs to know
 * which one produced a line, and must not.
 */
export const ProviderId = z.enum(["native", "claude", "codex", "omp", "antigravity"]);
export type ProviderId = z.infer<typeof ProviderId>;

/** The providers that keep a session of their own to resume. */
export const CliProviderId = z.enum(["claude", "codex", "omp", "antigravity"]);
export type CliProviderId = z.infer<typeof CliProviderId>;

/**
 * What a call or a turn used, the same way for every provider:
 * `inputTokens` is the **uncached** input only, and the cache's reads and
 * writes are counted apart in `cacheReadInputTokens` and
 * `cacheCreationInputTokens` -- Anthropic's own split. Providers that report
 * input including the cache (Codex, OpenRouter) have the cached part taken
 * out when they are mapped, so the four parts never overlap and their sum is
 * everything the provider processed (`project_stats.tokens`).
 */
export const TokenUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative(),
  cacheCreationInputTokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;

/**
 * How hard a reasoning model should think before answering. Models that do
 * not reason ignore it, so it is safe to send either way.
 *
 * `xhigh` and `max` are Claude Code's levels above `high`; OpenRouter stops
 * at `high`, and the native loop clamps to it. Under a CLI, `off` means "no
 * flag": the CLI's own default for the model, not reasoning switched off.
 */
export const ReasoningEffort = z.enum(["off", "low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;
