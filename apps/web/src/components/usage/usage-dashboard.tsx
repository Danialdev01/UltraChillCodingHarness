"use client"

import * as React from "react"
import { useSearchParams } from "next/navigation"
import { useQuery } from "@tanstack/react-query"
import { USAGE_BILLING, USAGE_RANGES } from "@ucch/protocol/plain"
import type { UsageBilling, UsageRange, UsageReport } from "@ucch/protocol"
import { RotateCwIcon, TriangleAlertIcon, XIcon } from "lucide-react"

import { useModels } from "@/components/model-picker"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import type { WorkspaceStorage } from "@/lib/session"
import { compactNumber, formatUsd } from "@/lib/stats-format"
import {
  aliasMap,
  BILLING_LABELS,
  cacheHitRate,
  delta,
  formatPercent,
  memoryHeadroom,
  mergeModels,
  PREVIOUS_LABELS,
  RANGE_LABELS,
  usageAlerts,
} from "@/lib/usage-dashboard"
import { cn } from "@/lib/utils"
import { fetchUsageReport } from "@/lib/workspace-api"

import { AgentHealth, ModelTable, MonthCard, ProjectSpend, SpendChart } from "./usage-cost-cards"
import { TONE_TEXT, type Tone } from "./usage-parts"
import { LimitsCard, ServerUsage, StorageCards, useServerResources } from "./usage-server-cards"
import { CodeIndexCard, CodeIndexCohorts } from "./usage-code-index"

/**
 * Settings → Admin → Usage: what agents cost, whether their turns succeed,
 * and how close the server is to pausing them, on one page.
 *
 * The range (`?range=`) and who pays (`?billing=`: API, subscription or
 * both, the default) drive the cost and health cards; the server cards
 * are live, read every 5 s, whatever the range. The report is read in the
 * reader's own time zone, so "today" and the day buckets are their days.
 */
export function UsageDashboard({
  workspace,
  storage,
}: {
  workspace: { id: string; hash: string; kind: "project" | "session"; name: string }
  storage: WorkspaceStorage | null
}) {
  const params = useSearchParams()
  const requested = params.get("range")
  // Read from the URL once; after that the page owns it and writes it back.
  const [range, setRange] = React.useState<UsageRange>(() =>
    (USAGE_RANGES as readonly string[]).includes(requested ?? "") ? (requested as UsageRange) : "month",
  )
  const requestedBilling = params.get("billing")
  const [billing, setBilling] = React.useState<UsageBilling>(() =>
    (USAGE_BILLING as readonly string[]).includes(requestedBilling ?? "") ? (requestedBilling as UsageBilling) : "all",
  )
  const timeZone = React.useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", [])

  const report = useQuery({
    queryKey: ["usage-report", workspace.id, range, timeZone, billing],
    queryFn: () => fetchUsageReport(workspace.id, range, timeZone, billing),
    // Switching range keeps the last figures on screen until the new ones land.
    placeholderData: (previous) => previous,
    staleTime: 30_000,
  })
  const resources = useServerResources()

  const { models: catalogue } = useModels()
  const names = React.useMemo(() => new Map(catalogue.map((model) => [model.id, model.name])), [catalogue])

  const data = report.data ?? null
  const aliases = React.useMemo(() => aliasMap(data?.models.map((m) => m.model) ?? []), [data])
  const [merge, setMerge] = React.useState(true)
  const activeAliases = React.useMemo(() => (merge ? aliases : new Map<string, string>()), [merge, aliases])
  const modelRows = React.useMemo(() => (data ? mergeModels(data.models, activeAliases) : []), [data, activeAliases])

  // A filter on the page, not a new page: no navigation, no history entry.
  const writeParam = (key: string, value: string, fallback: string) => {
    const url = new URL(window.location.href)
    if (value === fallback) url.searchParams.delete(key)
    else url.searchParams.set(key, value)
    window.history.replaceState(window.history.state, "", url)
  }
  const chooseRange = (next: UsageRange) => {
    setRange(next)
    writeParam("range", next, "month")
  }
  const chooseBilling = (next: UsageBilling) => {
    setBilling(next)
    writeParam("billing", next, "all")
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-muted-foreground text-xs font-medium tracking-wide">Settings › Admin · {workspace.name}</p>
          <h1 className="mt-1 text-2xl font-bold">Usage &amp; resources</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            Cost, agent health and server capacity in one place. Server figures update every 5 s.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {report.isFetching && data && <RotateCwIcon className="text-muted-foreground size-4 animate-spin" aria-label="Refreshing" />}
          <SegmentedTabs label="Billing" options={USAGE_BILLING} labels={BILLING_LABELS} value={billing} onChange={chooseBilling} />
          <SegmentedTabs label="Time range" options={USAGE_RANGES} labels={RANGE_LABELS} value={range} onChange={chooseRange} />
        </div>
      </header>

      <AlertBanner alerts={usageAlerts(resources.view, data)} />

      {report.isError && !data ? (
        <div role="alert" className="bg-danger-soft text-danger flex items-center justify-between gap-3 rounded-xl border p-4 text-sm">
          Could not load usage: {report.error instanceof Error ? report.error.message : "unknown error"}
          <Button size="sm" variant="outline" onClick={() => void report.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <KpiStrip report={data} range={range} resources={resources} />
      )}

      <div className="flex flex-wrap gap-4">
        <SpendChart report={data} aliases={activeAliases} names={names} />
        <MonthCard report={data} />
      </div>

      <ModelTable
        rows={modelRows}
        loading={!data}
        merge={merge}
        onMergeChange={setMerge}
        aliases={aliases}
        names={names}
      />

      <div className="flex flex-wrap gap-4">
        <ProjectSpend report={data} workspace={workspace} />
        <AgentHealth report={data} />
      </div>

      <CodeIndexCohorts report={data} />

      <ServerUsage resources={resources} />

      <div className="flex flex-wrap gap-4">
        <StorageCards storage={storage} />
      </div>

      <LimitsCard resources={resources} />

      <CodeIndexCard resources={resources} />
    </div>
  )
}

/** A segmented control with tab semantics: arrow keys move between options. */
function SegmentedTabs<T extends string>({
  label,
  options,
  labels,
  value,
  onChange,
}: {
  label: string
  options: readonly T[]
  labels: Record<T, string>
  value: T
  onChange: (next: T) => void
}) {
  const refs = React.useRef<(HTMLButtonElement | null)[]>([])
  const move = (from: number, by: number) => {
    const next = (from + by + options.length) % options.length
    onChange(options[next]!)
    refs.current[next]?.focus()
  }
  return (
    <div role="tablist" aria-label={label} className="bg-card flex max-w-full overflow-x-auto rounded-lg border p-[3px]">
      {options.map((option, i) => {
        const selected = option === value
        return (
          <button
            key={option}
            ref={(el) => {
              refs.current[i] = el
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") move(i, 1)
              else if (e.key === "ArrowLeft") move(i, -1)
            }}
            className={cn(
              "focus-visible:ring-ring h-[30px] shrink-0 rounded-md px-3 text-xs font-medium whitespace-nowrap outline-none focus-visible:ring-2 max-md:h-11",
              selected ? "bg-ucch-active-bg text-ucch-active" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {labels[option]}
          </button>
        )
      })}
    </div>
  )
}

function readDismissed(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem("usage-alerts-dismissed") ?? "[]") as string[])
  } catch {
    return new Set()
  }
}

/** §1.2: the most severe alert that fires, dismissible for the session. */
function AlertBanner({ alerts }: { alerts: ReturnType<typeof usageAlerts> }) {
  const [dismissed, setDismissed] = React.useState<Set<string>>(() => new Set())
  React.useEffect(() => setDismissed(readDismissed()), [])
  const open = alerts.filter((alert) => !dismissed.has(`${alert.id}:${alert.severity}`))
  const top = open[0]
  if (!top) return null

  const dismiss = () => {
    const next = new Set(dismissed).add(`${top.id}:${top.severity}`)
    setDismissed(next)
    try {
      sessionStorage.setItem("usage-alerts-dismissed", JSON.stringify([...next]))
    } catch {
      // Without storage it stays dismissed until the page reloads.
    }
  }

  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-3 rounded-xl border p-3.5 text-sm",
        top.severity === "danger" ? "bg-danger-soft" : "bg-warning-soft",
      )}
    >
      <TriangleAlertIcon className={cn("mt-0.5 size-[18px] shrink-0", top.severity === "danger" ? "text-danger" : "text-warning")} aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-semibold">{top.title}</span> {top.detail}
        {open.length > 1 && <span className="text-muted-foreground"> · +{open.length - 1} more</span>}
      </p>
      <button
        type="button"
        className="text-primary shrink-0 text-sm font-medium hover:underline"
        onClick={() => document.getElementById("limits")?.scrollIntoView({ behavior: "smooth" })}
      >
        Review limits →
      </button>
      <button type="button" aria-label="Dismiss" onClick={dismiss} className="text-muted-foreground hover:text-foreground shrink-0">
        <XIcon className="size-4" />
      </button>
    </div>
  )
}

interface Kpi {
  label: string
  value: string
  note: React.ReactNode
  noteTone: Tone
  target: string
}

/** §1.3: six figures across the top; each scrolls to the card behind it. */
function KpiStrip({
  report,
  range,
  resources,
}: {
  report: UsageReport | null
  range: UsageRange
  resources: ReturnType<typeof useServerResources>
}) {
  const headroom = memoryHeadroom(resources.view)
  const kpis: Kpi[] | null = report
    ? (() => {
        const { totals, previous } = report
        const empty = totals.requests === 0
        const change = delta(totals.costUsd, previous.costUsd)
        const hit = cacheHitRate(totals)
        const models = report.models.length
        return [
          {
            label: "Spend",
            value: formatUsd(totals.costUsd),
            note: empty ? (
              "No agent runs in this range"
            ) : (
              <>
                {totals.requests.toLocaleString("en-US")} requests · {models} {models === 1 ? "model" : "models"}
                {change !== null && (
                  <span className={cn("ml-1", change > 0.2 ? "text-danger" : change < 0 ? "text-success" : "")}>
                    · {change >= 0 ? "▲" : "▼"} {formatPercent(Math.abs(change))} vs {PREVIOUS_LABELS[range]}
                  </span>
                )}
              </>
            ),
            noteTone: "muted",
            target: "spend-chart",
          },
          {
            label: "Cost per request",
            value: empty ? "—" : formatUsd(totals.costUsd / totals.requests),
            note: empty ? "No agent runs in this range" : `${formatUsd(totals.costUsd)} ÷ ${totals.requests.toLocaleString("en-US")} requests`,
            noteTone: "muted",
            target: "cost-by-model",
          },
          {
            label: "Cost per 1M tokens",
            value: totals.tokens ? formatUsd((totals.costUsd / totals.tokens) * 1e6) : "—",
            note: "blended across models",
            noteTone: "muted",
            target: "cost-by-model",
          },
          {
            label: "Tokens",
            value: compactNumber(totals.tokens),
            note: empty ? "No agent runs in this range" : `≈ ${compactNumber(totals.tokens / totals.requests)} per request`,
            noteTone: "muted",
            target: "cost-by-model",
          },
          {
            label: "Cache hit rate",
            value: hit === null ? "—" : formatPercent(hit),
            note: "input read from the prompt cache",
            noteTone: hit === null ? "muted" : hit >= 0.5 ? "ok" : hit < 0.2 ? "warn" : "muted",
            target: "cost-by-model",
          },
          {
            label: "Memory headroom",
            value: headroom ? `${(headroom.bytes / 1024 ** 3).toFixed(1)} GB` : "—",
            note: headroom
              ? resources.view?.settings.enabled
                ? `before pause at ${headroom.limitPercent}%`
                : "limits off: to full memory"
              : "no memory figures yet",
            noteTone: !headroom ? "muted" : headroom.bytes < 0.5 * 1024 ** 3 ? "danger" : headroom.bytes < 2 * 1024 ** 3 ? "warn" : "ok",
            target: "server-usage",
          },
        ]
      })()
    : null

  return (
    <div className="@container">
    <div className="grid grid-cols-2 gap-3 @xl:grid-cols-3 @5xl:grid-cols-6">
      {!kpis
        ? Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="bg-card flex flex-col gap-2 rounded-xl border p-4" aria-hidden>
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-[26px] w-3/5" />
              <Skeleton className="h-3 w-32" />
            </div>
          ))
        : kpis.map((kpi) => (
            <button
              key={kpi.label}
              type="button"
              onClick={() => document.getElementById(kpi.target)?.scrollIntoView({ behavior: "smooth" })}
              className="bg-card hover:border-ring focus-visible:ring-ring flex min-w-0 flex-col gap-1.5 rounded-xl border p-4 text-left outline-none transition-colors focus-visible:ring-2"
            >
              <span className="text-muted-foreground text-xs font-medium tracking-wide">{kpi.label}</span>
              <span className="font-mono text-[22px] font-medium tabular-nums sm:text-[26px]">{kpi.value}</span>
              <span className={cn("text-xs", TONE_TEXT[kpi.noteTone])}>{kpi.note}</span>
            </button>
          ))}
    </div>
    </div>
  )
}
