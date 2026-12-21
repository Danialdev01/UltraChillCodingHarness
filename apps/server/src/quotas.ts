import type { ProviderId } from "@ucch/protocol";
import { AntigravityUsageError, RateLimitsAuthError, type AntigravityUsage, type ProviderRateLimits } from "@ucch/providers";
import type { KeyQuota } from "./openrouter.js";
import { profileKey, type ProfileRef } from "./profile-ref.js";

/**
 * How much of each harness's allowance has been used, for the sidebar's
 * meters.
 *
 * Three providers, three very different ideas of a limit: Claude and Codex
 * subscriptions meter a rolling session window and a weekly one, each as a
 * percentage; an OpenRouter key spends money against a cap or a balance.
 * They are flattened to the one shape a progress bar can draw -- a percent
 * used and when it resets -- so the rail shows three bars that read alike,
 * and the tooltip carries whatever the vendor's own words were.
 *
 * Claude Code and Codex readings come from the CLIs themselves, never from
 * the vendors with the login's token (the harness does not read, copy or
 * use what a CLI's sign-in wrote): Codex answers `account/rateLimits/read`
 * on its own app server, Claude Code the `get_usage` control request, both
 * whenever asked and without running a turn. Turns also report their usage
 * (Claude's `rate_limit_event`, the `token_count` lines of Codex's rollout),
 * which refreshes the reading for free.
 */

export interface QuotaWindow {
  /**
   * `session` is the short rolling window; `weekly` the long one; `spend`
   * money; `other` a limit the vendor named without a known window.
   */
  id: "session" | "weekly" | "spend" | "other";
  label: string;
  /** 0-100, clamped. What the bar draws. */
  usedPercent: number;
  /** ISO time the window rolls over, when the vendor says. */
  resetsAt: string | null;
  /** A vendor-specific line the tooltip can show under the percent. */
  detail?: string;
  model?: "opus" | "sonnet";
  /** The vendor's own quota group ("Gemini models"), for a vendor that has several. */
  group?: string;
}

/**
 * One provider's standing, or why there is none to show.
 *
 * Three states rather than an empty list: "not signed in" and "could not
 * ask" want different words in the tooltip, and collapsing them would tell
 * the person to sign in to an account they are signed in to.
 */
/**
 * What a reading also says about its freshness (Antigravity, plan11):
 * `checkedAt` stays the last success's even when a later ask failed.
 */
export interface QuotaFreshness {
  /** The reading is kept from before a failed ask, or is older than its lifetime. */
  stale?: boolean;
  /** When the CLI was last asked, successfully or not, ISO. */
  lastAttemptAt?: string;
  /** The earliest an automatic ask runs again, ISO, when one is held back. */
  retryAt?: string;
  /** No reading yet, and one is being asked for or about to be. */
  pending?: boolean;
  /** What is needed before usage can be read at all (an update, a sign-in). */
  needs?: string;
}

export type SessionQuota =
  | ({ provider: ProviderId; status: "ok"; windows: QuotaWindow[]; checkedAt: string; error?: string; /** The vendor refuses requests now, whatever the windows read. */ limited?: true } & QuotaFreshness)
  | ({ provider: ProviderId; status: "no_auth" } & QuotaFreshness)
  | ({ provider: ProviderId; status: "unavailable"; error?: string } & QuotaFreshness);

export type SessionQuotas = Record<ProviderId, SessionQuota>;

function clampPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

// -- OpenRouter --------------------------------------------------------------

/**
 * A key's spend as one bar.
 *
 * The tighter of the two figures OpenRouter keeps: the key's own cap when
 * it has one, else the account's credit balance. A key with neither is
 * unlimited as far as OpenRouter is concerned, and an unlimited bar is an
 * empty one that says so.
 */
export function openRouterWindows(quota: KeyQuota): QuotaWindow[] {
  const money = (n: number) => `$${n.toFixed(2)}`;
  if (quota.limitUsd !== null && quota.limitUsd > 0) {
    const used = Math.min(quota.usageUsd, quota.limitUsd);
    return [
      {
        id: "spend",
        label: "Key limit",
        usedPercent: clampPercent((used / quota.limitUsd) * 100) ?? 0,
        resetsAt: null,
        detail: `${money(used)} of ${money(quota.limitUsd)}`,
      },
    ];
  }
  if (quota.credits && quota.credits.totalUsd > 0) {
    const used = Math.min(quota.credits.usedUsd, quota.credits.totalUsd);
    return [
      {
        id: "spend",
        label: "Credits",
        usedPercent: clampPercent((used / quota.credits.totalUsd) * 100) ?? 0,
        resetsAt: null,
        detail: `${money(used)} of ${money(quota.credits.totalUsd)}`,
      },
    ];
  }
  return [
    {
      id: "spend",
      label: "Spend",
      usedPercent: 0,
      resetsAt: null,
      detail: `${money(quota.usageUsd)} spent; no limit on this key`,
    },
  ];
}

const WINDOW_LABEL = { session: "Session (5h)", weekly: "Weekly" } as const;

const MODEL_LABEL = { opus: "Opus", sonnet: "Sonnet" } as const;
const WEEK_MINUTES = 7 * 24 * 60;

function windowLabel(w: ProviderRateLimits["windows"][number]): string {
  if (w.model) return `${WINDOW_LABEL[w.id]} (${MODEL_LABEL[w.model]})`;
  if (w.id === "session") return w.minutes && w.minutes !== 300 ? `Session (${Math.round(w.minutes / 60)}h)` : WINDOW_LABEL.session;
  // Some Codex plans meter a month, or a day, rather than a week.
  if (!w.minutes || Math.abs(w.minutes - WEEK_MINUTES) < 24 * 60) return WINDOW_LABEL.weekly;
  const days = Math.round(w.minutes / (24 * 60));
  return days === 1 ? "Daily" : days >= 28 && days <= 31 ? "Monthly" : `${days}-day`;
}

/** A CLI's reading as the meters' windows. */
export function cliWindows(windows: ProviderRateLimits["windows"]): QuotaWindow[] {
  return windows.map((w) => ({
    id: w.id,
    label: windowLabel(w),
    usedPercent: clampPercent(w.usedPercent) ?? 0,
    resetsAt: isoOrNull(w.resetsAt),
    ...(w.model ? { model: w.model } : {}),
  }));
}

/** Whether a window rolled over between `since` and `now`: what was read of it then is no longer true. */
function rolledOver(window: QuotaWindow, since: number, now: number): boolean {
  const at = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return at > since && at <= now;
}

/**
 * A kept reading as it stands at `now`: a window past its reset is empty
 * again, and what it held before is not shown or acted on.
 */
export function settleQuota(quota: SessionQuota, now = Date.now()): SessionQuota {
  if (quota.status !== "ok" || !quota.windows.some((w) => rolledOver(w, 0, now))) return quota;
  const { limited: _limited, ...rest } = quota;
  return { ...rest, windows: quota.windows.map((w) => (rolledOver(w, 0, now) ? { ...w, usedPercent: 0, resetsAt: null } : w)) };
}

/** Whether an account's plan refuses requests now, by its reading; a limit on one model alone is not that. */
export function quotaSpent(quota: SessionQuota): boolean {
  return quota.status === "ok" && (quota.limited === true || quota.windows.some((w) => w.id !== "spend" && !w.model && w.usedPercent >= 99));
}

/** What the quota service asks of the providers. */
export interface QuotaSource {
  /** The CLI's own answer; throws when it cannot give one. */
  rateLimits(subject: string, provider: "claude" | "codex", profile?: ProfileRef | null): Promise<ProviderRateLimits>;
  /** Whether the subject's CLI is signed in, by its own status check. */
  signedIn(subject: string, provider: "claude" | "codex", profile?: ProfileRef | null): Promise<boolean>;
  /** The CLI just said the account has room: a limit noted on it earlier has lifted. */
  hasRoom?(subject: string, provider: "claude" | "codex", profile?: ProfileRef | null): void;
}

/** How long an answer is reused: the meters poll, and each ask starts a CLI. */
const QUOTA_TTL_MS = 60_000;
/** How long a failed ask is reused before trying again. */
const FAILED_TTL_MS = 15_000;
/** After a refused turn, how long a reading with room does not overrule the refusal: the vendor's figures lag it. */
const REFUSAL_HOLDS_MS = 5 * 60_000;

type SubscriptionProvider = "claude" | "codex";
type OkQuota = Extract<SessionQuota, { status: "ok" }>;

/**
 * Subscription usage per credential subject (a user, or `ws-<id>`),
 * provider and account.
 *
 * Both CLIs are asked outside any turn (Codex's app server, Claude Code's
 * `get_usage` control request) and the answer is reused for a minute, or
 * until one of its windows resets. A turn's own readings (`record`: Claude's
 * `rate_limit_event`, Codex's rollout) count as fresh answers when they name
 * every window. When an ask fails (a timeout, the usage endpoint
 * throttling), the last good reading stays on the meter, marked `stale` and
 * with its own `checkedAt`, rather than the meter going blank.
 */
export class SubscriptionQuotaService {
  private readonly cache = new Map<string, { at: number; value: SessionQuota }>();
  private readonly lastGood = new Map<string, OkQuota>();
  private readonly pending = new Map<string, Promise<SessionQuota>>();
  private readonly refusedAt = new Map<string, number>();
  constructor(private readonly source: QuotaSource) {}

  /**
   * The provider is part of the key: `profileKey` alone is the bare subject
   * for the Default account of either, and the two would share one reading.
   */
  static key(subject: string, provider: SubscriptionProvider, profile?: ProfileRef | null): string {
    return `${provider}:${profileKey(subject, provider, profile)}`;
  }

  /** A turn's `agent.rate_limit`: the account's latest reading. */
  record(subject: string, provider: SubscriptionProvider, windows: ProviderRateLimits["windows"], profile?: ProfileRef | null, limited = false): void {
    if (windows.length === 0) return;
    const key = SubscriptionQuotaService.key(subject, provider, profile);
    const now = Date.now();
    const last = this.lastGood.get(key);
    const settled = last ? settleQuota(last, now) : null;
    const before = settled?.status === "ok" ? settled.windows : [];
    const fresh = cliWindows(windows);
    // A turn's event can carry only the window it is about: keep the others.
    const kept = before.filter((w) => !fresh.some((f) => f.id === w.id && f.model === w.model));
    // Naming only some windows, it says nothing of the rest, so it does not
    // put off the next ask, or a long turn would hold them at an old figure.
    const whole = kept.length === 0 && (last !== undefined || fresh.length > 1);
    const value: OkQuota = {
      provider,
      status: "ok",
      windows: [...fresh, ...kept].sort(byWindow),
      checkedAt: whole || !last ? new Date(now).toISOString() : last.checkedAt,
      ...(limited ? { limited: true } : {}),
    };
    this.lastGood.set(key, value);
    this.cache.set(key, { at: whole ? now : (this.cache.get(key)?.at ?? 0), value });
  }

  /** A turn was refused for the plan's limit: what is kept is out of date, so the next look asks. */
  refused(subject: string, provider: SubscriptionProvider, profile?: ProfileRef | null): void {
    const key = SubscriptionQuotaService.key(subject, provider, profile);
    this.refusedAt.set(key, Date.now());
    this.cache.delete(key);
    // An ask from before the refusal is not an answer to it.
    this.pending.delete(key);
  }

  async get(subject: string, provider: SubscriptionProvider, profile?: ProfileRef | null): Promise<SessionQuota> {
    const key = SubscriptionQuotaService.key(subject, provider, profile);
    const hit = this.cache.get(key);
    if (hit && this.#fresh(hit)) return settleQuota(hit.value);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const started = Date.now();
    const lookup: Promise<SessionQuota> = this.lookup(subject, provider, profile).then(
      (found) => {
        // Forgotten or refused while it ran: the answer is to an older question.
        if (this.pending.get(key) !== lookup) return this.get(subject, provider, profile);
        this.pending.delete(key);
        // A turn's reading that landed while this ask ran is the newer one.
        const current = this.cache.get(key);
        if (current && current.at > started) return settleQuota(current.value);
        const value = this.#keep(key, found);
        this.cache.set(key, { at: Date.now(), value });
        if (found.room && Date.now() - (this.refusedAt.get(key) ?? 0) >= REFUSAL_HOLDS_MS) {
          this.refusedAt.delete(key);
          this.source.hasRoom?.(subject, provider, profile);
        }
        return settleQuota(value);
      },
      (error: unknown) => {
        if (this.pending.get(key) === lookup) this.pending.delete(key);
        throw error;
      },
    );
    this.pending.set(key, lookup);
    return lookup;
  }

  /**
   * Forgets readings after a sign-in or sign-out: one account's, by its
   * `profileKey`, or a subject's and every account of it. An ask still
   * running belongs to the login that is gone, and is discarded.
   */
  forget(key: string): void {
    for (const map of [this.lastGood, this.cache, this.pending, this.refusedAt]) {
      for (const k of map.keys()) {
        const own = k.slice(k.indexOf(":") + 1);
        if (own === key || (!key.includes("/") && own.startsWith(`${key}/`))) map.delete(k);
      }
    }
  }

  #fresh(hit: { at: number; value: SessionQuota }): boolean {
    const now = Date.now();
    if (now - hit.at >= (hit.value.status === "unavailable" ? FAILED_TTL_MS : QUOTA_TTL_MS)) return false;
    return hit.value.status !== "ok" || !hit.value.windows.some((w) => rolledOver(w, hit.at, now));
  }

  /** An answer as the meter shows it: a failure falls back on the last good reading. */
  #keep(key: string, { value }: { value: SessionQuota }): SessionQuota {
    if (value.status === "ok") {
      this.lastGood.set(key, value);
      return value;
    }
    if (value.status === "no_auth") {
      this.lastGood.delete(key);
      return value;
    }
    const last = this.lastGood.get(key);
    if (!last) return value;
    return { ...last, stale: true, lastAttemptAt: new Date().toISOString(), ...(value.error ? { error: value.error } : {}) };
  }

  /** Asks the CLI. `room`: it says outright that requests go through. */
  private async lookup(subject: string, provider: SubscriptionProvider, profile?: ProfileRef | null): Promise<{ value: SessionQuota; room?: boolean }> {
    if (!(await this.source.signedIn(subject, provider, profile).catch(() => true))) return { value: { provider, status: "no_auth" } };
    try {
      const { windows, limited } = await this.source.rateLimits(subject, provider, profile);
      if (windows.length === 0) throw new Error(`${provider === "claude" ? "Claude Code" : "Codex"} reported no plan usage`);
      return {
        value: { provider, status: "ok", windows: cliWindows(windows).sort(byWindow), checkedAt: new Date().toISOString(), ...(limited ? { limited: true } : {}) },
        room: limited === false && windows.every((w) => w.usedPercent < 99),
      };
    } catch (error) {
      // The CLI itself says it has no login: its status check was stale (or
      // could not run), and a kept reading would belong to the login it lost.
      if (error instanceof RateLimitsAuthError) return { value: { provider, status: "no_auth" } };
      return { value: { provider, status: "unavailable", error: error instanceof Error ? error.message : String(error) } };
    }
  }
}

/** Session before weekly, whatever order the CLI said them in. */
function byWindow(a: QuotaWindow, b: QuotaWindow): number {
  const order = { session: 0, weekly: 1, spend: 2, other: 3 } as const;
  // A model's own limit after the one every model shares.
  return order[a.id] - order[b.id] || Number(Boolean(a.model)) - Number(Boolean(b.model));
}

// -- Antigravity (plan11) -----------------------------------------------------

/** `agy usage --json` as the meters' windows: one per bucket, groups kept, five-hour and weekly apart. */
export function antigravityWindows(usage: AntigravityUsage): QuotaWindow[] {
  const windows = usage.buckets.map((bucket) => ({
    id: bucket.window,
    group: bucket.group,
    label: `${bucket.group} · ${bucket.label}`,
    usedPercent: clampPercent((1 - bucket.remainingFraction) * 100) ?? 0,
    resetsAt: bucket.resetsAt,
    detail: `${Math.round(bucket.remainingFraction * 100)}% left`,
  }));
  // Group by group, in the CLI's order; within a group, five-hour first.
  const groups = [...new Set(windows.map((w) => w.group))];
  return windows.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || byWindow(a, b));
}

/** Whose usage, where: a probe is never shared across any of these (plan11). */
export interface AntigravityQuotaScope {
  subject: string;
  profileId: string;
  /** The execution node the CLI and its login are on. */
  node: string;
}

export interface AntigravityQuotaSource {
  /** `agy usage --json` for the scope's profile; throws `AntigravityUsageError`. */
  usage(scope: AntigravityQuotaScope, signal: AbortSignal): Promise<AntigravityUsage>;
  /**
   * What the reading depends on -- signed in or not, the CLI's version --
   * as one string. A pause for a missing sign-in or capability lifts when
   * it changes.
   */
  state(scope: AntigravityQuotaScope): Promise<string>;
}

/** UCCH's defaults for the indicator (plan11 "Quota refresh design"). */
export const ANTIGRAVITY_QUOTA = {
  /** An automatic ask, at most once a minute per profile, failures included. */
  autoMinMs: 60_000,
  /** A successful reading is not asked again automatically before this. */
  successTtlMs: 60_000,
  /** A Refresh click, at most this often. */
  manualMinMs: 30_000,
  /** The first backoff after a failure, doubling up to the cap. */
  backoffMinMs: 60_000,
  backoffMaxMs: 15 * 60_000,
  /** Past this a kept reading is marked stale even without a failure. */
  expiresMs: 5 * 60_000,
} as const;

interface AntigravityEntry {
  generation: number;
  lastGood: { windows: QuotaWindow[]; checkedAt: number } | null;
  lastAttemptAt: number | null;
  /** A failure since the last success. */
  failed: { error: string } | null;
  failures: number;
  backoffUntil: number;
  paused: { kind: "auth" | "capability"; message: string; state: string } | null;
  inflight: Promise<void> | null;
  abort: AbortController | null;
}

export type AntigravityRefresh = "cached" | "auto" | "manual";

/**
 * The Antigravity indicator's readings: one entry per owner, profile,
 * execution node and sign-in generation.
 *
 * - `cached` reads what is kept, at once, and asks nothing.
 * - `auto` (a view opened or refocused, a turn ended, the minute's poll)
 *   asks only when the last success is a minute old and the last ask, a
 *   failed one included, was a minute ago.
 * - `manual` (Refresh) skips the success's minute once the last ask is 30
 *   seconds old.
 * Both share one ask in flight, so tabs coalesce; both wait out a failure's
 * backoff (a minute, doubling to 15, or longer when the CLI says so); and
 * neither asks while a sign-in or capability is missing, until the
 * profile's state changes. `forget` (sign-out, account change, disable)
 * drops it all, and a late answer from before is discarded.
 */
export class AntigravityQuotaTracker {
  readonly #entries = new Map<string, AntigravityEntry>();
  #generation = 0;

  constructor(
    private readonly source: AntigravityQuotaSource,
    private readonly now: () => number = Date.now,
  ) {}

  static key(scope: AntigravityQuotaScope): string {
    return `${scope.subject}/${scope.profileId}@${scope.node}`;
  }

  #entry(scope: AntigravityQuotaScope): AntigravityEntry {
    const key = AntigravityQuotaTracker.key(scope);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { generation: this.#generation, lastGood: null, lastAttemptAt: null, failed: null, failures: 0, backoffUntil: 0, paused: null, inflight: null, abort: null };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  /** The reading for `scope`, after asking the CLI when `mode` and the limits allow. */
  async read(scope: AntigravityQuotaScope, mode: AntigravityRefresh): Promise<SessionQuota> {
    const entry = this.#entry(scope);
    if (mode !== "cached") {
      if (entry.paused) {
        // Held until what it waits on changes: a sign-in, an update.
        const state = await this.source.state(scope).catch(() => entry.paused!.state);
        if (state !== entry.paused.state && this.#current(scope, entry)) {
          entry.paused = null;
          entry.backoffUntil = 0;
        }
      }
      const probe = entry.inflight ?? (this.#allowed(entry, mode) ? this.#probe(scope, entry) : null);
      if (probe) await probe;
    }
    return this.#snapshot(this.#entry(scope));
  }

  #allowed(entry: AntigravityEntry, mode: "auto" | "manual"): boolean {
    const now = this.now();
    if (entry.paused || now < entry.backoffUntil) return false;
    const sinceAttempt = entry.lastAttemptAt === null ? Infinity : now - entry.lastAttemptAt;
    if (mode === "manual") return sinceAttempt >= ANTIGRAVITY_QUOTA.manualMinMs;
    if (sinceAttempt < ANTIGRAVITY_QUOTA.autoMinMs) return false;
    return !entry.lastGood || now - entry.lastGood.checkedAt >= ANTIGRAVITY_QUOTA.successTtlMs;
  }

  #current(scope: AntigravityQuotaScope, entry: AntigravityEntry): boolean {
    return this.#entries.get(AntigravityQuotaTracker.key(scope)) === entry && entry.generation === this.#generation;
  }

  #probe(scope: AntigravityQuotaScope, entry: AntigravityEntry): Promise<void> {
    entry.lastAttemptAt = this.now();
    const abort = new AbortController();
    entry.abort = abort;
    const slot: { run: Promise<void> | null } = { run: null };
    const run = (async () => {
      // Never synchronously: `slot.run` is set before the `finally` reads it.
      await Promise.resolve();
      try {
        const usage = await this.source.usage(scope, abort.signal);
        if (!this.#current(scope, entry)) return; // from a sign-in since forgotten
        entry.lastGood = { windows: antigravityWindows(usage), checkedAt: this.now() };
        entry.failed = null;
        entry.failures = 0;
        entry.backoffUntil = 0;
      } catch (error) {
        if (!this.#current(scope, entry)) return;
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof AntigravityUsageError && (error.kind === "auth" || error.kind === "capability")) {
          const state = await this.source.state(scope).catch(() => "");
          if (!this.#current(scope, entry)) return;
          entry.paused = { kind: error.kind, message, state };
          // A reading belongs to the login it was read with.
          if (error.kind === "auth") entry.lastGood = null;
          entry.failed = { error: message };
          return;
        }
        entry.failures += 1;
        entry.failed = { error: message };
        const backoff = Math.min(ANTIGRAVITY_QUOTA.backoffMaxMs, ANTIGRAVITY_QUOTA.backoffMinMs * 2 ** (entry.failures - 1));
        const asked = error instanceof AntigravityUsageError && error.retryAfterMs ? error.retryAfterMs : 0;
        entry.backoffUntil = (entry.lastAttemptAt ?? this.now()) + Math.max(backoff, asked);
      } finally {
        if (entry.inflight === slot.run) {
          entry.inflight = null;
          entry.abort = null;
        }
      }
    })();
    slot.run = run;
    entry.inflight = run;
    return run;
  }

  #snapshot(entry: AntigravityEntry): SessionQuota {
    const now = this.now();
    const iso = (ms: number | null) => (ms === null ? undefined : new Date(ms).toISOString());
    const freshness = {
      ...(entry.lastAttemptAt !== null ? { lastAttemptAt: iso(entry.lastAttemptAt)! } : {}),
      ...(entry.backoffUntil > now ? { retryAt: iso(entry.backoffUntil)! } : {}),
    };
    if (entry.paused?.kind === "auth") return { provider: "antigravity", status: "no_auth", needs: entry.paused.message, ...freshness };
    if (entry.lastGood) {
      const expired = now - entry.lastGood.checkedAt > ANTIGRAVITY_QUOTA.expiresMs;
      return {
        provider: "antigravity",
        status: "ok",
        windows: entry.lastGood.windows,
        checkedAt: new Date(entry.lastGood.checkedAt).toISOString(),
        stale: Boolean(entry.failed) || expired,
        ...(entry.failed ? { error: entry.failed.error } : {}),
        ...(entry.paused ? { needs: entry.paused.message } : {}),
        ...freshness,
      };
    }
    if (entry.paused) return { provider: "antigravity", status: "unavailable", error: entry.paused.message, needs: entry.paused.message, ...freshness };
    if (entry.failed) return { provider: "antigravity", status: "unavailable", error: entry.failed.error, ...freshness };
    return { provider: "antigravity", status: "unavailable", pending: true, ...freshness };
  }

  /**
   * Drops readings and asks in flight: a subject's, or one profile's
   * (`subject/profileId`). After a sign-out, a sign-in, an account change
   * or the pilot being disabled. A late answer is discarded.
   */
  forget(prefix?: string): void {
    this.#generation++;
    for (const [key, entry] of this.#entries) {
      if (prefix === undefined || key === prefix || key.startsWith(`${prefix}/`) || key.startsWith(`${prefix}@`)) {
        entry.abort?.abort();
        this.#entries.delete(key);
      }
    }
    // Entries kept belong to the new generation: only forgotten ones are stale.
    for (const entry of this.#entries.values()) entry.generation = this.#generation;
  }
}
