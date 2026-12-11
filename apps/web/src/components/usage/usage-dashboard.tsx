"use client"

import * as React from "react"
import { useSearchParams } from "next/navigation"
import { useQuery } from "@tanstack/react-query"
import { USAGE_BILLING, USAGE_RANGES } from "@ucch/protocol/plain"
import type { UsageBilling, UsageRange } from "@ucch/protocol"
import { RotateCwIcon, TriangleAlertIcon, XIcon } from "lucide-react"

import { useModels } from "@/components/model-picker"
import { Button } from "@/components/ui/button"
import type { WorkspaceStorage } from "@/lib/session"
import {
  aliasMap,
  BILLING_LABELS,
  mergeModels,
  RANGE_LABELS,
  usageAlerts,
} from "@/lib/usage-dashboard"
import { cn } from "@/lib/utils"
import { listAdminUsers } from "@/lib/admin-users-api"
import { fetchServerUsageReport } from "@/lib/workspace-api"
import { NativeSelect } from "@/components/ui/native-select"

import { AgentHealth, ModelTable, MonthCard, ProjectSpend } from "./usage-cost-cards"
import { UsageAreaChart } from "./usage-area-chart"
import { UsageSectionCards } from "./usage-section-cards"
import { UsageHistory } from "./usage-history"
import { UsageTopLists } from "./usage-top-lists"
import { SegmentedTabs } from "./usage-parts"
import { DockerContainersCard } from "./usage-docker-card"
import { MetricsUrlCard } from "./metrics-url-card"
import { LimitsCard, ServerUsage, StorageCards, useServerResources } from "./usage-server-cards"
import { CodeIndexCard, CodeIndexCohorts } from "./usage-code-index"

/**
 * Settings → Admin → Usage: what agents cost, whether their turns succeed,
 * and how close the server is to pausing them, on one page.
 *
 * The AI figures cover every workspace on the server; `?user=` narrows
 * them to one person's turns. Storage is the last workspace open's.
 *
 * The range (`?range=`) and who pays (`?billing=`: API, subscription or
 * both, the default) drive the cost and health cards; the server cards
 * are live, read every 5 s, whatever the range. The report is read in the
 * reader's own time zone, so "today" and the day buckets are their days.
 */
export function UsageDashboard({ storage }: { storage: WorkspaceStorage | null }) {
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
  const [userId, setUserId] = React.useState<string>(() => params.get("user") ?? "")
  const users = useQuery({ queryKey: ["admin-users"], queryFn: listAdminUsers, staleTime: 60_000 })
  const timeZone = React.useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", [])

  const report = useQuery({
    queryKey: ["usage-report", "server", range, timeZone, billing, userId],
    queryFn: () => fetchServerUsageReport(range, timeZone, billing, userId || null),
    // Switching range keeps the last figures on screen until the new ones land.
    placeholderData: (previous) => previous,
    staleTime: 30_000,
  })
  const resources = useServerResources()
  const historyScope = React.useMemo(() => ({ kind: "admin" as const, userId: userId || null }), [userId])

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
  const chooseUser = (next: string) => {
    setUserId(next)
    writeParam("user", next, "")
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-muted-foreground text-xs font-medium tracking-wide">Settings › Admin · every workspace</p>
          <h1 className="mt-1 text-2xl font-bold">Usage &amp; resources</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            AI usage from every harness (Claude Code, Codex, OpenRouter, AnonRouter) across all users and workspaces.
            Server figures update every 5 s.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {report.isFetching && data && <RotateCwIcon className="text-muted-foreground size-4 animate-spin" aria-label="Refreshing" />}
          <label htmlFor="usage-user" className="sr-only">
            User
          </label>
          <div className="w-48">
            <NativeSelect id="usage-user" value={userId} onChange={chooseUser}>
              <option value="">All users</option>
              {(users.data ?? []).map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name || user.email || user.id}
                </option>
              ))}
            </NativeSelect>
          </div>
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
        <UsageSectionCards report={data} range={range} storage={storage} disk={resources.view?.live.disk ?? null} />
      )}

      {/* The host's Docker containers: what agents, terminals and shells started, and UCCH's own (locked). */}
      {resources.view?.canEdit && <DockerContainersCard resources={resources} />}

      {/* The secret live-metrics URL, for an agent or a dashboard to read the server's timings. */}
      {resources.view?.canEdit && <MetricsUrlCard />}

      <div className="flex flex-wrap gap-4">
        <UsageAreaChart
          report={data}
          aliases={activeAliases}
          names={names}
          range={range}
          onRangeChange={chooseRange}
          title="Usage by model"
          exploreHref="#cost-by-model"
        />
        <MonthCard report={data} />
      </div>

      <UsageTopLists report={data} />

      <UsageHistory scope={historyScope} names={names} />

      <ModelTable
        rows={modelRows}
        loading={!data}
        merge={merge}
        onMergeChange={setMerge}
        aliases={aliases}
        names={names}
      />

      <div className="flex flex-wrap gap-4">
        <ProjectSpend report={data} />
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
