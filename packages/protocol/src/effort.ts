import type { ReasoningEffort } from "./commands.js";

/**
 * What a Claude Code turn runs at when none is picked (`off` or unset).
 * The CLI's own default thinks too little to plan a design or a large
 * build well, so UCCH sends `--effort medium` instead of no flag.
 */
export const CLAUDE_DEFAULT_EFFORT = "medium" satisfies ReasoningEffort;

/** The effort a turn really runs at: Claude Code's default for none, else what was picked. */
export function effectiveEffort(provider: string, effort: ReasoningEffort | undefined): ReasoningEffort | undefined {
  if (provider === "claude" && (effort === undefined || effort === "off")) return CLAUDE_DEFAULT_EFFORT;
  return effort;
}
