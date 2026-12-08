import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { apiKeys, type Database } from "@ucch/db";

/**
 * Personal API keys: another app calls the REST API as the account that made
 * the key, with `Authorization: Bearer ucch_pat_...`.
 *
 * Only the token's SHA-256 is stored; the token is shown once, when it is
 * made. A `read` key may only GET. No key may manage the account (sign-in,
 * devices, passwords, stored keys, other API keys) or the server: those stay
 * behind a real sign-in (`apiKeyRefusal`).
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

/** Routes no API key may call, whatever its access. */
const REFUSED_PREFIXES = ["/api/auth/", "/api/pair/", "/api/account/", "/api/admin/", "/api/api-keys"];
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Why a request made with an API key is refused, or null to let it through. */
export function apiKeyRefusal(method: string, url: string, access: ApiKeyAccess): string | null {
  const path = url.split("?")[0]!;
  if (REFUSED_PREFIXES.some((prefix) => path === prefix.replace(/\/$/, "") || path.startsWith(prefix))) {
    return "API keys cannot manage the account or the server; sign in for that";
  }
  if (access === "read" && !READ_METHODS.has(method.toUpperCase())) {
    return "this API key is read-only";
  }
  return null;
}

/** How often `last_used_at` is written for a key in use. */
const LAST_USED_EVERY_MS = 60_000;
/** How long a resolved key is trusted before it is read again. */
const CACHE_MS = 30_000;

export class ApiKeyStore {
  #cache = new Map<string, { key: ResolvedApiKey | null; until: number }>();
  #lastUsedWritten = new Map<string, number>();

  constructor(private readonly db: Database) {}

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
      .returning({ tokenHash: apiKeys.tokenHash });
    for (const row of rows) this.#cache.delete(row.tokenHash);
    return rows.length > 0;
  }

  /** The key a token names, if it is live. */
  async resolve(token: string, now = Date.now()): Promise<ResolvedApiKey | null> {
    if (!isApiKeyToken(token)) return null;
    const hash = hashApiKey(token);
    const cached = this.#cache.get(hash);
    if (cached && cached.until > now) return cached.key;

    const [row] = await this.db.select().from(apiKeys).where(eq(apiKeys.tokenHash, hash)).limit(1);
    const live = row && !row.revokedAt && (!row.expiresAt || row.expiresAt.getTime() > now);
    const key: ResolvedApiKey | null = live ? { id: row.id, userId: row.userId, access: row.access } : null;
    if (this.#cache.size > 1000) this.#cache.clear();
    // An expiring key is not cached past its expiry.
    const until = Math.min(now + CACHE_MS, row?.expiresAt?.getTime() ?? Infinity);
    this.#cache.set(hash, { key, until });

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
      .select({ revokedAt: apiKeys.revokedAt, expiresAt: apiKeys.expiresAt })
      .from(apiKeys)
      .where(eq(apiKeys.id, id))
      .limit(1);
    return Boolean(row && !row.revokedAt && (!row.expiresAt || row.expiresAt.getTime() > Date.now()));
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
