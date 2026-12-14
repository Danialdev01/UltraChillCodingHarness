import type {
  ServerResourcesView,
  UsageBilling,
  UsageBucket,
  UsageContextRow,
  UsageModelRow,
  UsageRange,
  UsageReport,
} from "@ucch/protocol"
import { sumContextRows } from "@ucch/protocol/plain"

/**
 * The arithmetic behind Settings → Admin → Usage, apart from the components
 * so its edges can be tested: aliases folded into the model they name, the
 * chart's series, the alert banner's rules, period-over-period deltas.
 */

export const RANGE_LABELS: Record<UsageRange, string> = {
  today: "Today",
  "7d": "7 days",
  "30d": "30 days",
  month: "This month",
}

export const BILLING_LABELS: Record<UsageBilling, string> = {
  all: "API + subscription",
  api: "API only",
  subscription: "Subscription only",
}

/** What the previous period is called in a delta's note. */
export const PREVIOUS_LABELS: Record<UsageRange, string> = {
  today: "yesterday",
  "7d": "the 7 days before",
  "30d": "the 30 days before",
  month: "the same days before",
}

/** A short CLI alias: `opus`, `sonnet`, `haiku` -- no provider, no version. */
const ALIAS = /^[a-z]{3,12}$/

/**
 * Which billed model ids are aliases of another one in the same rows: the
 * Claude CLI bills `opus` when that is what was picked, and the full id
 * when that was. An alias folds into the one full id naming it as a word
 * (`claude-opus-5-5` for `opus`); with none, or two, it is left alone
 * rather than guessed.
 */
export function aliasMap(models: readonly (string | null)[]): Map<string, string> {
  const ids = [...new Set(models.filter((m): m is string => Boolean(m)))]
  const out = new Map<string, string>()
  for (const alias of ids) {
    if (!ALIAS.test(alias)) continue
    const word = new RegExp(`(^|[-/_.])${alias}([-/_.]|$)`)
    const targets = ids.filter((id) => id !== alias && word.test(id))
    if (targets.length === 1) out.set(alias, targets[0]!)
  }
  return out
}

/** The model a row's id counts as, after aliases. */
export function canonical(model: string | null, aliases: ReadonlyMap<string, string>): string | null {
  return model ? (aliases.get(model) ?? model) : null
}

/** Model rows with each alias folded into the model it names. */
export function mergeModels(rows: readonly UsageModelRow[], aliases: ReadonlyMap<string, string>): UsageModelRow[] {
  const merged = new Map<string, UsageModelRow>()
  for (const row of rows) {
    const model = canonical(row.model, aliases)
    const key = model ?? ""
    const at = merged.get(key)
    if (!at) {
      merged.set(key, { ...row, model })
      continue
    }
    at.costUsd += row.costUsd
    at.requests += row.requests
    at.tokens += row.tokens
    at.inputTokens += row.inputTokens
    at.outputTokens += row.outputTokens
    at.cacheReadTokens += row.cacheReadTokens
    at.cacheWriteTokens += row.cacheWriteTokens
  }
  return [...merged.values()].sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests)
}

/** The key a series uses for the unknown model, and for everything past the top few. */
export const UNKNOWN_KEY = ""
export const OTHER_KEY = "\u0000other"

export interface ChartSeries {
  /** In stack order, bottom first. */
  keys: string[]
  bars: { t: string; values: number[]; total: number; requests: number }[]
  peak: number
}

/** What a stacked series measures per model. */
export type SeriesMetric = "spend" | "tokens" | "requests"

/** One bucket's per-model figures for a metric; older reports lack the token and request maps. */
function perModel(bucket: UsageBucket, metric: SeriesMetric): Record<string, number> {
  if (metric === "tokens") return bucket.tokensByModel ?? {}
  if (metric === "requests") return bucket.requestsByModel ?? {}
  return bucket.byModel
}

/**
 * The stacked bands: the `maxModels` biggest models over the range by the
 * metric, each its own colour, and the rest as one "Other" band. Models
 * with no spend (subscription harnesses like Codex, free routes) still have
 * tokens and requests, so ranking by those keeps every harness on the chart.
 */
export function chartSeries(
  series: readonly UsageBucket[],
  aliases: ReadonlyMap<string, string>,
  maxModels = 4,
  metric: SeriesMetric = "spend",
): ChartSeries {
  const folded = series.map((bucket) => {
    const byModel = new Map<string, number>()
    for (const [model, value] of Object.entries(perModel(bucket, metric))) {
      const key = canonical(model || null, aliases) ?? UNKNOWN_KEY
      byModel.set(key, (byModel.get(key) ?? 0) + value)
    }
    return { t: bucket.t, byModel, requests: bucket.requests }
  })
  const totals = new Map<string, number>()
  for (const bucket of folded) for (const [key, value] of bucket.byModel) totals.set(key, (totals.get(key) ?? 0) + value)
  const ranked = [...totals].filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]).map(([key]) => key)
  const keys = ranked.length > maxModels ? [...ranked.slice(0, maxModels - 1), OTHER_KEY] : ranked
  const shown = new Set(keys)
  const bars = folded.map((bucket) => {
    const values = keys.map((key) =>
      key === OTHER_KEY
        ? [...bucket.byModel].filter(([model]) => !shown.has(model)).reduce((sum, [, value]) => sum + value, 0)
        : (bucket.byModel.get(key) ?? 0),
    )
    return { t: bucket.t, values, total: values.reduce((a, b) => a + b, 0), requests: bucket.requests }
  })
  return { keys, bars, peak: bars.reduce((max, bar) => Math.max(max, bar.total), 0) }
}

/** A fractional change against the previous period; null when there was nothing before. */
export function delta(current: number, previous: number): number | null {
  if (previous <= 0) return null
  return (current - previous) / previous
}

/** Cache hit rate: the share of input read from the cache. Null with no input. */
export function cacheHitRate(totals: Pick<UsageReport["totals"], "inputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number | null {
  const input = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  return input > 0 ? totals.cacheReadTokens / input : null
}

/** Memory left before the pause line, or null without figures. */
export function memoryHeadroom(view: ServerResourcesView | null): { bytes: number; limitPercent: number } | null {
  const live = view?.live
  if (!live || live.memoryUsedBytes === null || live.memoryLimitBytes === null) return null
  const limitPercent = view.settings.enabled ? view.settings.memoryLimitPercent : 100
  return { bytes: Math.max(0, (live.memoryLimitBytes * limitPercent) / 100 - live.memoryUsedBytes), limitPercent }
}

/** The month-end forecast: spent so far plus the last week's daily rate for the days left. */
export function forecast(month: UsageReport["month"]): number | null {
  if (month.daysOfData < 7) return null
  return month.costUsd + (month.last7DaysUsd / 7) * month.daysLeft
}

export type Severity = "warn" | "danger"

export interface UsageAlert {
  id: string
  severity: Severity
  title: string
  detail: string
}

const GB = 1024 ** 3

/**
 * The banner's rules (spec §4.3) that the figures to hand can decide:
 * memory headroom, CPU near its limit, agents paused, the disk filling, a
 * run of failed turns. Most severe first.
 */
export function usageAlerts(view: ServerResourcesView | null, report: UsageReport | null): UsageAlert[] {
  const out: UsageAlert[] = []
  const live = view?.live
  const headroom = memoryHeadroom(view)
  if (live && headroom && live.memoryUsedBytes !== null && live.memoryLimitBytes !== null && headroom.bytes < 2 * GB) {
    const line = view.settings.enabled ? `New agents get paused at ${headroom.limitPercent}%` : "Limits are off, so nothing is paused first"
    out.push({
      id: "mem_headroom",
      severity: headroom.bytes < 0.5 * GB ? "danger" : "warn",
      title: `Memory headroom is ${gb(headroom.bytes)}.`,
      detail: `Server memory is at ${Math.round(live.memoryPercent ?? 0)}% (${gb(live.memoryUsedBytes)} of ${gb(live.memoryLimitBytes)}). ${line}.`,
    })
  }
  if (view?.settings.enabled && live?.cpuPercent != null && live.cpuPercent >= view.settings.cpuLimitPercent - 10) {
    out.push({
      id: "cpu_near",
      severity: "warn",
      title: `CPU is at ${Math.round(live.cpuPercent)}%.`,
      detail: `Agents start pausing at ${view.settings.cpuLimitPercent}%.`,
    })
  }
  if (live && live.pausedTurns > 0) {
    out.push({
      id: "agents_paused",
      severity: "warn",
      title: `${live.pausedTurns} ${live.pausedTurns === 1 ? "agent is" : "agents are"} paused.`,
      detail: "They carry on by themselves once usage is back under the limits.",
    })
  }
  const disk = live?.disk
  if (disk && disk.totalBytes > 0) {
    const percent = (disk.usedBytes / disk.totalBytes) * 100
    if (percent >= 85) {
      out.push({
        id: "disk_high",
        severity: percent >= 95 ? "danger" : "warn",
        title: `Disk is ${Math.round(percent)}% full.`,
        detail: `${gb(disk.totalBytes - disk.usedBytes)} left of ${gb(disk.totalBytes)}.`,
      })
    }
  }
  const health = report?.health
  if (health && health.ended >= 4 && health.failed / health.ended > 0.25) {
    out.push({
      id: "fail_spike",
      severity: "danger",
      title: `${Math.round((1 - health.failed / health.ended) * 100)}% of turns succeeded.`,
      detail: `${health.failed} of ${health.ended} turns in this range ended in an error.`,
    })
  }
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "danger" ? -1 : 1))
}

function gb(bytes: number): string {
  return `${(bytes / GB).toFixed(1)} GB`
}

/** A length of time in the largest unit worth reading: 42 s, 11 min, 2.5 h. */
export function formatDuration(ms: number): string {
  const seconds = ms / 1000
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s`
  const minutes = seconds / 60
  if (minutes < 60) return `${Math.round(minutes)} min`
  const hours = minutes / 60
  return `${hours < 10 ? hours.toFixed(1).replace(/\.0$/, "") : Math.round(hours)} h`
}

/** A percent for a tile: whole numbers, one decimal under 10. */
export function formatPercent(fraction: number): string {
  const percent = fraction * 100
  return `${percent > 0 && percent < 10 ? percent.toFixed(1).replace(/\.0$/, "") : Math.round(percent)}%`
}

/** A wall-clock bucket start (`YYYY-MM-DDTHH:MM:SS`, the reader's zone) as a label. */
export function bucketLabel(t: string, bucket: "hour" | "day", today: string): string {
  if (bucket === "hour") return `${t.slice(11, 13)}:00`
  if (t.slice(0, 10) === today) return "Today"
  const [y, m, d] = t.slice(0, 10).split("-").map(Number)
  return new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
}

/** One harness's Context rows: its sum first, then its models, most turns first. */
export interface ContextGroup {
  provider: string
  total: Omit<UsageContextRow, "provider" | "model">
  models: UsageContextRow[]
}

/**
 * The Context card's rows grouped by harness, the busiest harness first, so
 * the table reads as a harness line followed by its models (plan12 Phase 0).
 */
export function contextGroups(rows: readonly UsageContextRow[]): ContextGroup[] {
  const byProvider = new Map<string, UsageContextRow[]>()
  for (const row of rows) {
    const list = byProvider.get(row.provider)
    if (list) list.push(row)
    else byProvider.set(row.provider, [row])
  }
  return [...byProvider]
    .map(([provider, models]) => ({ provider, total: sumContextRows(models), models: [...models].sort((a, b) => b.turns - a.turns) }))
    .sort((a, b) => b.total.turns - a.total.turns || a.provider.localeCompare(b.provider))
}
