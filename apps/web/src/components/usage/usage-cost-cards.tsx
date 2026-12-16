"use client"

import * as React from "react"
import type { UsageModelRow, UsageReport } from "@ucch/protocol"
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react"

import { Skeleton } from "@/components/ui/skeleton"
import { projectHref } from "@/lib/sections"
import { compactNumber, formatUsd } from "@/lib/stats-format"
import { modelLabel } from "@/lib/usage-breakdown"
import {
  forecast,
  formatDuration,
  formatPercent,
} from "@/lib/usage-dashboard"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"

import { InsetTile, NUM, ScrollTable, TD, TH, Track, UsageCard, type Tone } from "./usage-parts"

/** §1.5: the month so far. Budgets themselves arrive in a later pass. */
export function MonthCard({ report }: { report: UsageReport | null }) {
  const month = report?.month
  const projected = month ? forecast(month) : null
  return (
    <UsageCard
      title="This month"
      description="Month to date, with the burn rate and a month-end forecast. Budgets and alerts come in a later update."
      className="flex-[1_1_320px]"
    >
      {!month ? (
        <div className="flex flex-col gap-3" aria-hidden>
          <Skeleton className="h-8 w-32" />
          <Skeleton className="h-2 w-full" />
          <div className="grid grid-cols-2 gap-2.5">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-16 rounded-lg" />
            ))}
          </div>
        </div>
      ) : (
        <>
          <p className="flex items-baseline gap-2">
            <span className="font-mono text-[26px] font-medium tabular-nums">{formatUsd(month.costUsd)}</span>
            <span className="text-muted-foreground text-sm">spent · no budget set</span>
          </p>
          <div className="grid grid-cols-2 gap-2.5">
            <InsetTile
              label="Forecast month-end"
              value={projected === null ? "—" : formatUsd(projected)}
              note={projected === null ? "needs ≥ 7 days of data" : "at the last 7 days' rate"}
            />
            <InsetTile label="Days left" value={month.daysLeft} note="in this month" />
            <InsetTile label="Burn rate" value={`${formatUsd(month.last7DaysUsd / 7)}/day`} note="average of the last 7 days" />
            <InsetTile label="Last 7 days" value={formatUsd(month.last7DaysUsd)} note="whatever the range above" />
          </div>
        </>
      )}
    </UsageCard>
  )
}

type SortKey = "model" | "requests" | "tokens" | "costUsd" | "cpr" | "cpm" | "tpr"

const COLUMNS: { key: SortKey; label: string; numeric: boolean }[] = [
  { key: "model", label: "Model", numeric: false },
  { key: "requests", label: "Requests", numeric: true },
  { key: "tokens", label: "Tokens", numeric: true },
  { key: "costUsd", label: "Spend", numeric: true },
  { key: "costUsd", label: "Share", numeric: true },
  { key: "cpr", label: "$ / request", numeric: true },
  { key: "cpm", label: "$ / 1M tokens", numeric: true },
  { key: "tpr", label: "Tokens / request", numeric: true },
]

function sortValue(row: UsageModelRow, key: SortKey, names: ReadonlyMap<string, string>): number | string {
  switch (key) {
    case "model":
      return modelLabel(row.model, names).toLowerCase()
    case "cpr":
      return row.requests ? row.costUsd / row.requests : 0
    case "cpm":
      return row.tokens ? (row.costUsd / row.tokens) * 1e6 : 0
    case "tpr":
      return row.requests ? row.tokens / row.requests : 0
    default:
      return row[key]
  }
}

/** §1.6: unit cost per model, aliases optionally folded together. */
export function ModelTable({
  rows,
  loading,
  merge,
  onMergeChange,
  aliases,
  names,
}: {
  rows: UsageModelRow[]
  loading: boolean
  merge: boolean
  onMergeChange: (merge: boolean) => void
  aliases: ReadonlyMap<string, string>
  names: ReadonlyMap<string, string>
}) {
  const [sort, setSort] = React.useState<{ key: SortKey; label: string; desc: boolean }>({
    key: "costUsd",
    label: "Spend",
    desc: true,
  })
  const total = rows.reduce(
    (acc, row) => ({ costUsd: acc.costUsd + row.costUsd, requests: acc.requests + row.requests, tokens: acc.tokens + row.tokens }),
    { costUsd: 0, requests: 0, tokens: 0 },
  )
  const sorted = [...rows].sort((a, b) => {
    const x = sortValue(a, sort.key, names)
    const y = sortValue(b, sort.key, names)
    const order = typeof x === "string" ? x.localeCompare(String(y)) : x - (y as number)
    return sort.desc ? -order : order
  })
  const pairs = [...aliases].map(([alias, target]) => `${alias} = ${target}`).join(", ")
  const mergeId = React.useId()

  return (
    <UsageCard
      id="cost-by-model"
      title="Cost by model"
      description="Unit cost shows which model is cheapest for the same work."
      actions={
        aliases.size > 0 ? (
          <label htmlFor={mergeId} className="flex min-h-11 cursor-pointer items-center gap-2 text-xs sm:min-h-0">
            <input
              id={mergeId}
              type="checkbox"
              checked={merge}
              onChange={(e) => onMergeChange(e.target.checked)}
              className="accent-primary size-4"
            />
            Merge aliases <span className="text-muted-foreground">({pairs})</span>
          </label>
        ) : null
      }
    >
      <ScrollTable label="Cost by model">
        <thead>
          <tr>
            {COLUMNS.map((column) => {
              const active = sort.label === column.label
              return (
                <th
                  key={column.label}
                  className={cn(TH, column.numeric && "text-right")}
                  aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}
                >
                  <button
                    type="button"
                    className="hover:text-foreground inline-flex items-center gap-1"
                    onClick={() =>
                      setSort((s) =>
                        s.label === column.label
                          ? { ...s, desc: !s.desc }
                          : { key: column.key, label: column.label, desc: column.numeric },
                      )
                    }
                  >
                    {column.label}
                    {active && (sort.desc ? <ArrowDownIcon className="size-3" /> : <ArrowUpIcon className="size-3" />)}
                  </button>
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {loading ? (
            [0, 1, 2].map((i) => (
              <tr key={i}>
                <td className={TD} colSpan={COLUMNS.length}>
                  <Skeleton className="h-4 w-full" />
                </td>
              </tr>
            ))
          ) : sorted.length === 0 ? (
            <tr>
              <td className={cn(TD, "text-muted-foreground")} colSpan={COLUMNS.length}>
                No agent runs in this range
              </td>
            </tr>
          ) : (
            sorted.map((row) => {
              const share = total.costUsd > 0 ? row.costUsd / total.costUsd : 0
              return (
                <tr key={row.model ?? "unknown"}>
                  <td className={cn(TD, "font-semibold")} title={row.model ?? undefined}>
                    {modelLabel(row.model, names)}
                  </td>
                  <td className={cn(TD, NUM, "text-right")}>{row.requests.toLocaleString("en-US")}</td>
                  <td
                    className={cn(TD, NUM, "text-right")}
                    title={`Input ${row.inputTokens.toLocaleString("en-US")} · output ${row.outputTokens.toLocaleString("en-US")} · cache read ${row.cacheReadTokens.toLocaleString("en-US")} · cache write ${row.cacheWriteTokens.toLocaleString("en-US")}`}
                  >
                    {compactNumber(row.tokens)}
                  </td>
                  <td className={cn(TD, NUM, "text-right")}>{formatUsd(row.costUsd)}</td>
                  <td className={cn(TD, "text-right")}>
                    <span className="inline-flex items-center gap-2">
                      <Track percent={share * 100} label={`${modelLabel(row.model, names)} share`} className="w-[90px]" />
                      <span className={cn(NUM, "w-9 text-right")}>{Math.round(share * 100)}%</span>
                    </span>
                  </td>
                  <td className={cn(TD, NUM, "text-right")}>{row.requests ? formatUsd(row.costUsd / row.requests) : "—"}</td>
                  <td className={cn(TD, NUM, "text-right")}>{row.tokens ? formatUsd((row.costUsd / row.tokens) * 1e6) : "—"}</td>
                  <td className={cn(TD, NUM, "text-right")}>{row.requests ? compactNumber(row.tokens / row.requests) : "—"}</td>
                </tr>
              )
            })
          )}
        </tbody>
        {!loading && sorted.length > 1 && (
          <tfoot>
            <tr className="font-semibold">
              <td className={cn(TD, "border-b-0")}>Total</td>
              <td className={cn(TD, NUM, "border-b-0 text-right")}>{total.requests.toLocaleString("en-US")}</td>
              <td className={cn(TD, NUM, "border-b-0 text-right")}>{compactNumber(total.tokens)}</td>
              <td className={cn(TD, NUM, "border-b-0 text-right")}>{formatUsd(total.costUsd)}</td>
              <td className={cn(TD, NUM, "border-b-0 text-right")}>100%</td>
              <td className={cn(TD, NUM, "border-b-0 text-right")}>{formatUsd(total.costUsd / total.requests)}</td>
              <td className={cn(TD, NUM, "border-b-0 text-right")}>
                {total.tokens ? formatUsd((total.costUsd / total.tokens) * 1e6) : "—"}
              </td>
              <td className={cn(TD, NUM, "border-b-0 text-right")}>{compactNumber(total.tokens / total.requests)}</td>
            </tr>
          </tfoot>
        )}
      </ScrollTable>
    </UsageCard>
  )
}

/** How many projects get a row before the rest share one. */
const PROJECT_ROWS = 8

/** §1.7: which projects the spend went to. */
export function ProjectSpend({ report }: { report: UsageReport | null }) {
  const rows = report?.projects ?? []
  const total = report?.totals.costUsd ?? 0
  const shown = rows.slice(0, PROJECT_ROWS)
  const rest = rows.slice(PROJECT_ROWS)
  const share = (cost: number) => (total > 0 ? (cost / total) * 100 : 0)

  return (
    <UsageCard
      id="spend-by-project"
      title="Spend by project"
      description="Which work the AI cost goes to: useful for billing."
      className="flex-[1_1_420px]"
    >
      {!report ? (
        <div className="flex flex-col gap-3" aria-hidden>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-9 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">No agent runs in this range</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {shown.map((project) => (
            <li key={project.id}>
              <TransitionLink
                href={projectHref(project.workspaceHash, project.workspaceKind, project.hash)}
                className="hover:bg-muted/50 -mx-1.5 flex flex-col gap-1.5 rounded-md px-1.5 py-1"
              >
                <span className="flex items-baseline justify-between gap-3 text-[13px]">
                  <span className="truncate">{project.name}</span>
                  <span className={cn(NUM, "text-muted-foreground shrink-0 text-xs")}>
                    {formatUsd(project.costUsd)} · {project.runs} {project.runs === 1 ? "session" : "sessions"}
                  </span>
                </span>
                <Track percent={share(project.costUsd)} label={`${project.name} share of spend`} />
              </TransitionLink>
            </li>
          ))}
          {rest.length > 0 && (
            <li className="flex flex-col gap-1.5">
              <span className="flex items-baseline justify-between gap-3 text-[13px]">
                <span className="text-muted-foreground">Other ({rest.length})</span>
                <span className={cn(NUM, "text-muted-foreground text-xs")}>
                  {formatUsd(rest.reduce((sum, p) => sum + p.costUsd, 0))}
                </span>
              </span>
              <Track percent={share(rest.reduce((sum, p) => sum + p.costUsd, 0))} label="Other projects' share of spend" />
            </li>
          )}
        </ul>
      )}
    </UsageCard>
  )
}

/** §1.8: are the turns succeeding, and how long do they take. */
export function AgentHealth({ report }: { report: UsageReport | null }) {
  const health = report?.health
  const tiles: { label: string; value: string; note: string; tone: Tone }[] = []
  if (health) {
    const success = health.ended ? (health.ended - health.failed) / health.ended : null
    const toolRate = health.toolCalls ? health.toolErrors / health.toolCalls : null
    tiles.push(
      {
        label: "Success rate",
        value: success === null ? "—" : formatPercent(success),
        note: "turns ending without an error",
        tone: success === null ? "neutral" : success >= 0.9 ? "ok" : success >= 0.75 ? "warn" : "danger",
      },
      {
        label: "Failed turns",
        value: String(health.failed),
        note: health.failed ? "open the session to see the error" : "none in this range",
        tone: health.failed > 0 ? "danger" : "neutral",
      },
      {
        label: "Avg turn length",
        value: health.avgTurnMs === null ? "—" : formatDuration(health.avgTurnMs),
        note: "start to finish, per turn",
        tone: "neutral",
      },
      {
        label: "Tool-call errors",
        value: toolRate === null ? "—" : formatPercent(toolRate),
        note: health.toolCalls ? `${health.toolErrors} of ${health.toolCalls.toLocaleString("en-US")} calls` : "no tool calls recorded",
        tone: toolRate === null ? "neutral" : toolRate > 0.1 ? "danger" : toolRate > 0.02 ? "warn" : "ok",
      },
      {
        label: "Sessions",
        value: String(health.sessions),
        note: "with a turn in this range",
        tone: "neutral",
      },
      {
        label: "Output / turn",
        value: health.ended ? compactNumber(health.outputTokens / health.ended) : "—",
        note: "tokens the model wrote",
        tone: "neutral",
      },
    )
    const gate = health.gate ?? { runs: 0, firstTry: 0, fixed: 0 }
    const firstTry = gate.runs ? gate.firstTry / gate.runs : null
    // A follow-up turn can pass in this range for a run that began before it.
    const failing = Math.max(0, gate.runs - gate.firstTry - gate.fixed)
    tiles.push(
      {
        label: "First-try checks",
        value: firstTry === null ? "—" : formatPercent(firstTry),
        note: gate.runs ? `${gate.firstTry} of ${gate.runs.toLocaleString("en-US")} checked runs passed` : "no runs checked in this range",
        tone: firstTry === null ? "neutral" : firstTry >= 0.9 ? "ok" : firstTry >= 0.75 ? "warn" : "danger",
      },
      {
        label: "Fixed by the checks",
        value: gate.runs ? String(gate.fixed) : "—",
        note: "runs that passed after another round",
        tone: "neutral",
      },
      {
        label: "Checks still failing",
        value: gate.runs ? String(failing) : "—",
        note: failing ? "open the turn to see the report" : "runs that ended with errors",
        tone: failing > 0 ? "danger" : "neutral",
      },
    )
  }
  return (
    <UsageCard
      id="agent-health"
      title="Agent health"
      description="Is the work actually succeeding, and how fast?"
      className="flex-[1_1_420px]"
    >
      <div className="grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2 md:grid-cols-3">
        {!health
          ? [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => <Skeleton key={i} className="h-[76px] rounded-lg" />)
          : tiles.map((tile) => (
              <InsetTile key={tile.label} label={tile.label} value={tile.value} note={tile.note} tone={tile.tone} />
            ))}
      </div>
    </UsageCard>
  )
}
