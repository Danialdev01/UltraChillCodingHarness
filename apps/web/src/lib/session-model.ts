import type { ChatMessage } from "./chat-messages";
import { bareModelId } from "./model-keys";

/**
 * Which model a session's composer is on. The session's own choice comes
 * first: the project's last one may be another session's, and a list that
 * failed to load says nothing about whether a model still exists.
 */

/** Where a session's not yet used pick is kept (`model-preference.ts`). */
export function sessionModelKey(threadId: string, provider: string): string {
  return `session:${threadId}:${provider}`;
}

/** The model the session last ran on, or was switched to, under `provider`. */
export function lastRunModel(messages: readonly ChatMessage[], provider: string): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.switched) {
      if (m.switched.to === provider && m.switched.model) return m.switched.model;
    } else if (m.role === "assistant" && m.model && (m.provider ?? "native") === provider) return m.model;
  }
  return null;
}

const withoutVariant = (id: string) => id.replace(/\[[^\]]*\]$/, "");

/** `model` as the list names it: itself, its `[1m]`-style variant, or a CLI alias's (`opus`) family. */
function listed(model: string, ids: readonly string[]): string | undefined {
  const bare = withoutVariant(model);
  return (
    ids.find((id) => id === model) ??
    ids.find((id) => withoutVariant(id) === bare) ??
    ids.find((id) => id.startsWith(`claude-${bare}-`))
  );
}

/**
 * The CLI model to select: the first of `wanted` that is on the list. When
 * the list is missing or only a fallback, the first one wanted is kept even
 * if unlisted: sending no model, or another, would run a different one.
 */
export function pickCliModel(
  wanted: readonly (string | null | undefined)[],
  ids: readonly string[],
  authoritative: boolean,
): string {
  for (const model of wanted) {
    if (!model) continue;
    const found = listed(model, ids);
    if (found) return found;
    if (!authoritative || ids.length === 0) return bareModelId(model);
  }
  return ids[0] ?? "";
}
