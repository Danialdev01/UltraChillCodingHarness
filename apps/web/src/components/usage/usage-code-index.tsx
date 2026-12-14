"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { CodeIndexState, ServerCodeIndexSettingsPatch, UsageCodeIndexCohort, UsageReport } from "@ucch/protocol"

import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { formatBytes, formatUsd } from "@/lib/stats-format"
import { cn } from "@/lib/utils"
import { fetchServerCodeIndex, setServerCodeIndex } from "@/lib/workspace-api"
import { LimitTile } from "./usage-server-cards"
import { NUM, ScrollTable, TD, TH, UsageCard } from "./usage-parts"
import type { ServerResources } from "./usage-server-cards"

/**
 * Settings → Admin → Usage & resources: the code index (plan7 §2, §7) --
 * its binary, its limits, its queue and disk use, its processes -- and how
 * turns with its tools compare with turns without (plan7 §8).
 */

const KEY = ["server-code-index"] as const

const PROVIDERS = [
  ["native", "Built-in agent"],
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["omp", "OMP"],
] as const

const STATES: CodeIndexState[] = ["ready", "indexing", "queued", "stale", "error", "none"]

export function CodeIndexCard({ resources }: { resources: ServerResources }) {
  const depthId = React.useId()
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: KEY, queryFn: fetchServerCodeIndex, refetchInterval: 10_000 })
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const view = query.data
  const settings = view?.settings
  const live = view?.live
  const editable = Boolean(view?.canEdit) && !saving
  const save = async (patch: ServerCodeIndexSettingsPatch) => {
    setSaving(true)
    setError(null)
    try {
      queryClient.setQueryData(KEY, await setServerCodeIndex(patch))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }
  const processes = resources.view?.live.consumers?.find((row) => row.label === "Code index") ?? null

  return (
    <UsageCard
      id="code-index"
      title="Code index"
      description={
        <>
          codebase-memory-mcp indexes each project&apos;s main branch so agents can search code, follow calls and see what a
          change affects, instead of reading files to find out. It runs on this server and never reaches the network.
          {view && !view.canEdit && " Only a server admin can change these."}
        </>
      }
      actions={
        settings ? (
          <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
            On
            <Switch checked={settings.enabled} disabled={!editable} onCheckedChange={(on) => void save({ enabled: on })} aria-label="Code index on" />
          </label>
        ) : null
      }
    >
      {!settings || !live ? (
        query.isError ? (
          <p role="alert" className="text-danger text-sm">
            {query.error instanceof Error ? query.error.message : "Could not load the code index."}
          </p>
        ) : (
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(280px,1fr))]" aria-hidden>
            {[0, 1].map((i) => (
              <Skeleton key={i} className="h-[104px] rounded-lg" />
            ))}
          </div>
        )
      ) : (
        <>
          <dl className="grid gap-x-6 gap-y-2 text-sm [grid-template-columns:repeat(auto-fit,minmax(180px,1fr))]">
            <Fact label="Binary" value={live.version ? `v${live.version}` : "Unavailable"} tone={live.available ? undefined : "danger"} />
            <Fact label="Disk" value={live.diskBytes == null ? "Not readable" : formatBytes(live.diskBytes)} />
            <Fact
              label="Queue"
              value={`${live.queue.running} running · ${live.queue.queued} waiting${live.queue.held ? " · held for resources" : ""}`}
              tone={live.queue.held ? "warn" : undefined}
            />
            <Fact
              label="Processes"
              value={processes ? `${processes.processes} · ${processes.memoryBytes == null ? "in server" : formatBytes(processes.memoryBytes)}` : "None running"}
            />
          </dl>
          {live.unavailableReason && <p className="text-muted-foreground text-xs">{live.unavailableReason}.</p>}
          <p className="text-muted-foreground text-xs">
            Projects:{" "}
            {STATES.filter((state) => live.states[state])
              .map((state) => `${live.states[state]} ${state}`)
              .join(" · ") || "none indexed yet"}
          </p>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(280px,1fr))]">
            <LimitTile
              label="Memory per index"
              hint="MiB the indexer may use; restarts it"
              value={settings.maxRssMb}
              min={256}
              max={65536}
              step={256}
              disabled={!editable}
              onChange={(maxRssMb) => void save({ maxRssMb })}
            />
            <LimitTile
              label="Files per project"
              hint="a larger project is not indexed"
              value={settings.maxFiles}
              min={1000}
              max={10_000_000}
              step={10_000}
              disabled={!editable}
              onChange={(maxFiles) => void save({ maxFiles })}
            />
            <LimitTile
              label="Time per index"
              hint="seconds before a job is given up"
              value={settings.maxDurationSec}
              min={60}
              max={86_400}
              step={60}
              disabled={!editable}
              onChange={(maxDurationSec) => void save({ maxDurationSec })}
            />
            <LimitTile
              label="Jobs at once"
              hint="projects indexed in parallel"
              value={settings.concurrency}
              min={1}
              max={4}
              step={1}
              disabled={!editable}
              onChange={(concurrency) => void save({ concurrency })}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
            <label htmlFor={depthId} className="flex items-center gap-2">
              Depth
              <NativeSelect
                id={depthId}
                value={settings.mode}
                disabled={!editable}
                onChange={(mode) => void save({ mode: mode as "full" | "moderate" | "fast" })}
              >
                <option value="full">Full (semantic links)</option>
                <option value="moderate">Moderate</option>
                <option value="fast">Fast (structure only)</option>
              </NativeSelect>
            </label>
            {PROVIDERS.map(([id, label]) => (
              <label key={id} className="flex items-center gap-2">
                <Switch
                  checked={settings.providers[id]}
                  disabled={!editable}
                  onCheckedChange={(on) => void save({ providers: { [id]: on } })}
                  aria-label={`Code tools for ${label}`}
                />
                {label}
              </label>
            ))}
          </div>
          {error && (
            <p role="alert" className="text-danger text-xs">
              {error}
            </p>
          )}
        </>
      )}
    </UsageCard>
  )
}

function Fact({ label, value, tone }: { label: string; value: string; tone?: "warn" | "danger" }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-[11px]">{label}</dt>
      <dd className={cn(NUM, "truncate", tone === "warn" && "text-warning", tone === "danger" && "text-danger")}>{value}</dd>
    </div>
  )
}

/** A harness id as people say it; the Context card's too. */
export const PROVIDER_LABEL: Record<string, string> = Object.fromEntries(PROVIDERS)

/** Per harness, turns with the code tools beside turns without: what the A/B gate reads (plan7 §8). */
export function CodeIndexCohorts({ report }: { report: UsageReport | null | undefined }) {
  if (!report) return null
  const cohorts = report.codeIndex ?? []
  if (!cohorts.some((row) => row.codeIndex)) return null
  const per = (row: UsageCodeIndexCohort, value: number) => (row.turns ? Math.round(value / row.turns).toLocaleString() : "–")
  return (
    <UsageCard
      id="code-index-cohorts"
      title="With and without the code index"
      description="Per turn, for each harness, over the range: turns offered the code_* tools against turns that were not."
    >
      <ScrollTable label="Code index cohorts">
        <thead>
          <tr>
            <th className={TH}>Harness</th>
            <th className={TH}>Code tools</th>
            <th className={cn(TH, "text-right")}>Turns</th>
            <th className={cn(TH, "text-right")}>Input / turn</th>
            <th className={cn(TH, "text-right")}>Cache read / turn</th>
            <th className={cn(TH, "text-right")}>Output / turn</th>
            <th className={cn(TH, "text-right")}>Tool calls / turn</th>
            <th className={cn(TH, "text-right")}>Reads &amp; searches / turn</th>
            <th className={cn(TH, "text-right")}>Failed</th>
            <th className={cn(TH, "text-right")}>Cost / turn</th>
          </tr>
        </thead>
        <tbody>
          {cohorts.map((row) => (
            <tr key={`${row.provider}:${row.codeIndex}`}>
              <td className={TD}>{PROVIDER_LABEL[row.provider] ?? row.provider}</td>
              <td className={TD}>{row.codeIndex ? "With" : "Without"}</td>
              <td className={cn(TD, NUM, "text-right")}>{row.turns.toLocaleString()}</td>
              <td className={cn(TD, NUM, "text-right")}>{per(row, row.inputTokens)}</td>
              <td className={cn(TD, NUM, "text-right")}>{per(row, row.cacheReadTokens)}</td>
              <td className={cn(TD, NUM, "text-right")}>{per(row, row.outputTokens)}</td>
              <td className={cn(TD, NUM, "text-right")}>{row.turns ? (row.toolCalls / row.turns).toFixed(1) : "–"}</td>
              <td className={cn(TD, NUM, "text-right")}>{row.turns ? (row.lookupCalls / row.turns).toFixed(1) : "–"}</td>
              <td className={cn(TD, NUM, "text-right")}>
                {row.failedTurns} turns · {row.toolErrors} tools
              </td>
              <td className={cn(TD, NUM, "text-right")}>{row.turns ? formatUsd(row.costUsd / row.turns) : "–"}</td>
            </tr>
          ))}
        </tbody>
      </ScrollTable>
    </UsageCard>
  )
}
