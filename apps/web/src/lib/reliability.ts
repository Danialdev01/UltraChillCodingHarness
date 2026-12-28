/** Settings → Admin → Servers: how often agents needed a person (`GET /api/admin/reliability`). */

export type FailureCategory = "transient" | "limit" | "auth" | "request" | "crash" | "unknown"

export interface ReliabilityPeriod {
  from: string
  to: string
  turns: number
  neededPerson: number
  per100: number | null
  failures: Partial<Record<FailureCategory, number>>
  retried: number
  recovered: number
  medianRecoveryMs: number | null
  crashes: number
}

export interface ReliabilityView {
  day: ReliabilityPeriod
  fortnight: ReliabilityPeriod
  before: ReliabilityPeriod | null
}

const FAILURE_LABEL: Record<FailureCategory, string> = {
  transient: "provider not responding",
  limit: "usage limit",
  auth: "sign-in",
  request: "request refused",
  crash: "agent program stopped",
  unknown: "other",
}

export async function getReliability(): Promise<ReliabilityView> {
  const response = await fetch("/api/admin/reliability", { credentials: "include", cache: "no-store" })
  const body = (await response.json().catch(() => ({}))) as ReliabilityView & { error?: string }
  if (!response.ok) throw new Error(body.error ?? `request failed (${response.status})`)
  return body
}

export function describeRecoveryTime(ms: number | null): string {
  if (ms === null) return "—"
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`
  return `${(ms / 3_600_000).toFixed(1)} h`
}

/** The kinds of failure, most frequent first. */
export function describeFailures(failures: ReliabilityPeriod["failures"]): string {
  const rows = (Object.entries(failures) as [FailureCategory, number][]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  return rows.length === 0 ? "none" : rows.map(([kind, n]) => `${n} ${FAILURE_LABEL[kind]}`).join(", ")
}

/** Below this many turns a rate says little. */
const ENOUGH_TURNS = 30

/** One line on now against before, or why there is none yet. */
export function describeChange({ before, fortnight }: ReliabilityView): string {
  if (!before || before.per100 === null || fortnight.per100 === null) return "There is no earlier period to compare with yet."
  if (before.turns < ENOUGH_TURNS || fortnight.turns < ENOUGH_TURNS) return "There are too few turns to compare with the earlier period yet."
  if (fortnight.per100 === 0) return before.per100 === 0 ? "No turn needed a person in either period." : "No turn needed a person in the last 14 days."
  const ratio = before.per100 / fortnight.per100
  if (ratio >= 1.1) return `Turns need a person ${ratio.toFixed(1)}× less often than before. The goal is 2×.`
  if (ratio <= 0.9) return `Turns need a person ${(1 / ratio).toFixed(1)}× more often than before.`
  return "Turns need a person about as often as before. The goal is half as often."
}
