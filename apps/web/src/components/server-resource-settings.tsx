"use client"

import * as React from "react"
import type { ServerResourceSettings as Limits, ServerResourcesView } from "@ucch/protocol"
import { CpuIcon, GaugeIcon, MemoryStickIcon, MinusIcon, PlusIcon } from "lucide-react"

import { SettingsSection } from "@/components/layout/settings-section"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { fetchServerResources, setServerResources } from "@/lib/workspace-api"

/** How often the meters read the server again. */
const POLL_MS = 5_000

/**
 * The server's CPU and memory limits (plan6 §1), on Settings → Admin →
 * Usage (admins only). They are the server's, not the workspace's: one limit
 * for everything that runs on it.
 *
 * At the limit, agents are paused rather than the server falling over:
 * over CPU the newest running agents are frozen and thawed once there is
 * room; over memory new turns wait, and the newest running one is stopped
 * safely and continues on its own session later. Their sessions read
 * "Paused" in the sidebar meanwhile.
 */
export function ServerResourceSettings() {
  const [view, setView] = React.useState<ServerResourcesView | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)

  React.useEffect(() => {
    let live = true
    const read = () =>
      fetchServerResources().then(
        (next) => {
          if (!live) return
          setView(next)
          setError(null)
        },
        (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
      )
    void read()
    const timer = setInterval(() => void read(), POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])

  async function save(patch: Partial<Limits>) {
    setSaving(true)
    setError(null)
    try {
      setView(await setServerResources(patch))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const settings = view?.settings
  const editable = Boolean(view?.canEdit) && !saving

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        icon={GaugeIcon}
        title="Server usage now"
        description="What this server is using, read every few seconds. Memory leaves out cache the system can reclaim."
        bare
      >
        {!view && !error ? (
          <div className="mt-4 flex flex-col gap-4">
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
        ) : view ? (
          <div className="mt-4 flex flex-col gap-4">
            <Meter
              icon={CpuIcon}
              label="CPU"
              percent={view.live.cpuPercent}
              limit={settings?.enabled ? settings.cpuLimitPercent : null}
              detail={view.live.cores ? `of ${formatCores(view.live.cores)}` : null}
            />
            <Meter
              icon={MemoryStickIcon}
              label="Memory"
              percent={view.live.memoryPercent}
              limit={settings?.enabled ? settings.memoryLimitPercent : null}
              detail={
                view.live.memoryUsedBytes !== null && view.live.memoryLimitBytes !== null
                  ? `${formatBytes(view.live.memoryUsedBytes)} of ${formatBytes(view.live.memoryLimitBytes)}`
                  : null
              }
            />
            <p className="text-muted-foreground text-xs" data-testid="paused-count">
              {view.live.pausedTurns === 0
                ? "No agents are paused."
                : `${view.live.pausedTurns} ${view.live.pausedTurns === 1 ? "agent is" : "agents are"} paused for the limits.`}
              {view.live.holding && " New turns wait until there is room."}
            </p>
          </div>
        ) : null}
      </SettingsSection>

      <SettingsSection
        icon={CpuIcon}
        title="CPU and memory limits"
        description={
          <>
            Keep agents from using enough of the server to crash it. At a limit, the newest agents are paused and their
            sessions show <span className="font-medium">Paused</span> in the sidebar; they carry on by themselves, with
            nothing lost, once usage is back under the limit.
            {view && !view.canEdit && " Only a server admin can change these."}
          </>
        }
        bare
      >
        {!settings ? (
          !error && <Skeleton className="mt-4 h-32 w-full rounded-lg" />
        ) : (
          <div className="mt-4 flex flex-col gap-5">
            <label className="flex items-center justify-between gap-4 text-sm">
              <span>Pause agents at the limits</span>
              <Switch checked={settings.enabled} disabled={!editable} onCheckedChange={(on) => void save({ enabled: on })} />
            </label>
            <Stepper
              label="CPU limit"
              unit="% of CPU"
              value={settings.cpuLimitPercent}
              min={10}
              max={100}
              step={5}
              disabled={!editable || !settings.enabled}
              onChange={(cpuLimitPercent) => void save({ cpuLimitPercent })}
            />
            <Stepper
              label="Memory limit"
              unit="% of memory"
              value={settings.memoryLimitPercent}
              min={10}
              max={100}
              step={5}
              disabled={!editable || !settings.enabled}
              onChange={(memoryLimitPercent) => void save({ memoryLimitPercent })}
            />
            <details className="text-sm">
              <summary className="text-muted-foreground cursor-pointer text-xs">Advanced</summary>
              <div className="mt-4 flex flex-col gap-5">
                <Stepper
                  label="Resume margin"
                  unit="points under the limit"
                  value={settings.resumeMarginPercent}
                  min={1}
                  max={30}
                  step={1}
                  disabled={!editable || !settings.enabled}
                  onChange={(resumeMarginPercent) => void save({ resumeMarginPercent })}
                />
                <Stepper
                  label="CPU over the limit for"
                  unit="seconds before pausing"
                  value={settings.sustainSeconds}
                  min={15}
                  max={300}
                  step={15}
                  disabled={!editable || !settings.enabled}
                  onChange={(sustainSeconds) => void save({ sustainSeconds })}
                />
              </div>
            </details>
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive mt-2 text-xs">
            {error}
          </p>
        )}
      </SettingsSection>
    </div>
  )
}

function Meter({
  icon: Icon,
  label,
  percent,
  limit,
  detail,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  percent: number | null
  limit: number | null
  detail: string | null
}) {
  const over = percent !== null && limit !== null && percent >= limit
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 text-sm">
        <Icon className="text-muted-foreground size-3.5" />
        <span>{label}</span>
        <span className={cn("ml-auto font-mono text-xs tabular-nums", over && "text-warning")}>
          {percent === null ? "—" : `${percent.toFixed(0)}%`}
        </span>
        {detail && <span className="text-muted-foreground text-xs">{detail}</span>}
      </div>
      <div
        className="bg-muted relative h-2 overflow-hidden rounded-full"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <div
          className={cn("h-full rounded-full transition-[width] duration-500", over ? "bg-warning" : "bg-primary")}
          style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }}
        />
        {limit !== null && (
          <div className="bg-foreground/60 absolute inset-y-0 w-0.5" style={{ left: `${limit}%` }} title={`Limit ${limit}%`} />
        )}
      </div>
      {percent === null && <p className="text-muted-foreground text-xs">No figures on this system yet.</p>}
    </div>
  )
}

/** A number that commits on blur or Enter, with − and + beside it. */
function Stepper({
  label,
  unit,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
}: {
  label: string
  unit: string
  value: number
  min: number
  max: number
  step: number
  disabled: boolean
  onChange: (value: number) => void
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
    "text-muted-foreground hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors disabled:opacity-40"
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span>{label}</span>
      <div className="flex items-center gap-2">
        <div className="bg-muted/40 inline-flex items-center rounded-lg border p-0.5">
          <button type="button" aria-label={`Lower ${label}`} disabled={disabled || value <= min} onClick={() => choose(value - step)} className={button}>
            <MinusIcon className="size-3.5" />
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
            className="bg-background h-7 w-14 rounded-md text-center font-mono text-xs shadow-sm outline-hidden disabled:opacity-60 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <button type="button" aria-label={`Raise ${label}`} disabled={disabled || value >= max} onClick={() => choose(value + step)} className={button}>
            <PlusIcon className="size-3.5" />
          </button>
        </div>
        <span className="text-muted-foreground w-36 text-xs">{unit}</span>
      </div>
    </div>
  )
}

function formatCores(cores: number): string {
  const n = Number.isInteger(cores) ? String(cores) : cores.toFixed(1)
  return `${n} ${cores === 1 ? "core" : "cores"}`
}

function formatBytes(bytes: number): string {
  const gb = bytes / 1024 ** 3
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`
}
