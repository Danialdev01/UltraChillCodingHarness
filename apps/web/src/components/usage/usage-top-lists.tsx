"use client"

import * as React from "react"
import type { UsageReport } from "@ucch/protocol"
import { SUBSCRIPTION_PROVIDERS } from "@ucch/protocol/plain"

import { Skeleton } from "@/components/ui/skeleton"
import { getHarness } from "@/lib/harnesses"
import { projectHref } from "@/lib/sections"
import { compactNumber, formatUsd } from "@/lib/stats-format"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"

import { NUM, UsageCard } from "./usage-parts"

/** Rows each list shows before the rest fold into one. */
const TOP_ROWS = 5
/** Rank colours, first to fifth: theme tokens only. */
const RANK_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"] as const

const HARNESS_NAMES: Record<string, string> = {
  native: "Built-in agent",
  claude: "Claude Code",
  codex: "Codex",
  omp: "OMP",
}

interface TopRow {
  key: string
  name: string
  detail: string
  tokens: number
  href?: string
  icon?: React.ReactNode
}

/**
 * Where the tokens went, as OpenRouter's "Top API keys" and "Top apps":
 * the projects that used the most, and the harnesses that ran them.
 * Ranked by tokens, not spend, so subscription harnesses (billed $0 here)
 * still rank.
 */
export function UsageTopLists({ report }: { report: UsageReport | null }) {
  const projects: TopRow[] | null = report
    ? [...report.projects]
        .sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0) || b.costUsd - a.costUsd)
        .map((project) => ({
          key: project.id,
          name: project.name,
          detail: `${formatUsd(project.costUsd)} · ${project.requests.toLocaleString("en-US")} ${project.requests === 1 ? "request" : "requests"}`,
          tokens: project.tokens ?? 0,
          href: projectHref(project.workspaceHash, project.workspaceKind, project.hash),
        }))
    : null

  const harnesses: TopRow[] | null = report ? harnessRows(report) : null

  return (
    <div className="flex flex-wrap gap-4">
      <TopList
        id="top-projects"
        title="Top projects"
        description="Tokens per project in this range."
        rows={projects}
      />
      <TopList
        id="top-harnesses"
        title="Top harnesses"
        description="Tokens per agent harness, and who pays for them."
        rows={harnesses}
      />
    </div>
  )
}

/** The code-index cohorts, folded to one row per harness. */
function harnessRows(report: UsageReport): TopRow[] {
  const byProvider = new Map<string, { tokens: number; costUsd: number; turns: number }>()
  for (const cohort of report.codeIndex) {
    const entry = byProvider.get(cohort.provider) ?? { tokens: 0, costUsd: 0, turns: 0 }
    // The cohorts carry fresh input, cache reads and output; cache writes are not split out.
    entry.tokens += cohort.inputTokens + cohort.cacheReadTokens + cohort.outputTokens
    entry.costUsd += cohort.costUsd
    entry.turns += cohort.turns
    byProvider.set(cohort.provider, entry)
  }
  return [...byProvider]
    .map(([provider, entry]) => {
      const Icon = getHarness(provider).icon
      const subscription = (SUBSCRIPTION_PROVIDERS as readonly string[]).includes(provider)
      return {
        key: provider,
        name: HARNESS_NAMES[provider] ?? getHarness(provider).name,
        detail: `${subscription ? "Subscription" : `API key · ${formatUsd(entry.costUsd)}`} · ${entry.turns.toLocaleString("en-US")} ${entry.turns === 1 ? "turn" : "turns"}`,
        tokens: entry.tokens,
        icon: <Icon className="size-3.5" />,
      }
    })
    .sort((a, b) => b.tokens - a.tokens)
}

function TopList({
  id,
  title,
  description,
  rows,
}: {
  id: string
  title: string
  description: string
  rows: TopRow[] | null
}) {
  const shown = rows?.slice(0, TOP_ROWS) ?? []
  const rest = rows?.slice(TOP_ROWS) ?? []
  const restTokens = rest.reduce((sum, row) => sum + row.tokens, 0)

  return (
    <UsageCard id={id} title={title} description={description} className="flex-[1_1_360px]">
      {!rows ? (
        <div className="flex flex-col gap-3" aria-hidden>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">No agent runs in this range</p>
      ) : (
        <ol className="-mx-1.5 flex flex-col">
          {shown.map((row, i) => {
            const body = (
              <>
                <span className={cn(NUM, "text-muted-foreground w-4 shrink-0 text-xs")}>{i + 1}</span>
                <span
                  className="flex size-5 shrink-0 items-center justify-center"
                  style={{ color: RANK_COLORS[i] }}
                  aria-hidden
                >
                  {row.icon ?? <span className="size-2 rounded-full bg-current" />}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[13px] font-medium">{row.name}</span>
                  <span className="text-muted-foreground truncate text-xs">{row.detail}</span>
                </span>
                <span className={cn(NUM, "shrink-0 text-[13px]")}>
                  {compactNumber(row.tokens)}
                  <span className="text-muted-foreground ml-1 text-xs">tok</span>
                </span>
              </>
            )
            const row_ = "flex items-center gap-3 rounded-md px-1.5 py-2"
            return (
              <li key={row.key}>
                {row.href ? (
                  <TransitionLink href={row.href} className={cn(row_, "hover:bg-muted/50")}>
                    {body}
                  </TransitionLink>
                ) : (
                  <div className={row_}>{body}</div>
                )}
              </li>
            )
          })}
          {rest.length > 0 && (
            <li className="text-muted-foreground flex items-center gap-3 px-1.5 py-2 text-[13px]">
              <span className="w-4 shrink-0" />
              <span className="size-5 shrink-0" />
              <span className="flex-1">Other ({rest.length})</span>
              <span className={cn(NUM, "shrink-0")}>
                {compactNumber(restTokens)}
                <span className="ml-1 text-xs">tok</span>
              </span>
            </li>
          )}
        </ol>
      )}
    </UsageCard>
  )
}
