import { randomBytes, createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { sessions, users, type Database } from "@ucch/db";
import {
  APPROVAL_CODE_ALPHABET,
  APPROVAL_CODE_LENGTH,
  isAvatarDataUrl,
  normalizeApprovalCode,
  type Scope,
  type SessionVia,
} from "@ucch/protocol";
import type { Config } from "./config.js";
import { isApiKeyToken, type ApiKeyAccess, type ApiKeyStore } from "./api-keys.js";
import { hashPassword, verifyPassword } from "./password.js";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TICKET_TTL_MS = 5 * 60 * 1000; //             5 minutes
const SESSION_CACHE_MS = 15 * 1000; //             15 seconds
const SESSION_CACHE_MAX = 10_000;
const LAST_SEEN_EVERY_MS = 5 * 60 * 1000; //       5 minutes
/** How long a new device may wait for approval before it has to sign in again. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000;

/** One signed-in browser, as Settings -> Account -> Devices shows it. */
export interface DeviceSession {
  /** Derived from the session's stored id, never the id itself. */
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
  /** How it signed in: directly, through UCCH Connect's tunnel, or with a pairing link. */
  via: SessionVia;
  /** Waiting for one of the account's approved devices to let it in. */
  pending: boolean;
  /** What a pending device shows on its screen, so the right one is approved. */
  approvalCode: string | null;
}

/** Where a pending device stands (`GET /api/auth/approval-status`). */
export type ApprovalStatus =
  | { state: "approved" }
  | { state: "pending"; code: string; expiresAt: string }
  | { state: "signed_out" };

export interface Principal {
  userId: string;
  sessionId: string;
  scopes: Scope[];
  /**
   * Set only on principals the server makes for itself, acting for a
   * person (a subagent's session, a switch a limit started): commands that
   * no client may send are allowed from it. Never set from a request.
   */
  internal?: true;
  /**
   * Set only by the task pipeline, on a coding turn: the part of its prompt
   * a person wrote (the task's title and plan). Skills are looked for there,
   * and not in the documentation and agents' words around it.
   */
  skillText?: string;
  /**
   * A new device waiting for approval (plan9 §E): it may only ask whether it
   * has been let in, or sign out. Every route but those refuses it.
   */
  pending?: true;
  /**
   * Made from a personal API key (`Authorization: Bearer ucch_pat_...`), not
   * a sign-in. `sessionId` is then `apikey:<id>`.
   */
  apiKey?: { id: string; access: ApiKeyAccess };
}

const API_KEY_SESSION = "apikey:";

/**
 * Sessions live in Postgres; WebSocket tickets live in memory.
 *
 * The split is deliberate. A browser cannot set an Authorization header on a
 * WebSocket handshake, and putting a long-lived session token in the query
 * string would leak it into proxy logs and Referer headers. Instead the client
 * exchanges its session cookie for a short-lived single-use ticket over HTTPS
 * and spends that on the upgrade. Tickets are ephemeral by nature, so losing
 * them on restart is correct rather than a limitation.
 */
export class AuthService {
  // Native requests have already authenticated with the desktop launch secret.
  private get localPrincipal(): boolean {
    return this.config.DEV_AUTH_BYPASS || this.config.UCCH_NATIVE === "1";
  }

  #tickets = new Map<string, { principal: Principal; expiresAt: number }>();

  /**
   * Recently resolved sessions, by hashed id.
   *
   * Every API request resolves its cookie, and a page load is a dozen
   * requests; without this each one was a round trip to Postgres for the
   * same row. Every way a session ends goes through this class and drops
   * its entry, so the window in which a revoked session still works is
   * zero on this process -- the TTL only bounds how stale an entry can get
   * if a row is deleted from outside it.
   */
  #sessionCache = new Map<string, { principal: Principal; expiresAt: number; cachedUntil: number }>();

  /** Sessions ended a moment ago: a read of one still in flight must not bring it back. */
  #ended = new Map<string, number>();
  #onEnded: ((sessionIds: readonly string[]) => void)[] = [];

  constructor(
    private readonly db: Database,
    private readonly config: Config,
    private readonly apiKeys?: ApiKeyStore,
  ) {
    // What a key holds open -- tickets, sockets, streams -- goes with it.
    this.apiKeys?.onEnded((ids) => this.#end(ids.map((id) => API_KEY_SESSION + id)));
    // Expired tickets and cached sessions are also rejected on use; this
    // sweep only bounds memory.
    setInterval(() => this.#sweep(), 60_000).unref();
  }

  /**
   * A new session. With `pending`, it is a new device the approval gate
   * holds back: it gets a code to show, and nothing else, until one of the
   * account's approved devices lets it in (`approveDevice`).
   */
  async createSession(
    userId: string,
    scopes: Scope[],
    device: { userAgent?: string | null; ip?: string | null } = {},
    options: { via?: SessionVia; pending?: boolean } = {},
  ): Promise<string> {
    const id = randomBytes(32).toString("base64url");
    await this.db.insert(sessions).values({
      id: hashToken(id),
      userId,
      scopes,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      userAgent: device.userAgent?.slice(0, 512) || null,
      ip: device.ip?.slice(0, 64) || null,
      via: options.via ?? "local",
      ...(options.pending
        ? { approvalState: "pending", approvalCode: approvalCode(), approvalExpiresAt: new Date(Date.now() + APPROVAL_TTL_MS) }
        : {}),
    });
    return id;
  }

  /**
   * Whether the account has a device that could approve a new one. With
   * none, the approval gate lets a sign-in through: there would be nobody
   * to let it in.
   */
  async hasApprovedSession(userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.approvalState, "approved"), sql`${sessions.expiresAt} > now()`))
      .limit(1);
    return Boolean(row);
  }

  /** The hashed id of a session token, as principals carry it. */
  sessionIdOf(token: string): string {
    return hashToken(token);
  }

  /**
   * Lets a pending device in, from one of the same account's approved
   * devices: by the code it shows, or by its row in the Devices list.
   * Scoped to the account, so another account's code matches nothing.
   */
  async approveDevice(userId: string, match: { code: string } | { device: string }): Promise<boolean> {
    const rows = await this.db
      .select({ id: sessions.id, code: sessions.approvalCode, expiresAt: sessions.approvalExpiresAt })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.approvalState, "pending")));
    const now = Date.now();
    const wanted = "code" in match ? normalizeApprovalCode(match.code) : null;
    const target = rows.find(
      (row) =>
        (row.expiresAt?.getTime() ?? 0) > now &&
        ("code" in match ? row.code !== null && row.code === wanted : deviceId(row.id) === match.device),
    );
    if (!target) return false;
    const updated = await this.db
      .update(sessions)
      .set({ approvalState: "approved", approvalCode: null, approvalExpiresAt: null })
      .where(and(eq(sessions.id, target.id), eq(sessions.approvalState, "pending")))
      .returning({ id: sessions.id });
    // Its cached principal still says pending.
    this.#sessionCache.delete(target.id);
    return updated.length > 0;
  }

  /** Where the device holding `token` stands. */
  async approvalStatus(token: string | undefined): Promise<ApprovalStatus> {
    if (this.localPrincipal) return { state: "approved" };
    if (!token) return { state: "signed_out" };
    const [row] = await this.db
      .select({
        state: sessions.approvalState,
        code: sessions.approvalCode,
        approvalExpiresAt: sessions.approvalExpiresAt,
        expiresAt: sessions.expiresAt,
      })
      .from(sessions)
      .where(eq(sessions.id, hashToken(token)))
      .limit(1);
    const now = Date.now();
    if (!row || row.expiresAt.getTime() < now) return { state: "signed_out" };
    if (row.state !== "pending") return { state: "approved" };
    if (!row.approvalExpiresAt || row.approvalExpiresAt.getTime() < now || !row.code) return { state: "signed_out" };
    return { state: "pending", code: row.code, expiresAt: row.approvalExpiresAt.toISOString() };
  }

  /** Signs out every session that came through the tunnel or a pairing link, on every account. */
  async revokeRemoteSessions(): Promise<number> {
    const removed = await this.db
      .delete(sessions)
      .where(inArray(sessions.via, ["connect", "pairing"]))
      .returning({ id: sessions.id });
    this.#end(removed.map((row) => row.id));
    return removed.length;
  }

  async remoteSessionCount(): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(sessions)
      .where(and(inArray(sessions.via, ["connect", "pairing"]), sql`${sessions.expiresAt} > now()`));
    return row?.n ?? 0;
  }

  /** Every live session of one account, most recently used first. */
  async listDevices(userId: string, currentSessionId: string): Promise<DeviceSession[]> {
    const rows = await this.db
      .select({
        id: sessions.id,
        userAgent: sessions.userAgent,
        ip: sessions.ip,
        createdAt: sessions.createdAt,
        lastSeenAt: sessions.lastSeenAt,
        expiresAt: sessions.expiresAt,
        via: sessions.via,
        approvalState: sessions.approvalState,
        approvalCode: sessions.approvalCode,
        approvalExpiresAt: sessions.approvalExpiresAt,
      })
      .from(sessions)
      .where(eq(sessions.userId, userId));
    const now = Date.now();
    return rows
      .filter((row) => row.expiresAt.getTime() > now)
      // A device that waited too long is gone; the sweep deletes its row.
      .filter((row) => row.approvalState !== "pending" || (row.approvalExpiresAt?.getTime() ?? 0) > now)
      .map((row) => ({
        id: deviceId(row.id),
        userAgent: row.userAgent,
        ip: row.ip,
        createdAt: row.createdAt.toISOString(),
        // The session in hand is being used right now, whatever the column says.
        lastSeenAt: (row.id === currentSessionId ? new Date(now) : row.lastSeenAt).toISOString(),
        current: row.id === currentSessionId,
        via: (row.via as SessionVia) ?? "local",
        pending: row.approvalState === "pending",
        approvalCode: row.approvalState === "pending" ? row.approvalCode : null,
      }))
      .sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  /**
   * Signs one of the account's own sessions out, by the id `listDevices`
   * gave it. Scoped to the user, so a guessed id of someone else's session
   * matches nothing. Returns whether one was ended.
   */
  async revokeDevice(userId: string, device: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, userId));
    const match = rows.find((row) => deviceId(row.id) === device);
    if (!match) return false;
    await this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.id, match.id)));
    this.#end([match.id]);
    return true;
  }

  /** Signs out every session of the account but `keepSessionId`; returns how many. */
  async revokeOtherDevices(userId: string, keepSessionId: string): Promise<number> {
    const removed = await this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)))
      .returning({ id: sessions.id });
    this.#end(removed.map((row) => row.id));
    return removed.length;
  }

  /**
   * Ends every session an account has, on every device: a server admin
   * suspended it, reset its password, or is deleting it.
   */
  async endAllSessions(userId: string): Promise<number> {
    const removed = await this.db
      .delete(sessions)
      .where(eq(sessions.userId, userId))
      .returning({ id: sessions.id });
    this.#end(removed.map((row) => row.id));
    return removed.length;
  }

  /** Whether a server admin has suspended the account: it may not sign in. */
  async isSuspended(userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ at: users.suspendedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return Boolean(row?.at);
  }

  /**
   * Suspends or restores an account. Suspending ends its sessions in the
   * same breath, so nothing it had open keeps working. False for no such account.
   */
  async setSuspended(userId: string, suspended: boolean): Promise<boolean> {
    const updated = await this.db
      .update(users)
      .set({ suspendedAt: suspended ? sql`coalesce(${users.suspendedAt}, now())` : null })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (updated.length === 0) return false;
    if (suspended) {
      await this.endAllSessions(userId);
      await this.apiKeys?.accountSuspended(userId);
    }
    return true;
  }

  /**
   * A server admin sets an account's password without knowing the old one.
   * Every session the account had ends, as after any password change.
   */
  async adminSetPassword(userId: string, newPassword: string): Promise<boolean> {
    const passwordHash = await hashPassword(newPassword);
    const updated = await this.db
      .update(users)
      .set({ passwordHash })
      .where(eq(users.id, userId))
      .returning({ id: users.id });
    if (updated.length === 0) return false;
    await this.endAllSessions(userId);
    return true;
  }

  /**
   * A password account made by a server admin. Null when the address is
   * taken. It may create workspaces unless told otherwise.
   */
  async adminCreateAccount(profile: {
    email: string;
    password: string;
    name?: string | null;
    canCreateWorkspaces?: boolean;
    storageQuotaBytes?: number | null;
    access?: Record<string, unknown>;
  }): Promise<string | null> {
    const normalized = normalizeEmail(profile.email);
    const [row] = await this.db
      .insert(users)
      .values({
        email: normalized,
        passwordHash: await hashPassword(profile.password),
        login: normalized.split("@")[0]!.slice(0, 64) || "user",
        name: profile.name?.trim() || null,
        canCreateWorkspaces: profile.canCreateWorkspaces ?? true,
        storageQuotaBytes: profile.storageQuotaBytes ?? null,
        access: profile.access ?? {},
      })
      .onConflictDoNothing({ target: users.email })
      .returning({ id: users.id });
    return row?.id ?? null;
  }

  async resolveSession(token: string | undefined): Promise<Principal | null> {
    // Checked even with DEV_AUTH_BYPASS, so a key's limits hold in development too.
    if (this.apiKeys && isApiKeyToken(token)) {
      const key = await this.apiKeys.resolve(token);
      if (!key) return null;
      const scopes: Scope[] = key.access === "read" ? ["read"] : ["read", "write", "exec"];
      return { userId: key.userId, sessionId: API_KEY_SESSION + key.id, scopes, apiKey: { id: key.id, access: key.access } };
    }
    if (this.localPrincipal) return this.#devPrincipal();
    if (!token) return null;

    const id = hashToken(token);
    const now = Date.now();
    const cached = this.#sessionCache.get(id);
    if (cached && cached.cachedUntil > now && cached.expiresAt > now) return cached.principal;
    this.#sessionCache.delete(id);
    return this.#readSession(id, now);
  }

  /**
   * Whether a session, by the id its principals carry, is still signed in.
   * What outlives the request that checked the cookie -- a ticket, a preview
   * cookie -- asks this instead.
   */
  async sessionActive(sessionId: string): Promise<boolean> {
    if (this.apiKeys && sessionId.startsWith(API_KEY_SESSION)) return this.apiKeys.active(sessionId.slice(API_KEY_SESSION.length));
    if (this.config.UCCH_NATIVE) return sessionId === "desktop";
    if (this.localPrincipal) return true;
    const now = Date.now();
    const cached = this.#sessionCache.get(sessionId);
    if (cached && cached.cachedUntil > now && cached.expiresAt > now) return true;
    return (await this.#readSession(sessionId, now)) !== null;
  }

  async #readSession(id: string, now: number): Promise<Principal | null> {
    const [row] = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, id))
      .limit(1);

    if (!row) return null;
    if (row.expiresAt.getTime() < now) {
      await this.db.delete(sessions).where(eq(sessions.id, row.id));
      this.#end([row.id]);
      return null;
    }
    if (this.#ended.has(id)) return null;
    const pending = row.approvalState === "pending";
    if (pending && (!row.approvalExpiresAt || row.approvalExpiresAt.getTime() < now)) {
      await this.db.delete(sessions).where(eq(sessions.id, row.id));
      this.#end([row.id]);
      return null;
    }
    // At most once per few minutes per session, and never awaited: "last
    // active" is a hint for the Devices list, not something a request waits on.
    if (row.lastSeenAt && now - row.lastSeenAt.getTime() > LAST_SEEN_EVERY_MS) {
      this.db
        .update(sessions)
        .set({ lastSeenAt: new Date(now) })
        .where(eq(sessions.id, id))
        .catch(() => {});
    }
    const principal: Principal = { userId: row.userId, sessionId: row.id, scopes: row.scopes as Scope[] };
    if (pending) principal.pending = true;
    if (this.#sessionCache.size >= SESSION_CACHE_MAX) this.#sessionCache.clear();
    // A pending device is cached only until its approval window closes.
    const expiresAt = pending ? Math.min(row.expiresAt.getTime(), row.approvalExpiresAt!.getTime()) : row.expiresAt.getTime();
    this.#sessionCache.set(id, { principal, expiresAt, cachedUntil: now + SESSION_CACHE_MS });
    return principal;
  }

  /** Deletes every expired session; returns how many went. */
  async sweepExpiredSessions(now = new Date()): Promise<number> {
    const removed = await this.db
      .delete(sessions)
      .where(
        or(
          lt(sessions.expiresAt, now),
          // New devices nobody approved in time.
          and(eq(sessions.approvalState, "pending"), isNotNull(sessions.approvalExpiresAt), lt(sessions.approvalExpiresAt, now)),
        ),
      )
      .returning({ id: sessions.id });
    this.#end(removed.map((row) => row.id));
    return removed.length;
  }

  /**
   * Called with the ids of sessions that just ended -- signed out, revoked
   * by a password change, expired -- for whatever they still hold open.
   */
  onSessionsEnded(listener: (sessionIds: readonly string[]) => void): void {
    this.#onEnded.push(listener);
  }

  /** Everything a session leaves behind: its cached principal, its tickets, its sockets. */
  #end(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const ended = new Set(ids);
    const now = Date.now();
    for (const id of ended) {
      this.#sessionCache.delete(id);
      this.#ended.set(id, now);
    }
    for (const [ticket, entry] of this.#tickets) {
      if (ended.has(entry.principal.sessionId)) this.#tickets.delete(ticket);
    }
    for (const listener of this.#onEnded) listener(ids);
  }

  /** Ends a session; returns its id, which is what its sockets' principals carry. */
  async revokeSession(token: string): Promise<string> {
    const id = hashToken(token);
    await this.db.delete(sessions).where(eq(sessions.id, id));
    this.#end([id]);
    return id;
  }

  issueTicket(principal: Principal): { ticket: string; expiresInMs: number } {
    if (principal.pending) throw new Error("a device waiting for approval gets no ticket");
    const ticket = randomBytes(32).toString("base64url");
    this.#tickets.set(ticket, { principal, expiresAt: Date.now() + TICKET_TTL_MS });
    return { ticket, expiresInMs: TICKET_TTL_MS };
  }

  /**
   * Single-use: the ticket is consumed whether or not it turns out to be
   * valid. Worth nothing once the session it was issued to has ended.
   */
  async redeemTicket(ticket: string | undefined): Promise<Principal | null> {
    if (this.config.DEV_AUTH_BYPASS && !this.config.UCCH_NATIVE) return this.#devPrincipal();
    if (!ticket) return null;

    const entry = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) return null;
    // A device waiting for approval gets no socket (plan9 §E3).
    if (entry.principal.pending) return null;
    return (await this.sessionActive(entry.principal.sessionId)) ? entry.principal : null;
  }

  /**
   * Verifies an email/password pair.
   *
   * Returns null for both "no such user" and "wrong password", and spends the
   * hashing work either way -- distinguishing the two would let an
   * unauthenticated caller enumerate registered addresses.
   */
  /**
   * Display fields for the signed-in user. Deliberately narrow: the password
   * hash and the encrypted GitHub token are never selected, so they cannot
   * reach a response by accident. Whether there is a password is asked of
   * the database, in the same read.
   */
  async getProfile(userId: string): Promise<{
    login: string;
    name: string | null;
    email: string | null;
    avatarUrl: string | null;
    hasPassword: boolean;
    canCreateWorkspaces: boolean;
  } | null> {
    const [row] = await this.db
      .select({
        login: users.login,
        name: users.name,
        email: users.email,
        avatarUrl: users.avatarUrl,
        hasPassword: sql<boolean>`coalesce(${users.passwordHash}, '') <> ''`,
        canCreateWorkspaces: users.canCreateWorkspaces,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    // The bypass user is a real row -- it is inserted at boot, because
    // projects carry a foreign key to it -- so it is read like any other and
    // only stood in for when it is genuinely missing. Returning a hardcoded
    // profile here instead meant every edit on the settings page saved and
    // then vanished: the row changed and the response did not.
    if (row) return row;
    if (this.localPrincipal && userId === DEV_USER_ID) {
      return { login: "dev", name: "Local Developer", email: null, avatarUrl: null, hasPassword: false, canCreateWorkspaces: true };
    }
    return null;
  }

/**
   * Changes the display name -- what the sidebar and every profile menu show.
   *
   * No password is asked for, unlike the email: a name is not a credential,
   * and changing it cannot be used to take an account over. It is stored
   * trimmed, and an empty name is stored as null so the display falls back
   * to the login rather than rendering a blank row.
   */
  async updateName(
    userId: string,
    name: string,
  ): Promise<{ name: string | null } | { error: "not_found" }> {
    const trimmed = name.trim();
    const stored = trimmed.length > 0 ? trimmed : null;

    const [row] = await this.db
      .update(users)
      .set({ name: stored })
      .where(eq(users.id, userId))
      .returning({ name: users.name });

    if (!row) return { error: "not_found" };
    return { name: row.name };
  }

  /**
   * Changes the address the account signs in with.
   *
   * The current password is required whenever the account has one. Holding a
   * session is not enough on its own: the email *is* the login identifier,
   * and an unattended browser could otherwise be used to take an account
   * over silently. An account that signs in through GitHub alone has no
   * password to ask for, so it is asked for nothing.
   */
  async updateEmail(
    userId: string,
    email: string,
    currentPassword: string | null,
  ): Promise<{ email: string } | { error: "wrong_password" | "taken" | "not_found" }> {
    const [row] = await this.db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) return { error: "not_found" };

    if (row.passwordHash) {
      const valid = await verifyPassword(currentPassword ?? "", row.passwordHash);
      if (!valid) return { error: "wrong_password" };
    }

    const normalized = normalizeEmail(email);
    try {
      await this.db.update(users).set({ email: normalized }).where(eq(users.id, userId));
      return { email: normalized };
    } catch (error) {
      // The unique index is the authority on whether an address is free: a
      // select first would leave a window in which two accounts both saw it
      // as available.
      if (isUniqueViolation(error)) return { error: "taken" };
      throw error;
    }
  }

  /**
   * Sets a new password, or adds the first one to a GitHub-only account.
   *
   * Every other session is revoked on success, and this one is not. Changing
   * a password is what someone does when they think it is known, and leaving
   * the sessions it protects alive would make the change cosmetic.
   */
  async changePassword(
    userId: string,
    currentPassword: string | null,
    newPassword: string,
    keepSessionId: string,
  ): Promise<{ ok: true; hadPassword: boolean } | { error: "wrong_password" | "not_found" }> {
    const [row] = await this.db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) return { error: "not_found" };

    if (row.passwordHash) {
      const valid = await verifyPassword(currentPassword ?? "", row.passwordHash);
      if (!valid) return { error: "wrong_password" };
    }

    const passwordHash = await hashPassword(newPassword);
    // Together, so a new password never stands beside the sessions it was
    // meant to end.
    const revoked = await this.db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          passwordHash,
          // A first password needed nothing but this session to add; stored
          // keys stay locked to it for an hour (see `passwordAddedAt`).
          ...(row.passwordHash ? {} : { passwordAddedAt: new Date() }),
        })
        .where(eq(users.id, userId));
      return tx
        .delete(sessions)
        .where(and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)))
        .returning({ id: sessions.id });
    });
    this.#end(revoked.map((session) => session.id));

    return { ok: true, hadPassword: row.passwordHash !== null };
  }

  /**
   * Stores or clears the profile picture.
   *
   * The value is checked against `isAvatarDataUrl` here as well as in the
   * browser, because the browser's copy is a convenience and this one is the
   * rule: it is what stops an arbitrary URL -- or an SVG, which can carry
   * script -- being written into a column every page renders into an `img`.
   */
  async updateAvatar(userId: string, dataUrl: string | null): Promise<boolean> {
    if (dataUrl !== null && !isAvatarDataUrl(dataUrl)) return false;
    await this.db.update(users).set({ avatarUrl: dataUrl }).where(eq(users.id, userId));
    return true;
  }

  /**
   * Checks the signed-in account's own password: the step-up before a stored
   * key is shown. `none` for an account with no password to check.
   */
  async checkPassword(userId: string, password: string): Promise<"ok" | "wrong" | "none"> {
    const [row] = await this.db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row?.passwordHash) return "none";
    return (await verifyPassword(password, row.passwordHash)) ? "ok" : "wrong";
  }

  /**
   * Whether the account has a password, and when a GitHub-only account added
   * its first one (null for any other account). Adding a first password
   * proves nothing beyond holding a session, so a fresh one cannot yet be
   * used to reveal keys.
   */
  async passwordState(userId: string): Promise<{ hasPassword: boolean; addedAt: Date | null }> {
    const [row] = await this.db
      .select({
        hasPassword: sql<boolean>`coalesce(${users.passwordHash}, '') <> ''`,
        addedAt: users.passwordAddedAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return { hasPassword: Boolean(row?.hasPassword), addedAt: row?.addedAt ?? null };
  }

  async verifyCredentials(identifier: string, password: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: users.id, passwordHash: users.passwordHash })
      .from(users)
      .where(identifier.includes("@")
        ? eq(users.email, normalizeEmail(identifier))
        : eq(users.passwordUsername, identifier.trim().toLowerCase()))
      .limit(1);

    const valid = await verifyPassword(password, row?.passwordHash ?? null);
    return valid && row ? row.id : null;
  }

  /**
   * Creates the account if the email is unused, otherwise leaves it alone.
   * Called on boot for the default user, so it must never overwrite a
   * password that has since been changed.
   */
  async ensurePasswordUser(profile: {
    email: string;
    password: string;
    login: string;
    name: string;
  }): Promise<{ id: string; created: boolean }> {
    const email = normalizeEmail(profile.email);

    const [existing] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (existing) return { id: existing.id, created: false };

    const [row] = await this.db
      .insert(users)
      .values({
        email,
        passwordHash: await hashPassword(profile.password),
        login: profile.login,
        name: profile.name,
      })
      // A concurrent boot could insert the same row between the select and
      // here; take whichever landed first rather than failing to start.
      .onConflictDoUpdate({ target: users.email, set: { email: sql`excluded.email` } })
      .returning({ id: users.id });

    return { id: row!.id, created: true };
  }

  /**
   * The account an address belongs to, and whether it can sign in with a
   * password -- what the email sign-in on a share or join link asks next.
   */
  async accountByEmail(email: string): Promise<{ id: string; hasPassword: boolean } | null> {
    const [row] = await this.db
      .select({ id: users.id, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.email, normalizeEmail(email)))
      .limit(1);
    return row ? { id: row.id, hasPassword: row.passwordHash !== null } : null;
  }

  /**
   * Whether an account may make workspaces of its own. Not one made on a
   * join or share link: it was invited in, and works in what was shared.
   */
  async canCreateWorkspaces(userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ can: users.canCreateWorkspaces })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    // The bypass user may be missing its row; it is the operator.
    return row?.can ?? (this.localPrincipal && userId === DEV_USER_ID);
  }

  /**
   * Whether an account is one of the server's operators -- an owner or admin
   * of the server itself: an address in `SERVER_ADMIN_EMAILS`, the default
   * account (`DEFAULT_USER_EMAIL`), or the bypass user. Only an operator is
   * given a Personal workspace of their own; anyone else starts with what was
   * shared with them, or makes their first workspace themselves.
   *
   * Never the "owner or admin of any workspace" fallback `isServerAdmin` has:
   * an account owns the workspace it just made, so that would hand everyone
   * a Personal workspace once they had any.
   */
  isOperator(userId: string, email: string | null | undefined): boolean {
    if (this.localPrincipal && userId === DEV_USER_ID) return true;
    if (!email) return false;
    const normalized = email.trim().toLowerCase();
    if (this.config.SERVER_ADMIN_EMAILS.includes(normalized)) return true;
    return Boolean(this.config.DEFAULT_USER_EMAIL && this.config.DEFAULT_USER_EMAIL.trim().toLowerCase() === normalized);
  }

  /** `isOperator`, reading the account's email. */
  async getsPersonalWorkspace(userId: string): Promise<boolean> {
    const [row] = await this.db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
    return this.isOperator(userId, row?.email);
  }

  /**
   * A new password account for an address that has none -- the first visit
   * to a link shared with it. Null when the address was taken meanwhile:
   * never a way to set the password of an account that already exists.
   * It is an invited account: it cannot create workspaces.
   */
  async createPasswordAccount(email: string, password: string): Promise<string | null> {
    const normalized = normalizeEmail(email);
    const [row] = await this.db
      .insert(users)
      .values({
        email: normalized,
        passwordHash: await hashPassword(password),
        login: normalized.split("@")[0]!.slice(0, 64) || "user",
        canCreateWorkspaces: false,
      })
      .onConflictDoNothing({ target: users.email })
      .returning({ id: users.id });
    return row?.id ?? null;
  }

  /** Whether a GitHub identity already has an account here. */
  async hasGithubUser(githubId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.githubId, githubId))
      .limit(1);
    return Boolean(row);
  }

  async upsertGithubUser(profile: {
    githubId: string;
    login: string;
    name: string | null;
    avatarUrl: string | null;
    accessTokenEncrypted: string;
  }): Promise<string> {
    const [row] = await this.db
      .insert(users)
      .values(profile)
      .onConflictDoUpdate({
        target: users.githubId,
        set: {
          login: profile.login,
          // Whatever the account already has wins: a name edited in Settings
          // must not be undone by the next sign-in. GitHub's own name still
          // fills an account that has never had one.
          name: sql`coalesce(${users.name}, excluded.name)`,
          avatarUrl: profile.avatarUrl,
          accessTokenEncrypted: profile.accessTokenEncrypted,
        },
      })
      .returning({ id: users.id });

    return row!.id;
  }

  #devPrincipal(): Principal {
    return {
      userId: DEV_USER_ID,
      sessionId: this.config.UCCH_NATIVE ? "desktop" : "dev",
      scopes: ["read", "write", "exec", "admin"],
    };
  }

  #sweep(): void {
    this.apiKeys?.sweepExpired();
    const now = Date.now();
    for (const [ticket, entry] of this.#tickets) {
      if (entry.expiresAt < now) this.#tickets.delete(ticket);
    }
    for (const [id, entry] of this.#sessionCache) {
      if (entry.cachedUntil < now) this.#sessionCache.delete(id);
    }
    for (const [id, at] of this.#ended) {
      if (now - at > 60_000) this.#ended.delete(id);
    }
  }
}

/** Addresses are compared case-insensitively; the local part is lowercased too. */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Fixed uuid so the bypass user is stable across restarts in development. */
/**
 * Whether a database error is a unique-index conflict.
 *
 * Postgres reports these as SQLSTATE 23505. Matched on the code rather than
 * the message, which is localised and names the index.
 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

export const DEV_USER_ID = "00000000-0000-4000-8000-000000000001";

/**
 * Session tokens are stored hashed, so a database leak does not hand over
 * live sessions.
 */
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * What the Devices list calls a session. Not its stored id: that id is what
 * tickets and preview cookies are checked against, so it stays server-side.
 */
function deviceId(sessionId: string): string {
  return createHash("sha256").update(`device:${sessionId}`).digest("base64url").slice(0, 22);
}

/** Six characters a person can read off one screen and find on another. */
function approvalCode(): string {
  const bytes = randomBytes(APPROVAL_CODE_LENGTH);
  return Array.from(bytes, (byte) => APPROVAL_CODE_ALPHABET[byte % APPROVAL_CODE_ALPHABET.length]).join("");
}
