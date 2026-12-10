"use client"

import * as React from "react"
import { AlarmClockIcon, CheckIcon, Loader2Icon, PlayIcon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { runSessionTimer, setSessionTimer, type SessionTimer } from "@/lib/providers-api"
import { cn } from "@/lib/utils"

/**
 * An account's session timer: a cron schedule at which the harness sends one
 * small prompt on the account, so the plan's five-hour session window starts
 * then and resets five hours later. Someone starting work at 09:00 who fires
 * it at 06:00 gets a fresh window at 11:00 instead of running out at 14:00.
 *
 * The editor speaks in a time and weekdays; a schedule those cannot say
 * opens as the raw cron expression.
 */

const WINDOW_HOURS = 5
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

interface Simple {
  time: string
  days: number[]
}

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

/** `M H * * D` as a time and weekdays, or null when it says more than that. */
export function simpleOf(cron: string): Simple | null {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [m, h, dom, mon, dow] = parts as [string, string, string, string, string]
  if (!/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(h) || dom !== "*" || mon !== "*") return null
  const days = new Set<number>()
  if (dow === "*") for (let d = 0; d < 7; d++) days.add(d)
  else {
    for (const part of dow.split(",")) {
      const range = /^(\d)(?:-(\d))?$/.exec(part)
      if (!range) return null
      const from = Number(range[1])
      const to = range[2] === undefined ? from : Number(range[2])
      if (from > to || to > 7) return null
      for (let d = from; d <= to; d++) days.add(d % 7)
    }
  }
  return { time: `${pad(Number(h))}:${pad(Number(m))}`, days: [...days].sort((a, b) => a - b) }
}

/** A time and weekdays as cron: runs of days as ranges, every day as `*`. */
export function cronOf(simple: Simple): string {
  const [h, m] = simple.time.split(":").map(Number)
  const days = [...new Set(simple.days)].sort((a, b) => a - b)
  let dow = "*"
  if (days.length < 7) {
    const runs: string[] = []
    for (let i = 0; i < days.length; ) {
      let j = i
      while (j + 1 < days.length && days[j + 1] === days[j]! + 1) j++
      runs.push(j - i >= 2 ? `${days[i]}-${days[j]}` : days.slice(i, j + 1).join(","))
      i = j + 1
    }
    dow = runs.join(",")
  }
  return `${m ?? 0} ${h ?? 0} * * ${dow}`
}

function daysLabel(days: number[]): string {
  if (days.length === 7) return "Every day"
  if (days.join() === "1,2,3,4,5") return "Weekdays"
  if (days.join() === "0,6") return "Weekends"
  return days.map((d) => DAYS[d]).join(", ")
}

function addHours(time: string, hours: number): string {
  const [h, m] = time.split(":").map(Number)
  return `${pad(((h ?? 0) + hours) % 24)}:${pad(m ?? 0)}`
}

/** What a schedule says, in words. */
export function describeTimer(timer: SessionTimer): string | null {
  if (!timer.cron) return null
  const simple = simpleOf(timer.cron)
  if (!simple) return `Cron ${timer.cron}`
  return `${daysLabel(simple.days)} at ${simple.time}, resets ${addHours(simple.time, WINDOW_HOURS)}`
}

function when(iso: string): string {
  const date = new Date(iso)
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  return date.toLocaleString(undefined, sameDay ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" })
}

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

function zones(current: string): string[] {
  let all: string[] = []
  try {
    all = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? []
  } catch {
    all = []
  }
  return all.includes(current) ? all : [current, ...all]
}

/** The one-line summary under an account, with "Start now" beside it. */
export function SessionTimerLine({
  timer,
  onEdit,
  onRun,
  running,
  readOnly,
}: {
  timer: SessionTimer
  onEdit: () => void
  onRun: () => void
  running: boolean
  readOnly: boolean
}) {
  const summary = describeTimer(timer)
  if (!summary) return null
  const failed = timer.lastOk === false
  return (
    <div className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 pl-10 text-xs">
      <AlarmClockIcon className="size-3.5 shrink-0" aria-hidden />
      <button
        type="button"
        onClick={onEdit}
        disabled={readOnly}
        className="text-foreground underline-offset-2 hover:underline disabled:no-underline"
      >
        {summary}
      </button>
      {timer.timezone && <span>({timer.timezone})</span>}
      {timer.nextRunAt && <span>· next {when(timer.nextRunAt)}</span>}
      {timer.lastRunAt && (
        <span className={cn("inline-flex items-center gap-1", failed && "text-warning")} title={timer.lastError ?? undefined}>
          · {failed ? <TriangleAlertIcon className="size-3" aria-hidden /> : <CheckIcon className="size-3" aria-hidden />}
          {failed ? `failed ${when(timer.lastRunAt)}: ${timer.lastError ?? "unknown error"}` : `ran ${when(timer.lastRunAt)}`}
        </span>
      )}
      {!readOnly && (
        <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={onRun} disabled={running}>
          {running ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
          Start now
        </Button>
      )}
    </div>
  )
}

/** Sets an account's schedule: a time and weekdays, or a cron expression. */
export function SessionTimerEditor({
  accountId,
  timer,
  workspaceId,
  onDone,
}: {
  accountId: string
  timer: SessionTimer
  workspaceId?: string
  onDone: (changed: boolean) => void
}) {
  const initialSimple = timer.cron ? simpleOf(timer.cron) : { time: "06:00", days: [1, 2, 3, 4, 5] }
  const [advanced, setAdvanced] = React.useState(initialSimple === null)
  const [simple, setSimple] = React.useState<Simple>(initialSimple ?? { time: "06:00", days: [1, 2, 3, 4, 5] })
  const [cron, setCron] = React.useState(timer.cron ?? cronOf(simple))
  const [timezone, setTimezone] = React.useState(timer.timezone ?? browserZone())
  const [busy, setBusy] = React.useState<"save" | "off" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const zoneList = React.useMemo(() => zones(timezone), [timezone])
  const expression = advanced ? cron : cronOf(simple)

  async function save(value: { cron: string; timezone: string } | null) {
    setBusy(value ? "save" : "off")
    setError(null)
    try {
      await setSessionTimer(accountId, value, workspaceId)
      onDone(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  function toggleDay(day: number) {
    setSimple((s) => ({ ...s, days: s.days.includes(day) ? s.days.filter((d) => d !== day) : [...s.days, day] }))
  }

  return (
    <form
      className="mt-3 ml-10 flex flex-col gap-3 rounded-lg border border-dashed px-3.5 py-3"
      onSubmit={(e) => {
        e.preventDefault()
        void save({ cron: expression, timezone })
      }}
    >
      <div>
        <p className="text-sm font-medium">Session timer</p>
        <p className="text-muted-foreground mt-0.5 text-xs">
          At these times the harness sends one short prompt on this account, so its {WINDOW_HOURS}-hour session window
          starts then and resets {WINDOW_HOURS} hours later. Each run uses a little of the plan.
        </p>
      </div>

      {advanced ? (
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">Cron expression (minute hour day month weekday)</span>
          <Input
            value={cron}
            onChange={(e) => setCron(e.target.value)}
            className="h-8 w-56 font-mono text-sm"
            spellCheck={false}
            aria-describedby="session-timer-cron-help"
          />
          <span id="session-timer-cron-help" className="text-muted-foreground">
            e.g. <code className="font-mono">0 6 * * 1-5</code> is 06:00 on weekdays. At most once an hour.
          </span>
        </label>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">At</span>
            <Input
              type="time"
              required
              value={simple.time}
              onChange={(e) => setSimple((s) => ({ ...s, time: e.target.value }))}
              className="h-8 w-28 text-sm"
            />
          </label>
          <fieldset className="flex items-center gap-1">
            <legend className="sr-only">Days</legend>
            {[1, 2, 3, 4, 5, 6, 0].map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={simple.days.includes(d)}
                onClick={() => toggleDay(d)}
                className={cn(
                  "h-7 w-9 rounded-md border text-xs transition-colors",
                  simple.days.includes(d)
                    ? "bg-foreground text-background border-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {DAYS[d]}
              </button>
            ))}
          </fieldset>
          {simple.time && simple.days.length > 0 && (
            <span className="text-muted-foreground text-xs">
              window resets {addHours(simple.time, WINDOW_HOURS)}
            </span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground">Timezone</span>
          <select
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            className="border-input bg-background h-8 max-w-56 rounded-md border px-2 text-sm"
          >
            {zoneList.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
        </label>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto px-1 text-xs"
          onClick={() => {
            if (!advanced) setCron(cronOf(simple))
            else {
              const parsed = simpleOf(cron)
              if (parsed) setSimple(parsed)
            }
            setAdvanced(!advanced)
          }}
        >
          {advanced ? "Pick a time instead" : "Use a cron expression"}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy !== null || (!advanced && simple.days.length === 0)}>
          {busy === "save" ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
          Save schedule
        </Button>
        {timer.cron && (
          <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void save(null)}>
            {busy === "off" && <Loader2Icon className="animate-spin" />}
            Turn off
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => onDone(false)}>
          Cancel
        </Button>
        {!advanced && <code className="text-muted-foreground ml-auto font-mono text-xs">{expression}</code>}
      </div>
      {error && <p className="text-destructive text-sm">{error}</p>}
    </form>
  )
}

/** Fires the timer now, reporting failure through `onError`. */
export async function startSessionNow(accountId: string, workspaceId?: string): Promise<string | null> {
  const result = await runSessionTimer(accountId, workspaceId)
  return result.ok ? null : (result.error ?? "The session timer could not start a session.")
}
