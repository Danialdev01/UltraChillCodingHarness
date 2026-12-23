/**
 * The pure parts of the agent beside the terminals: what is remembered in
 * this browser, the quote a message carries, the commands to paste, and the
 * context reading the composer's ring shows.
 */

import type { DomainEvent, ProviderId, ReasoningEffort } from "@ucch/protocol"

/** The server's limits (`REMOTE_CHAT_MAX_ATTACHMENTS`, `REMOTE_CHAT_MAX_UPLOAD_BYTES`), checked here first. */
export const MAX_FILES = 6
export const MAX_FILE_BYTES = 10 * 1024 * 1024

const PROVIDERS: readonly ProviderId[] = ["native", "claude", "codex", "omp", "antigravity"]
const EFFORTS: readonly ReasoningEffort[] = ["off", "low", "medium", "high", "xhigh", "max"]

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value)
}

export function isEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (EFFORTS as readonly string[]).includes(value)
}

/** The harness, model and effort a new conversation starts on. */
export interface AgentChoice {
  provider: ProviderId | null
  model: string | null
  effort: ReasoningEffort
}

export const NO_CHOICE: AgentChoice = { provider: null, model: null, effort: "off" }

/**
 * Reads a stored choice, tolerating anything: a value from before the
 * provider was kept (`legacyModel`, the native model alone), a hand-edited
 * one, or nothing at all.
 */
export function parseChoice(raw: string | null, legacyModel: string | null = null): AgentChoice {
  if (raw) {
    try {
      const value = JSON.parse(raw) as Record<string, unknown>
      return {
        provider: isProviderId(value.provider) ? value.provider : null,
        model: typeof value.model === "string" && value.model ? value.model : null,
        effort: isEffort(value.effort) ? value.effort : "off",
      }
    } catch {
      /* fall through */
    }
  }
  return legacyModel ? { ...NO_CHOICE, provider: "native", model: legacyModel } : NO_CHOICE
}

/**
 * The model to send: the one picked when the list still offers it (or has
 * not arrived yet), else the fallback.
 */
export function pickModel(picked: string | null, offered: readonly string[], fallback: string | null): string {
  if (picked && (offered.length === 0 || offered.includes(picked))) return picked
  return fallback ?? offered[0] ?? ""
}

const QUOTE_MARK = "\n\nFrom my terminal:\n```\n"

/** A sent message's own words, and the terminal text quoted after them (as the server writes it), if any. */
export function splitTerminalQuote(text: string): { said: string; quoted: string | null } {
  const at = text.indexOf(QUOTE_MARK)
  if (at < 0) return { said: text, quoted: null }
  return { said: text.slice(0, at), quoted: text.slice(at + QUOTE_MARK.length).replace(/\n?```\s*$/, "") }
}

/** Shell commands the agent suggested in its last answer, to paste into a terminal. */
export function suggestedCommands(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/```(?:bash|sh|shell|console|zsh)?\n([\s\S]*?)```/g)) {
    const command = match[1]!.replace(/^\$ /gm, "").trim()
    if (command && command.length <= 2000) found.push(command)
  }
  return found.slice(0, 3)
}

/** What the composer's ring shows. */
export interface ContextShown {
  tokens: number | null
  limit: number | null
  /** Measured by the provider in this stream, rather than stored after the last turn. */
  live: boolean
  unknown: boolean
  cacheExpiresAt: string | null
}

/**
 * The newest `context.usage` in the stream, else the reading the server
 * stored after the last turn, else nothing. `fallbackLimit` fills a window
 * neither of them knew (the model's own, from the catalogue).
 */
export function contextShown(
  events: readonly { event: DomainEvent }[],
  stored: { tokens: number; limit: number | null } | null,
  fallbackLimit: number | null,
): ContextShown {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!.event
    if (event.type !== "context.usage") continue
    return {
      tokens: event.usedTokens,
      limit: event.windowTokens ?? stored?.limit ?? fallbackLimit,
      live: true,
      unknown: event.status === "unavailable",
      cacheExpiresAt: event.cacheExpiresAt ?? null,
    }
  }
  return {
    tokens: stored?.tokens ?? null,
    limit: stored?.limit ?? fallbackLimit,
    live: false,
    unknown: false,
    cacheExpiresAt: null,
  }
}
