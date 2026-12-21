import type { ContextTone } from "./context-window.js";

/** Where a plan's bar turns amber, then red: a quarter left, then a tenth. */
export const QUOTA_WARN_RATIO = 0.75;
export const QUOTA_FULL_RATIO = 0.9;

/**
 * The rail's three meters: what each harness has left of its allowance.
 *
 * Mirrors the server's `SessionQuota`. The numbers are the vendors' own --
 * a subscription's rolling windows as a percent, a key's spend against its
 * cap -- flattened to what one bar can draw. This decides how to say it.
 */

export type QuotaProvider = "native" | "claude" | "codex";

export interface QuotaWindow {
  id: "session" | "weekly" | "spend";
  label: string;
  /** 0-100. */
  usedPercent: number;
  resetsAt: string | null;
  detail?: string;
  /** The limit is on this model's use alone. */
  model?: "opus" | "sonnet";
}

export type SessionQuota =
  | { provider: QuotaProvider; status: "ok"; windows: QuotaWindow[]; checkedAt: string; stale?: boolean; error?: string; limited?: true }
  | { provider: QuotaProvider; status: "no_auth" }
  | { provider: QuotaProvider; status: "unavailable"; error?: string };

export type SessionQuotas = Record<QuotaProvider, SessionQuota>;

/** The order the rail draws them in, top to bottom, with the two-letter tag each bar wears. */
export const QUOTA_PROVIDERS: ReadonlyArray<{ id: QuotaProvider; label: string; tag: string }> = [
  { id: "claude", label: "Claude Code", tag: "CC" },
  { id: "codex", label: "Codex", tag: "CX" },
  { id: "native", label: "OpenRouter", tag: "OR" },
];

/**
 * The window the bar draws.
 *
 * The session window where there is one: it is the limit anyone about to
 * start a turn runs into first, and the weekly figure is a line in the
 * tooltip rather than a second bar. A longer window that is nearly out and
 * fuller than the session's takes its place, since it is the one that stops
 * the next turn. OpenRouter has only spend.
 */
export function primaryWindow(quota: SessionQuota): QuotaWindow | null {
  if (quota.status !== "ok") return null;
  const shared = quota.windows.filter((w) => !w.model);
  const session = shared.find((w) => w.id === "session") ?? shared[0] ?? quota.windows[0] ?? null;
  const tight = shared.filter((w) => w.usedPercent >= QUOTA_FULL_RATIO * 100 && w.usedPercent > (session?.usedPercent ?? 0));
  return tight.sort((a, b) => b.usedPercent - a.usedPercent)[0] ?? session;
}

const resetAt = (window: QuotaWindow) => (window.resetsAt ? Date.parse(window.resetsAt) : NaN);

/** A reading as it stands at `now`: a window past its reset is empty again. The server does the same. */
export function settleQuota(quota: SessionQuota, now: number): SessionQuota {
  if (quota.status !== "ok" || !quota.windows.some((w) => resetAt(w) <= now)) return quota;
  return {
    ...quota,
    limited: undefined,
    windows: quota.windows.map((w) => (resetAt(w) <= now ? { ...w, usedPercent: 0, resetsAt: null } : w)),
  };
}

/** How often the meters ask again. The server keeps each answer for a minute. */
export const QUOTA_POLL_MS = 60_000;

/** When to ask next: in a minute, or just after a window resets when that is sooner. */
export function quotaPollMs(quotas: readonly (SessionQuota | undefined)[], now = Date.now()): number {
  const resets = quotas.flatMap((q) => (q?.status === "ok" ? q.windows.map(resetAt) : [])).filter((at) => at > now);
  return Math.max(2_000, Math.min(QUOTA_POLL_MS, ...resets.map((at) => at - now + 2_000)));
}

/** "checked 12m ago" for a reading kept from before a failed ask, else "". */
export function formatStale(quota: SessionQuota | undefined, now = Date.now()): string {
  if (quota?.status !== "ok" || !quota.stale) return "";
  const minutes = Math.max(1, Math.round((now - Date.parse(quota.checkedAt)) / 60_000));
  return `checked ${minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`} ago`;
}

/**
 * A plan's bar, in the context meter's tones. Its own lines: the meter's
 * follow where a session compacts, which says nothing about a plan's limit.
 */
export function quotaTone(usedPercent: number | null): ContextTone {
  if (usedPercent === null) return "idle";
  const ratio = usedPercent / 100;
  if (ratio >= QUOTA_FULL_RATIO) return "full";
  if (ratio >= QUOTA_WARN_RATIO) return "warn";
  return "normal";
}

/**
 * "in 2h 15m", "in 3d", or "" when the vendor did not say.
 *
 * Coarse on purpose: a reset time is read to decide whether to wait or to
 * switch harness, and minutes past the hour do not change that answer.
 */
export function formatResetsIn(resetsAt: string | null, now = Date.now()): string {
  if (!resetsAt) return "";
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return "";
  const minutes = Math.max(0, Math.round((at - now) / 60_000));
  if (minutes === 0) return "resets now";
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `resets in ${hours}h ${rest}m` : `resets in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `resets in ${days}d ${restHours}h` : `resets in ${days}d`;
}

/** Whole percent for a readout; a bar at 47.3% reads "47%". */
export function formatPercent(usedPercent: number): string {
  return `${Math.round(usedPercent)}%`;
}

/**
 * Every account's reading, for the rail (`/api/account/quotas/accounts`):
 * each Claude Code and Codex login, each OpenRouter and AnonRouter key.
 * Mirrors the server's `AccountQuotas`.
 */
export type AccountQuotaGroup = "claude" | "codex" | "openrouter" | "anonrouter"

export type KeyCreditsReading =
  | {
      status: "ok"
      kind: "openrouter" | "anonrouter"
      keyName: string | null
      label: string
      remainingUsd: number | null
      totalUsd: number | null
      checkedAt: string
    }
  | { status: "no_key"; kind: "openrouter" | "anonrouter"; keyName: string | null }
  | { status: "unavailable"; kind: "openrouter" | "anonrouter"; keyName: string | null; error: string }

export interface SubscriptionAccountQuota {
  id: string
  label: string
  isDefault: boolean
  quota: SessionQuota
}

export interface KeyAccountQuota {
  id: string
  label: string
  isDefault: boolean
  credits: KeyCreditsReading
}

export interface AccountQuotas {
  claude: SubscriptionAccountQuota[]
  codex: SubscriptionAccountQuota[]
  openrouter: KeyAccountQuota[]
  anonrouter: KeyAccountQuota[]
}

/** The rail's groups, top to bottom. */
export const ACCOUNT_QUOTA_GROUPS: ReadonlyArray<{ id: AccountQuotaGroup; label: string }> = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "anonrouter", label: "AnonRouter" },
]

/** A prepaid balance with no whole to measure against turns amber, then red, below these. */
export const BALANCE_WARN_USD = 5
export const BALANCE_FULL_USD = 1
