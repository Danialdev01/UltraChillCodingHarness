"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { USAGE_RANGES } from "@ucch/protocol/plain"
import type { UsageRange } from "@ucch/protocol"

import { useModels } from "@/components/model-picker"
import { Button } from "@/components/ui/button"
import { aliasMap, RANGE_LABELS } from "@/lib/usage-dashboard"
import { fetchMyUsageReport } from "@/lib/workspace-api"

import { UsageAreaChart } from "./usage-area-chart"
import { DeviceUsage } from "./device-usage"
import { UsageHistory } from "./usage-history"
import { UsageSectionCards } from "./usage-section-cards"
import { SegmentedTabs } from "./usage-parts"

/**
 * Settings → Usage: the signed-in person's own AI usage, every harness and
 * every workspace they ran turns in. Admin → Usage is the server-wide view.
 */
const ME = { kind: "me" } as const

export function MyUsage() {
  const [range, setRange] = React.useState<UsageRange>("month")
  const timeZone = React.useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", [])
  const report = useQuery({
    queryKey: ["usage-report", "me", range, timeZone],
    queryFn: () => fetchMyUsageReport(range, timeZone),
    placeholderData: (previous) => previous,
    staleTime: 30_000,
  })
  const { models: catalogue } = useModels()
  const names = React.useMemo(() => new Map(catalogue.map((model) => [model.id, model.name])), [catalogue])
  const data = report.data ?? null
  const aliases = React.useMemo(() => aliasMap(data?.models.map((m) => m.model) ?? []), [data])

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold">Usage</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            Your own AI usage across every harness and workspace: Claude Code, Codex, OpenRouter and AnonRouter.
          </p>
        </div>
        <SegmentedTabs label="Time range" options={USAGE_RANGES} labels={RANGE_LABELS} value={range} onChange={setRange} />
      </header>

      {/* The same five figures as Admin → Usage, from the person's own report. */}
      {!(report.isError && !data) && <UsageSectionCards report={data} range={range} />}

      {report.isError && !data ? (
        <div role="alert" className="bg-danger-soft text-danger flex items-center justify-between gap-3 rounded-xl border p-4 text-sm">
          Could not load usage: {report.error instanceof Error ? report.error.message : "unknown error"}
          <Button size="sm" variant="outline" onClick={() => void report.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <UsageAreaChart
          title="Your AI usage"
          report={data}
          aliases={aliases}
          names={names}
          range={range}
          onRangeChange={setRange}
          className="flex-none"
        />
      )}

      <DeviceUsage range={range} />
      <UsageHistory scope={ME} names={names} />
    </div>
  )
}
