import { randomBytes } from "node:crypto";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { agentProfiles, projectProfileDefaults, type AgentProfile, type Database } from "@ucch/db";
import type { ProfileRef } from "./profile-ref.js";
import { isWarmupProvider, nextRun, parseCronList } from "./session-warmup.js";

/**
 * Named Claude Code and Codex subscription accounts (`agent_profiles`):
 * "Work" and "Personal" logins side by side, each in its own folder under
 * the subject's (`ProviderService.credsDir`).
 *
 * The rows hold labels and what the harness observed, never anything the
 * CLI's sign-in wrote. A session moves between two accounts of one provider
 * when its person says so, or when a usage limit stops it (`decide.ts`,
 * `AgentTurnReactor.#freeAccount`).
 */

export type ProfileProvider = "claude" | "codex" | "antigravity";
export type ProfileContext = "personal" | "work";
export type ProfileAuthStatus = "unknown" | "signed_in" | "signed_out";

/**
 * The providers every subject has a Default account of. Antigravity is not
 * among them: its one profile exists only for the pilot user (plan11),
 * through `extraProviders`.
 */
export const PROFILE_PROVIDERS: readonly ProfileProvider[] = ["claude", "codex"];
export const PROFILE_CONTEXTS: readonly ProfileContext[] = ["personal", "work"];
export const DEFAULT_PROFILE_LABEL = "Default";
export const PROFILE_LABEL_MAX = 40;
/** More than anyone signs in to, few enough that a list of them stays a list. */
export const PROFILES_PER_PROVIDER_MAX = 8;

/** When a limit gave no reset time, how long the account is treated as limited. */
export const ESTIMATED_LIMIT_MS = 5 * 60 * 60_000;

export function isProfileProvider(value: unknown): value is ProfileProvider {
  return value === "claude" || value === "codex" || value === "antigravity";
}

export function isProfileContext(value: unknown): value is ProfileContext {
  return value === "personal" || value === "work";
}

/** What a session, a card or a picker needs of a profile. */
export interface ProfileView {
  id: string;
  subject: string;
  provider: ProfileProvider;
  label: string;
  context: ProfileContext;
  isDefault: boolean;
  authStatus: ProfileAuthStatus;
  /** ISO, while limited; null otherwise. */
  limitedUntil: string | null;
  limitEstimated: boolean;
  lastUsedAt: string | null;
  createdAt: string;
  /** The session timer (`session-warmup.ts`); null on a provider that has none. */
  sessionTimer: SessionTimerView | null;
}

export interface SessionTimerView {
  /** Null when no schedule is set. */
  cron: string | null;
  timezone: string | null;
  /** ISO, the next time it fires within a week; null when none. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastOk: boolean | null;
  lastError: string | null;
}

export function sessionTimerView(row: AgentProfile, now = Date.now()): SessionTimerView | null {
  if (!isWarmupProvider(row.provider)) return null;
  let next: Date | null = null;
  if (row.warmupCron) {
    try {
      next = nextRun(parseCronList(row.warmupCron), row.warmupTimezone ?? "UTC", new Date(now));
    } catch {
      next = null;
    }
  }
  return {
    cron: row.warmupCron,
    timezone: row.warmupCron ? (row.warmupTimezone ?? "UTC") : null,
    nextRunAt: next?.toISOString() ?? null,
    lastRunAt: row.warmupLastAt?.toISOString() ?? null,
    lastOk: row.warmupLastOk,
    lastError: row.warmupLastError,
  };
}

export function isDefaultRow(row: Pick<AgentProfile, "dirName" | "provider">): boolean {
  return row.dirName === row.provider;
}

export function toRef(row: Pick<AgentProfile, "id" | "dirName">): ProfileRef {
  return { id: row.id, dirName: row.dirName };
}

/** Limited while the reset time is still ahead: no job has to clear it. */
export function limitedUntil(row: Pick<AgentProfile, "limitResetsAt">, now = Date.now()): Date | null {
  return row.limitResetsAt && row.limitResetsAt.getTime() > now ? row.limitResetsAt : null;
}

export function toView(row: AgentProfile, now = Date.now()): ProfileView {
  const until = limitedUntil(row, now);
  return {
    id: row.id,
    subject: row.subject,
    provider: row.provider as ProfileProvider,
    label: row.label,
    context: (isProfileContext(row.context) ? row.context : "personal"),
    isDefault: isDefaultRow(row),
    authStatus: (["signed_in", "signed_out"].includes(row.authStatus) ? row.authStatus : "unknown") as ProfileAuthStatus,
    limitedUntil: until?.toISOString() ?? null,
    limitEstimated: until ? row.limitEstimated : false,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    sessionTimer: sessionTimerView(row, now),
  };
}

/** A label as stored: trimmed, single-spaced, or null when it is not one. */
export function cleanLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim().replace(/\s+/g, " ");
  return label.length >= 1 && label.length <= PROFILE_LABEL_MAX ? label : null;
}

/**
 * Whether a project that asks for `required` accepts an account tagged
 * `context`. A project that asks for nothing accepts any.
 */
export function contextAllowed(required: string | null | undefined, context: string): boolean {
  return !required || required === context;
}

export class ProfileError extends Error {
  constructor(
    readonly code: "not_found" | "invalid" | "conflict" | "forbidden",
    message: string,
  ) {
    super(message);
  }
}

export class AgentProfiles {
  constructor(
    private readonly db: Database,
    /** Makes a new account's folder, `0700`, before its first sign-in. */
    private readonly makeDir: (subject: string, provider: ProfileProvider, profile: ProfileRef) => void,
    /** Removes a deleted account's folder, login and all. */
    private readonly removeDir: (subject: string, provider: ProfileProvider, profile: ProfileRef) => Promise<void>,
    /**
     * Providers a subject has beyond `PROFILE_PROVIDERS`: Antigravity, for
     * its pilot user alone. Anyone else never gets a row of it.
     */
    private readonly extraProviders: (subject: string) => readonly ProfileProvider[] = () => [],
  ) {}

  /** The providers `subject` keeps accounts of. */
  providersOf(subject: string): ProfileProvider[] {
    return [...PROFILE_PROVIDERS, ...this.extraProviders(subject).filter((p) => !PROFILE_PROVIDERS.includes(p))];
  }

  /**
   * A subject's accounts, Default first, then by age. The Default row of
   * each provider is made here the first time, pointing at the folder the
   * subject's login already used: nothing on disk moves.
   */
  async list(subject: string, provider?: ProfileProvider): Promise<AgentProfile[]> {
    const allowed = this.providersOf(subject);
    if (provider && !allowed.includes(provider)) return [];
    await Promise.all((provider ? [provider] : allowed).map((p) => this.#ensureDefault(subject, p)));
    const rows = await this.db
      .select()
      .from(agentProfiles)
      .where(provider ? and(eq(agentProfiles.subject, subject), eq(agentProfiles.provider, provider)) : eq(agentProfiles.subject, subject))
      .orderBy(asc(agentProfiles.createdAt));
    // A pilot that has been turned off leaves its row (and the history that
    // names it), but nobody sees it until it is on again.
    return rows
      .filter((row) => allowed.includes(row.provider as ProfileProvider))
      .sort((a, b) => Number(isDefaultRow(b)) - Number(isDefaultRow(a)));
  }

  async get(id: string): Promise<AgentProfile | null> {
    const [row] = await this.db.select().from(agentProfiles).where(eq(agentProfiles.id, id)).limit(1);
    return row ?? null;
  }

  /** The profile when it is `subject`'s own; never another subject's. */
  async owned(id: string, subject: string): Promise<AgentProfile | null> {
    const row = await this.get(id);
    return row && row.subject === subject ? row : null;
  }

  async defaultFor(subject: string, provider: ProfileProvider): Promise<AgentProfile> {
    if (!this.providersOf(subject).includes(provider)) throw new ProfileError("forbidden", "That provider is not available to this account.");
    return this.#ensureDefault(subject, provider);
  }

  async create(subject: string, provider: ProfileProvider, input: { label: unknown; context?: unknown }): Promise<AgentProfile> {
    // One personal Google account, one pilot profile (plan11).
    if (provider === "antigravity") throw new ProfileError("forbidden", "The Antigravity pilot has one profile; there is no other to add.");
    const label = cleanLabel(input.label);
    if (!label) throw new ProfileError("invalid", `Name the account in 1 to ${PROFILE_LABEL_MAX} characters.`);
    const context = input.context === undefined ? "personal" : input.context;
    if (!isProfileContext(context)) throw new ProfileError("invalid", "An account is tagged personal or work.");
    const existing = await this.list(subject, provider);
    if (existing.length >= PROFILES_PER_PROVIDER_MAX) {
      throw new ProfileError("conflict", `At most ${PROFILES_PER_PROVIDER_MAX} accounts per provider.`);
    }
    if (existing.some((row) => row.label.toLowerCase() === label.toLowerCase())) {
      throw new ProfileError("conflict", `There is already an account named "${label}".`);
    }
    // Random rather than the row id, so the folder is named before the row
    // exists and a reused label never lands in an old login's folder.
    const dirName = `${provider}-${randomBytes(6).toString("hex")}`;
    const [row] = await this.db
      .insert(agentProfiles)
      .values({ subject, provider, label, context, dirName })
      .returning();
    this.makeDir(subject, provider, toRef(row!));
    return row!;
  }

  async update(row: AgentProfile, input: { label?: unknown; context?: unknown }): Promise<AgentProfile> {
    const patch: Partial<Pick<AgentProfile, "label" | "context">> = {};
    if (input.label !== undefined) {
      const label = cleanLabel(input.label);
      if (!label) throw new ProfileError("invalid", `Name the account in 1 to ${PROFILE_LABEL_MAX} characters.`);
      const clash = (await this.list(row.subject, row.provider as ProfileProvider)).some(
        (other) => other.id !== row.id && other.label.toLowerCase() === label.toLowerCase(),
      );
      if (clash) throw new ProfileError("conflict", `There is already an account named "${label}".`);
      patch.label = label;
    }
    if (input.context !== undefined) {
      if (!isProfileContext(input.context)) throw new ProfileError("invalid", "An account is tagged personal or work.");
      patch.context = input.context;
    }
    if (Object.keys(patch).length === 0) return row;
    const [updated] = await this.db.update(agentProfiles).set(patch).where(eq(agentProfiles.id, row.id)).returning();
    return updated ?? row;
  }

  /**
   * Deletes a named account and its folder. Its sessions fall back to the
   * project's default or the Default account (`threads.profile_id` is set
   * null); the Default account itself is only ever signed out.
   */
  async remove(row: AgentProfile): Promise<void> {
    if (isDefaultRow(row)) throw new ProfileError("forbidden", "The Default account cannot be deleted; sign it out instead.");
    await this.removeDir(row.subject, row.provider as ProfileProvider, toRef(row));
    await this.db.delete(agentProfiles).where(eq(agentProfiles.id, row.id));
  }

  async setAuthStatus(id: string, status: ProfileAuthStatus): Promise<void> {
    await this.db.update(agentProfiles).set({ authStatus: status }).where(eq(agentProfiles.id, id));
  }

  /**
   * A turn on this account hit the plan's limit. `resetsAt` is the CLI's
   * own word; without one the account counts as limited for five hours,
   * said to be a guess.
   */
  async markLimited(id: string, resetsAt: Date | null, now = Date.now()): Promise<Date> {
    const at = resetsAt && resetsAt.getTime() > now ? resetsAt : new Date(now + ESTIMATED_LIMIT_MS);
    await this.db
      .update(agentProfiles)
      .set({ limitResetsAt: at, limitEstimated: !resetsAt || resetsAt.getTime() <= now })
      .where(eq(agentProfiles.id, id));
    return at;
  }

  /**
   * The CLI says the account has room again before the time kept for it: the
   * vendor reset early, the plan was raised, or the five hours were a guess.
   */
  async clearLimited(subject: string, provider: ProfileProvider, profile?: ProfileRef | null): Promise<void> {
    await this.db
      .update(agentProfiles)
      .set({ limitResetsAt: null, limitEstimated: false })
      .where(
        and(
          eq(agentProfiles.subject, subject),
          eq(agentProfiles.provider, provider),
          eq(agentProfiles.dirName, profile?.dirName ?? provider),
          isNotNull(agentProfiles.limitResetsAt),
        ),
      );
  }

  /** Sets, or with null turns off, an account's session timer; `value` is already checked (`cleanWarmup`). */
  async setSessionTimer(row: AgentProfile, value: { cron: string; timezone: string } | null): Promise<AgentProfile> {
    if (!isWarmupProvider(row.provider)) throw new ProfileError("forbidden", "This account has no session timer.");
    const [updated] = await this.db
      .update(agentProfiles)
      .set({ warmupCron: value?.cron ?? null, warmupTimezone: value?.timezone ?? null })
      .where(eq(agentProfiles.id, row.id))
      .returning();
    return updated ?? row;
  }

  async recordSessionTimer(id: string, result: { at: Date; ok: boolean; error: string | null }): Promise<void> {
    await this.db
      .update(agentProfiles)
      .set({ warmupLastAt: result.at, warmupLastOk: result.ok, warmupLastError: result.error })
      .where(eq(agentProfiles.id, id));
  }

  /** Every account, of anyone, with a session timer set. */
  async withSessionTimer(): Promise<AgentProfile[]> {
    return this.db.select().from(agentProfiles).where(isNotNull(agentProfiles.warmupCron));
  }

  async touch(id: string, now = new Date()): Promise<void> {
    await this.db.update(agentProfiles).set({ lastUsedAt: now }).where(eq(agentProfiles.id, id));
  }

  /** The account a person's new sessions in a project use, if they chose one. */
  async projectDefault(projectId: string, userId: string, provider: ProfileProvider): Promise<string | null> {
    const [row] = await this.db
      .select({ profileId: projectProfileDefaults.profileId })
      .from(projectProfileDefaults)
      .where(
        and(
          eq(projectProfileDefaults.projectId, projectId),
          eq(projectProfileDefaults.userId, userId),
          eq(projectProfileDefaults.provider, provider),
        ),
      )
      .limit(1);
    return row?.profileId ?? null;
  }

  async projectDefaults(projectId: string, userId: string): Promise<Partial<Record<ProfileProvider, string>>> {
    const rows = await this.db
      .select({ provider: projectProfileDefaults.provider, profileId: projectProfileDefaults.profileId })
      .from(projectProfileDefaults)
      .where(and(eq(projectProfileDefaults.projectId, projectId), eq(projectProfileDefaults.userId, userId)));
    const out: Partial<Record<ProfileProvider, string>> = {};
    for (const row of rows) if (isProfileProvider(row.provider)) out[row.provider] = row.profileId;
    return out;
  }

  /** Sets, or with null clears, a person's default account for a project. */
  async setProjectDefault(projectId: string, userId: string, provider: ProfileProvider, profileId: string | null): Promise<void> {
    const where = and(
      eq(projectProfileDefaults.projectId, projectId),
      eq(projectProfileDefaults.userId, userId),
      eq(projectProfileDefaults.provider, provider),
    );
    if (!profileId) {
      await this.db.delete(projectProfileDefaults).where(where);
      return;
    }
    await this.db
      .insert(projectProfileDefaults)
      .values({ projectId, userId, provider, profileId })
      .onConflictDoUpdate({
        target: [projectProfileDefaults.projectId, projectProfileDefaults.userId, projectProfileDefaults.provider],
        set: { profileId },
      });
  }

  async #ensureDefault(subject: string, provider: ProfileProvider): Promise<AgentProfile> {
    // Its sign-in is a Google personal account: tagged personal from the start.
    const context = provider === "antigravity" ? "personal" : undefined;
    const where = and(eq(agentProfiles.subject, subject), eq(agentProfiles.dirName, provider));
    const [found] = await this.db.select().from(agentProfiles).where(where).limit(1);
    if (found) return found;
    await this.db
      .insert(agentProfiles)
      .values({ subject, provider, label: DEFAULT_PROFILE_LABEL, dirName: provider, ...(context ? { context } : {}) })
      .onConflictDoNothing();
    const [row] = await this.db.select().from(agentProfiles).where(where).limit(1);
    if (!row) throw new Error(`Could not make the Default ${provider} account for ${subject}`);
    return row;
  }
}
