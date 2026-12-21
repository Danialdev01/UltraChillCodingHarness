"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { EyeIcon, EyeOffIcon } from "lucide-react"

import { Skeleton } from "@/components/ui/skeleton"
import { formatCredits, useCreditsAutoHidden } from "@/lib/credits-visibility"
import { fetchKeyCredits, KIND_NAMES, type KeyCredits } from "@/lib/model-keys"
import { qk } from "@/lib/query-keys"
import {
  formatPercent,
  formatResetsIn,
  formatStale,
  primaryWindow,
  QUOTA_POLL_MS,
  quotaPollMs,
  quotaTone,
  settleQuota,
  type SessionQuota,
  type SessionQuotas,
} from "@/lib/quotas"
import { settingsPageHref } from "@/lib/sections"
import { useQuotaNow } from "@/lib/use-quota-now"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"

/**
 * The harness's own limit, under the context bar in the session card.
 *
 * Claude Code and Codex meter a subscription by a rolling session window,
 * drawn as a bar like the context window's. A Custom turn bills an
 * OpenRouter or AnonRouter key, which has money left rather than a window,
 * so it reads as an amount -- hideable, since it is money on a screen that
 * may be shared, and hidden from the start when Settings -> Preferences says.
 */
export function HarnessLimit({
  provider,
  modelKeyId,
  threadId = null,
  profileId = null,
}: {
  provider: string
  modelKeyId: string | null
  /**
   * The session the meter sits beside. With it, the reading is of the
   * account that session runs on; without it (a task's agent), the Default's.
   */
  threadId?: string | null
  /** The account the chat shows picked for that session, or null for its own choice. */
  profileId?: string | null
}) {
  if (provider === "claude" || provider === "codex") {
    return threadId ? (
      <SessionAccountLimit provider={provider} threadId={threadId} profileId={profileId} />
    ) : (
      <DefaultAccountLimit provider={provider} />
    )
  }
  // OMP bills the account's default OpenRouter key, as a Custom model picked without a key does.
  if (provider === "native" || provider === "omp") return <KeyCreditsLimit keyId={modelKeyId ?? "default"} />
  return null
}

async function fetchQuotas(): Promise<SessionQuotas> {
  const response = await fetch("/api/account/quotas", { credentials: "include", cache: "no-store" })
  if (!response.ok) throw new Error(`Request failed (${response.status}).`)
  return (await response.json()) as SessionQuotas
}

interface SessionAccountQuota {
  quota: SessionQuota
  account: { id: string; label: string; isDefault: boolean } | null
}

async function fetchSessionQuota(threadId: string, provider: string, profileId: string | null): Promise<SessionAccountQuota> {
  const params = new URLSearchParams({ provider })
  if (profileId) params.set("profile", profileId)
  const response = await fetch(`/api/threads/${threadId}/quota?${params}`, { credentials: "include", cache: "no-store" })
  if (!response.ok) throw new Error(`Request failed (${response.status}).`)
  return (await response.json()) as SessionAccountQuota
}

/** The Default account's meter: what the rail shows, and a task's agent runs on. */
function DefaultAccountLimit({ provider }: { provider: "claude" | "codex" }) {
  const { data, isPending } = useQuery({ queryKey: qk.quotas.all, queryFn: fetchQuotas, refetchInterval: ({ state }) => quotaPollMs([state.data?.[provider]]) })
  return <SubscriptionLimit provider={provider} quota={data?.[provider]} isPending={isPending} account={null} />
}

/** The meter of the account this session's turns sign in as. */
function SessionAccountLimit({
  provider,
  threadId,
  profileId,
}: {
  provider: "claude" | "codex"
  threadId: string
  profileId: string | null
}) {
  const { data, isPending, isError, error } = useQuery({
    queryKey: qk.quotas.thread(threadId, provider, profileId),
    queryFn: () => fetchSessionQuota(threadId, provider, profileId),
    refetchInterval: ({ state }) => quotaPollMs([state.data?.quota]),
  })
  // A failed poll keeps the reading it had.
  const quota: SessionQuota | undefined = isError && !data
    ? { provider, status: "unavailable", error: error instanceof Error ? error.message : String(error) }
    : data?.quota
  // Named only when it is not the Default: with one account, the name says nothing.
  const account = data?.account && !data.account.isDefault ? data.account.label : null
  return <SubscriptionLimit provider={provider} quota={quota} isPending={isPending} account={account} />
}

function SubscriptionLimit({
  provider,
  quota: reading,
  isPending,
  account,
}: {
  provider: "claude" | "codex"
  quota: SessionQuota | undefined
  isPending: boolean
  /** The account's name, when it is not the Default. */
  account: string | null
}) {
  const name = provider === "claude" ? "Claude Code" : "Codex"
  const now = useQuotaNow()
  const quota = reading && settleQuota(reading, now)
  const limited = quota?.status === "ok" && quota.limited === true
  const shown = quota ? primaryWindow(quota) : null
  const others = quota?.status === "ok" ? quota.windows.filter((w) => w !== shown) : []
  const label = shown && shown.id !== "session" ? shown.label : "Session"
  const percent = shown?.usedPercent ?? null
  const tone = limited ? "full" : quotaTone(percent)
  // Quiet until it matters, as the card's other meters: grey, then amber, then red.
  const fill = tone === "full" ? "bg-destructive" : tone === "warn" ? "bg-warning" : "bg-muted-foreground"
  const resets = shown ? formatResetsIn(shown.resetsAt, now) : ""
  const title = [
    `${name}${account ? ` (${account})` : ""} ${shown?.label ?? "session"}${percent === null ? "" : `: ${formatPercent(percent)} used`}`,
    resets,
    limited ? "limit reached" : "",
    ...others.map((w) => `${w.label}: ${formatPercent(w.usedPercent)} used`),
    formatStale(quota, now),
  ]
    .filter(Boolean)
    .join(" · ")

  return (
    <div className="flex w-full min-w-0 flex-col" title={title} data-testid="harness-limit">
      {/* One line, as the card's Context, CPU, Memory and Disk rows: label, bar, figure. */}
      <div className="flex h-8 min-w-0 items-center gap-3 px-1.5">
        <span className="text-muted-foreground w-16 shrink-0 truncate text-xs">
          {label}
        </span>
        <span
          role="meter"
          aria-label={`${name}${account ? ` (${account})` : ""} ${label.toLowerCase()} limit`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={percent === null ? "not measured" : `${formatPercent(percent)} used${resets ? `, ${resets}` : ""}`}
          {...(percent === null ? {} : { "aria-valuenow": Math.round(percent) })}
          className={cn(
            "bg-muted relative block h-1 min-w-6 flex-1 overflow-hidden rounded-full",
            isPending && "motion-safe:animate-pulse",
          )}
        >
          <span
            className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-500", fill)}
            style={{ width: `${Math.min(100, percent ?? 0)}%` }}
          />
        </span>
        <span
          className={cn(
            "shrink-0 text-right font-mono text-xs tabular-nums",
            tone === "full" ? "text-destructive" : "text-foreground",
          )}
        >
          {isPending ? (
            <Skeleton className="h-3 w-12" />
          ) : percent !== null ? (
            `${formatPercent(percent)}${resets ? ` · ${resets.replace(/^resets (in )?/, "")}` : ""}`
          ) : quota?.status === "no_auth" ? (
            "not signed in"
          ) : (
            "?"
          )}
        </span>
      </div>
      {(limited || formatStale(quota, now)) && (
        <span className="text-text-subtle px-1.5 pb-1.5 text-2xs leading-snug">
          {[limited ? `${name} says its limit is reached` : "", formatStale(quota, now)].filter(Boolean).join(" · ")}
        </span>
      )}
      {quota?.status === "unavailable" && quota.error && (
        <span className="text-text-subtle px-1.5 pb-1.5 text-2xs leading-snug">{quota.error}</span>
      )}
    </div>
  )
}

function KeyCreditsLimit({ keyId }: { keyId: string }) {
  const { data, isPending, isError } = useQuery({
    queryKey: qk.quotas.credits(keyId),
    queryFn: () => fetchKeyCredits(keyId),
    refetchInterval: QUOTA_POLL_MS,
  })
  const autoHidden = useCreditsAutoHidden()
  // The eye's choice, until the preference changes; before either is read, hidden.
  const [revealed, setRevealed] = React.useState<boolean | null>(null)
  React.useEffect(() => setRevealed(null), [autoHidden])
  const visible = revealed ?? (autoHidden === null ? false : !autoHidden)

  const credits: KeyCredits | undefined = data
  const vendor = credits ? KIND_NAMES[credits.kind] : keyId === "default" ? "OpenRouter" : null
  const label = credits?.status === "ok" && credits.label === "Balance" ? "balance" : "credits"
  const amount = credits?.status === "ok" ? credits.remainingUsd : null

  return (
    <div className="flex w-full min-w-0 flex-col gap-1 px-1.5 py-1.5" data-testid="harness-limit">
      <span className="flex w-full items-center gap-2">
        <span className="text-muted-foreground min-w-0 truncate text-2xs" title={credits?.keyName ?? undefined}>
          {vendor ? `${vendor} ${label}` : "Credits"}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {isPending ? (
            <Skeleton className="h-3 w-14" />
          ) : credits?.status === "ok" ? (
            <>
              <span
                className="font-mono text-2xs tabular-nums"
                title={
                  credits.totalUsd !== null && visible
                    ? `${credits.label}: ${formatCredits(amount ?? 0)} left of ${formatCredits(credits.totalUsd)}`
                    : credits.label
                }
                data-testid="credits-amount"
              >
                {amount === null ? "no limit" : visible ? `${formatCredits(amount)} left` : "$••••"}
              </span>
              {amount !== null && (
                <button
                  type="button"
                  onClick={() => setRevealed(!visible)}
                  aria-label={visible ? "Hide credits" : "Show credits"}
                  aria-pressed={visible}
                  title={visible ? "Hide credits" : "Show credits"}
                  className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring grid size-5 place-items-center rounded outline-none focus-visible:ring-2"
                >
                  {visible ? <EyeOffIcon className="size-3" /> : <EyeIcon className="size-3" />}
                </button>
              )}
            </>
          ) : (
            <span className="text-muted-foreground font-mono text-2xs">{credits?.status === "no_key" ? "—" : "?"}</span>
          )}
        </span>
      </span>
      {credits?.status === "no_key" && (
        <span className="text-text-subtle text-2xs leading-snug">
          {credits.kind === "anonrouter" ? (
            <>
              Add a management key (<code className="font-mono">arm_</code>) to this key in{" "}
              <TransitionLink href={settingsPageHref("ai-provider")} className="underline underline-offset-2 hover:no-underline">
                AI Provider
              </TransitionLink>{" "}
              to see its balance.
            </>
          ) : (
            "No OpenRouter key to read."
          )}
        </span>
      )}
      {(isError || credits?.status === "unavailable") && (
        <span className="text-text-subtle text-2xs leading-snug">
          {credits?.status === "unavailable" ? credits.error : "Could not read the credits."}
        </span>
      )}
    </div>
  )
}
