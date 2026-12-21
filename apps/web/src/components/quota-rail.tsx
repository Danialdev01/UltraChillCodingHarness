"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip"
import { GaugeIcon } from "lucide-react"

import { AnonRouterMark, OpenRouterMark } from "@/components/brand-marks"
import { ClaudeMark } from "@/components/icons/harness/claude"
import { CodexMark } from "@/components/icons/harness/codex"
import { cn } from "@/lib/utils"
import { qk } from "@/lib/query-keys"
import { formatUsd } from "@/lib/stats-format"
import { useQuotaNow } from "@/lib/use-quota-now"
import {
  ACCOUNT_QUOTA_GROUPS,
  BALANCE_FULL_USD,
  BALANCE_WARN_USD,
  formatPercent,
  formatResetsIn,
  formatStale,
  primaryWindow,
  QUOTA_POLL_MS,
  quotaPollMs,
  quotaTone,
  settleQuota,
  type AccountQuotaGroup,
  type AccountQuotas,
  type KeyAccountQuota,
  type SubscriptionAccountQuota,
} from "@/lib/quotas"

async function fetchAccountQuotas(): Promise<AccountQuotas> {
  const response = await fetch("/api/account/quotas/accounts", { credentials: "include" })
  if (!response.ok) throw new Error(`quotas ${response.status}`)
  return (await response.json()) as AccountQuotas
}

type Tone = ReturnType<typeof quotaTone>

/**
 * One account flattened to what a bar and a row can say: a fill (0-100,
 * or null when there is no whole to measure against), a tone, and words.
 */
interface Reading {
  id: string
  label: string
  isDefault: boolean
  /** The bar's height: percent used. Null for "no number" (signed out, a balance with no cap). */
  fill: number | null
  tone: Tone
  /** Not connected: a hollow, dashed bar rather than an empty one that reads as "plenty left". */
  off: boolean
  /** A prepaid balance: a pip rather than a bar, since it has no top. */
  balance: boolean
  value: string
  detail: string
  /** For the meter's `aria-valuetext`. */
  spoken: string
}

function subscriptionReading(account: SubscriptionAccountQuota, now: number): Reading {
  const base = { id: account.id, label: account.label, isDefault: account.isDefault, balance: false }
  const quota = settleQuota(account.quota, now)
  if (quota.status === "no_auth") {
    return { ...base, fill: null, tone: "idle", off: true, value: "Not signed in", detail: "", spoken: "not signed in" }
  }
  if (quota.status === "unavailable") {
    return { ...base, fill: null, tone: "idle", off: false, value: "Unavailable", detail: "", spoken: "unavailable" }
  }
  const primary = primaryWindow(quota)
  if (!primary) return { ...base, fill: null, tone: "idle", off: false, value: "No limits", detail: "", spoken: "no limits" }
  const resets = formatResetsIn(primary.resetsAt, now)
  // The other windows (weekly, per-model) as one line under the main one.
  const others = quota.windows
    .filter((w) => w !== primary)
    .map((w) => `${w.label} ${formatPercent(w.usedPercent)}`)
  const detail = [resets, ...others, formatStale(quota, now)].filter(Boolean).join(" · ")
  return {
    ...base,
    fill: primary.usedPercent,
    tone: quota.limited ? "full" : quotaTone(primary.usedPercent),
    off: false,
    value: quota.limited ? "Limit reached" : primary.id === "session" ? formatPercent(primary.usedPercent) : `${primary.label} ${formatPercent(primary.usedPercent)}`,
    detail,
    spoken: `${quota.limited ? "limit reached, " : ""}${primary.label} ${formatPercent(primary.usedPercent)} used${resets ? `, ${resets}` : ""}`,
  }
}

function keyReading(account: KeyAccountQuota): Reading {
  const base = { id: account.id, label: account.label, isDefault: account.isDefault }
  const { credits } = account
  if (credits.status === "no_key") {
    // AnonRouter: the key works, but nothing reads its balance without a balance key.
    return { ...base, balance: false, fill: null, tone: "idle", off: true, value: "No balance key", detail: "", spoken: "no balance key" }
  }
  if (credits.status === "unavailable") {
    return { ...base, balance: false, fill: null, tone: "idle", off: false, value: "Unavailable", detail: "", spoken: "unavailable" }
  }
  const { remainingUsd, totalUsd } = credits
  if (remainingUsd === null) {
    return { ...base, balance: false, fill: null, tone: "idle", off: false, value: "No limit", detail: credits.label, spoken: "no limit" }
  }
  const left = `${formatUsd(remainingUsd)} left`
  if (totalUsd !== null && totalUsd > 0) {
    const used = Math.min(100, Math.max(0, (1 - remainingUsd / totalUsd) * 100))
    return {
      ...base,
      balance: false,
      fill: used,
      tone: quotaTone(used),
      off: false,
      value: left,
      detail: `${credits.label} ${formatUsd(totalUsd)} · ${formatPercent(used)} used`,
      spoken: `${left} of ${formatUsd(totalUsd)}`,
    }
  }
  const tone: Tone = remainingUsd < BALANCE_FULL_USD ? "full" : remainingUsd < BALANCE_WARN_USD ? "warn" : "normal"
  return { ...base, balance: true, fill: null, tone, off: false, value: left, detail: credits.label, spoken: left }
}

function readingsOf(data: AccountQuotas, group: AccountQuotaGroup, now: number): Reading[] {
  return group === "claude" || group === "codex"
    ? data[group].map((account) => subscriptionReading(account, now))
    : data[group].map(keyReading)
}

/** A group earns its place on the rail when one of its accounts is connected. */
function connected(readings: Reading[]): boolean {
  return readings.some((r) => !r.off)
}

/**
 * The usage meter at the foot of the icon rail: one block per vendor --
 * Claude Code, Codex, OpenRouter, AnonRouter -- each with its logo and a
 * thin bar per account, and every account's numbers in a card on hover.
 *
 * In the rail rather than the panel because the rail is on screen whether
 * the sidebar is expanded or collapsed, and a quota meter is for glancing
 * at before starting a turn. Bars rather than numbers because the rail is
 * icon width; the card is where the words are, reachable by keyboard too.
 *
 * A vendor with no connected account is left off the rail (it is still
 * listed in the card), so a person on one Claude login sees one block, not
 * four with three of them empty.
 */
export function QuotaRail() {
  const { data } = useQuery({
    queryKey: qk.quotas.accounts,
    queryFn: fetchAccountQuotas,
    refetchInterval: ({ state }) => quotaPollMs([...(state.data?.claude ?? []), ...(state.data?.codex ?? [])].map((a) => a.quota)),
    staleTime: QUOTA_POLL_MS / 2,
  })
  const now = useQuotaNow()

  const groups = ACCOUNT_QUOTA_GROUPS.map((group) => ({
    ...group,
    readings: data ? readingsOf(data, group.id, now) : [],
  }))
  const shown = groups.filter((g) => connected(g.readings))
  const worst = shown.flatMap((g) => g.readings).some((r) => r.tone === "full")

  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger
        delay={80}
        closeDelay={120}
        render={
          // A div, not a button: a readout with nothing to press. Still a
          // tab stop, so the card is not for mouse users only.
          <div
            role="group"
            tabIndex={0}
            aria-label="Account usage"
            className={cn(
              "border-sidebar-border hover:border-border focus-visible:ring-focus-ring flex w-10 shrink-0 cursor-default flex-col items-center gap-2 rounded-[9px] border px-0.5 pt-1.5 pb-1.5 transition-colors duration-150 outline-none focus-visible:ring-2",
              worst && "border-destructive/40",
            )}
          />
        }
      >
        {!data ? (
          // Not measured yet: three empty tracks pulse, the way a skeleton does.
          <>
            <span className="flex items-end gap-[3px]" aria-hidden>
              {[0, 1, 2].map((i) => (
                <span key={i} className="bg-muted ring-border h-5 w-1 rounded-full ring-1 ring-inset motion-safe:animate-pulse" />
              ))}
            </span>
            <GaugeIcon className="text-text-subtle size-3" aria-hidden />
          </>
        ) : shown.length === 0 ? (
          <GaugeIcon className="text-text-subtle size-3.5" aria-label="No accounts connected" />
        ) : (
          shown.map((group, index) => (
            <React.Fragment key={group.id}>
              {index > 0 && <span className="bg-sidebar-border -my-0.5 h-px w-4" aria-hidden />}
              <RailGroup group={group.id} label={group.label} readings={group.readings} />
            </React.Fragment>
          ))
        )}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Positioner side="right" align="end" sideOffset={8} className="isolate z-50">
          <TooltipPrimitive.Popup className="bg-popover text-popover-foreground ring-foreground/10 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 pointer-events-none flex w-64 flex-col gap-2.5 rounded-lg p-2.5 shadow-lg ring-1">
            <p className="text-text-subtle text-2xs">Usage by account</p>
            {!data ? (
              <p className="text-muted-foreground text-xs">Checking…</p>
            ) : (
              groups.map((group) => <CardGroup key={group.id} group={group.id} label={group.label} readings={group.readings} />)
            )}
          </TooltipPrimitive.Popup>
        </TooltipPrimitive.Positioner>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}

/**
 * Each vendor's colour, from the theme's note palette, which keeps its hue
 * in both modes. Also the bar fill until a bar is nearly out.
 */
const GROUP_FILL: Record<AccountQuotaGroup, string> = {
  claude: "bg-(--ucch-note-orange)",
  codex: "bg-(--ucch-note-green)",
  openrouter: "bg-(--ucch-note-purple)",
  anonrouter: "bg-(--ucch-note-blue)",
}

/** The vendor's logo, decorative: the group's label names it. */
function GroupMark({ group, className }: { group: AccountQuotaGroup; className?: string }) {
  return (
    <span aria-hidden className="flex shrink-0">
      <GroupLogo group={group} className={className} />
    </span>
  )
}

function GroupLogo({ group, className }: { group: AccountQuotaGroup; className?: string }) {
  switch (group) {
    case "claude":
      return <ClaudeMark size={12} title="" className={cn("shrink-0", className)} />
    case "codex":
      return <CodexMark size={12} title="" className={cn("text-foreground shrink-0", className)} />
    case "openrouter":
      return <OpenRouterMark className={cn("text-foreground size-3 shrink-0", className)} />
    case "anonrouter":
      return <AnonRouterMark className={cn("text-foreground h-3 w-[22px] shrink-0", className)} />
  }
}

/** Nearly out wins over the vendor's colour: amber, then red. */
function fillClass(group: AccountQuotaGroup, tone: Tone): string {
  if (tone === "warn") return "bg-warning"
  if (tone === "full") return "bg-destructive"
  if (tone === "idle") return "bg-transparent"
  return GROUP_FILL[group]
}

/** One vendor on the rail: its logo over a bar per account, wrapping past five. */
function RailGroup({ group, label, readings }: { group: AccountQuotaGroup; label: string; readings: Reading[] }) {
  return (
    <span role="group" aria-label={label} className="flex flex-col items-center gap-1">
      <GroupMark group={group} />
      <span className="flex max-w-[34px] flex-wrap items-end justify-center gap-[3px]">
        {readings.map((reading) => (
          <AccountBar key={reading.id} group={group} groupLabel={label} reading={reading} />
        ))}
      </span>
    </span>
  )
}

function AccountBar({ group, groupLabel, reading }: { group: AccountQuotaGroup; groupLabel: string; reading: Reading }) {
  const { fill, tone, off, balance } = reading
  return (
    <span
      role="meter"
      aria-label={`${groupLabel} ${reading.label}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={reading.spoken}
      {...(fill === null ? {} : { "aria-valuenow": Math.round(fill) })}
      className={cn(
        "flex h-5 w-1 items-end overflow-hidden rounded-full",
        off ? "border-border-strong border border-dashed" : "bg-muted ring-border ring-1 ring-inset",
      )}
    >
      {balance ? (
        // A prepaid balance has no top to fill towards: a pip at the foot,
        // coloured by how much is left.
        <span className={cn("block size-1 rounded-full", fillClass(group, tone))} />
      ) : (
        <span
          className={cn(
            "block h-(--quota) w-full rounded-full transition-[height] duration-500",
            fillClass(group, tone),
            // A high bar also gets a cap in the ink colour, so "nearly out"
            // does not rest on colour alone.
            (tone === "warn" || tone === "full") && "border-foreground border-t-2",
          )}
          style={{ "--quota": `${Math.min(100, fill ?? 0)}%` } as React.CSSProperties}
        />
      )}
    </span>
  )
}

function CardGroup({ group, label, readings }: { group: AccountQuotaGroup; label: string; readings: Reading[] }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="flex items-center gap-1.5 text-xs font-medium">
        <GroupMark group={group} />
        <span className="flex-1">{label}</span>
        {readings.length > 1 && <span className="text-text-subtle text-2xs font-normal tabular-nums">{readings.length} accounts</span>}
      </h3>
      {readings.length === 0 ? (
        <p className="text-text-subtle pl-[18px] text-2xs">{group === "claude" || group === "codex" ? "No accounts" : "No keys"}</p>
      ) : (
        <ul className="flex flex-col">
          {readings.map((reading) => (
            <li key={reading.id} className="flex flex-col py-0.5 pl-[18px] text-xs">
              <span className="flex items-center gap-2">
                <span className={cn("size-1.5 shrink-0 rounded-full", reading.off ? "bg-border-strong" : fillClass(group, reading.tone === "idle" ? "normal" : reading.tone))} aria-hidden />
                <span className={cn("min-w-0 flex-1 truncate", reading.off && "text-muted-foreground")}>
                  {reading.label}
                  {reading.isDefault && readings.length > 1 && <span className="text-text-subtle"> · default</span>}
                </span>
                <span className={cn("shrink-0 tabular-nums", reading.tone === "full" ? "text-destructive" : "text-muted-foreground")}>
                  {reading.value}
                </span>
              </span>
              {reading.detail && <span className="text-text-subtle pl-3.5 text-2xs text-pretty tabular-nums">{reading.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
