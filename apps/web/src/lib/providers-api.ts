/**
 * The browser's view of the agent providers: three cards, and the few
 * things a person can do to them from Settings. Everything here is
 * write-only where it touches a credential -- a token goes up and never
 * comes back.
 */

import type { ReasoningEffort } from "@ucch/protocol"

export type ProviderId = "native" | "claude" | "codex" | "omp" | "antigravity";

/** Where the Antigravity pilot stands (plan11): each state has its own words and action. */
export type AntigravityAvailability = "ready" | "signed_out" | "missing_binary" | "incompatible" | "unavailable_node" | "not_configured";

export interface ProviderCard {
  id: ProviderId;
  label: string;
  installed: boolean;
  authenticated: boolean;
  authMode: "subscription" | "token" | "api-key" | "none";
  /** Masked, e.g. `d***@example.com`. */
  account?: string;
  version?: string;
  error?: string;
  warnings?: string[];
  /** False when the server refuses this provider, whatever its health. */
  enabled: boolean;
  /** `efforts`: the levels the model takes. Absent, it offers no effort control. */
  models: { id: string; name: string; efforts?: ReasoningEffort[] }[];
  /** Antigravity only. */
  availability?: AntigravityAvailability;
}

export interface ProvidersResponse {
  /**
   * Antigravity's card comes only for its pilot user; for anyone else it is
   * filled in here as off (`enabled: false`), and nothing shows it.
   */
  providers: Record<ProviderId, ProviderCard>;
  defaultProvider: ProviderId;
  cliEnabled: boolean;
  encryptionAvailable: boolean;
}

async function check<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `request failed: ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* no body */
    }
    throw new Error(message);
  }
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

/** `workspaceId`: that workspace's dedicated subscription rather than your own. */
function scoped(path: string, query: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/** The card of a provider the server did not send: off, and shown nowhere. */
function offCard(id: ProviderId, label: string): ProviderCard {
  return { id, label, installed: false, authenticated: false, authMode: "none", enabled: false, models: [] };
}

/** Fills in Antigravity's card, off, for everyone but its pilot user. */
function withAllCards(data: ProvidersResponse): ProvidersResponse {
  const providers = data.providers as Partial<Record<ProviderId, ProviderCard>>;
  return providers.antigravity ? data : { ...data, providers: { ...data.providers, antigravity: offCard("antigravity", "Antigravity") } };
}

/** Whether this account has the Antigravity pilot at all. */
export function hasAntigravity(cards: Record<ProviderId, ProviderCard> | null | undefined): boolean {
  return Boolean(cards?.antigravity?.enabled);
}

/**
 * Whether to list Antigravity at all: for its pilot user, and for a server
 * admin while the pilot is not set up (the card says why, and how).
 */
export function showsAntigravity(cards: Record<ProviderId, ProviderCard> | null | undefined): boolean {
  return hasAntigravity(cards) || cards?.antigravity?.availability === "not_configured";
}

export async function fetchProviders(fresh = false, workspaceId?: string): Promise<ProvidersResponse> {
  return withAllCards(
    await check<ProvidersResponse>(
      await fetch(scoped("/api/providers", { fresh: fresh ? "1" : undefined, workspace: workspaceId }), {
        credentials: "include",
      }),
    ),
  );
}

/** Fired on `window` after a refresh, so every open picker looks again. */
export const PROVIDERS_CHANGED = "ucch:providers-changed";

/**
 * Looks for newly installed CLIs: the server re-reads PATH from a login shell
 * and probes every provider afresh, so a Claude or Codex installed since it
 * started is found without restarting it.
 */
export async function refreshProviders(workspaceId?: string): Promise<ProvidersResponse> {
  const data = withAllCards(
    await check<ProvidersResponse>(
      await fetch(scoped("/api/providers/refresh", { workspace: workspaceId }), {
        method: "POST",
        credentials: "include",
      }),
    ),
  );
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROVIDERS_CHANGED));
  return data;
}

export async function signOutProvider(id: "claude" | "codex", workspaceId?: string): Promise<void> {
  await check(
    await fetch(scoped(`/api/providers/${id}/credentials`, { workspace: workspaceId }), {
      method: "DELETE",
      credentials: "include",
    }),
  );
}

export async function saveDefaultProvider(provider: ProviderId | null): Promise<void> {
  await check(
    await fetch("/api/settings/default-provider", {
      method: "PUT",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider }),
    }),
  );
}

/** Whether a provider can take a turn right now, and if not, why. */
export function providerBlocker(card: ProviderCard): string | null {
  if (card.id === "native") return card.authenticated ? null : "Add an OpenRouter key in Settings";
  if (card.id === "antigravity") return antigravityBlocker(card);
  if (!card.enabled) return "Disabled on this server";
  if (!card.installed) return `${card.label} is not installed on the server`;
  if (!card.authenticated) return `Sign in to ${card.label} in Settings`;
  return null;
}

/** What keeps the Antigravity pilot from running, in the words its state needs. */
export function antigravityBlocker(card: ProviderCard): string | null {
  if (card.availability === "not_configured") return "Not set up on this server";
  if (!card.enabled) return "Disabled on this server";
  switch (card.availability) {
    case "ready":
      return null;
    case "missing_binary":
      return "The Antigravity executable is missing on the server. The operator sets ANTIGRAVITY_BIN.";
    case "incompatible":
      return `This Antigravity version${card.version ? ` (${card.version})` : ""} is not supported. The operator updates it.`;
    case "unavailable_node":
      return "Antigravity runs only on its pilot node";
    case "signed_out":
      return "Sign in to Antigravity in Settings";
    default:
      return card.authenticated ? null : "Sign in to Antigravity in Settings";
  }
}

/** "Claude subscription", "ChatGPT subscription", "API credits". */
export function billingLabel(provider: string | undefined): string {
  switch (provider) {
    case "claude":
      return "Claude subscription";
    case "codex":
      return "ChatGPT subscription";
    case "antigravity":
      return "Google Antigravity plan";
    default:
      return "API credits";
  }
}

// -- Subscription accounts (profiles) ----------------------------------------

export type AccountProvider = "claude" | "codex" | "antigravity"
export type AccountContext = "personal" | "work"

/** One Claude Code or Codex login, as Settings → Harness lists it. */
export interface AgentAccount {
  id: string
  provider: AccountProvider
  label: string
  context: AccountContext
  isDefault: boolean
  authStatus: "unknown" | "signed_in" | "signed_out"
  /** ISO while the plan's limit holds; null otherwise. */
  limitedUntil: string | null
  /** The reset time is a guess: the CLI gave none. */
  limitEstimated: boolean
  lastUsedAt: string | null
  installed: boolean
  authenticated: boolean
  authMode: ProviderCard["authMode"]
  account?: string
  error?: string
  warnings?: string[]
  quota: { status: string; windows?: { id: string; label: string; usedPercent: number; resetsAt: string | null }[]; checkedAt?: string } | null
  /** The session timer; null on a provider that has none (Antigravity). */
  sessionTimer: SessionTimer | null
}

/**
 * A cron schedule on an account: at each match the harness sends one small
 * prompt on it, so the plan's five-hour session window starts then.
 */
export interface SessionTimer {
  cron: string | null
  timezone: string | null
  nextRunAt: string | null
  lastRunAt: string | null
  lastOk: boolean | null
  lastError: string | null
}

// -- Antigravity pilot (plan11) ------------------------------------------------

/** A sign-in under way: Google's link from the CLI, for its owner only. Kept in memory, never stored. */
export interface AntigravityLoginAttempt {
  attemptId: string
  url: string
  expiresAt: string
}

const profilePath = (id: string, rest = "") => `/api/agent-profiles/${encodeURIComponent(id)}${rest}`

export async function startAntigravityLogin(profileId: string): Promise<AntigravityLoginAttempt> {
  const body = await check<{ login: AntigravityLoginAttempt }>(
    await fetch(profilePath(profileId, "/antigravity-login"), { method: "POST", credentials: "include", cache: "no-store" }),
  )
  return body.login
}

export async function submitAntigravityCode(profileId: string, attemptId: string, code: string): Promise<void> {
  await check(
    await fetch(profilePath(profileId, `/antigravity-login/${encodeURIComponent(attemptId)}/code`), {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    }),
  )
}

export async function cancelAntigravityLogin(profileId: string, attemptId: string): Promise<void> {
  await check(
    await fetch(profilePath(profileId, `/antigravity-login/${encodeURIComponent(attemptId)}`), { method: "DELETE", credentials: "include" }),
  )
}

/** Mirrors the server's `SessionQuota` for Antigravity, with its freshness. */
export interface AntigravityQuota {
  provider: "antigravity"
  status: "ok" | "no_auth" | "unavailable"
  windows?: { id: "session" | "weekly" | "spend" | "other"; label: string; group?: string; usedPercent: number; resetsAt: string | null; detail?: string }[]
  checkedAt?: string
  error?: string
  stale?: boolean
  lastAttemptAt?: string
  retryAt?: string
  pending?: boolean
  needs?: string
}

/** The kept reading, at once: no CLI is asked. Null when the pilot is not this account's. */
export async function fetchAntigravityQuota(): Promise<AntigravityQuota | null> {
  const response = await fetch("/api/account/quotas/antigravity", { credentials: "include", cache: "no-store" })
  if (response.status === 404) return null
  return (await check<{ quota: AntigravityQuota }>(response)).quota
}

/** Asks the CLI if the server's limits allow (`auto`: views and turns; `manual`: Refresh). */
export async function refreshAntigravityQuota(mode: "auto" | "manual"): Promise<AntigravityQuota | null> {
  const response = await fetch("/api/account/quotas/antigravity/refresh", {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  })
  if (response.status === 404) return null
  return (await check<{ quota: AntigravityQuota }>(response)).quota
}

export async function fetchAccounts(workspaceId?: string, fresh = false): Promise<AgentAccount[]> {
  const body = await check<{ profiles: AgentAccount[] }>(
    await fetch(scoped("/api/agent-profiles", { workspace: workspaceId, fresh: fresh ? "1" : undefined }), {
      credentials: "include",
      cache: "no-store",
    }),
  )
  return body.profiles
}

export async function createAccount(
  input: { provider: AccountProvider; label: string; context: AccountContext },
  workspaceId?: string,
): Promise<AgentAccount> {
  const body = await check<{ profile: AgentAccount }>(
    await fetch(scoped("/api/agent-profiles", { workspace: workspaceId }), {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
  )
  return body.profile
}

export async function updateAccount(
  id: string,
  patch: { label?: string; context?: AccountContext },
  workspaceId?: string,
): Promise<void> {
  await check(
    await fetch(scoped(`/api/agent-profiles/${encodeURIComponent(id)}`, { workspace: workspaceId }), {
      method: "PATCH",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  )
}

/** Sets, or with null turns off, an account's session timer. */
export async function setSessionTimer(
  id: string,
  value: { cron: string; timezone: string } | null,
  workspaceId?: string,
): Promise<void> {
  await check(
    await fetch(scoped(`/api/agent-profiles/${encodeURIComponent(id)}/session-timer`, { workspace: workspaceId }), {
      method: "PUT",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(value ?? { cron: null }),
    }),
  )
}

/** Fires an account's session timer now; resolves with how it went. */
export async function runSessionTimer(id: string, workspaceId?: string): Promise<{ ok: boolean; error: string | null }> {
  return check<{ ok: boolean; error: string | null }>(
    await fetch(scoped(`/api/agent-profiles/${encodeURIComponent(id)}/session-timer/run`, { workspace: workspaceId }), {
      method: "POST",
      credentials: "include",
    }),
  )
}

export async function deleteAccount(id: string, workspaceId?: string): Promise<void> {
  await check(
    await fetch(scoped(`/api/agent-profiles/${encodeURIComponent(id)}`, { workspace: workspaceId }), {
      method: "DELETE",
      credentials: "include",
    }),
  )
}

export async function signOutAccount(id: string, workspaceId?: string): Promise<void> {
  await check(
    await fetch(scoped(`/api/agent-profiles/${encodeURIComponent(id)}/credentials`, { workspace: workspaceId }), {
      method: "DELETE",
      credentials: "include",
    }),
  )
}

/** A project's account settings: the caller's defaults, and which context it requires. */
export interface ProjectAccounts {
  requiredContext: AccountContext | null
  defaults: Partial<Record<AccountProvider, string>>
  canManage: boolean
}

export async function fetchProjectAccounts(projectHash: string): Promise<ProjectAccounts> {
  return check(
    await fetch(`/api/projects/${encodeURIComponent(projectHash)}/accounts`, { credentials: "include", cache: "no-store" }),
  )
}

export async function saveProjectDefaultAccount(projectHash: string, provider: AccountProvider, profileId: string | null): Promise<void> {
  await check(
    await fetch(`/api/projects/${encodeURIComponent(projectHash)}/accounts/default/${provider}`, {
      method: "PUT",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId }),
    }),
  )
}

export async function saveProjectRequiredContext(projectHash: string, context: AccountContext | null): Promise<void> {
  await check(
    await fetch(`/api/projects/${encodeURIComponent(projectHash)}/accounts/required-context`, {
      method: "PUT",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ context }),
    }),
  )
}

/** "Signed in", "Limited until 14:05", "Signed out": an account's state in a few words. */
export function accountStatus(account: Pick<AgentAccount, "authStatus" | "limitedUntil" | "limitEstimated">): {
  label: string
  tone: "ok" | "warn" | "muted"
} {
  if (account.limitedUntil) {
    const at = new Date(account.limitedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    return { label: `Limited until ${account.limitEstimated ? "~" : ""}${at}`, tone: "warn" }
  }
  if (account.authStatus === "signed_in") return { label: "Signed in", tone: "ok" }
  if (account.authStatus === "signed_out") return { label: "Signed out", tone: "warn" }
  return { label: "Not checked", tone: "muted" }
}

/**
 * Why a message in this session would be refused for want of credentials --
 * it runs on its starter's own subscription and they have none set up -- or
 * null when it could run.
 */
export async function fetchRunCheck(threadId: string): Promise<string | null> {
  const body = await check<{ refusal: string | null }>(
    await fetch(`/api/threads/${encodeURIComponent(threadId)}/run-check`, { credentials: "include" }),
  );
  return body.refusal;
}

/** One vendor CLI against its latest release (Settings → AI providers → Update harnesses). */
export interface HarnessStatus {
  id: "claude" | "codex" | "antigravity";
  label: string;
  installed: string | null;
  latest: string | null;
  updateAvailable: boolean;
  managed: boolean;
  error?: string;
}

export interface HarnessUpdateResult extends HarnessStatus {
  outcome: "updated" | "current" | "skipped" | "failed";
  previous?: string | null;
  message?: string;
}

/** Server admins only: checks every CLI's latest version and installs the newer ones. */
export async function updateHarnesses(): Promise<HarnessUpdateResult[]> {
  const body = await check<{ results: HarnessUpdateResult[] }>(
    await fetch("/api/admin/harness-update", { method: "POST", credentials: "include" }),
  );
  return body.results;
}
