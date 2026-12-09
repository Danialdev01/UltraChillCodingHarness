import type { UsageDay, UsageHistoryResponse } from "@ucch/protocol"

/**
 * Usage history: each person's AI usage, one record per UTC day, written by
 * the server every hour and kept after the sessions it counts are deleted.
 * Settings → Usage reads one's own; Admin → Usage anyone's.
 */

/** Whose history: one's own, or (an admin) one person's or everyone's. */
export type UsageHistoryScope = { kind: "me" } | { kind: "admin"; userId: string | null }

async function json<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { credentials: "include", ...init })
  const body = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(body.error ?? `The request failed (${response.status}).`)
  return body
}

export function fetchUsageHistory(scope: UsageHistoryScope, days: number): Promise<UsageHistoryResponse> {
  const params = new URLSearchParams({ days: String(days) })
  if (scope.kind === "admin" && scope.userId) params.set("userId", scope.userId)
  return json(`${scope.kind === "me" ? "/api/me/usage-history" : "/api/usage-history"}?${params}`)
}

/** Where one person's records download as a JSON file; null for everyone, which has no single file. */
export function usageHistoryExportUrl(scope: UsageHistoryScope, days: number): string | null {
  const params = new URLSearchParams({ days: String(days) })
  if (scope.kind === "me") return `/api/me/usage-history/export?${params}`
  if (!scope.userId) return null
  params.set("userId", scope.userId)
  return `/api/usage-history/export?${params}`
}

/** Runs the server's job now (admins): today's records, without waiting for the hour. */
export function runUsageHistory(): Promise<{ lastRunAt: string | null }> {
  return json("/api/usage-history/run", { method: "POST" })
}

export const usageHistoryKey = (scope: UsageHistoryScope, days: number) =>
  ["usage-history", scope.kind, scope.kind === "admin" ? (scope.userId ?? "all") : "me", days] as const

/** "2h 05m", "4m 10s", "12s", "0s". */
export function formatDuration(ms: number): string {
  const seconds = Math.round(Math.max(0, ms) / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`
}

/** "Tue 9 Dec": a record's UTC day, read as that calendar day wherever the reader is. */
export function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  })
}

export interface HistorySummary {
  requests: number
  tokens: number
  costUsd: number
  timeSpentMs: number
  /** Distinct sessions and days with any usage, across the records. */
  sessions: number
  activeDays: number
}

/** The records added up: what the period came to. */
export function summarizeHistory(days: readonly UsageDay[]): HistorySummary {
  const sessions = new Set<string>()
  const active = new Set<string>()
  const out = { requests: 0, tokens: 0, costUsd: 0, timeSpentMs: 0 }
  for (const record of days) {
    out.requests += record.totals.requests
    out.tokens += record.totals.tokens
    out.costUsd += record.totals.costUsd
    out.timeSpentMs += record.totals.timeSpentMs
    if (record.totals.requests > 0) active.add(record.day)
    for (const session of record.breakdown.sessions) sessions.add(session.id)
  }
  return { ...out, sessions: sessions.size, activeDays: active.size }
}

/** The model a record spent most on (tokens when nothing was billed), for the table's column. */
export function topModel(record: UsageDay): string | null {
  const [first] = [...record.breakdown.models].sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens)
  return first ? (first.model ?? "Unknown") : null
}
