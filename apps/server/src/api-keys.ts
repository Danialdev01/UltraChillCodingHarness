import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { apiKeys, users, type Database } from "@ucch/db";

/**
 * Personal API keys: another app calls the REST API as the account that made
 * the key, with `Authorization: Bearer ucch_pat_...`.
 *
 * Only the token's SHA-256 is stored; the token is shown once, when it is
 * made. A `read` key may only GET. No key may manage the account (sign-in,
 * devices, passwords, stored secrets, other API keys, webhooks) or the server:
 * those stay behind a real sign-in (`apiKeyRefusal`).
 */

export const API_KEY_PREFIX = "ucch_pat_";
export const API_KEY_ACCESS = ["read", "write"] as const;
export type ApiKeyAccess = (typeof API_KEY_ACCESS)[number];
export const API_KEYS_PER_USER = 50;

/** What a list shows: never the token, nor its hash. */
export interface ApiKeySummary {
  id: string;
  name: string;
  prefix: string;
  access: ApiKeyAccess;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface ResolvedApiKey {
  id: string;
  userId: string;
  access: ApiKeyAccess;
}

export function isApiKeyToken(token: string | undefined): token is string {
  return typeof token === "string" && token.startsWith(API_KEY_PREFIX) && token.length > API_KEY_PREFIX.length + 20;
}

/** The token from `Authorization: Bearer ...`, when it is an API key. */
export function bearerApiKey(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  const match = value?.match(/^Bearer\s+(\S+)\s*$/i);
  return match && isApiKeyToken(match[1]) ? match[1] : undefined;
}

export function hashApiKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ACCOUNT_REFUSAL = "API keys cannot manage the account or the server; sign in for that";
const SECRET_REFUSAL = "API keys cannot read or change stored secrets; sign in for that";

/** AI usage and limits: the only account routes a key may read. */
const ACCOUNT_READS = new Set([
  "/api/account/quotas",
  "/api/account/quotas/accounts",
  "/api/account/quotas/antigravity",
  "/api/account/openrouter/quota",
]);
/** Routes that manage the account, sign a device in or run the server. */
const ACCOUNT_PREFIXES = [
  "/api/auth",
  "/api/setup",
  "/api/pair",
  "/api/account",
  "/api/admin",
  "/api/api-keys",
  "/api/webhooks",
  "/api/server",
  "/api/nodes/device",
  // Everyone's usage, for the server's admins; a person's own is under `/api/me`.
  "/api/usage-report",
  "/api/usage-history",
];
/** The only `/api/settings` writes that store no credential. */
const SETTINGS_WRITES = new Set([
  "/api/settings/session-branches",
  "/api/settings/agent-permission-mode",
  "/api/settings/context-handoff",
  "/api/settings/summary-agent",
  "/api/settings/default-model",
  "/api/settings/default-provider",
]);

const under = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/**
 * Why a request made with an API key is refused, or null to let it through.
 *
 * `route` is the matched route's pattern (`/api/projects/:hash/env`), never
 * the address as sent: the router decodes `%61ccount` before it matches, so a
 * check of the raw address could be walked around.
 */
export function apiKeyRefusal(method: string, route: string, access: ApiKeyAccess): string | null {
  const reading = READ_METHODS.has(method.toUpperCase());
  if (!(reading && ACCOUNT_READS.has(route)) && ACCOUNT_PREFIXES.some((prefix) => under(route, prefix))) return ACCOUNT_REFUSAL;
  if (/^\/api\/projects\/:hash\/env\/(project-key|unlock|vars\/:varId\/reveal|requests\/:id\/(approve|deny)|grants\/:id)$/.test(route)) return SECRET_REFUSAL;
  if (!reading) {
    if (under(route, "/api/settings") && !SETTINGS_WRITES.has(route)) return SECRET_REFUSAL;
    if (under(route, "/api/providers") && route !== "/api/providers/refresh") return SECRET_REFUSAL;
    if (under(route, "/api/agent-profiles")) return SECRET_REFUSAL;
    if (access === "read") return "this API key is read-only";
  }
  return null;
}

/** Requests one key may make in a minute. */
const API_KEY_REQUESTS_PER_MINUTE = 600;

/** Counts each key's requests in one-minute windows. */
export class ApiKeyLimiter {
  #windows = new Map<string, { count: number; until: number }>();

  constructor(private readonly max = API_KEY_REQUESTS_PER_MINUTE) {}

  /** Counts a request; the seconds to wait when the key is over its limit, else null. */
  take(id: string, now = Date.now()): number | null {
    let window = this.#windows.get(id);
    if (!window || window.until <= now) {
      if (this.#windows.size > 1000) for (const [key, old] of this.#windows) if (old.until <= now) this.#windows.delete(key);
      window = { count: 0, until: now + 60_000 };
      this.#windows.set(id, window);
    }
    window.count++;
    return window.count > this.max ? Math.max(1, Math.ceil((window.until - now) / 1000)) : null;
  }
}

/** How often `last_used_at` is written for a key in use. */
const LAST_USED_EVERY_MS = 60_000;
/** How long a resolved key is trusted before it is read again. */
const CACHE_MS = 30_000;

export class ApiKeyStore {
  #cache = new Map<string, { key: ResolvedApiKey; until: number }>();
  #lastUsedWritten = new Map<string, number>();
  /** When the keys in use here expire, so what they hold open is closed then. */
  #expiries = new Map<string, number>();
  /** Goes up whenever a key ends: a read begun before that is not cached. */
  #generation = 0;
  #onEnded: ((ids: readonly string[]) => void)[] = [];

  constructor(private readonly db: Database) {}

  /** Called with the ids of keys that stopped working: revoked, expired, or their account suspended. */
  onEnded(listener: (ids: readonly string[]) => void): void {
    this.#onEnded.push(listener);
  }

  #end(ids: readonly string[]): void {
    this.#generation++;
    const ended = new Set(ids);
    for (const [hash, entry] of this.#cache) if (entry.key && ended.has(entry.key.id)) this.#cache.delete(hash);
    for (const id of ids) this.#expiries.delete(id);
    if (ids.length > 0) for (const listener of this.#onEnded) listener(ids);
  }

  /** Ends what an account's keys hold open. The keys are kept, and refused for as long as it is suspended. */
  async accountSuspended(userId: string): Promise<void> {
    const rows = await this.db
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)));
    this.#end(rows.map((row) => row.id));
  }

  /** Ends the keys whose time has passed since they were last used. */
  sweepExpired(now = Date.now()): void {
    const expired = [...this.#expiries].filter(([, at]) => at <= now).map(([id]) => id);
    if (expired.length > 0) this.#end(expired);
  }

  async list(userId: string): Promise<ApiKeySummary[]> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)))
      .orderBy(desc(apiKeys.createdAt));
    return rows.map(summaryOf);
  }

  /** Makes a key; the token in the answer is the only time it is seen. */
  async create(
    userId: string,
    input: { name: string; access: ApiKeyAccess; expiresAt: Date | null },
  ): Promise<{ key: ApiKeySummary; token: string } | { error: string }> {
    const existing = await this.db
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)));
    if (existing.length >= API_KEYS_PER_USER) return { error: `at most ${API_KEYS_PER_USER} API keys per account` };
    const token = API_KEY_PREFIX + randomBytes(32).toString("base64url");
    const [row] = await this.db
      .insert(apiKeys)
      .values({
        userId,
        name: input.name,
        prefix: token.slice(0, API_KEY_PREFIX.length + 6),
        tokenHash: hashApiKey(token),
        access: input.access,
        expiresAt: input.expiresAt,
      })
      .returning();
    return { key: summaryOf(row!), token };
  }

  /** Revokes one of the account's keys; false when it has no such key. */
  async revoke(userId: string, id: string): Promise<boolean> {
    const rows = await this.db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    this.#end(rows.map((row) => row.id));
    return rows.length > 0;
  }

  /** The key a token names, if it is live. */
  async resolve(token: string, now = Date.now()): Promise<ResolvedApiKey | null> {
    if (!isApiKeyToken(token)) return null;
    const hash = hashApiKey(token);
    const cached = this.#cache.get(hash);
    if (cached && cached.until > now) return cached.key;

    const generation = this.#generation;
    const [row] = await this.db
      .select({
        id: apiKeys.id,
        userId: apiKeys.userId,
        access: apiKeys.access,
        revokedAt: apiKeys.revokedAt,
        expiresAt: apiKeys.expiresAt,
        suspendedAt: users.suspendedAt,
      })
      .from(apiKeys)
      .innerJoin(users, eq(users.id, apiKeys.userId))
      .where(eq(apiKeys.tokenHash, hash))
      .limit(1);
    const live = row && !row.revokedAt && !row.suspendedAt && (!row.expiresAt || row.expiresAt.getTime() > now);
    const key: ResolvedApiKey | null = live ? { id: row.id, userId: row.userId, access: row.access } : null;
    if (this.#cache.size > 1000) this.#cache.clear();
    // An expiring key is not cached past its expiry.
    const until = Math.min(now + CACHE_MS, row?.expiresAt?.getTime() ?? Infinity);
    // A key made or restored a moment ago must not be held to an old "no".
    if (key && generation === this.#generation) this.#cache.set(hash, { key, until });
    if (key && row?.expiresAt) this.#expiries.set(key.id, row.expiresAt.getTime());

    if (key && now - (this.#lastUsedWritten.get(key.id) ?? 0) > LAST_USED_EVERY_MS) {
      this.#lastUsedWritten.set(key.id, now);
      this.db
        .update(apiKeys)
        .set({ lastUsedAt: new Date(now) })
        .where(eq(apiKeys.id, key.id))
        .catch(() => {});
    }
    return key;
  }

  /** Whether the key a principal was made from is still live (`apikey:<id>`). */
  async active(id: string): Promise<boolean> {
    const [row] = await this.db
      .select({ revokedAt: apiKeys.revokedAt, expiresAt: apiKeys.expiresAt, suspendedAt: users.suspendedAt })
      .from(apiKeys)
      .innerJoin(users, eq(users.id, apiKeys.userId))
      .where(eq(apiKeys.id, id))
      .limit(1);
    return Boolean(row && !row.revokedAt && !row.suspendedAt && (!row.expiresAt || row.expiresAt.getTime() > Date.now()));
  }
}

function summaryOf(row: typeof apiKeys.$inferSelect): ApiKeySummary {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    access: row.access,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
