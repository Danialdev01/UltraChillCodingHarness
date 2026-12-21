"use client"

import * as React from "react"
import { CheckIcon, Loader2Icon, PlayIcon, PlusIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { runSessionTimer, setSessionTimer, type AgentAccount, type SessionTimer } from "@/lib/providers-api"
import { cn } from "@/lib/utils"

/**
 * The session starter: at each starter time the harness sends a single "." on
 * the accounts that starter includes, so the plan's five-hour session window
 * starts then and resets five hours later. Someone starting work at 10:00 who
 * starts it at 06:00 gets a fresh window at 11:00 instead of running out at 15:00.
 *
 * The editor is a list of starter times, each with its days and accounts. On
 * the server the schedule is still a cron per account (`session-warmup.ts`):
 * one `M H * * D` expression per starter that includes it, joined by `;`. An
 * account whose cron cannot be read as starters keeps it until replaced.
 */

const WINDOW_HOURS = 5
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
/** Monday first, the way a working week reads. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const
const WEEKDAYS = [1, 2, 3, 4, 5]
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const DEFAULT_TIME = "06:00"

/** A starter time: when, on which weekdays (Sunday at 0), for which accounts. */
export interface Starter {
  time: string
  days: number[]
  accounts: string[]
}

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

/** Weekdays a `dow` field names, or null when it is not a plain list or range. */
function daysOf(dow: string): number[] | null {
  if (dow === "*") return [...EVERY_DAY]
  const days = new Set<number>()
  for (const part of dow.split(",")) {
    const range = /^(\d)(?:-(\d))?$/.exec(part)
    if (!range) return null
    const from = Number(range[1])
    const to = range[2] === undefined ? from : Number(range[2])
    if (from > to || to > 7) return null
    for (let d = from; d <= to; d++) days.add(d % 7)
  }
  return [...days].sort((a, b) => a - b)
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

/** One `M H * * D` expression as a time and its days, or null when it says more. */
function partOf(part: string): { time: string; days: number[] } | null {
  const fields = part.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string]
  if (!/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(h) || dom !== "*" || mon !== "*") return null
  if (Number(m) > 59 || Number(h) > 23) return null
  const days = daysOf(dow)
  if (!days || days.length === 0) return null
  return { time: `${pad(Number(h))}:${pad(Number(m))}`, days }
}

/**
 * Accounts' crons as starter times: expressions with the same time and days,
 * on any account, are one starter. `custom` lists the accounts whose cron says
 * more than starters can (steps, days of the month), left as they are.
 */
export function startersOf(accounts: { id: string; cron: string | null }[]): { starters: Starter[]; custom: string[] } {
  const byKey = new Map<string, Starter>()
  const custom: string[] = []
  for (const account of accounts) {
    if (!account.cron) continue
    const parts = account.cron.split(";").map((p) => p.trim()).filter(Boolean)
    const parsed = parts.map(partOf)
    if (parsed.some((p) => p === null)) {
      custom.push(account.id)
      continue
    }
    for (const part of parsed as { time: string; days: number[] }[]) {
      const key = `${part.time}|${dowOf(part.days)}`
      const starter = byKey.get(key) ?? { time: part.time, days: part.days, accounts: [] }
      if (!starter.accounts.includes(account.id)) starter.accounts.push(account.id)
      byKey.set(key, starter)
    }
  }
  const starters = [...byKey.values()].sort((a, b) => a.time.localeCompare(b.time) || dowOf(a.days).localeCompare(dowOf(b.days)))
  return { starters, custom }
}

/** An account's cron from the starters that include it; null when none does. */
export function cronFor(starters: Starter[], accountId: string): string | null {
  const parts: string[] = []
  for (const starter of starters) {
    if (!starter.accounts.includes(accountId) || starter.days.length === 0 || !starter.time) continue
    const [h, m] = starter.time.split(":").map(Number)
    const part = `${m ?? 0} ${h ?? 0} * * ${dowOf(starter.days)}`
    if (!parts.includes(part)) parts.push(part)
  }
  return parts.length ? parts.join("; ") : null
}

function addHours(time: string, hours: number): string {
  const [h, m] = time.split(":").map(Number)
  return `${pad(((h ?? 0) + hours) % 24)}:${pad(m ?? 0)}`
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

/** The timezone most scheduled accounts use, else the browser's. */
function sharedZone(accounts: StarterAccount[]): string {
  const counts = new Map<string, number>()
  for (const a of accounts) {
    const tz = a.sessionTimer.cron ? a.sessionTimer.timezone : null
    if (tz) counts.set(tz, (counts.get(tz) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? browserZone()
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

type StarterAccount = AgentAccount & { provider: "claude" | "codex"; sessionTimer: SessionTimer }

/**
 * Settings → AI providers' "Session starter" section: starter times, each
 * with its days and the Claude Code and Codex accounts it starts.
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
    (a): a is StarterAccount => (a.provider === "claude" || a.provider === "codex") && a.sessionTimer !== null,
  )
  const Heading = workspaceId ? "h3" : "h2"
  // The editor starts again from what the server has whenever a schedule changes there.
  const signature = list.map((a) => `${a.id}=${a.sessionTimer.cron ?? ""}@${a.sessionTimer.timezone ?? ""}`).join("|")

  return (
    <section aria-labelledby="session-starter-heading" className="flex w-full flex-col gap-3">
      <div>
        <Heading id="session-starter-heading" className={cn("font-semibold", workspaceId ? "text-sm" : "text-base")}>
          Session starter
        </Heading>
        <p className="text-muted-foreground mt-1 max-w-[560px] text-xs leading-relaxed">
          At each starter time the harness sends a single <code className="font-mono">.</code> on the accounts you pick,
          so their {WINDOW_HOURS}-hour session window starts early. Start at 06:00 and the window is fresh again at 11:00.
        </p>
      </div>

      {accounts === null ? (
        <p className="bg-card text-muted-foreground rounded-[10px] border px-5 py-4 text-sm">Loading accounts…</p>
      ) : list.length === 0 ? (
        <p className="bg-card text-muted-foreground rounded-[10px] border px-5 py-4 text-sm">
          Sign in to Claude Code or Codex above to schedule a session start.
        </p>
      ) : (
        <>
          <StarterEditor key={signature} accounts={list} workspaceId={workspaceId} readOnly={readOnly} onChanged={onChanged} />
          <AccountStatus accounts={list} workspaceId={workspaceId} readOnly={readOnly} onChanged={onChanged} />
        </>
      )}
    </section>
  )
}

type Draft = Starter & { key: number }

function StarterEditor({
  accounts,
  workspaceId,
  readOnly,
  onChanged,
}: {
  accounts: StarterAccount[]
  workspaceId?: string
  readOnly: boolean
  onChanged: () => void
}) {
  const initial = React.useMemo(
    () => startersOf(accounts.map((a) => ({ id: a.id, cron: a.sessionTimer.cron }))),
    [accounts],
  )
  const nextKey = React.useRef(0)
  const withKey = (s: Starter): Draft => ({ ...s, key: nextKey.current++ })
  const [starters, setStarters] = React.useState<Draft[]>(() => initial.starters.map(withKey))
  const initialZone = React.useMemo(() => sharedZone(accounts), [accounts])
  const [timezone, setTimezone] = React.useState(initialZone)
  /** Accounts with a custom cron the person chose to replace with starters. */
  const [replaced, setReplaced] = React.useState<string[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const zoneList = React.useMemo(() => zones(timezone), [timezone])

  const editable = accounts.filter((a) => !initial.custom.includes(a.id) || replaced.includes(a.id))
  const custom = accounts.filter((a) => initial.custom.includes(a.id) && !replaced.includes(a.id))

  /** What saving would write, for each account it changes. */
  const changes = editable.flatMap((a) => {
    const cron = cronFor(starters, a.id)
    const before = a.sessionTimer
    const same = cron === (before.cron ?? null) && (cron === null || before.timezone === timezone)
    return same ? [] : [{ account: a, value: cron ? { cron, timezone } : null }]
  })
  const incomplete = starters.some((s) => !s.time || s.days.length === 0 || s.accounts.length === 0)
  const dirty = changes.length > 0 || starters.length !== initial.starters.length || replaced.length > 0

  function update(key: number, patch: Partial<Starter>) {
    setStarters((list) => list.map((s) => (s.key === key ? { ...s, ...patch } : s)))
  }

  function add() {
    const last = starters.at(-1)
    setStarters((list) => [
      ...list,
      withKey({
        time: last ? addHours(last.time, WINDOW_HOURS) : DEFAULT_TIME,
        days: last ? [...last.days] : [...WEEKDAYS],
        accounts: editable.map((a) => a.id),
      }),
    ])
  }

  function reset() {
    setStarters(initial.starters.map(withKey))
    setTimezone(initialZone)
    setReplaced([])
    setError(null)
  }

  async function save() {
    setBusy(true)
    setError(null)
    const results = await Promise.allSettled(changes.map((c) => setSessionTimer(c.account.id, c.value, workspaceId)))
    setBusy(false)
    const failures = results.flatMap((r, i) =>
      r.status === "rejected" ? [`${changes[i]!.account.label}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`] : [],
    )
    // A reload starts the editor again, so it waits until nothing failed.
    if (failures.length) setError(failures.join(" · "))
    else onChanged()
  }

  return (
    <form
      className="bg-card rounded-[10px] border"
      onSubmit={(e) => {
        e.preventDefault()
        if (!incomplete) void save()
      }}
    >
      {starters.length === 0 ? (
        <p className="text-muted-foreground px-5 py-4 text-sm">No starter times yet.</p>
      ) : (
        <ol aria-label="Starter times">
          {starters.map((starter, i) => (
            <StarterCard
              key={starter.key}
              index={i}
              starter={starter}
              accounts={editable}
              readOnly={readOnly}
              onChange={(patch) => update(starter.key, patch)}
              onRemove={() => setStarters((list) => list.filter((s) => s.key !== starter.key))}
            />
          ))}
        </ol>
      )}

      {custom.length > 0 && (
        <div className="border-t px-5 py-3 text-xs">
          {custom.map((a) => (
            <p key={a.id} className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-foreground">{a.label}</span> keeps its custom cron
              <code className="bg-muted rounded px-1 font-mono">{a.sessionTimer.cron}</code>
              {!readOnly && (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto px-0 text-xs"
                  onClick={() => setReplaced((r) => [...r, a.id])}
                >
                  Use starter times instead
                </Button>
              )}
            </p>
          ))}
        </div>
      )}

      {!readOnly && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5 border-t px-5 py-3">
          <Button type="button" variant="outline" size="sm" onClick={add} disabled={editable.length === 0}>
            <PlusIcon />
            Add starter time
          </Button>
          <label className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">Timezone</span>
            <select
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className="border-input bg-background h-7 max-w-48 rounded-md border px-2 text-xs"
            >
              {zoneList.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </label>
          <div className="ml-auto flex items-center gap-1.5">
            {dirty && (
              <Button type="button" variant="ghost" size="sm" onClick={reset} disabled={busy}>
                Discard
              </Button>
            )}
            <Button type="submit" size="sm" disabled={!dirty || incomplete || busy}>
              {busy ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
              Save
            </Button>
          </div>
          {incomplete && (
            <p className="text-muted-foreground w-full text-xs">Each starter time needs a time, a day and an account.</p>
          )}
          {error && <p className="text-destructive w-full text-sm">{error}</p>}
        </div>
      )}
    </form>
  )
}

/** One toggle in a chip group: a real checkbox, drawn as a pill. */
function Chip({
  checked,
  disabled,
  onChange,
  children,
  title,
}: {
  checked: boolean
  disabled?: boolean
  onChange: (on: boolean) => void
  children: React.ReactNode
  title?: string
}) {
  return (
    <label
      title={title}
      className={cn(
        // relative: the sr-only checkbox is absolutely positioned, so it must sit
        // inside the chip. Otherwise its box lands on <main>, and focusing it
        // scrolls <main> (overflow hidden) instead of the page, cutting off the view.
        "relative inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs select-none transition-colors",
        "has-focus-visible:ring-ring/50 has-focus-visible:ring-[3px] has-disabled:pointer-events-none has-disabled:opacity-60",
        checked ? "border-foreground/80 bg-foreground text-background" : "bg-background text-muted-foreground hover:text-foreground",
      )}
    >
      <input type="checkbox" className="sr-only" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  )
}

function StarterCard({
  index,
  starter,
  accounts,
  readOnly,
  onChange,
  onRemove,
}: {
  index: number
  starter: Draft
  accounts: StarterAccount[]
  readOnly: boolean
  onChange: (patch: Partial<Starter>) => void
  onRemove: () => void
}) {
  const id = `starter-${starter.key}`
  const toggle = (list: number[] | string[], value: number | string, on: boolean) =>
    on ? [...new Set([...list, value])] : list.filter((v) => v !== value)
  const sameDays = (days: number[]) => [...starter.days].sort().join() === [...days].sort().join()

  return (
    <li className={cn("grid gap-3 px-5 py-4 sm:grid-cols-[9rem_1fr]", index > 0 && "border-t")}>
      <div className="flex items-start justify-between gap-2 sm:flex-col sm:justify-start">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-time`} className="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">
            Starter time {index + 1}
          </label>
          <Input
            id={`${id}-time`}
            type="time"
            required
            value={starter.time}
            disabled={readOnly}
            onChange={(e) => onChange({ time: e.target.value })}
            className="h-9 w-32 font-mono text-base tabular-nums"
          />
          {starter.time && (
            <span className="text-muted-foreground text-xs">window resets {addHours(starter.time, WINDOW_HOURS)}</span>
          )}
        </div>
        {!readOnly && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground -ml-2 sm:mt-1"
            onClick={onRemove}
            aria-label={`Remove starter time ${index + 1}`}
          >
            <Trash2Icon />
            Remove
          </Button>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-3">
        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-muted-foreground mb-1.5 flex w-full items-center gap-2 text-[11px] font-medium tracking-wide uppercase">
            Days
            {!readOnly && (
              <span className="ml-auto flex gap-2 font-normal tracking-normal normal-case">
                <button
                  type="button"
                  className={cn("hover:text-foreground", sameDays(WEEKDAYS) && "text-foreground")}
                  onClick={() => onChange({ days: [...WEEKDAYS] })}
                >
                  Weekdays
                </button>
                <button
                  type="button"
                  className={cn("hover:text-foreground", sameDays(EVERY_DAY) && "text-foreground")}
                  onClick={() => onChange({ days: [...EVERY_DAY] })}
                >
                  Every day
                </button>
              </span>
            )}
          </legend>
          <div className="flex flex-wrap gap-1.5">
            {WEEK_ORDER.map((d) => (
              <Chip
                key={d}
                checked={starter.days.includes(d)}
                disabled={readOnly}
                onChange={(on) => onChange({ days: toggle(starter.days, d, on) as number[] })}
              >
                <span className="w-7 text-center">{DAYS[d]}</span>
              </Chip>
            ))}
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-muted-foreground mb-1.5 text-[11px] font-medium tracking-wide uppercase">AI accounts</legend>
          <div className="flex flex-wrap gap-1.5">
            {accounts.map((a) => (
              <Chip
                key={a.id}
                checked={starter.accounts.includes(a.id)}
                disabled={readOnly}
                title={`${a.label} · ${HARNESS[a.provider].name}`}
                onChange={(on) => onChange({ accounts: toggle(starter.accounts, a.id, on) as string[] })}
              >
                <span className="font-mono text-[10px] font-semibold">{HARNESS[a.provider].tile}</span>
                <span className="max-w-40 truncate">{a.label}</span>
              </Chip>
            ))}
          </div>
        </fieldset>
      </div>
    </li>
  )
}

/** Each account's last and next run, with a button to send the "." now. */
function AccountStatus({
  accounts,
  workspaceId,
  readOnly,
  onChanged,
}: {
  accounts: StarterAccount[]
  workspaceId?: string
  readOnly: boolean
  onChanged: () => void
}) {
  return (
    <ul aria-label="Accounts" className="flex flex-col gap-1">
      {accounts.map((a) => (
        <StatusRow key={a.id} account={a} workspaceId={workspaceId} readOnly={readOnly} onChanged={onChanged} />
      ))}
    </ul>
  )
}

function StatusRow({
  account,
  workspaceId,
  readOnly,
  onChanged,
}: {
  account: StarterAccount
  workspaceId?: string
  readOnly: boolean
  onChanged: () => void
}) {
  const [running, setRunning] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const timer = account.sessionTimer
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
    <li className="px-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-foreground font-medium">{account.label}</span>
        <span className="text-muted-foreground">{harness.name}</span>
        <span className="text-muted-foreground">
          · {timer.cron ? (timer.nextRunAt ? `next ${when(timer.nextRunAt)}` : "scheduled") : "no starter"}
        </span>
        {timer.lastRunAt && (
          <span
            className={cn("inline-flex items-center gap-1", failed ? "text-warning" : "text-muted-foreground")}
            title={timer.lastError ?? undefined}
          >
            · {failed ? <TriangleAlertIcon className="size-3" aria-hidden /> : <CheckIcon className="size-3" aria-hidden />}
            {failed ? `failed ${when(timer.lastRunAt)}` : `ran ${when(timer.lastRunAt)}`}
          </span>
        )}
        {!readOnly && (
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground ml-auto"
            onClick={() => void run()}
            disabled={running}
            title="Send the . now"
          >
            {running ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
            Start now
          </Button>
        )}
      </div>
      {failed && timer.lastError && <p className="text-warning mt-0.5">{timer.lastError}</p>}
      {error && <p className="text-destructive mt-0.5">{error}</p>}
    </li>
  )
}
