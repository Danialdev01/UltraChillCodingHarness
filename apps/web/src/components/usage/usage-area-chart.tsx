"use client"

import * as React from "react"
import { TransitionLink } from "@/lib/view-transitions"
import { ChevronRightIcon } from "lucide-react"
import { Area, AreaChart, Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts"
import { USAGE_RANGES } from "@ucch/protocol/plain"
import type { UsageRange, UsageReport } from "@ucch/protocol"

import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart"
import { Skeleton } from "@/components/ui/skeleton"
import { compactNumber, formatUsd } from "@/lib/stats-format"
import { modelLabel } from "@/lib/usage-breakdown"
import { bucketLabel, chartSeries, OTHER_KEY, RANGE_LABELS, UNKNOWN_KEY, type SeriesMetric } from "@/lib/usage-dashboard"
import { cn } from "@/lib/utils"

import { NUM, ScrollTable, SegmentedTabs, TD, TH } from "./usage-parts"

/** What the chart plots, one line per model: spend, tokens or requests. */
type Metric = SeriesMetric
const METRICS = ["spend", "tokens", "requests"] as const
const METRIC_LABELS: Record<Metric, string> = { spend: "Spend", tokens: "Tokens", requests: "Requests" }
/** How it is drawn: OpenRouter's stacked bars per bucket, or one area per model. */
type Kind = "bars" | "area"
const KINDS = ["bars", "area"] as const
const KIND_LABELS: Record<Kind, string> = { bars: "Bars", area: "Lines" }

/** Series colours, biggest model first; "Other" takes the last. Theme tokens only. */
const SERIES_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"] as const
/** Models with their own band before the rest fold into "Other". */
const MAX_MODELS = 6
const OTHER_COLOR = "var(--chart-6)"

/** The reader's today as `YYYY-MM-DD`, in their own zone. */
function localToday(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
}

/** `2026-11-30` as "Nov 30" for the axis, in the bucket's own (UTC) day. */
function axisDay(t: string, bucket: "hour" | "day"): string {
  if (bucket === "hour") return `${t.slice(11, 13)}:00`
  const [y, m, d] = t.slice(0, 10).split("-").map(Number)
  return new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
}

/** `2026-11-30` as "November 30, 2026" for the tooltip's heading; an hour adds ", 14:00". */
function longDay(t: string, bucket: "hour" | "day"): string {
  const [y, m, d] = t.slice(0, 10).split("-").map(Number)
  const day = new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  })
  return bucket === "hour" ? `${day}, ${t.slice(11, 13)}:00` : day
}

interface TooltipEntry {
  dataKey?: string | number
  value?: number | string
  payload?: { t?: string }
}

/**
 * The hovered bucket: its date in a pill, then a panel of the models that
 * used anything in it, biggest first, each beside its colour, and the total.
 */
function UsageTooltip({
  active,
  payload,
  config,
  bucket,
  format,
}: {
  active?: boolean
  payload?: readonly TooltipEntry[]
  config: ChartConfig
  bucket: "hour" | "day"
  format: (value: number) => string
}) {
  if (!active || !payload?.length) return null
  const t = payload[0]?.payload?.t
  const rows = payload
    .map((entry) => ({ key: String(entry.dataKey), value: Number(entry.value) || 0 }))
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value)
  const total = rows.reduce((sum, row) => sum + row.value, 0)
  return (
    <div className="pointer-events-none flex flex-col items-start gap-1.5">
      {t && (
        <span className="bg-foreground text-background rounded-md px-2 py-1 text-xs font-medium shadow-sm">
          {longDay(t, bucket)}
        </span>
      )}
      <div className="bg-popover text-popover-foreground min-w-52 rounded-lg border p-2.5 text-xs shadow-lg">
        {rows.length === 0 ? (
          <p className="text-muted-foreground">No usage</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {rows.map((row) => (
              <li key={row.key} className="flex items-center gap-2">
                <span aria-hidden className="h-4 w-1 shrink-0 rounded-full" style={{ background: `var(--color-${row.key})` }} />
                <span className="min-w-0 flex-1 truncate">{config[row.key]?.label ?? row.key}</span>
                <span className={cn(NUM, "font-medium")}>{format(row.value)}</span>
              </li>
            ))}
          </ul>
        )}
        {rows.length > 1 && (
          <div className="mt-2.5 flex items-center justify-between border-t pt-2">
            <span>Total</span>
            <span className={cn(NUM, "font-medium")}>{format(total)}</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** Every model in the chart, a square of its colour before its name, along the card's foot. */
function UsageLegend({ keys, config }: { keys: readonly string[]; config: ChartConfig }) {
  if (keys.length === 0) return null
  return (
    <ul className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t px-2 pt-3 text-xs sm:px-0" aria-label="Models">
      {keys.map((key) => (
        <li key={key} className="flex items-center gap-1.5">
          <span aria-hidden className="size-2.5 shrink-0 rounded-[3px]" style={{ background: `var(--color-${key})` }} />
          <span className="text-foreground/90">{config[key]?.label}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * AI usage over the range: shadcn's interactive area chart (dashboard-01).
 * The card's own toggles pick what is plotted -- spend by model,
 * tokens or requests -- and the time range, which is the page's range, so
 * the stat cards above move with it.
 */
export function UsageAreaChart({
  report,
  aliases,
  names,
  range,
  onRangeChange,
  title = "AI usage",
  exploreHref,
  className,
}: {
  report: UsageReport | null
  aliases: ReadonlyMap<string, string>
  names: ReadonlyMap<string, string>
  range: UsageRange
  onRangeChange: (next: UsageRange) => void
  title?: string
  /** Where "Explore" goes: the page's fuller breakdown. No link when absent. */
  exploreHref?: string
  className?: string
}) {
  // Tokens by default: subscription harnesses (Claude Code, Codex) and free
  // routes bill $0, so a spend chart would hide them.
  const [metric, setMetric] = React.useState<Metric>("tokens")
  const [kind, setKind] = React.useState<Kind>("bars")
  const today = localToday()
  const unit = report?.bucket === "hour" ? "hour" : "day"
  const gradientId = React.useId().replace(/:/g, "")

  const view = React.useMemo(() => {
    if (!report) return null
    const stacked = chartSeries(report.series, aliases, MAX_MODELS, metric)
    const spend = new Map(report.series.map((bucket) => [bucket.t, Object.values(bucket.byModel).reduce((a, b) => a + b, 0)]))
    const tokens = new Map(report.series.map((bucket) => [bucket.t, bucket.tokens ?? 0]))
    const rows = stacked.bars.map((bar) => ({
      t: bar.t,
      ...Object.fromEntries(bar.values.map((value, i) => [`m${i}`, value])),
      spend: spend.get(bar.t) ?? 0,
      tokens: tokens.get(bar.t) ?? 0,
      requests: bar.requests,
    }))
    const name = (key: string) => (key === OTHER_KEY ? "Other models" : modelLabel(key === UNKNOWN_KEY ? null : key, names))
    const config: ChartConfig = Object.fromEntries(
      stacked.keys.map((key, i) => [`m${i}`, { label: name(key), color: key === OTHER_KEY ? OTHER_COLOR : (SERIES_COLORS[i] ?? OTHER_COLOR) }]),
    )
    // OpenRouter's legend reads "Other", not "Other models".
    for (const [i, key] of stacked.keys.entries()) if (key === OTHER_KEY) config[`m${i}`]!.label = "Other"
    return { rows, keys: stacked.keys, config }
  }, [report, aliases, names, metric])

  const total = report
    ? metric === "spend"
      ? formatUsd(report.totals.costUsd)
      : metric === "tokens"
        ? compactNumber(report.totals.tokens)
        : report.totals.requests.toLocaleString("en-US")
    : null
  const format = (value: number) =>
    metric === "spend" ? formatUsd(value) : metric === "tokens" ? compactNumber(value) : value.toLocaleString("en-US")
  const series = view ? view.keys.map((_, i) => `m${i}`) : []
  const empty = !view || view.rows.every((row) => row[metric] === 0)
  const bucket = report?.bucket ?? "day"

  return (
    <Card id="spend-chart" className={cn("@container/card min-w-0 flex-[999_1_560px] scroll-mt-4", className)}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>
          {total === null ? (
            <Skeleton className="h-4 w-40" />
          ) : (
            <>
              <span className={cn(NUM, "text-foreground font-medium")}>{total}</span>{" "}
              <span className="hidden @[540px]/card:inline">
                {METRIC_LABELS[metric].toLowerCase()} per {unit}, {RANGE_LABELS[range].toLowerCase()}
                {" · by model"}
              </span>
              <span className="@[540px]/card:hidden">{RANGE_LABELS[range]}</span>
            </>
          )}
        </CardDescription>
        <CardAction className="flex flex-wrap justify-end gap-2">
          <SegmentedTabs label="Chart style" options={KINDS} labels={KIND_LABELS} value={kind} onChange={setKind} />
          <SegmentedTabs label="Chart metric" options={METRICS} labels={METRIC_LABELS} value={metric} onChange={setMetric} />
          <div className="hidden @[767px]/card:block">
            <SegmentedTabs label="Chart range" options={USAGE_RANGES} labels={RANGE_LABELS} value={range} onChange={onRangeChange} />
          </div>
          {exploreHref && (
            <TransitionLink
              href={exploreHref}
              className="text-foreground hover:text-foreground/80 flex h-7 items-center gap-0.5 text-sm underline underline-offset-4"
            >
              Explore
              <ChevronRightIcon aria-hidden className="size-3.5" />
            </TransitionLink>
          )}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-2 pt-2 sm:px-6">
        {!view ? (
          <Skeleton className="h-[250px] w-full" />
        ) : (
          <div className="relative flex flex-col gap-3">
            {empty && (
              <p className="text-muted-foreground absolute inset-0 z-10 flex items-center justify-center text-sm">
                No usage in this range
              </p>
            )}
            <ChartContainer config={view.config} className="aspect-auto h-[280px] w-full">
              {kind === "bars" ? (
                <BarChart data={view.rows} margin={{ top: 8, left: 0, right: 8 }} barCategoryGap="22%" accessibilityLayer>
                  {/* A dashed grid both ways, as OpenRouter draws it: each day has its column. */}
                  <CartesianGrid strokeDasharray="3 3" className="[&_line]:stroke-border/70" />
                  <XAxis
                    dataKey="t"
                    tickLine={false}
                    axisLine={{ stroke: "var(--border)" }}
                    tickMargin={8}
                    minTickGap={16}
                    tickFormatter={(t: string) => axisDay(t, bucket)}
                  />
                  <YAxis tickLine={false} axisLine={false} width={52} tickMargin={6} tickCount={5} tickFormatter={(value: number) => format(value)} />
                  <ChartTooltip
                    cursor={{ fill: "var(--muted)", opacity: 0.6 }}
                    offset={16}
                    allowEscapeViewBox={{ x: false, y: true }}
                    content={<UsageTooltip config={view.config} bucket={bucket} format={format} />}
                  />
                  {/* Stacked, biggest model at the bottom; square-cornered, like the reference. */}
                  {series.map((key) => (
                    <Bar
                      key={key}
                      dataKey={key}
                      stackId="usage"
                      fill={`var(--color-${key})`}
                      radius={0}
                      maxBarSize={40}
                      isAnimationActive={false}
                    />
                  ))}
                </BarChart>
              ) : (
              <AreaChart data={view.rows} margin={{ left: 12, right: 12 }} accessibilityLayer>
                <defs>
                  {series.map((key) => (
                    <linearGradient key={key} id={`${gradientId}-${key}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={`var(--color-${key})`} stopOpacity={0.4} />
                      <stop offset="95%" stopColor={`var(--color-${key})`} stopOpacity={0.05} />
                    </linearGradient>
                  ))}
                </defs>
                <CartesianGrid strokeDasharray="3 3" className="[&_line]:stroke-border/70" />
                <XAxis
                  dataKey="t"
                  tickLine={false}
                  axisLine={{ stroke: "var(--border)" }}
                  tickMargin={8}
                  minTickGap={16}
                  tickFormatter={(t: string) => axisDay(t, bucket)}
                />
                <YAxis tickLine={false} axisLine={false} width={52} tickMargin={6} tickCount={5} tickFormatter={(value: number) => format(value)} />
                <ChartTooltip
                  cursor={{ stroke: "var(--border)" }}
                  offset={16}
                  content={<UsageTooltip config={view.config} bucket={bucket} format={format} />}
                />
                {/* Not stacked: each line sits at its model's own value, so a model
                    with 0 stays on the axis. Biggest first, so it is drawn at the back. */}
                {series.map((key) => (
                  <Area
                    key={key}
                    dataKey={key}
                    type="monotone"
                    fill={`url(#${gradientId}-${key})`}
                    stroke={`var(--color-${key})`}
                    isAnimationActive={false}
                  />
                ))}
              </AreaChart>
              )}
            </ChartContainer>
            <UsageLegend keys={series} config={view.config} />
          </div>
        )}
        {view && report && (
          <details className="text-xs">
            <summary className="text-muted-foreground hover:text-foreground cursor-pointer">Show as table</summary>
            <ScrollTable label="Usage per bucket">
              <thead>
                <tr>
                  <th className={TH}>{unit === "hour" ? "Hour" : "Day"}</th>
                  <th className={cn(TH, "text-right")}>Spend</th>
                  <th className={cn(TH, "text-right")}>Tokens</th>
                  <th className={cn(TH, "text-right")}>Requests</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((row) => (
                  <tr key={row.t}>
                    <td className={TD}>{bucketLabel(row.t, report.bucket, today)}</td>
                    <td className={cn(TD, NUM, "text-right")}>{formatUsd(row.spend)}</td>
                    <td className={cn(TD, NUM, "text-right")}>{compactNumber(row.tokens)}</td>
                    <td className={cn(TD, NUM, "text-right")}>{row.requests}</td>
                  </tr>
                ))}
              </tbody>
            </ScrollTable>
          </details>
        )}
      </CardContent>
    </Card>
  )
}
