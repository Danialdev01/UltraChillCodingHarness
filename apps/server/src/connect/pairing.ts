import { createHash, randomBytes, randomInt } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { devicePairings, type Database } from "@ucch/db";
import { DEVICE_NODE_SCOPE, type PairingAccess, type Scope } from "@ucch/protocol";

/**
 * Pairing a device (plan9 §D): a signed-in device makes a one-time link,
 * shown as a QR code, that signs another device in to the same account
 * with no password typed on a phone keyboard.
 *
 * The token travels in the link's fragment (`/pair#<token>`), which
 * browsers never send to a server, so it reaches no access log. Only its
 * hash is stored. It is spent by one atomic update, so two devices racing
 * for the same link cannot both win.
 *
 * The same table carries UCCH Native sign-ins (plan14 §1, scope
 * `device-node`): a device-code flow, where the desktop asks first and the
 * person approves a short code in a browser that is already signed in. The
 * helpers for its codes are below; the flow itself is the node store's
 * (`nodes/store.ts`), because approving it registers a node.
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

// -- Device-code sign-in (scope `device-node`) ---------------------------------

/** How long a desktop's sign-in code may wait for approval. */
export const DEVICE_SIGN_IN_TTL_MS = 10 * 60 * 1000;
/** Seconds the desktop waits between polls. */
export const DEVICE_SIGN_IN_INTERVAL_S = 5;
/** The `scopes` a desktop sign-in row is stored with. */
export const DEVICE_SCOPES: readonly string[] = [DEVICE_NODE_SCOPE];

/** No 0/O, 1/I/L, vowels (no words) or look-alikes: read off one screen, typed on another. */
const USER_CODE_ALPHABET = "BCDFGHJKMNPQRSTVWXZ23456789";

/** `XXXX-XXXX`: 27^8 ≈ 2.8e11 codes, and approving needs a signed-in, rate-limited account. */
export function newUserCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A typed or linked user code in its one stored form, or null when it cannot be one. */
export function normalizeUserCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, "");
  if (code.length !== 8 || [...code].some((c) => !USER_CODE_ALPHABET.includes(c))) return null;
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function newDeviceCode(): string {
  return `ucch_dev_${randomBytes(32).toString("base64url")}`;
}

/** Whether a string is a raw Ed25519 public key in base64: exactly 32 bytes. */
export function isEd25519PublicKey(raw: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(raw)) return false;
  return Buffer.from(raw, "base64").length === 32;
}

export function hashPairingCode(code: string): string {
  return hash(code);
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
      .where(
        and(
          eq(devicePairings.tokenHash, hash(token)),
          isNull(devicePairings.usedAt),
          gt(devicePairings.expiresAt, now),
          // A desktop sign-in is approved, never redeemed as a browser session.
          isNotNull(devicePairings.userId),
          isNull(devicePairings.deviceCodeHash),
        ),
      )
      .returning({
        id: devicePairings.id,
        userId: devicePairings.userId,
        scopes: devicePairings.scopes,
        label: devicePairings.label,
      });
    if (!row?.userId) return null;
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
