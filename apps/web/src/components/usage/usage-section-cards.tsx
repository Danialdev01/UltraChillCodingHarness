"use client"

import * as React from "react"
import type { UsageBucket, UsageRange, UsageReport } from "@ucch/protocol"
import { MinusIcon, TrendingDownIcon, TrendingUpIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import type { WorkspaceStorage } from "@/lib/session"
import { compactNumber, formatBytes, formatUsd } from "@/lib/stats-format"
import { cacheHitRate, delta, formatPercent, PREVIOUS_LABELS } from "@/lib/usage-dashboard"
import { cn } from "@/lib/utils"

/**
 * Which way a change is good: up for tokens or the cache, down for what a
 * request costs. `neutral`: neither, the badge only says which way it went.
 */
type Better = "up" | "down" | "neutral"

interface Indicator {
  /** The badge: "+12.5%", "-3 pts", "42% of disk". */
  text: string
  /** Which way it went; null for a share, which has no direction. */
  direction: "up" | "down" | "flat" | null
  tone: "success" | "danger" | "warning" | "outline"
}

interface StatCard {
  label: string
  value: string
  indicator: Indicator | null
  /** The footer's first line, with the trend icon after it. */
  headline: string
  detail: React.ReactNode
  /** One value per bucket of the range, for the sparkline; null where there is nothing to show. */
  spark?: (number | null)[]
}

/** A change against the previous period as a badge, or null with nothing before. */
function trend(change: number | null, better: Better, unit: "percent" | "points" = "percent"): Indicator | null {
  if (change === null || !Number.isFinite(change)) return null
  const flat = Math.abs(change) < 0.005
  const direction = flat ? "flat" : change > 0 ? "up" : "down"
  const amount = unit === "points" ? `${(Math.abs(change) * 100).toFixed(1).replace(/\.0$/, "")} pts` : formatPercent(Math.abs(change))
  const text = flat ? "0%" : `${change > 0 ? "+" : "-"}${amount}`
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

function headlineFor(indicator: Indicator | null, range: UsageRange, quiet: string): string {
  if (!indicator || indicator.direction === null) return quiet
  if (indicator.direction === "flat") return `Steady vs ${PREVIOUS_LABELS[range]}`
  return `Trending ${indicator.direction} vs ${PREVIOUS_LABELS[range]}`
}

function TrendIcon({ direction, className }: { direction: Indicator["direction"]; className?: string }) {
  if (direction === "up") return <TrendingUpIcon className={className} aria-hidden />
  if (direction === "down") return <TrendingDownIcon className={className} aria-hidden />
  if (direction === "flat") return <MinusIcon className={className} aria-hidden />
  return null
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
 * The bucket-by-bucket shape of a figure, as on OpenRouter's activity
 * page: a line scaled to the range's own peak, with a faint fill under it.
 * Buckets with no value (no tokens to price) break the line.
 */
function Sparkline({ values, label }: { values: (number | null)[]; label: string }) {
  const gradientId = React.useId().replace(/:/g, "")
  const peak = values.reduce<number>((max, value) => (value !== null && value > max ? value : max), 0)
  const width = 240
  const height = 32
  const x = (i: number) => (values.length > 1 ? (i / (values.length - 1)) * width : width / 2)
  const y = (value: number) => (peak > 0 ? height - 1 - (value / peak) * (height - 3) : height - 1)
  // Runs of consecutive values, each its own line and fill.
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
      className="text-chart-1 h-8 w-full overflow-visible"
      role="img"
      aria-label={label}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity={0.25} />
          <stop offset="100%" stopColor="currentColor" stopOpacity={0} />
        </linearGradient>
      </defs>
      {runs.map((run) => {
        const line = run.map((p) => `${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ")
        const first = x(run[0]!.i).toFixed(1)
        const last = x(run.at(-1)!.i).toFixed(1)
        return (
          <g key={run[0]!.i}>
            {run.length > 1 && <polygon points={`${first},${height} ${line} ${last},${height}`} fill={`url(#${gradientId})`} />}
            {run.length > 1 ? (
              <polyline points={line} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            ) : (
              <circle cx={first} cy={y(run[0]!.value)} r="1.5" fill="currentColor" />
            )}
          </g>
        )
      })}
    </svg>
  )
}

/**
 * The figures across the top of Usage, modelled on OpenRouter's activity
 * page: total spend, requests, token volume, cache hit rate and the
 * blended price per million tokens, each with its shape over the range and
 * a badge with how it moved against the period before (green when that is
 * good, amber or red when it is not), plus the workspace's storage.
 */
export function UsageSectionCards({
  report,
  range,
  storage,
  disk,
}: {
  report: UsageReport | null
  range: UsageRange
  storage: WorkspaceStorage | null
  /** The volume projects live on, from the live server figures. */
  disk: { usedBytes: number; totalBytes: number } | null
}) {
  const cards: StatCard[] | null = report
    ? (() => {
        const { totals, previous } = report
        const empty = totals.requests === 0
        const none = "No agent runs in this range"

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

        const stored = storage ? storage.files.bytes + storage.database.bytes : null
        const diskShare = disk && disk.totalBytes > 0 ? disk.usedBytes / disk.totalBytes : null
        const quiet = (fallback: string) => (empty ? none : fallback)

        return [
          {
            label: "Total spend",
            value: formatUsd(totals.costUsd),
            indicator: spend,
            headline: headlineFor(spend, range, quiet("Nothing to compare with yet")),
            detail: empty ? "At API pricing" : `≈ ${formatUsd(totals.costUsd / totals.requests)} per request · API pricing`,
            spark: series.map((bucket) => bucketSpend(bucket)),
          },
          {
            label: "Requests",
            value: totals.requests.toLocaleString("en-US"),
            indicator: requests,
            headline: headlineFor(requests, range, quiet("Nothing to compare with yet")),
            detail: `${report.health.sessions.toLocaleString("en-US")} ${report.health.sessions === 1 ? "session" : "sessions"} · ${report.projects.length} ${report.projects.length === 1 ? "project" : "projects"}`,
            spark: series.map((bucket) => bucket.requests),
          },
          {
            label: "Token volume",
            value: compactNumber(totals.tokens),
            indicator: tokens,
            headline: headlineFor(tokens, range, quiet("Nothing to compare with yet")),
            detail: empty
              ? "Input, output and cache"
              : `≈ ${compactNumber(totals.tokens / totals.requests)} per request · ${compactNumber(totals.outputTokens)} output`,
            spark: series.map((bucket) => bucket.tokens),
          },
          {
            label: "Cache hit rate",
            value: hit === null ? "—" : formatPercent(hit),
            indicator: cache,
            headline: headlineFor(cache, range, hit === null ? none : hit >= 0.5 ? "Most input comes from the cache" : "Most input is read fresh"),
            detail: `${compactNumber(totals.cacheReadTokens)} tokens read from the prompt cache`,
            spark: series.map((bucket) => cacheHitRate(bucketInput(bucket))),
          },
          {
            label: "Blended $/1M",
            value: blended === null ? "—" : formatUsd(blended),
            indicator: blendedTrend,
            headline: headlineFor(blendedTrend, range, quiet("Nothing to compare with yet")),
            detail: "Spend ÷ every token, per million",
            spark: series.map((bucket) => (bucket.tokens ? (bucketSpend(bucket) / bucket.tokens) * 1e6 : null)),
          },
          {
            label: "Storage usage",
            value: stored === null ? "—" : formatBytes(stored),
            indicator:
              diskShare === null
                ? null
                : {
                    text: `${formatPercent(diskShare)} of disk`,
                    direction: null,
                    tone: diskShare > 0.9 ? "danger" : diskShare > 0.75 ? "warning" : "outline",
                  },
            headline: storage ? "Project files and database" : "Could not read storage",
            detail: storage
              ? `Files ${formatBytes(storage.files.bytes)} · database ${formatBytes(storage.database.bytes)}`
              : "The workspace's disk and database sizes",
          },
        ]
      })()
    : null

  return (
    <div className="@container/main">
      <div className="*:data-[slot=card]:from-primary/5 *:data-[slot=card]:to-card dark:*:data-[slot=card]:bg-card grid grid-cols-1 gap-2.5 *:data-[slot=card]:bg-linear-to-t *:data-[slot=card]:shadow-xs @md/main:grid-cols-2 @2xl/main:grid-cols-3 @2xl/main:gap-3 @5xl/main:grid-cols-6">
        {!cards
          ? Array.from({ length: 6 }, (_, i) => (
              <Card key={i} aria-hidden className="gap-3 py-4">
                <CardHeader>
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-8 w-3/5" />
                </CardHeader>
                <CardFooter className="flex-col items-start gap-1.5">
                  <Skeleton className="h-4 w-36" />
                  <Skeleton className="h-3 w-28" />
                </CardFooter>
              </Card>
            ))
          : cards.map((card) => (
              <Card key={card.label} className="@container/card min-w-0 gap-3 py-4 @5xl/main:gap-4 @5xl/main:py-5">
                <CardHeader className="px-4 @5xl/main:px-5">
                  <CardDescription className="truncate text-xs @[200px]/card:text-sm">{card.label}</CardDescription>
                  <CardTitle
                    className="truncate text-lg font-semibold tabular-nums @[180px]/card:text-xl @[250px]/card:text-2xl"
                    title={card.value}
                  >
                    {card.value}
                  </CardTitle>
                  {card.indicator && (
                    // Beside the value on a roomy card; under it on a narrow one.
                    <CardAction className="col-start-1 row-start-3 justify-self-start @[230px]/card:col-start-2 @[230px]/card:row-span-2 @[230px]/card:row-start-1 @[230px]/card:justify-self-end">
                      <Badge tone={card.indicator.tone} className="tabular-nums">
                        <TrendIcon direction={card.indicator.direction} />
                        {card.indicator.text}
                      </Badge>
                    </CardAction>
                  )}
                </CardHeader>
                {card.spark && (
                  <div className="px-4 @5xl/main:px-5">
                    <Sparkline values={card.spark} label={`${card.label} per bucket over the range`} />
                  </div>
                )}
                <CardFooter className="mt-auto flex-col items-start gap-1 px-4 text-xs @5xl/main:px-5 @[200px]/card:text-sm">
                  <div className="line-clamp-1 flex items-center gap-2 font-medium">
                    {card.headline}
                    <TrendIcon direction={card.indicator?.direction ?? null} className={cn("size-4 shrink-0")} />
                  </div>
                  <div className="text-muted-foreground line-clamp-2 text-xs">{card.detail}</div>
                </CardFooter>
              </Card>
            ))}
      </div>
    </div>
  )
}
