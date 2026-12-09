"use client"

import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronRightIcon, DownloadIcon, RotateCwIcon } from "lucide-react"
import type { UsageDay } from "@ucch/protocol"

import { buttonVariants, Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { compactNumber, formatUsd, relativeTime } from "@/lib/stats-format"
import {
  fetchUsageHistory,
  formatDay,
  formatDuration,
  runUsageHistory,
  summarizeHistory,
  topModel,
  usageHistoryExportUrl,
  usageHistoryKey,
  type UsageHistoryScope,
} from "@/lib/usage-history"
import { cn } from "@/lib/utils"

import { InsetTile, NUM, ScrollTable, TD, TH, UsageCard } from "./usage-parts"

const PERIODS = [7, 30, 90, 365] as const
const HARNESS_NAMES: Record<string, string> = { native: "Built-in agent", claude: "Claude Code", codex: "Codex", omp: "OMP" }

/**
 * Daily history: the usage records the server writes every hour, one per
 * person per UTC day, kept after the sessions they count are deleted.
 * Each day opens to its models, projects and sessions; one person's
 * records download as a JSON file.
 */
export function UsageHistory({ scope, names }: { scope: UsageHistoryScope; names?: ReadonlyMap<string, string> }) {
  const [days, setDays] = React.useState<number>(30)
  const client = useQueryClient()
  const history = useQuery({
    queryKey: usageHistoryKey(scope, days),
    queryFn: () => fetchUsageHistory(scope, days),
    placeholderData: (previous) => previous,
    staleTime: 60_000,
  })
  const run = useMutation({
    mutationFn: runUsageHistory,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["usage-history"] }),
  })

  const data = history.data ?? null
  const everyone = scope.kind === "admin" && !scope.userId
  const exportUrl = usageHistoryExportUrl(scope, days)
  const summary = React.useMemo(() => (data ? summarizeHistory(data.days) : null), [data])
  const people = React.useMemo(() => new Map((data?.users ?? []).map((u) => [u.id, u.name || u.email || u.id])), [data])
  const modelName = (model: string | null) => (model ? (names?.get(model) ?? model) : "Unknown")
  const periodId = React.useId()

  return (
    <UsageCard
      id="usage-history"
      title="Daily history"
      description="One record per person per day (UTC), written every hour and kept after sessions are deleted. Today's row fills in as the day goes."
      actions={
        <>
          <label htmlFor={periodId} className="sr-only">
            Period
          </label>
          <div className="w-32">
            <NativeSelect id={periodId} value={String(days)} onChange={(v) => setDays(Number(v))}>
              {PERIODS.map((n) => (
                <option key={n} value={n}>
                  Last {n} days
                </option>
              ))}
            </NativeSelect>
          </div>
          {scope.kind === "admin" && (
            <Button size="sm" variant="outline" onClick={() => run.mutate()} disabled={run.isPending}>
              <RotateCwIcon className={cn(run.isPending && "animate-spin")} aria-hidden />
              Update now
            </Button>
          )}
          {exportUrl ? (
            <a href={exportUrl} download className={buttonVariants({ size: "sm", variant: "outline" })}>
              <DownloadIcon aria-hidden />
              Download JSON
            </a>
          ) : (
            <span className="text-muted-foreground text-xs">Pick a user to download their file</span>
          )}
        </>
      }
    >
      {history.isError && !data ? (
        <div role="alert" className="bg-danger-soft text-danger flex items-center justify-between gap-3 rounded-lg p-3 text-sm">
          Could not load the history: {history.error instanceof Error ? history.error.message : "unknown error"}
          <Button size="sm" variant="outline" onClick={() => void history.refetch()}>
            Retry
          </Button>
        </div>
      ) : !data || !summary ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <InsetTile label="Requests" value={summary.requests.toLocaleString("en-US")} note={`${summary.activeDays} active ${summary.activeDays === 1 ? "day" : "days"}`} />
            <InsetTile label="Tokens" value={compactNumber(summary.tokens)} />
            <InsetTile label="Cost" value={formatUsd(summary.costUsd)} />
            <InsetTile label="Time spent" value={formatDuration(summary.timeSpentMs)} note="agent working time" />
            <InsetTile label="Sessions" value={summary.sessions.toLocaleString("en-US")} className="col-span-2 sm:col-span-1" />
          </div>

          {data.days.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed p-6 text-center text-sm">
              Nothing recorded in this period yet. Records are written every hour from the agents&apos; turns.
            </p>
          ) : (
            <ScrollTable label="Usage per day">
              <thead>
                <tr>
                  <th className={TH}>Day</th>
                  {everyone && <th className={TH}>User</th>}
                  <th className={cn(TH, "text-right")}>Requests</th>
                  <th className={cn(TH, "text-right")}>Tokens</th>
                  <th className={cn(TH, "text-right")}>Cost</th>
                  <th className={cn(TH, "text-right")}>Time spent</th>
                  <th className={cn(TH, "text-right")}>Sessions</th>
                  <th className={TH}>Top model</th>
                  <th className={TH}>
                    <span className="sr-only">Details</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.days.map((record) => (
                  <DayRow
                    key={`${record.userId}:${record.day}`}
                    record={record}
                    person={everyone ? (people.get(record.userId) ?? record.meta.userEmail ?? record.userId) : null}
                    modelName={modelName}
                  />
                ))}
              </tbody>
            </ScrollTable>
          )}
          <p className="text-muted-foreground text-[11px]">
            {data.lastRunAt ? `Last written ${relativeTime(data.lastRunAt)}.` : "Not written since the server started; the first pass runs at start-up."}
            {run.isError && <span className="text-danger"> Could not update: {run.error instanceof Error ? run.error.message : "unknown error"}</span>}
          </p>
        </>
      )}
    </UsageCard>
  )
}

function DayRow({
  record,
  person,
  modelName,
}: {
  record: UsageDay
  person: string | null
  modelName: (model: string | null) => string
}) {
  const [open, setOpen] = React.useState(false)
  const detailsId = React.useId()
  const top = topModel(record)
  const columns = person === null ? 9 : 10
  return (
    <>
      <tr className={cn(open && "bg-muted/40")}>
        <th scope="row" className={cn(TD, "text-left font-medium")}>
          {formatDay(record.day)}
          {!record.complete && <span className="text-muted-foreground ml-2 text-[11px] font-normal">so far</span>}
        </th>
        {person !== null && <td className={cn(TD, "max-w-48 truncate")}>{person}</td>}
        <td className={cn(TD, NUM, "text-right")}>{record.totals.requests.toLocaleString("en-US")}</td>
        <td className={cn(TD, NUM, "text-right")}>{compactNumber(record.totals.tokens)}</td>
        <td className={cn(TD, NUM, "text-right")}>{formatUsd(record.totals.costUsd)}</td>
        <td className={cn(TD, NUM, "text-right")}>{formatDuration(record.totals.timeSpentMs)}</td>
        <td className={cn(TD, NUM, "text-right")}>{record.totals.sessions}</td>
        <td className={cn(TD, "max-w-56 truncate")} title={top ?? undefined}>
          {top ? modelName(top === "Unknown" ? null : top) : "—"}
        </td>
        <td className={cn(TD, "w-8 text-right")}>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-expanded={open}
            aria-controls={detailsId}
            aria-label={`${open ? "Hide" : "Show"} details for ${formatDay(record.day)}${person ? `, ${person}` : ""}`}
            onClick={() => setOpen((v) => !v)}
          >
            <ChevronRightIcon className={cn("transition-transform motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
          </Button>
        </td>
      </tr>
      <tr id={detailsId} hidden={!open}>
        <td colSpan={columns} className="border-border/60 bg-muted/20 border-b p-3 whitespace-normal">
          {open && <DayDetails record={record} modelName={modelName} />}
        </td>
      </tr>
    </>
  )
}

function DayDetails({ record, modelName }: { record: UsageDay; modelName: (model: string | null) => string }) {
  const projectNames = new Map(record.breakdown.projects.map((p) => [p.id, p.name]))
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_1fr_1.6fr]">
      <DetailList
        title="Models"
        rows={record.breakdown.models.map((m) => ({
          key: m.model ?? "unknown",
          name: modelName(m.model),
          detail: `${m.requests} req · ${formatDuration(m.timeSpentMs)}`,
          figure: `${compactNumber(m.tokens)} · ${formatUsd(m.costUsd)}`,
        }))}
      />
      <DetailList
        title="Projects"
        rows={record.breakdown.projects.map((p) => ({
          key: p.id,
          name: p.name,
          detail: `${p.workspaceName ? `${p.workspaceName} · ` : ""}${p.sessions} ${p.sessions === 1 ? "session" : "sessions"}`,
          figure: `${compactNumber(p.tokens)} · ${formatUsd(p.costUsd)}`,
        }))}
      />
      <DetailList
        title="Sessions"
        rows={record.breakdown.sessions.map((s) => ({
          key: s.id,
          name: s.title,
          detail: [
            projectNames.get(s.projectId),
            s.provider ? (HARNESS_NAMES[s.provider] ?? s.provider) : null,
            `${s.requests} req`,
            formatDuration(s.timeSpentMs),
            s.failed > 0 ? `${s.failed} failed` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          figure: `${compactNumber(s.tokens)} · ${formatUsd(s.costUsd)}`,
        }))}
      />
    </div>
  )
}

function DetailList({ title, rows }: { title: string; rows: { key: string; name: string; detail: string; figure: string }[] }) {
  return (
    <div className="min-w-0">
      <h3 className="text-muted-foreground mb-1.5 text-[11px] font-medium tracking-wide uppercase">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-muted-foreground text-xs">None</p>
      ) : (
        <ul className="divide-border/60 divide-y text-[13px]">
          {rows.map((row) => (
            <li key={row.key} className="flex items-baseline justify-between gap-3 py-1.5">
              <span className="min-w-0">
                <span className="block truncate font-medium" title={row.name}>
                  {row.name}
                </span>
                <span className="text-muted-foreground block truncate text-[11px]">{row.detail}</span>
              </span>
              <span className={cn(NUM, "shrink-0 text-xs")}>{row.figure}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
