"use client"

import { useQuery } from "@tanstack/react-query"
import { Loader2Icon } from "lucide-react"

import { cn } from "@/lib/utils"

import { NUM, ScrollTable, TD, TH, UsageCard } from "./usage-parts"

/**
 * Admin → Servers: where agent turns' time went (plan15 Phase 0), from
 * `GET /api/admin/turn-timing` (apps/server/src/metrics-url-routes.ts).
 * The same figures are in the live-metrics JSON under `windows.*.turns`.
 */

interface Spread {
  count: number
  p50Seconds: number | null
  p90Seconds: number | null
  meanSeconds: number | null
  totalSeconds: number
}

interface TurnsDigest {
  time: Record<"model" | "tools" | "gate", Spread>
  agentStart: Record<"warm" | "cold", Spread>
  firstOutput: Record<"thinking" | "text", Record<"warm" | "cold", Spread>>
  warmRuns: Record<string, number>
  gateChecks: (Spread & { run: string; scope: string })[]
  gateQueue: Spread
  cpuLoad: Record<"admit" | "gate_check", { samples: number; p50: number | null; p90: number | null }>
  baselines: Record<string, number>
}

interface TurnTiming {
  generatedAt: string
  windows: Partial<Record<"1h" | "24h", TurnsDigest>>
}

async function fetchTurnTiming(): Promise<TurnTiming> {
  const response = await fetch("/api/admin/turn-timing", { credentials: "include" })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error ?? "Something went wrong.")
  }
  return (await response.json()) as TurnTiming
}

function seconds(value: number | null): string {
  if (value === null) return "—"
  if (value < 60) return `${value < 10 ? value.toFixed(1) : Math.round(value)} s`
  return `${Math.floor(value / 60)}m ${Math.round(value % 60)}s`
}

const load = (value: number | null) => (value === null ? "—" : value.toFixed(2))

const PARTS = [
  ["model", "Waiting on the model"],
  ["tools", "Running tools"],
  ["gate", "Done gate"],
] as const

const STARTS = [
  ["warm", "Agent started, readied while typing"],
  ["cold", "Agent started, from the send"],
] as const

const FIRSTS = [
  ["thinking", "warm", "First thinking, agent ready"],
  ["thinking", "cold", "First thinking, agent started on send"],
  ["text", "warm", "First word, agent ready"],
  ["text", "cold", "First word, agent started on send"],
] as const

const RUNS: Record<string, string> = {
  now: "Check",
  every_package: "Check, every package",
  setup: "Comparison copy",
  baseline: "Check at the turn's start",
}

export function TurnTimingCard() {
  const query = useQuery({ queryKey: ["admin", "turn-timing"], queryFn: fetchTurnTiming, refetchInterval: 60_000 })
  const windows = (["1h", "24h"] as const).flatMap((name) => {
    const digest = query.data?.windows[name]
    return digest ? [{ name, digest }] : []
  })

  return (
    <UsageCard
      title="Agent turn time"
      description="Where agent turns spend their time, per turn: waiting on the model, running tools, and in the done gate's checks; and how long a reply takes to begin. CPU load is the 1-minute load average per core (1 is every core busy) when a turn starts and when a check starts."
    >
      {query.isPending ? (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2Icon className="size-4 animate-spin" aria-hidden /> Loading
        </p>
      ) : query.error ? (
        <p className="text-danger text-sm">{query.error.message}</p>
      ) : (
        <ScrollTable label="Agent turn time">
          <thead>
            <tr>
              <th className={TH}>Per turn</th>
              {windows.map(({ name }) => (
                <th key={name} className={cn(TH, "text-right")} colSpan={2}>
                  Last {name === "1h" ? "hour" : "24 hours"} (median · p90)
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PARTS.map(([part, label]) => (
              <tr key={part}>
                <td className={TD}>{label}</td>
                {windows.map(({ name, digest }) => (
                  <Cells key={name} a={seconds(digest.time[part].p50Seconds)} b={seconds(digest.time[part].p90Seconds)} />
                ))}
              </tr>
            ))}
            <tr>
              <td className={TD}>Turns</td>
              {windows.map(({ name, digest }) => (
                <Cells key={name} a={String(digest.time.model.count)} b="" />
              ))}
            </tr>
            {STARTS.map(([start, label]) => (
              <tr key={label}>
                <td className={TD}>{label}</td>
                {windows.map(({ name, digest }) => (
                  <Cells key={name} a={seconds(digest.agentStart[start].p50Seconds)} b={seconds(digest.agentStart[start].p90Seconds)} />
                ))}
              </tr>
            ))}
            {FIRSTS.map(([first, start, label]) => (
              <tr key={label}>
                <td className={TD}>{label}</td>
                {windows.map(({ name, digest }) => {
                  const spread = digest.firstOutput[first][start]
                  return <Cells key={name} a={seconds(spread.p50Seconds)} b={seconds(spread.p90Seconds)} />
                })}
              </tr>
            ))}
            <tr>
              <td className={TD}>Agents readied while typing</td>
              {windows.map(({ name, digest }) => {
                const readied = Object.values(digest.warmRuns).reduce((n, count) => n + count, 0)
                const used = digest.warmRuns.used ?? 0
                return <Cells key={name} a={readied ? `${used} of ${readied} used` : "—"} b={readied ? `${Math.round((used / readied) * 100)}%` : ""} />
              })}
            </tr>
            {Object.entries(RUNS).map(([run, label]) => (
              <tr key={run}>
                <td className={TD}>{label}</td>
                {windows.map(({ name, digest }) => {
                  const rows = digest.gateChecks.filter((check) => check.run === run)
                  const count = rows.reduce((n, row) => n + row.count, 0)
                  const total = rows.reduce((n, row) => n + row.totalSeconds, 0)
                  return <Cells key={name} a={count ? `${count} runs` : "—"} b={count ? `${seconds(total / count)} mean` : ""} />
                })}
              </tr>
            ))}
            <tr>
              <td className={TD}>Checks queued</td>
              {windows.map(({ name, digest }) => (
                <Cells key={name} a={seconds(digest.gateQueue.p50Seconds)} b={seconds(digest.gateQueue.p90Seconds)} />
              ))}
            </tr>
            <tr>
              <td className={TD}>CPU load when a turn starts</td>
              {windows.map(({ name, digest }) => (
                <Cells key={name} a={load(digest.cpuLoad.admit.p50)} b={load(digest.cpuLoad.admit.p90)} />
              ))}
            </tr>
            <tr>
              <td className={TD}>CPU load when a check starts</td>
              {windows.map(({ name, digest }) => (
                <Cells key={name} a={load(digest.cpuLoad.gate_check.p50)} b={load(digest.cpuLoad.gate_check.p90)} />
              ))}
            </tr>
          </tbody>
        </ScrollTable>
      )}
    </UsageCard>
  )
}

function Cells({ a, b }: { a: string; b: string }) {
  return (
    <>
      <td className={cn(TD, NUM, "text-right")}>{a}</td>
      <td className={cn(TD, NUM, "text-muted-foreground text-right")}>{b}</td>
    </>
  )
}
