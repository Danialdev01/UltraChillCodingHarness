"use client"

import * as React from "react"
import type { UsageRange, UsageReport } from "@ucch/protocol"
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

/**
 * The six figures across the top of Usage, as dashboard-01's section
 * cards: a value, a badge with how it moved against the period before
 * (green when that is good, amber or red when it is not), and a footer
 * saying so in words.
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

        const tokens = trend(delta(totals.tokens, previous.tokens), "neutral")
        const spend = trend(delta(totals.costUsd, previous.costUsd), "down")
        const perMillion = totals.tokens ? (totals.costUsd / totals.tokens) * 1e6 : null

        const hit = cacheHitRate(totals)
        const hitBefore = cacheHitRate(previous)
        const cache = hit !== null && hitBefore !== null ? trend(hit - hitBefore, "up", "points") : null

        const perRequest = empty ? null : totals.costUsd / totals.requests
        const perRequestBefore = previous.requests ? previous.costUsd / previous.requests : null
        const costPerRequest = perRequest !== null && perRequestBefore ? trend(delta(perRequest, perRequestBefore), "down") : null

        const stored = storage ? storage.files.bytes + storage.database.bytes : null
        const diskShare = disk && disk.totalBytes > 0 ? disk.usedBytes / disk.totalBytes : null

        const top = report.projects[0] ?? null
        const share = top && totals.costUsd > 0 ? top.costUsd / totals.costUsd : null

        return [
          {
            label: "Tokens",
            value: compactNumber(totals.tokens),
            indicator: tokens,
            headline: headlineFor(tokens, range, empty ? none : "Nothing to compare with yet"),
            detail: empty
              ? "Input, output and cache"
              : `≈ ${compactNumber(totals.tokens / totals.requests)} per request · ${compactNumber(totals.outputTokens)} output`,
          },
          {
            label: "Spend",
            value: formatUsd(totals.costUsd),
            indicator: spend,
            headline: headlineFor(spend, range, empty ? none : "Nothing to compare with yet"),
            detail: perMillion === null ? "At API pricing" : `${formatUsd(perMillion)} per 1M tokens · API pricing`,
          },
          {
            label: "Cache hit rate",
            value: hit === null ? "—" : formatPercent(hit),
            indicator: cache,
            headline: headlineFor(cache, range, hit === null ? none : hit >= 0.5 ? "Most input comes from the cache" : "Most input is read fresh"),
            detail: `${compactNumber(totals.cacheReadTokens)} tokens read from the prompt cache`,
          },
          {
            label: "Cost per request",
            value: perRequest === null ? "—" : formatUsd(perRequest),
            indicator: costPerRequest,
            headline: headlineFor(costPerRequest, range, empty ? none : "Nothing to compare with yet"),
            detail: empty ? "Spend ÷ requests" : `${formatUsd(totals.costUsd)} ÷ ${totals.requests.toLocaleString("en-US")} requests`,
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
          {
            label: "Top project",
            value: top?.name ?? "—",
            indicator: share === null ? null : { text: `${formatPercent(share)} of spend`, direction: null, tone: "outline" },
            headline: top ? `${formatUsd(top.costUsd)} · ${top.requests.toLocaleString("en-US")} requests` : none,
            detail: top
              ? `${top.runs} ${top.runs === 1 ? "session" : "sessions"} · ${report.projects.length} ${report.projects.length === 1 ? "project" : "projects"} active`
              : "The most active project by spend",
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
