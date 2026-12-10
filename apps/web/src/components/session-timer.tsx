"use client"

import * as React from "react"
import { AlarmClockIcon, CheckIcon, Loader2Icon, PencilIcon, PlayIcon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { runSessionTimer, setSessionTimer, type AgentAccount, type SessionTimer } from "@/lib/providers-api"
import { cn } from "@/lib/utils"

/**
 * The session starter: per account, a time for each day of the week at which
 * the harness sends a single "." on that account, so the plan's five-hour
 * session window starts then and resets five hours later. Someone starting
 * work at 10:00 who starts it at 06:00 gets a fresh window at 11:00 instead of
 * running out at 15:00.
 *
 * On the server the schedule is cron (`session-warmup.ts`): one expression
 * per distinct time, joined by `;`. The editor speaks in a time per weekday;
 * a schedule that cannot be said that way opens as the raw cron.
 */

const WINDOW_HOURS = 5
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
/** Monday first, the way a working week reads. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const
const DEFAULT_TIME = "06:00"

/** A time ("HH:MM") per weekday, Sunday at 0; null is off that day. */
export type Week = (string | null)[]

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

function emptyWeek(): Week {
  return [null, null, null, null, null, null, null]
}

/** Weekdays a `dow` field names, or null when it is not a plain list or range. */
function daysOf(dow: string): number[] | null {
  if (dow === "*") return [0, 1, 2, 3, 4, 5, 6]
  const days = new Set<number>()
  for (const part of dow.split(",")) {
    const range = /^(\d)(?:-(\d))?$/.exec(part)
    if (!range) return null
    const from = Number(range[1])
    const to = range[2] === undefined ? from : Number(range[2])
    if (from > to || to > 7) return null
    for (let d = from; d <= to; d++) days.add(d % 7)
  }
  return [...days]
}

/**
 * `M H * * D; …` as a time per weekday, or null when the schedule says more
 * than that (steps, days of the month, two times on one day).
 */
export function weekOf(cron: string): Week | null {
  const week = emptyWeek()
  const parts = cron.split(";").map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return null
  for (const part of parts) {
    const fields = part.split(/\s+/)
    if (fields.length !== 5) return null
    const [m, h, dom, mon, dow] = fields as [string, string, string, string, string]
    if (!/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(h) || dom !== "*" || mon !== "*") return null
    if (Number(m) > 59 || Number(h) > 23) return null
    const days = daysOf(dow)
    if (!days) return null
    const time = `${pad(Number(h))}:${pad(Number(m))}`
    for (const d of days) {
      if (week[d] !== null) return null
      week[d] = time
    }
  }
  return week
}

/** Weekdays as a cron `dow` field: runs of three or more as ranges, all seven as `*`. */
function dowOf(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  if (sorted.length === 7) return "*"
  const runs: string[] = []
  for (let i = 0; i < sorted.length; ) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++
    runs.push(j - i >= 2 ? `${sorted[i]}-${sorted[j]}` : sorted.slice(i, j + 1).join(","))
    i = j + 1
  }
  return runs.join(",")
}

/** Days that share a time, in the order the times first appear in the week. */
function groups(week: Week): { time: string; days: number[] }[] {
  const byTime = new Map<string, number[]>()
  for (const d of WEEK_ORDER) {
    const time = week[d]
    if (!time) continue
    byTime.set(time, [...(byTime.get(time) ?? []), d])
  }
  return [...byTime].map(([time, days]) => ({ time, days }))
}

/** A time per weekday as cron: one expression per distinct time. Empty when every day is off. */
export function cronOfWeek(week: Week): string {
  return groups(week)
    .map(({ time, days }) => {
      const [h, m] = time.split(":").map(Number)
      return `${m ?? 0} ${h ?? 0} * * ${dowOf(days)}`
    })
    .join("; ")
}

function daysLabel(days: number[]): string {
  const key = [...days].sort((a, b) => a - b).join()
  if (key === "0,1,2,3,4,5,6") return "Every day"
  if (key === "1,2,3,4,5") return "Mon–Fri"
  if (key === "0,6") return "Sat, Sun"
  // Monday-first runs of three or more read as a range.
  const order = WEEK_ORDER.filter((d) => days.includes(d))
  const out: string[] = []
  for (let i = 0; i < order.length; ) {
    let j = i
    while (j + 1 < order.length && WEEK_ORDER.indexOf(order[j + 1]!) === WEEK_ORDER.indexOf(order[j]!) + 1) j++
    out.push(j - i >= 2 ? `${DAYS[order[i]!]}–${DAYS[order[j]!]}` : order.slice(i, j + 1).map((d) => DAYS[d]).join(", "))
    i = j + 1
  }
  return out.join(", ")
}

function addHours(time: string, hours: number): string {
  const [h, m] = time.split(":").map(Number)
  return `${pad(((h ?? 0) + hours) % 24)}:${pad(m ?? 0)}`
}

/** What a schedule says, in words; null when none is set. */
export function describeTimer(timer: SessionTimer): string | null {
  if (!timer.cron) return null
  const week = weekOf(timer.cron)
  if (!week) return `Cron ${timer.cron}`
  return groups(week)
    .map(({ time, days }) => `${daysLabel(days)} ${time}`)
    .join(" · ")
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

/** Fires the starter now; resolves with the reason it failed, or null. */
export async function startSessionNow(accountId: string, workspaceId?: string): Promise<string | null> {
  const result = await runSessionTimer(accountId, workspaceId)
  return result.ok ? null : (result.error ?? "The session starter could not start a session.")
}

const HARNESS: Record<"claude" | "codex", { name: string; tile: string }> = {
  claude: { name: "Claude Code", tile: "CC" },
  codex: { name: "Codex", tile: "Cx" },
}

/**
 * Settings → AI providers' "Session starter" section: every Claude Code and
 * Codex account, each with its own weekly times.
 */
export function SessionStarterSection({
  accounts,
  workspaceId,
  readOnly,
  onChanged,
}: {
  accounts: AgentAccount[] | null
  workspaceId?: string
  readOnly: boolean
  onChanged: () => void
}) {
  const list = (accounts ?? []).filter(
    (a): a is AgentAccount & { provider: "claude" | "codex"; sessionTimer: SessionTimer } =>
      (a.provider === "claude" || a.provider === "codex") && a.sessionTimer !== null,
  )
  const Heading = workspaceId ? "h3" : "h2"

  return (
    <section aria-labelledby="session-starter-heading" className="flex w-full flex-col gap-3">
      <div>
        <Heading id="session-starter-heading" className={cn("font-semibold", workspaceId ? "text-sm" : "text-base")}>
          Session starter
        </Heading>
        <p className="text-muted-foreground mt-1 max-w-[560px] text-xs leading-relaxed">
          At the times you set, the harness sends a single <code className="font-mono">.</code> on that account so its{" "}
          {WINDOW_HOURS}-hour session window starts early. Start it at 06:00 and the window is fresh again at 11:00.
          Each day can have its own time, and each account its own week.
        </p>
      </div>

      <div className="bg-card rounded-[10px] border">
        {accounts === null ? (
          <p className="text-muted-foreground px-5 py-4 text-sm">Loading accounts…</p>
        ) : list.length === 0 ? (
          <p className="text-muted-foreground px-5 py-4 text-sm">
            Sign in to Claude Code or Codex above to schedule a session start.
          </p>
        ) : (
          <ul>
            {list.map((account, i) => (
              <StarterRow
                key={account.id}
                account={account}
                first={i === 0}
                workspaceId={workspaceId}
                readOnly={readOnly}
                onChanged={onChanged}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

function StarterRow({
  account,
  first,
  workspaceId,
  readOnly,
  onChanged,
}: {
  account: AgentAccount & { provider: "claude" | "codex"; sessionTimer: SessionTimer }
  first: boolean
  workspaceId?: string
  readOnly: boolean
  onChanged: () => void
}) {
  const [editing, setEditing] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const timer = account.sessionTimer
  const summary = describeTimer(timer)
  const failed = timer.lastOk === false
  const harness = HARNESS[account.provider]

  async function run() {
    setRunning(true)
    setError(null)
    try {
      const failure = await startSessionNow(account.id, workspaceId)
      if (failure) setError(failure)
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRunning(false)
    }
  }

  return (
    <li className={cn("px-5 py-3.5", !first && "border-t")}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          aria-hidden
          className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-lg border text-[11px] font-semibold tracking-tight"
        >
          {harness.tile}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">
            {account.label}
            <span className="text-muted-foreground font-normal"> · {harness.name}</span>
          </p>
          <p className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs">
            {summary ? (
              <>
                <AlarmClockIcon className="size-3.5 shrink-0" aria-hidden />
                <span className="text-foreground">{summary}</span>
                {timer.timezone && <span>({timer.timezone})</span>}
                {timer.nextRunAt && <span>· next {when(timer.nextRunAt)}</span>}
              </>
            ) : (
              <span>Off</span>
            )}
            {timer.lastRunAt && (
              <span
                className={cn("inline-flex items-center gap-1", failed && "text-warning")}
                title={timer.lastError ?? undefined}
              >
                ·{" "}
                {failed ? <TriangleAlertIcon className="size-3" aria-hidden /> : <CheckIcon className="size-3" aria-hidden />}
                {failed ? `failed ${when(timer.lastRunAt)}` : `ran ${when(timer.lastRunAt)}`}
              </span>
            )}
          </p>
        </div>
        {!readOnly && !editing && (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="ghost" size="sm" onClick={() => void run()} disabled={running} title="Send the . now">
              {running ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
              Start now
            </Button>
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              <PencilIcon />
              {summary ? "Edit" : "Set times"}
            </Button>
          </div>
        )}
      </div>
      {failed && timer.lastError && !editing && (
        <p className="text-warning mt-1.5 pl-11 text-xs">{timer.lastError}</p>
      )}
      {error && <p className="text-destructive mt-1.5 pl-11 text-sm">{error}</p>}
      {editing && (
        <WeekEditor
          accountId={account.id}
          timer={timer}
          workspaceId={workspaceId}
          onDone={(changed) => {
            setEditing(false)
            if (changed) onChanged()
          }}
        />
      )}
    </li>
  )
}

/** Sets an account's week: a time per weekday, or raw cron. */
function WeekEditor({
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
  // A new schedule starts as weekdays at 06:00.
  const initialWeek = timer.cron ? weekOf(timer.cron) : [null, DEFAULT_TIME, DEFAULT_TIME, DEFAULT_TIME, DEFAULT_TIME, DEFAULT_TIME, null]
  const [advanced, setAdvanced] = React.useState(initialWeek === null)
  const [week, setWeek] = React.useState<Week>(initialWeek ?? emptyWeek())
  /** The time a day had before it was switched off, so switching it back on keeps it. */
  const [remembered, setRemembered] = React.useState<string[]>(() => (initialWeek ?? emptyWeek()).map((t) => t ?? DEFAULT_TIME))
  const [cron, setCron] = React.useState(timer.cron ?? cronOfWeek(week))
  const [timezone, setTimezone] = React.useState(timer.timezone ?? browserZone())
  const [busy, setBusy] = React.useState<"save" | "off" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const zoneList = React.useMemo(() => zones(timezone), [timezone])
  const expression = advanced ? cron.trim() : cronOfWeek(week)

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

  function setDay(day: number, time: string | null) {
    setWeek((w) => w.map((t, i) => (i === day ? time : t)))
    if (time) setRemembered((r) => r.map((t, i) => (i === day ? time : t)))
  }

  /** Copies the first day that is on to every day that is on. */
  function sameForAll() {
    const first = WEEK_ORDER.map((d) => week[d]).find((t): t is string => Boolean(t))
    if (!first) return
    setWeek((w) => w.map((t) => (t ? first : t)))
  }

  const onCount = week.filter(Boolean).length

  return (
    <form
      className="mt-3 flex flex-col gap-3 rounded-lg border border-dashed px-3.5 py-3 sm:ml-11"
      onSubmit={(e) => {
        e.preventDefault()
        if (!expression) void save(null)
        else void save({ cron: expression, timezone })
      }}
    >
      {advanced ? (
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">Cron expressions, separated by ; (minute hour day month weekday)</span>
          <Textarea
            value={cron}
            onChange={(e) => setCron(e.target.value)}
            rows={2}
            className="font-mono text-sm"
            spellCheck={false}
            aria-describedby={`starter-cron-help-${accountId}`}
          />
          <span id={`starter-cron-help-${accountId}`} className="text-muted-foreground">
            e.g. <code className="font-mono">0 6 * * 1-5; 30 8 * * 0,6</code> is 06:00 on weekdays and 08:30 at the
            weekend. At most once an hour.
          </span>
        </label>
      ) : (
        <fieldset className="flex flex-col">
          <legend className="sr-only">Start time for each day</legend>
          {WEEK_ORDER.map((d) => {
            const time = week[d] ?? null
            const id = `starter-${accountId}-${d}`
            return (
              <div key={d} className="flex h-10 items-center gap-3">
                <Switch
                  id={`${id}-on`}
                  checked={time !== null}
                  onCheckedChange={(on) => setDay(d, on ? (remembered[d] ?? DEFAULT_TIME) : null)}
                  aria-label={`Start a session on ${DAYS[d]}`}
                />
                <label htmlFor={`${id}-on`} className={cn("w-9 text-sm", !time && "text-muted-foreground")}>
                  {DAYS[d]}
                </label>
                {time ? (
                  <>
                    <Input
                      id={`${id}-time`}
                      type="time"
                      required
                      value={time}
                      onChange={(e) => setDay(d, e.target.value || null)}
                      className="h-8 w-28 text-sm"
                      aria-label={`${DAYS[d]} start time`}
                    />
                    <span className="text-muted-foreground text-xs">resets {addHours(time, WINDOW_HOURS)}</span>
                  </>
                ) : (
                  <span className="text-muted-foreground text-xs">Off</span>
                )}
              </div>
            )
          })}
        </fieldset>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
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
        {!advanced && onCount > 1 && (
          <Button type="button" variant="link" size="sm" className="h-auto px-1 text-xs" onClick={sameForAll}>
            Same time every day
          </Button>
        )}
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto px-1 text-xs"
          onClick={() => {
            if (!advanced) setCron(cronOfWeek(week))
            else {
              const parsed = weekOf(cron)
              if (parsed) setWeek(parsed)
              else {
                setError("That cron cannot be shown as a time per day; keep editing it as cron.")
                return
              }
            }
            setError(null)
            setAdvanced(!advanced)
          }}
        >
          {advanced ? "Pick times instead" : "Use cron"}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy !== null || (!expression && !timer.cron)}>
          {busy === "save" ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
          Save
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
        {!advanced && expression && (
          <code className="text-muted-foreground ml-auto font-mono text-xs break-all">{expression}</code>
        )}
      </div>
      {error && <p className="text-destructive text-sm">{error}</p>}
    </form>
  )
}
