"use client"

import * as React from "react"
import { ExternalLinkIcon, Loader2Icon, LogOutIcon, RefreshCwIcon } from "lucide-react"

import { AntigravityMark } from "@/components/icons/harness/antigravity"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  antigravityBlocker,
  cancelAntigravityLogin,
  fetchAntigravityQuota,
  refreshAntigravityQuota,
  signOutAccount,
  startAntigravityLogin,
  submitAntigravityCode,
  type AgentAccount,
  type AntigravityLoginAttempt,
  type AntigravityQuota,
  type ProviderCard,
} from "@/lib/providers-api"
import { formatResetsIn, quotaTone } from "@/lib/quotas"
import { cn } from "@/lib/utils"

/**
 * The Antigravity pilot in the browser (plan11): its Settings rows -- the
 * operator's configuration or the sign-in each availability state needs --
 * and its quota indicator, always shown to the pilot user in Settings and
 * in the chat.
 */

/** UCCH's defaults: an automatic check a minute, in a foreground tab only. The server holds the real limits. */
const POLL_MS = 60_000

/**
 * The pilot's quota reading, kept fresh while something shows it.
 *
 * The kept reading at once; then an automatic check on opening, on the tab
 * coming back to the foreground, every minute while it stays there, and
 * after a turn ends (`running` turning false). A hidden tab asks nothing. The
 * server coalesces tabs and decides whether a check actually runs the CLI.
 */
export function useAntigravityQuota(active: boolean, running?: boolean): {
  quota: AntigravityQuota | null
  loading: boolean
  refreshing: boolean
  refresh: () => void
  available: boolean
} {
  const [quota, setQuota] = React.useState<AntigravityQuota | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [available, setAvailable] = React.useState(true)
  const [refreshing, setRefreshing] = React.useState(false)
  const alive = React.useRef(true)

  const apply = React.useCallback((next: AntigravityQuota | null) => {
    if (!alive.current) return
    if (next === null) setAvailable(false)
    else setQuota(next)
    setLoading(false)
  }, [])

  const auto = React.useCallback(() => {
    if (!active || document.visibilityState !== "visible") return
    void refreshAntigravityQuota("auto").then(apply, () => setLoading(false))
  }, [active, apply])

  React.useEffect(() => {
    alive.current = true
    if (!active) return
    void fetchAntigravityQuota()
      .then(apply, () => setLoading(false))
      .then(auto)
    const onVisible = () => {
      if (document.visibilityState === "visible") auto()
    }
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("focus", onVisible)
    const timer = window.setInterval(auto, POLL_MS)
    return () => {
      alive.current = false
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("focus", onVisible)
      window.clearInterval(timer)
    }
  }, [active, apply, auto])

  // A turn ended while the indicator shows: worth a check, if the last one is a minute old.
  const wasRunning = React.useRef(running)
  React.useEffect(() => {
    if (wasRunning.current && !running) auto()
    wasRunning.current = running
  }, [running, auto])

  const refresh = React.useCallback(() => {
    setRefreshing(true)
    void refreshAntigravityQuota("manual")
      .then(apply, () => {})
      .finally(() => {
        if (alive.current) setRefreshing(false)
      })
  }, [apply])

  return { quota, loading, refreshing, refresh, available }
}

/** The reading in a few words, for the chip and the panel's heading. */
function summary(quota: AntigravityQuota | null, loading: boolean): { text: string; percent: number | null } {
  if (!quota || (loading && !quota) || (quota.status === "unavailable" && quota.pending)) return { text: "Loading", percent: null }
  if (quota.status === "no_auth") return { text: "Sign in", percent: null }
  if (quota.status === "unavailable") return { text: "Unavailable", percent: null }
  const windows = quota.windows ?? []
  const worst = windows.length ? Math.max(...windows.map((w) => w.usedPercent)) : null
  return { text: worst === null ? "No limits" : `${Math.round(worst)}%`, percent: worst }
}

function timeOf(iso: string | undefined): string | null {
  if (!iso) return null
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? null : at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
}

const BAR: Record<string, string> = {
  idle: "bg-muted-foreground/40",
  normal: "bg-ucch-active",
  warn: "bg-warning",
  full: "bg-destructive",
}

/** Every group's windows, the check's time, and Refresh. Shared by Settings and the chat's popover. */
export function AntigravityQuotaPanel({
  state,
  className,
}: {
  state: ReturnType<typeof useAntigravityQuota>
  className?: string
}) {
  const { quota, loading, refreshing, refresh } = state
  const head = summary(quota, loading)
  const groups = new Map<string, NonNullable<AntigravityQuota["windows"]>>()
  for (const window of quota?.status === "ok" ? (quota.windows ?? []) : []) {
    const key = window.group ?? "Antigravity"
    groups.set(key, [...(groups.get(key) ?? []), window])
  }
  const checked = timeOf(quota?.checkedAt)
  const retry = timeOf(quota?.retryAt)

  return (
    <section aria-label="Antigravity quota" className={cn("flex flex-col gap-3", className)}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium">Quota</h3>
        <Button
          variant="ghost"
          className="text-muted-foreground h-7 gap-1.5 px-2 text-xs"
          onClick={refresh}
          disabled={refreshing}
          title="Ask Antigravity for its quota now"
        >
          <RefreshCwIcon className={cn("size-3", refreshing && "animate-spin")} aria-hidden />
          {refreshing ? "Checking…" : "Refresh"}
        </Button>
      </div>

      {head.text === "Loading" && (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <Loader2Icon className="size-3 animate-spin" aria-hidden /> Loading quota…
        </p>
      )}
      {quota?.status === "no_auth" && (
        <p className="text-muted-foreground text-xs">{quota.needs ?? "Sign in with Google to see Antigravity limits."}</p>
      )}
      {quota?.status === "unavailable" && !quota.pending && (
        <p className="text-muted-foreground text-xs">
          Unavailable{quota.needs || quota.error ? `: ${quota.needs ?? quota.error}` : "."}
        </p>
      )}

      {[...groups].map(([group, windows]) => (
        <div key={group} className="flex flex-col gap-2">
          <p className="text-xs font-medium">{group}</p>
          {windows.map((window) => {
            const tone = quotaTone(window.usedPercent)
            const name = window.label.startsWith(`${group} · `) ? window.label.slice(group.length + 3) : window.label
            return (
              <div key={`${group}:${window.label}`} className="grid gap-1">
                <div className="flex items-baseline justify-between gap-3 text-xs">
                  <span>{name}</span>
                  <span className="text-muted-foreground tabular-nums">
                    {window.detail ?? `${Math.round(window.usedPercent)}% used`}
                    {window.resetsAt ? ` · ${formatResetsIn(window.resetsAt)}` : ""}
                  </span>
                </div>
                <div
                  className="bg-muted h-1.5 overflow-hidden rounded-full"
                  role="meter"
                  aria-label={`${group} ${name} used`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(window.usedPercent)}
                >
                  <div className={cn("h-full rounded-full", BAR[tone])} style={{ width: `${Math.max(2, window.usedPercent)}%` }} />
                </div>
              </div>
            )
          })}
        </div>
      ))}

      <p className="text-muted-foreground text-[11px] leading-snug">
        {checked ? `Last checked ${checked}` : "Not checked yet"}
        {quota?.status === "ok" && quota.stale ? " · may be out of date" : ""}
        {quota?.status === "ok" && quota.error ? ` · last check failed` : ""}
        {retry ? ` · next check after ${retry}` : ""}
        . Google can update its counters a little after use.
      </p>
    </section>
  )
}

/**
 * The chat's always-visible indicator: a chip with the tightest window's
 * use, opening the full panel. Shown to the pilot user whatever the
 * session's harness, with no way to turn it off (plan11).
 */
export function AntigravityQuotaIndicator({ running }: { running?: boolean }) {
  const state = useAntigravityQuota(true, running)
  if (!state.available) return null
  const head = summary(state.quota, state.loading)
  const tone = quotaTone(head.percent)
  const stale = state.quota?.status === "ok" && state.quota.stale
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            className="text-muted-foreground h-8 shrink-0 gap-1 px-1.5 text-xs"
            title={`Antigravity quota: ${head.text}${stale ? " (may be out of date)" : ""}`}
            data-testid="antigravity-quota"
          />
        }
      >
        <AntigravityMark size={14} title="Antigravity quota" />
        <span
          className={cn(
            "tabular-nums",
            // A stale reading turns to the muted token rather than fading.
            stale ? "text-muted-foreground" : tone === "full" ? "text-destructive" : tone === "warn" ? "text-warning" : undefined,
          )}
        >
          {head.text}
        </span>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)]" align="end">
        <AntigravityQuotaPanel state={state} />
      </PopoverContent>
    </Popover>
  )
}

/**
 * Settings → AI providers → Antigravity: what the pilot's state needs. The
 * operator's configuration when the executable is missing or too old; a
 * Google sign-in when signed out; and, signed in, the account and its quota.
 */
export function AntigravityRows({
  card,
  account,
  onChanged,
}: {
  card: ProviderCard | null
  account: AgentAccount | null
  onChanged: () => void
}) {
  const quota = useAntigravityQuota(Boolean(card?.enabled))
  if (!card) return <p className="text-muted-foreground px-4 py-3 text-sm">Checking Antigravity…</p>
  const blocker = antigravityBlocker(card)
  const availability = card.availability ?? (card.authenticated ? "ready" : "signed_out")

  return (
    <div className="flex flex-col gap-5 px-4 py-4">
      <p className="text-muted-foreground text-sm leading-relaxed">
        A pilot: Google&apos;s own Antigravity CLI, unmodified, on your personal Google account. Your sign-in stays with the
        CLI on this server; UCCH never reads it.{" "}
        <a href="https://antigravity.google/terms/" target="_blank" rel="noreferrer" className="underline underline-offset-2">
          Google&apos;s terms
        </a>
        {card.version ? ` · Version ${card.version}` : ""}
      </p>

      {availability === "not_configured" && (
        <div className="border-warning/40 bg-warning-soft text-warning rounded-[10px] border px-4 py-3 text-sm">
          <p className="font-medium">Antigravity is not set up on this server</p>
          {card.error && <p className="mt-1 opacity-90">{card.error}</p>}
          <ol className="mt-2 list-decimal space-y-1 pl-5 opacity-90">
            <li>
              Set <code className="font-mono">ANTIGRAVITY_PILOT_USER_ID</code> to your user id. The image already installs
              Google&apos;s <code className="font-mono">agy</code> CLI; set{" "}
              <code className="font-mono">ANTIGRAVITY_BIN</code> only to use another copy.
            </li>
            <li>Restart UCCH, then sign in with Google here.</li>
          </ol>
          <p className="mt-2 text-xs opacity-80">Only server admins see this until it is set up.</p>
        </div>
      )}

      {(availability === "missing_binary" || availability === "incompatible" || availability === "unavailable_node") && (
        <div className="border-warning/40 bg-warning-soft text-warning rounded-[10px] border px-4 py-3 text-sm">
          <p className="font-medium">{blocker}</p>
          {card.error && <p className="mt-1 opacity-90">{card.error}</p>}
          <p className="mt-2 opacity-90">
            A server admin can install the latest <code className="font-mono">agy</code> with Update harnesses at the top
            of this page, or point <code className="font-mono">ANTIGRAVITY_BIN</code> at another copy and restart UCCH.
          </p>
        </div>
      )}

      {availability === "signed_out" && account && <AntigravitySignIn profileId={account.id} onSignedIn={onChanged} />}

      {availability === "ready" && account && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm">
            Signed in{card.account ? ` as ${card.account}` : ""} · Personal
          </p>
          <Button
            variant="outline"
            className="h-8 gap-1.5 text-xs"
            onClick={() => {
              if (!window.confirm("Sign out of Antigravity? Its running turns stop; your sessions' history stays.")) return
              void signOutAccount(account.id).then(onChanged, onChanged)
            }}
          >
            <LogOutIcon className="size-3.5" aria-hidden /> Sign out
          </Button>
        </div>
      )}

      {card.warnings?.map((warning) => (
        <p key={warning} className="text-muted-foreground text-xs">
          {warning}
        </p>
      ))}

      <AntigravityQuotaPanel state={quota} className="border-t pt-4" />
    </div>
  )
}

/**
 * The CLI's remote sign-in: its Google link to open, and a box for the code
 * Google shows afterwards. The link and the code live in this component's
 * state for the attempt alone, and the code is cleared once sent.
 */
function AntigravitySignIn({ profileId, onSignedIn }: { profileId: string; onSignedIn: () => void }) {
  const [attempt, setAttempt] = React.useState<AntigravityLoginAttempt | null>(null)
  const [code, setCode] = React.useState("")
  const [busy, setBusy] = React.useState<"start" | "code" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const codeId = React.useId()

  // Leaving the page ends the attempt: nothing is left waiting on the server.
  const live = React.useRef<AntigravityLoginAttempt | null>(null)
  live.current = attempt
  React.useEffect(
    () => () => {
      if (live.current) void cancelAntigravityLogin(profileId, live.current.attemptId).catch(() => {})
    },
    [profileId],
  )

  async function start() {
    setBusy("start")
    setError(null)
    try {
      setAttempt(await startAntigravityLogin(profileId))
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start signing in.")
    } finally {
      setBusy(null)
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!attempt || !code.trim()) return
    setBusy("code")
    setError(null)
    const sent = code
    setCode("")
    try {
      await submitAntigravityCode(profileId, attempt.attemptId, sent)
      setAttempt(null)
      onSignedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not sign in.")
    } finally {
      setBusy(null)
    }
  }

  function cancel() {
    if (attempt) void cancelAntigravityLogin(profileId, attempt.attemptId).catch(() => {})
    setAttempt(null)
    setCode("")
    setError(null)
  }

  if (!attempt) {
    return (
      <div className="flex flex-col gap-2">
        <div>
          <Button className="h-8 text-xs" onClick={() => void start()} disabled={busy !== null}>
            {busy === "start" ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
            Sign in with Google
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-destructive text-xs">
            {error}
          </p>
        )}
      </div>
    )
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3">
      <ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-sm">
        <li>
          <a href={attempt.url} target="_blank" rel="noreferrer noopener" className="text-foreground inline-flex items-center gap-1 underline underline-offset-2">
            Open Google sign-in <ExternalLinkIcon className="size-3" aria-hidden />
          </a>{" "}
          and sign in with your personal Google account.
        </li>
        <li>Paste the code Google shows you here.</li>
      </ol>
      <div className="flex flex-col gap-2 sm:flex-row">
        <label htmlFor={codeId} className="sr-only">
          Sign-in code
        </label>
        <Input
          id={codeId}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="Sign-in code"
          autoComplete="off"
          spellCheck={false}
          className="h-9 font-mono text-sm"
          disabled={busy !== null}
        />
        <div className="flex gap-2">
          <Button type="submit" className="h-9" disabled={busy !== null || !code.trim()}>
            {busy === "code" ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
            Finish
          </Button>
          <Button type="button" variant="ghost" className="h-9" onClick={cancel} disabled={busy === "code"}>
            Cancel
          </Button>
        </div>
      </div>
      <p className="text-muted-foreground text-xs">
        This link expires at {new Date(attempt.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.
      </p>
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </form>
  )
}
