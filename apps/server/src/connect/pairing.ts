import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { devicePairings, type Database } from "@ucch/db";
import type { PairingAccess, Scope } from "@ucch/protocol";

/**
 * Pairing a device (plan9 §D): a signed-in device makes a one-time link,
 * shown as a QR code, that signs another device in to the same account
 * with no password typed on a phone keyboard.
 *
 * The token travels in the link's fragment (`/pair#<token>`), which
 * browsers never send to a server, so it reaches no access log. Only its
 * hash is stored. It is spent by one atomic update, so two devices racing
 * for the same link cannot both win.
 */

export const PAIRING_TTL_MS = 5 * 60 * 1000;
/** Open links per account at once. */
export const PAIRING_OPEN_MAX = 5;

export const PAIRING_SCOPES: Record<PairingAccess, Scope[]> = {
  full: ["read", "write", "exec", "admin"],
  read: ["read"],
};

export interface PairingSummary {
  id: string;
  label: string | null;
  access: PairingAccess;
  expiresAt: string;
  usedAt: string | null;
}

export interface RedeemedPairing {
  userId: string;
  scopes: Scope[];
  label: string | null;
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function accessOf(scopes: readonly string[]): PairingAccess {
  return scopes.includes("write") ? "full" : "read";
}

export class PairingService {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  /** A new link; null when the account already has `PAIRING_OPEN_MAX` open ones. */
  async create(input: {
    userId: string;
    sessionId: string;
    access: PairingAccess;
    label?: string | null;
  }): Promise<{ id: string; token: string; expiresAt: Date } | null> {
    const now = new Date(this.now());
    const [open] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(devicePairings)
      .where(and(eq(devicePairings.userId, input.userId), isNull(devicePairings.usedAt), gt(devicePairings.expiresAt, now)));
    if ((open?.n ?? 0) >= PAIRING_OPEN_MAX) return null;

    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
    const [row] = await this.db
      .insert(devicePairings)
      .values({
        userId: input.userId,
        tokenHash: hash(token),
        scopes: PAIRING_SCOPES[input.access],
        label: input.label?.trim() || null,
        createdBySessionId: input.sessionId,
        expiresAt,
      })
      .returning({ id: devicePairings.id });
    return { id: row!.id, token, expiresAt };
  }

  /**
   * Spends a link. Null for a token that is unknown, used or expired -- one
   * answer for all three, so a guesser learns nothing.
   */
  async redeem(token: string): Promise<(RedeemedPairing & { id: string }) | null> {
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(token)) return null;
    const now = new Date(this.now());
    const [row] = await this.db
      .update(devicePairings)
      .set({ usedAt: now })
      .where(and(eq(devicePairings.tokenHash, hash(token)), isNull(devicePairings.usedAt), gt(devicePairings.expiresAt, now)))
      .returning({
        id: devicePairings.id,
        userId: devicePairings.userId,
        scopes: devicePairings.scopes,
        label: devicePairings.label,
      });
    if (!row) return null;
    return { id: row.id, userId: row.userId, scopes: row.scopes as Scope[], label: row.label };
  }

  /** Records which session the link made, for the Devices list's history. */
  async markUsedBy(id: string, sessionId: string): Promise<void> {
    await this.db.update(devicePairings).set({ usedBySessionId: sessionId }).where(eq(devicePairings.id, id));
  }

  /** One of the account's links, for the dialog waiting on it. */
  async get(userId: string, id: string): Promise<PairingSummary | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const [row] = await this.db
      .select()
      .from(devicePairings)
      .where(and(eq(devicePairings.userId, userId), eq(devicePairings.id, id)))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      label: row.label,
      access: accessOf(row.scopes),
      expiresAt: row.expiresAt.toISOString(),
      usedAt: row.usedAt?.toISOString() ?? null,
    };
  }

  /** Cancels an unused link. False when there was none to cancel. */
  async cancel(userId: string, id: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
    const removed = await this.db
      .delete(devicePairings)
      .where(and(eq(devicePairings.userId, userId), eq(devicePairings.id, id), isNull(devicePairings.usedAt)))
      .returning({ id: devicePairings.id });
    return removed.length > 0;
  }

  /** Drops links that expired a day ago or more; used ones are kept that long for the record. */
  async sweep(): Promise<number> {
    const removed = await this.db
      .delete(devicePairings)
      .where(lt(devicePairings.expiresAt, new Date(this.now() - 24 * 60 * 60 * 1000)))
      .returning({ id: devicePairings.id });
    return removed.length;
  }
}
