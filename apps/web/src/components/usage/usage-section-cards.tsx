"use client"

import type { UsageBucket, UsageContextRow, UsageRange, UsageReport } from "@ucch/protocol"
import { contextFigures, sumContextRows } from "@ucch/protocol/plain"
import { ArrowDownIcon, ArrowUpIcon, MinusIcon } from "lucide-react"

import { Skeleton } from "@/components/ui/skeleton"
import { compactNumber, formatBytes, formatUsd } from "@/lib/stats-format"
import { modelLabel } from "@/lib/usage-breakdown"
import { cacheHitRate, contextGroups, delta, formatPercent, PREVIOUS_LABELS } from "@/lib/usage-dashboard"
import { cn } from "@/lib/utils"

import { PROVIDER_LABEL } from "./usage-code-index"
import { InsetTile, NUM, ScrollTable, TD, TH, UsageCard } from "./usage-parts"

/**
 * Which way a change is good: up for tokens or the cache, down for what a
 * request costs. `neutral`: neither, the change is shown without a verdict.
 */
type Better = "up" | "down" | "neutral"

interface Indicator {
  /** The change without its sign: "12.5%", "3 pts". */
  text: string
  direction: "up" | "down" | "flat"
  tone: "success" | "danger" | "warning" | "outline"
}

interface StatCard {
  label: string
  value: string
  indicator: Indicator | null
  /** What the figure means, shown on hover. */
  detail: string
  /** One value per bucket of the range, for the sparkline; null where there is nothing to show. */
  spark: (number | null)[]
}

/** A change against the previous period, or null with nothing before. */
function trend(change: number | null, better: Better, unit: "percent" | "points" = "percent"): Indicator | null {
  if (change === null || !Number.isFinite(change)) return null
  const flat = Math.abs(change) < 0.005
  const direction = flat ? "flat" : change > 0 ? "up" : "down"
  const text = flat
    ? "0%"
    : unit === "points"
      ? `${(Math.abs(change) * 100).toFixed(1).replace(/\.0$/, "")} pts`
      : formatPercent(Math.abs(change))
  const tone =
    flat || better === "neutral"
      ? "outline"
      : (direction === "up") === (better === "up")
        ? "success"
        : Math.abs(change) > 0.2
          ? "danger"
          : "warning"
  return { text, direction, tone }
}

const TONE_TEXT: Record<Indicator["tone"], string> = {
  success: "text-success",
  danger: "text-danger",
  warning: "text-warning",
  outline: "text-muted-foreground",
}

function TrendArrow({ direction }: { direction: Indicator["direction"] }) {
  const Icon = direction === "up" ? ArrowUpIcon : direction === "down" ? ArrowDownIcon : MinusIcon
  return <Icon className="size-3.5 shrink-0" aria-hidden />
}

/** A bucket's spend: the sum over its models. */
function bucketSpend(bucket: UsageBucket): number {
  let sum = 0
  for (const value of Object.values(bucket.byModel)) sum += value
  return sum
}

/** A bucket's input split; older reports lack it, which reads as no input. */
function bucketInput(bucket: UsageBucket) {
  return {
    inputTokens: bucket.inputTokens ?? 0,
    cacheReadTokens: bucket.cacheReadTokens ?? 0,
    cacheWriteTokens: bucket.cacheWriteTokens ?? 0,
  }
}

/**
 * The bucket-by-bucket shape of a figure: a thin line scaled to the range's
 * own peak, coloured like the card's change. Buckets with no value (no
 * tokens to price) break the line.
 */
function Sparkline({ values, label, className }: { values: (number | null)[]; label: string; className?: string }) {
  const peak = values.reduce<number>((max, value) => (value !== null && value > max ? value : max), 0)
  const width = 120
  const height = 40
  const x = (i: number) => (values.length > 1 ? (i / (values.length - 1)) * width : width / 2)
  const y = (value: number) => (peak > 0 ? height - 1 - (value / peak) * (height - 3) : height - 1)
  // Runs of consecutive values, each its own line.
  const runs: { i: number; value: number }[][] = []
  values.forEach((value, i) => {
    if (value === null) return
    const last = runs.at(-1)
    if (last && last.at(-1)!.i === i - 1) last.push({ i, value })
    else runs.push([{ i, value }])
  })
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={cn("h-10 w-full overflow-visible", className)}
      role="img"
      aria-label={label}
    >
      {runs.map((run) => {
        const line = run.map((p) => `${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ")
        return run.length > 1 ? (
          <polyline
            key={run[0]!.i}
            points={line}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ) : (
          <circle key={run[0]!.i} cx={x(run[0]!.i)} cy={y(run[0]!.value)} r="1.5" fill="currentColor" />
        )
      })}
    </svg>
  )
}

/**
 * The figures across the top of Usage, modelled on OpenRouter's activity
 * page: total spend, requests, token volume, cache hit rate and the
 * blended price per million tokens. Each card has the figure and its change
 * against the period before on the left (green when that is good, amber or
 * red when it is not) and its shape over the range on the right.
 */
export function UsageSectionCards({ report, range }: { report: UsageReport | null; range: UsageRange }) {
  const cards: StatCard[] | null = report
    ? (() => {
        const { totals, previous } = report
        const empty = totals.requests === 0

        const series = report.series
        const tokens = trend(delta(totals.tokens, previous.tokens), "neutral")
        const spend = trend(delta(totals.costUsd, previous.costUsd), "down")
        const requests = trend(delta(totals.requests, previous.requests), "neutral")

        const blended = totals.tokens ? (totals.costUsd / totals.tokens) * 1e6 : null
        const blendedBefore = previous.tokens ? (previous.costUsd / previous.tokens) * 1e6 : null
        const blendedTrend = blended !== null && blendedBefore ? trend(delta(blended, blendedBefore), "down") : null

        const hit = cacheHitRate(totals)
        const hitBefore = cacheHitRate(previous)
        const cache = hit !== null && hitBefore !== null ? trend(hit - hitBefore, "up", "points") : null

        return [
          {
            label: "Total spend",
            value: formatUsd(totals.costUsd),
            indicator: spend,
            detail: empty ? "At API pricing" : `≈ ${formatUsd(totals.costUsd / totals.requests)} per request · API pricing`,
            spark: series.map((bucket) => bucketSpend(bucket)),
          },
          {
            label: "Requests",
            value: totals.requests.toLocaleString("en-US"),
            indicator: requests,
            detail: `${report.health.sessions.toLocaleString("en-US")} ${report.health.sessions === 1 ? "session" : "sessions"} · ${report.projects.length} ${report.projects.length === 1 ? "project" : "projects"}`,
            spark: series.map((bucket) => bucket.requests),
          },
          {
            label: "Token volume",
            value: compactNumber(totals.tokens),
            indicator: tokens,
            detail: empty
              ? "Input, output and cache"
              : `≈ ${compactNumber(totals.tokens / totals.requests)} per request · ${compactNumber(totals.outputTokens)} output`,
            spark: series.map((bucket) => bucket.tokens),
          },
          {
            label: "Cache hit rate",
            value: hit === null ? "—" : formatPercent(hit),
            indicator: cache,
            detail: `${compactNumber(totals.cacheReadTokens)} tokens read from the prompt cache`,
            spark: series.map((bucket) => cacheHitRate(bucketInput(bucket))),
          },
          {
            label: "Blended $/1M",
            value: blended === null ? "—" : formatUsd(blended),
            indicator: blendedTrend,
            detail: "Spend ÷ every token, per million",
            spark: series.map((bucket) => (bucket.tokens ? (bucketSpend(bucket) / bucket.tokens) * 1e6 : null)),
          },
        ]
      })()
    : null

  return (
    <div className="@container/main">
      <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-2 @2xl/main:grid-cols-3 @2xl/main:gap-3 @5xl/main:grid-cols-5">
        {!cards
          ? Array.from({ length: 5 }, (_, i) => (
              <div key={i} aria-hidden className="bg-card grid grid-cols-[1fr_auto] gap-2 rounded-lg border p-4">
                <div className="space-y-2">
                  <Skeleton className="h-4 w-20" />
                  <Skeleton className="h-7 w-16" />
                  <Skeleton className="h-3.5 w-14" />
                </div>
                <Skeleton className="h-10 w-24 self-start" />
              </div>
            ))
          : cards.map((card) => {
              const tone = card.indicator?.tone ?? "outline"
              return (
                <div
                  key={card.label}
                  title={card.detail}
                  className="bg-card text-card-foreground grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,6rem)] grid-rows-[auto_1fr_auto] gap-x-3 rounded-lg border p-4"
                >
                  <div className="text-muted-foreground truncate text-sm">{card.label}</div>
                  <div className={cn("row-span-2 self-start pt-1", tone === "outline" ? "text-chart-1" : TONE_TEXT[tone])}>
                    <Sparkline values={card.spark} label={`${card.label} per bucket over the range`} />
                  </div>
                  <div className="truncate self-end pt-1 text-2xl leading-tight font-semibold tabular-nums" title={card.value}>
                    {card.value}
                  </div>
                  <div
                    className={cn("mt-1 flex items-center gap-1 text-sm tabular-nums", TONE_TEXT[tone])}
                    title={card.indicator ? `${card.indicator.direction === "down" ? "Down" : card.indicator.direction === "up" ? "Up" : "Flat"} vs ${PREVIOUS_LABELS[range]}` : undefined}
                  >
                    {card.indicator ? (
                      <>
                        <TrendArrow direction={card.indicator.direction} />
                        {card.indicator.text}
                      </>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </div>
                  <div className="text-muted-foreground mt-1 self-end truncate text-right text-sm">vs prev period</div>
                </div>
              )
            })}
      </div>
    </div>
  )
}

/** A figure that may have nothing to read from: a dash, as the other cards show it. */
const orDash = <T,>(value: T | null, format: (value: T) => string) => (value === null ? "—" : format(value))

/**
 * Settings → Admin → Usage: what filled the context (plan12 Phase 0), the
 * baseline every saving in plan12 is measured against. Input tokens per
 * turn, the share of input read from the prompt cache, the tool output each
 * turn handed the model, and the tool output that never reached it, for the
 * range as a whole and per harness and model.
 *
 * Bytes kept out are what the tools produced less what the model was given:
 * zero until outputs are clamped or captured. For Claude Code and Codex the
 * produced figure is what the CLI reported, so a lower bound.
 */
export function UsageContextCard({ report, names }: { report: UsageReport | null; names: ReadonlyMap<string, string> }) {
  const rows: readonly UsageContextRow[] | null = report ? (report.context ?? []) : null
  const captured = rows ? sumContextRows(rows) : null
  const totals = captured ? contextFigures(captured) : null
  const groups = rows ? contextGroups(rows) : []
  return (
    <UsageCard
      id="context"
      title="Context"
      description="How much each turn put in front of the model, and how much tool output was kept out of it, over the range. Produced bytes for Claude Code and Codex are what the CLI reported, a lower bound."
    >
      <div className="grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2 md:grid-cols-4">
        {!totals || !captured
          ? [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[76px] rounded-lg" />)
          : [
              { label: "Input / turn", value: orDash(totals.inputPerTurn, compactNumber), note: "tokens: fresh, cache read and cache write" },
              {
                label: "Cache-read share",
                value: orDash(totals.cacheReadShare, formatPercent),
                note: "cache read ÷ (input + cache read)",
              },
              { label: "Tool output / turn", value: orDash(totals.toolBytesPerTurn, formatBytes), note: "what the model was given" },
              {
                label: "Kept out of context",
                value: formatBytes(totals.keptOutBytes),
                note: captured.capturedOutputs
                  ? `${captured.capturedOutputs.toLocaleString("en-US")} outputs stored · ${formatBytes(captured.capturedBytes)}`
                  : "produced, never shown to the model",
              },
            ].map((tile) => <InsetTile key={tile.label} label={tile.label} value={tile.value} note={tile.note} />)}
      </div>
      {groups.length > 0 && (
        <ScrollTable label="Context by harness and model">
          <thead>
            <tr>
              <th className={TH}>Harness · model</th>
              <th className={cn(TH, "text-right")}>Turns</th>
              <th className={cn(TH, "text-right")}>Input / turn</th>
              <th className={cn(TH, "text-right")}>Cache-read share</th>
              <th className={cn(TH, "text-right")}>Tool output / turn</th>
              <th className={cn(TH, "text-right")}>Kept out</th>
              <th className={cn(TH, "text-right")}>Stored outputs</th>
            </tr>
          </thead>
          <tbody>
            {groups.flatMap((group) => [
              <ContextRow
                key={group.provider}
                label={PROVIDER_LABEL[group.provider] ?? group.provider}
                row={group.total}
                strong
              />,
              ...group.models.map((row) => (
                <ContextRow key={`${group.provider}:${row.model ?? ""}`} label={modelLabel(row.model, names)} row={row} />
              )),
            ])}
          </tbody>
        </ScrollTable>
      )}
    </UsageCard>
  )
}

function ContextRow({ label, row, strong = false }: { label: string; row: Omit<UsageContextRow, "provider" | "model">; strong?: boolean }) {
  const figures = contextFigures(row)
  return (
    <tr className={cn(strong && "font-medium")}>
      <td className={cn(TD, !strong && "text-muted-foreground pl-6")}>{label}</td>
      <td className={cn(TD, NUM, "text-right")}>{row.turns.toLocaleString("en-US")}</td>
      <td className={cn(TD, NUM, "text-right")}>{orDash(figures.inputPerTurn, compactNumber)}</td>
      <td className={cn(TD, NUM, "text-right")}>{orDash(figures.cacheReadShare, formatPercent)}</td>
      <td className={cn(TD, NUM, "text-right")}>{orDash(figures.toolBytesPerTurn, formatBytes)}</td>
      <td className={cn(TD, NUM, "text-right")}>{formatBytes(figures.keptOutBytes)}</td>
      <td className={cn(TD, NUM, "text-right")}>
        {row.capturedOutputs ? `${row.capturedOutputs.toLocaleString("en-US")} · ${formatBytes(row.capturedBytes)}` : "–"}
      </td>
    </tr>
  )
}

