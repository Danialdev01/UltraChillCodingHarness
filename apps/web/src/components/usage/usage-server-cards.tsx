"use client"

import * as React from "react"
import type { ServerConsumer, ServerResourceSettings as Limits, ServerResourcesView } from "@ucch/protocol"
import { MinusIcon, PlusIcon } from "lucide-react"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import type { WorkspaceStorage } from "@/lib/session"
import { projectHref } from "@/lib/sections"
import { formatBytes, formatUsd } from "@/lib/stats-format"
import { formatDuration, memoryHeadroom } from "@/lib/usage-dashboard"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { fetchServerResources, resumeSessionNow, setServerResources, stopBackgroundProcesses } from "@/lib/workspace-api"

import { NUM, Pill, ScrollTable, TD, TH, Track, UsageCard, type Tone } from "./usage-parts"

/** How often the gauges read the server again. */
const POLL_MS = 5_000
/** Without a fresh reading this long, the gauges say they are reconnecting. */
const STALE_MS = 15_000

export interface ServerResources {
  view: ServerResourcesView | null
  error: string | null
  /** No successful read for `STALE_MS`, after at least one. */
  stale: boolean
  saving: boolean
  save(patch: Partial<Limits>): Promise<void>
  refresh(): void
}

/** The server's live figures and limits, read every 5 s while the page is open. */
export function useServerResources(): ServerResources {
  const [view, setView] = React.useState<ServerResourcesView | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [lastOk, setLastOk] = React.useState<number | null>(null)
  const [now, setNow] = React.useState(() => Date.now())
  const live = React.useRef(true)

  const read = React.useCallback(() => {
    void fetchServerResources().then(
      (next) => {
        if (!live.current) return
        setView(next)
        setError(null)
        setLastOk(Date.now())
      },
      (e: unknown) => live.current && setError(e instanceof Error ? e.message : String(e)),
    )
  }, [])

  React.useEffect(() => {
    live.current = true
    read()
    const timer = setInterval(() => {
      read()
      setNow(Date.now())
    }, POLL_MS)
    return () => {
      live.current = false
      clearInterval(timer)
    }
  }, [read])

  const save = React.useCallback(async (patch: Partial<Limits>) => {
    setSaving(true)
    setError(null)
    try {
      setView(await setServerResources(patch))
      setLastOk(Date.now())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [])

  return { view, error, stale: lastOk !== null && now - lastOk > STALE_MS, saving, save, refresh: read }
}

const GB = 1024 ** 3

function gb(bytes: number): string {
  return `${(bytes / GB).toFixed(1)} GB`
}

function gaugeTone(percent: number | null, limit: number | null): Tone {
  if (percent === null || limit === null) return "neutral"
  if (percent >= limit) return "danger"
  if (percent >= limit - 10) return "warn"
  return "neutral"
}

/** A 40px line of the last hour, `values` in percent. */
function Sparkline({ values, label }: { values: (number | null)[]; label: string }) {
  const points = values
    .map((value, i) => (value === null ? null : `${((i / Math.max(1, values.length - 1)) * 240).toFixed(1)},${(39 - (value / 100) * 38).toFixed(1)}`))
    .filter(Boolean)
    .join(" ")
  return (
    <svg viewBox="0 0 240 40" preserveAspectRatio="none" className="text-primary h-10 w-full" role="img" aria-label={label}>
      {points && <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />}
    </svg>
  )
}

function Gauge({
  label,
  percent,
  limit,
  detail,
  history,
  stale,
}: {
  label: string
  percent: number | null
  limit: number | null
  detail: string
  history: (number | null)[] | null
  stale: boolean
}) {
  const tone = gaugeTone(percent, limit)
  const known = history?.filter((v): v is number => v !== null) ?? []
  const peak = known.length ? Math.max(...known) : null
  return (
    <div className="bg-muted/40 flex min-w-0 flex-col gap-2 rounded-lg border p-3.5" aria-busy={stale || undefined}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground text-xs font-medium tracking-wide">{label}</span>
        <span className={cn("font-mono text-xl font-medium tabular-nums", stale ? "text-muted-foreground" : tone === "neutral" ? "text-primary" : tone === "warn" ? "text-warning" : "text-danger")}>
          {percent === null ? "—" : `${Math.round(percent)}%`}
        </span>
      </div>
      <span className="text-muted-foreground text-xs">{detail}</span>
      <Track
        percent={percent ?? 0}
        marker={limit}
        tone={tone === "neutral" ? "primary" : tone === "warn" ? "warn" : "danger"}
        label={`${label} in use`}
      />
      {history && (
        <>
          <Sparkline values={history} label={`${label} over the last hour${peak === null ? "" : `, peak ${Math.round(peak)}%`}`} />
          <div className="text-muted-foreground flex justify-between text-[11px]">
            <span>{history.length > 1 ? "last hour" : "collecting…"}</span>
            <span>{peak === null ? "" : `peak ${Math.round(peak)}%`}</span>
          </div>
        </>
      )}
    </div>
  )
}

/** §1.9: the gauges and what is using the server right now. */
export function ServerUsage({ resources }: { resources: ServerResources }) {
  const { view, error, stale } = resources
  const live = view?.live
  const settings = view?.settings
  const history = live?.history ?? []
  const headroom = memoryHeadroom(view)
  const paused = live?.pausedTurns ?? 0

  return (
    <UsageCard
      id="server-usage"
      title="Server usage"
      description={`${history.length > 1 ? "The last hour of samples" : "Live figures"}. Markers show the pause limits. Memory leaves out reclaimable cache.`}
      actions={
        live ? (
          <span className="flex items-center gap-2 text-xs">
            <span className={cn("size-2 rounded-full", paused ? "bg-warning" : "bg-success")} aria-hidden />
            {paused === 0 ? "No agents paused" : `${paused} ${paused === 1 ? "agent" : "agents"} paused`}
            {stale && <span className="text-muted-foreground">· Reconnecting…</span>}
          </span>
        ) : null
      }
    >
      {!view ? (
        error ? (
          <p role="alert" className="text-danger text-sm">
            Server unreachable: {error}
          </p>
        ) : (
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(260px,1fr))]" aria-hidden>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-[170px] rounded-lg" />
            ))}
          </div>
        )
      ) : (
        <>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(260px,1fr))]">
            <Gauge
              label="CPU"
              percent={live!.cpuPercent}
              limit={settings!.enabled ? settings!.cpuLimitPercent : null}
              detail={
                live!.cores && live!.cpuPercent !== null
                  ? `≈ ${((live!.cpuPercent / 100) * live!.cores).toFixed(1)} of ${live!.cores} cores busy`
                  : "No figures on this system yet"
              }
              history={history.map((s) => s.cpuPercent)}
              stale={stale}
            />
            <Gauge
              label="Memory"
              percent={live!.memoryPercent}
              limit={settings!.enabled ? settings!.memoryLimitPercent : null}
              detail={
                live!.memoryUsedBytes !== null && live!.memoryLimitBytes !== null
                  ? `${gb(live!.memoryUsedBytes)} of ${gb(live!.memoryLimitBytes)}${headroom && settings!.enabled ? ` · ${gb(headroom.bytes)} to limit` : ""}`
                  : "No figures on this system yet"
              }
              history={history.map((s) => s.memoryPercent)}
              stale={stale}
            />
            <Gauge
              label="Disk"
              percent={live!.disk && live!.disk.totalBytes > 0 ? (live!.disk.usedBytes / live!.disk.totalBytes) * 100 : null}
              limit={90}
              detail={live!.disk ? `${formatBytes(live!.disk.usedBytes)} of ${formatBytes(live!.disk.totalBytes)} · where projects live` : "Not readable here"}
              history={null}
              stale={stale}
            />
          </div>
          {live!.consumers && <Consumers rows={live!.consumers} onChanged={resources.refresh} />}
        </>
      )}
    </UsageCard>
  )
}

function Consumers({ rows, onChanged }: { rows: ServerConsumer[]; onChanged: () => void }) {
  const [busy, setBusy] = React.useState<string | null>(null)
  const [failure, setFailure] = React.useState<string | null>(null)
  const [stopping, setStopping] = React.useState<ServerConsumer | null>(null)
  const [stopOpen, setStopOpen] = React.useState(false)
  const now = Date.now()

  async function resume(row: ServerConsumer) {
    if (!row.project) return
    setBusy(row.id)
    setFailure(null)
    try {
      await resumeSessionNow(row.project.hash, row.id)
      onChanged()
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-[13px] font-semibold">Top consumers right now</h3>
      <ScrollTable label="Top consumers right now">
        <thead>
          <tr>
            <th className={TH}>Session / process</th>
            <th className={TH}>Project</th>
            <th className={TH}>Status</th>
            <th className={cn(TH, "text-right")}>CPU</th>
            <th className={cn(TH, "text-right")}>Memory</th>
            <th className={cn(TH, "text-right")}>Running for</th>
            <th className={cn(TH, "text-right")}>Spend</th>
            <th className={TH}>
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td className={cn(TD, "text-muted-foreground")} colSpan={8}>
                Nothing measured yet
              </td>
            </tr>
          ) : (
            rows.map((row) => {
              const href =
                row.project && row.threadHash
                  ? projectHref(row.project.workspaceHash, row.project.workspaceKind, row.project.hash, row.threadHash)
                  : null
              return (
                <tr key={`${row.kind}-${row.id}`}>
                  <td className={cn(TD, "max-w-[240px] truncate")}>
                    {href ? (
                      <TransitionLink href={href} className="text-primary hover:underline">
                        {row.label}
                      </TransitionLink>
                    ) : (
                      <span>
                        {row.label}
                        {row.processes ? <span className="text-muted-foreground"> · {row.processes} {row.processes === 1 ? "process" : "processes"}</span> : null}
                      </span>
                    )}
                  </td>
                  <td className={cn(TD, "text-muted-foreground max-w-[180px] truncate")}>{row.project?.name ?? "—"}</td>
                  <td className={TD}>
                    {row.status === "service" ? (
                      <Pill tone="idle">Service</Pill>
                    ) : row.status === "paused" ? (
                      <Pill tone="paused">Paused</Pill>
                    ) : row.status === "background" ? (
                      <Pill tone="paused">Left running</Pill>
                    ) : (
                      <Pill tone="running">Running</Pill>
                    )}
                  </td>
                  <td className={cn(TD, NUM, "text-right")}>{row.cpuPercent === null ? "—" : `${row.cpuPercent.toFixed(1)}%`}</td>
                  <td className={cn(TD, NUM, "text-right")}>{row.memoryBytes === null ? "in server" : formatBytes(row.memoryBytes)}</td>
                  <td className={cn(TD, NUM, "text-right")}>
                    {row.startedAt ? formatDuration(now - Date.parse(row.startedAt)) : "—"}
                  </td>
                  <td className={cn(TD, NUM, "text-right")}>{row.costUsd === null ? "—" : formatUsd(row.costUsd)}</td>
                  <td className={TD}>
                    {row.status === "paused" && row.project && (
                      <Button size="sm" variant="outline" disabled={busy === row.id} onClick={() => void resume(row)}>
                        Resume
                      </Button>
                    )}
                    {row.kind === "background" && (
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`Stop ${row.label}${row.project ? ` in ${row.project.name}` : ""}`}
                        onClick={() => {
                          setStopping(row)
                          setStopOpen(true)
                        }}
                      >
                        Stop
                      </Button>
                    )}
                  </td>
                </tr>
              )
            })
          )}
        </tbody>
      </ScrollTable>
      {failure && (
        <p role="alert" className="text-danger text-xs">
          {failure}
        </p>
      )}
      <ConfirmDialog
        open={stopOpen}
        onOpenChange={setStopOpen}
        title={`Stop what was left running in ${stopping?.project?.name ?? "this project"}?`}
        description={`This ends ${stopping?.label ?? "it"} and everything it started. If it is the project's dev server, its preview goes offline until you start it again.`}
        confirmLabel="Stop"
        onConfirm={async () => {
          if (!stopping) return
          await stopBackgroundProcesses(stopping.id)
          onChanged()
        }}
      />
    </div>
  )
}

/** How many rows a size card names before summing the rest. */
const SIZE_ROWS = 5

/** §1.10 and §1.11: the workspace's files, and the database every workspace shares. */
export function StorageCards({ storage }: { storage: WorkspaceStorage | null }) {
  if (!storage) {
    return (
      <UsageCard title="Storage" className="flex-[1_1_420px]">
        <p role="alert" className="text-danger text-sm">
          Could not load this workspace&apos;s storage.
        </p>
      </UsageCard>
    )
  }
  const files = [...storage.files.projects].sort((a, b) => b.bytes - a.bytes)
  const tables = [...storage.database.tables].sort((a, b) => b.bytes - a.bytes)
  const top = tables.slice(0, SIZE_ROWS)
  const rest = tables.slice(SIZE_ROWS)
  const growing = tables.slice(0, 2).some((t) => t.name === "events" || t.name === "audit_log")
  const pct = (bytes: number) => {
    const share = storage.files.bytes > 0 ? (bytes / storage.files.bytes) * 100 : 0
    return share > 0 && share < 1 ? "< 1%" : `${Math.round(share)}%`
  }

  return (
    <>
      <UsageCard
        id="files-on-disk"
        title="Files on disk"
        description="Each project's directory in this workspace."
        actions={<span className={cn(NUM, "text-xl font-medium")}>{formatBytes(storage.files.bytes)}</span>}
        className="flex-[1_1_420px]"
      >
        {files.length === 0 ? (
          <p className="text-muted-foreground text-sm">No projects in this workspace.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {files.map((project) => (
              <li key={project.id} className="flex flex-col gap-1.5">
                <span className="flex items-baseline justify-between gap-3 text-[13px]">
                  <span className="truncate">{project.name}</span>
                  <span className={cn(NUM, "text-muted-foreground shrink-0 text-xs")}>
                    {formatBytes(project.bytes)} · {pct(project.bytes)}
                  </span>
                </span>
                <Track
                  percent={storage.files.bytes ? (project.bytes / storage.files.bytes) * 100 : 0}
                  tone="info"
                  label={`${project.name} share of disk`}
                />
              </li>
            ))}
          </ul>
        )}
      </UsageCard>
      <UsageCard
        id="database"
        title="Database"
        description="Shared by every workspace. Largest tables first."
        actions={<span className={cn(NUM, "text-xl font-medium")}>{formatBytes(storage.database.bytes)}</span>}
        className="flex-[1_1_420px]"
      >
        <dl className="flex flex-col">
          {top.map((table) => (
            <div key={table.name} className="flex items-baseline justify-between gap-3 border-b py-2 text-[13px] last:border-b-0">
              <dt className="truncate font-mono text-xs">{table.name}</dt>
              <dd className={cn(NUM, "shrink-0")}>{formatBytes(table.bytes)}</dd>
            </div>
          ))}
          {rest.length > 0 && (
            <div className="flex items-baseline justify-between gap-3 py-2 text-[13px]">
              <dt className="text-muted-foreground">
                {rest.length} other{rest.length === 1 ? "" : "s"}
              </dt>
              <dd className={cn(NUM, "shrink-0")}>{formatBytes(rest.reduce((sum, t) => sum + t.bytes, 0))}</dd>
            </div>
          )}
        </dl>
        {growing && (
          <p className="text-muted-foreground text-xs">
            <span className="text-foreground font-medium">events</span> and <span className="text-foreground font-medium">audit_log</span>{" "}
            grow with every turn, and nothing prunes them yet.
          </p>
        )}
      </UsageCard>
    </>
  )
}

/** §1.12: the limits the server enforces today. */
export function LimitsCard({ resources }: { resources: ServerResources }) {
  const { view, error, saving } = resources
  const settings = view?.settings
  const live = view?.live
  const editable = Boolean(view?.canEdit) && !saving
  const enforceId = React.useId()
  const headroom = memoryHeadroom(view)

  return (
    <UsageCard
      id="limits"
      title="Limits & guardrails"
      description={
        <>
          Stop agents from crashing the server. At a limit, the newest agents are paused and show{" "}
          <span className="font-medium">Paused</span> in the sidebar; they resume on their own, with nothing lost.
          {view && !view.canEdit && " Only a server admin can change these."}
        </>
      }
      actions={
        settings ? (
          <label htmlFor={enforceId} className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
            Enforce limits
            <Switch
              id={enforceId}
              checked={settings.enabled}
              disabled={!editable}
              onCheckedChange={(on) => void resources.save({ enabled: on })}
            />
          </label>
        ) : null
      }
    >
      {!settings ? (
        error ? (
          <p role="alert" className="text-danger text-sm">
            {error}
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
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(280px,1fr))]">
            <LimitTile
              label="CPU limit"
              hint="% of what the server may use"
              value={settings.cpuLimitPercent}
              min={10}
              max={100}
              step={5}
              disabled={!editable || !settings.enabled}
              onChange={(cpuLimitPercent) => void resources.save({ cpuLimitPercent })}
              status={
                live?.cpuPercent == null
                  ? { text: "No CPU figures yet", tone: "muted" }
                  : live.cpuPercent >= settings.cpuLimitPercent
                    ? { text: `Now ${Math.round(live.cpuPercent)}%: at the limit`, tone: "danger" }
                    : live.cpuPercent >= settings.cpuLimitPercent - 10
                      ? { text: `Now ${Math.round(live.cpuPercent)}%: close to the limit`, tone: "warn" }
                      : { text: `Now ${Math.round(live.cpuPercent)}%: plenty of room`, tone: "ok" }
              }
            />
            <LimitTile
              label="Memory limit"
              hint="% of memory, cache left out"
              value={settings.memoryLimitPercent}
              min={10}
              max={100}
              step={5}
              disabled={!editable || !settings.enabled}
              onChange={(memoryLimitPercent) => void resources.save({ memoryLimitPercent })}
              status={
                live?.memoryPercent == null || !headroom
                  ? { text: "No memory figures yet", tone: "muted" }
                  : {
                      text: `Now ${Math.round(live.memoryPercent)}%: ${gb(headroom.bytes)} left`,
                      tone: headroom.bytes < 0.5 * GB ? "danger" : headroom.bytes < 2 * GB ? "warn" : "ok",
                    }
              }
            />
          </div>
          <p className="text-muted-foreground text-xs">
            When a limit is hit: over CPU the newest agents are frozen and thawed once there is room. Over memory new
            turns wait, idle browser sessions close, then the newest agents are frozen; only at the hard limit does one
            stop safely (between tool calls when it can) and continue later.
          </p>
          <details className="text-sm">
            <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-xs">Advanced</summary>
            <div className="mt-3 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(280px,1fr))]">
              <LimitTile
                label="Resume margin"
                hint="points under the limit before agents resume"
                value={settings.resumeMarginPercent}
                min={1}
                max={30}
                step={1}
                disabled={!editable || !settings.enabled}
                onChange={(resumeMarginPercent) => void resources.save({ resumeMarginPercent })}
              />
              <LimitTile
                label="Hard memory limit"
                hint="% of memory at which a paused agent stops and continues later"
                value={settings.memoryHardLimitPercent}
                min={Math.max(50, settings.memoryLimitPercent)}
                max={100}
                step={1}
                disabled={!editable || !settings.enabled}
                onChange={(memoryHardLimitPercent) => void resources.save({ memoryHardLimitPercent })}
              />
              <LimitTile
                label="Memory pressure"
                hint="% of time stalled waiting for memory that counts as over the limit"
                value={settings.memoryPressurePercent}
                min={5}
                max={100}
                step={5}
                disabled={!editable || !settings.enabled}
                onChange={(memoryPressurePercent) => void resources.save({ memoryPressurePercent })}
              />
              <LimitTile
                label="CPU over the limit for"
                hint="seconds before anything pauses"
                value={settings.sustainSeconds}
                min={15}
                max={300}
                step={15}
                disabled={!editable || !settings.enabled}
                onChange={(sustainSeconds) => void resources.save({ sustainSeconds })}
              />
            </div>
          </details>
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

/** One limit: what it is on the left, − value + on the right, how it stands below. */
export function LimitTile({
  label,
  hint,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
  status,
}: {
  label: string
  hint: string
  value: number
  min: number
  max: number
  step: number
  disabled: boolean
  onChange: (value: number) => void
  status?: { text: string; tone: Tone }
}) {
  const [draft, setDraft] = React.useState(String(value))
  React.useEffect(() => setDraft(String(value)), [value])
  const choose = (next: number) => {
    const clamped = Math.min(max, Math.max(min, Math.round(next)))
    setDraft(String(clamped))
    if (clamped !== value) onChange(clamped)
  }
  const commit = () => {
    const parsed = Number(draft.trim())
    if (draft.trim() === "" || !Number.isFinite(parsed)) setDraft(String(value))
    else choose(parsed)
  }
  const button =
    "bg-background hover:bg-muted flex size-9 items-center justify-center rounded-lg border transition-colors disabled:cursor-not-allowed disabled:opacity-50 max-md:size-11"
  const tones: Record<Tone, string> = {
    neutral: "text-foreground",
    ok: "text-success",
    warn: "text-warning",
    danger: "text-danger",
    muted: "text-muted-foreground",
  }
  return (
    <div className="bg-muted/40 flex flex-col gap-2.5 rounded-lg border p-3.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px] font-semibold">{label}</p>
          <p className="text-muted-foreground text-[11px]">{hint}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button type="button" aria-label={`Decrease ${label}`} disabled={disabled || value <= min} onClick={() => choose(value - step)} className={button}>
            <MinusIcon className="size-4" />
          </button>
          <input
            type="number"
            inputMode="numeric"
            aria-label={label}
            min={min}
            max={max}
            value={draft}
            disabled={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur()
            }}
            className="bg-background focus-visible:ring-ring h-9 w-14 rounded-lg border text-center font-mono text-sm tabular-nums outline-none focus-visible:ring-2 disabled:cursor-not-allowed max-md:h-11 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <button type="button" aria-label={`Increase ${label}`} disabled={disabled || value >= max} onClick={() => choose(value + step)} className={button}>
            <PlusIcon className="size-4" />
          </button>
        </div>
      </div>
      {status && <p className={cn("text-xs", tones[status.tone])}>{status.text}</p>}
    </div>
  )
}
