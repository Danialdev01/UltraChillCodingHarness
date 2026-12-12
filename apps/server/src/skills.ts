import { and, asc, count, eq, gte, max, sql } from "drizzle-orm";
import { skillUses, userSkills, type Database } from "@ucch/db";
import type { SkillEntry } from "@ucch/protocol/plain";

/**
 * A person's skills (Settings → Skills), as a turn and the settings page
 * read them. The catalog text itself is `skillCatalog` in
 * `@ucch/protocol`; this is the database side.
 */

/** How many days the Skills page's trend covers, today included. */
export const SKILL_USAGE_DAYS = 30;

/** The enabled skills a turn's catalog lists: names and descriptions, never bodies. */
export async function enabledSkills(db: Database, userId: string): Promise<SkillEntry[]> {
  return db
    .select({ name: userSkills.name, description: userSkills.description })
    .from(userSkills)
    .where(and(eq(userSkills.userId, userId), eq(userSkills.enabled, true)))
    .orderBy(asc(userSkills.name));
}

/**
 * One enabled skill's instructions, or null: unknown, someone else's, or
 * turned off since the catalog was built. A load is a use, and is counted
 * for the Skills page; counting never fails the load.
 */
export async function loadSkill(
  db: Database,
  userId: string,
  name: string,
  context: { threadId?: string | null; onError?: (error: unknown) => void } = {},
): Promise<string | null> {
  const [row] = await db
    .select({ id: userSkills.id, body: userSkills.body })
    .from(userSkills)
    .where(and(eq(userSkills.userId, userId), eq(userSkills.name, name), eq(userSkills.enabled, true)))
    .limit(1);
  if (!row) return null;
  await db
    .insert(skillUses)
    .values({ userId, skillId: row.id, threadId: context.threadId ?? null })
    .catch((error: unknown) => context.onError?.(error));
  return row.body;
}

export interface SkillUsage {
  total: number;
  /** Uses in the last `SKILL_USAGE_DAYS` days. */
  recent: number;
  lastUsedAt: string | null;
  /** One count per day, oldest first, ending today (UTC). */
  daily: number[];
}

/** The UTC day a time falls on, as `YYYY-MM-DD`. */
const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/**
 * Every skill a person keeps, without bodies, for the settings list, each
 * with how often sessions have loaded it.
 */
export async function listSkills(db: Database, userId: string, now = new Date()) {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (SKILL_USAGE_DAYS - 1)));
  const [rows, totals, days] = await Promise.all([
    db
      .select({
        id: userSkills.id,
        name: userSkills.name,
        description: userSkills.description,
        enabled: userSkills.enabled,
        // Characters, not the text: the list never carries a body.
        size: sql<number>`length(${userSkills.body})`.mapWith(Number),
        createdAt: userSkills.createdAt,
        updatedAt: userSkills.updatedAt,
      })
      .from(userSkills)
      .where(eq(userSkills.userId, userId))
      .orderBy(asc(userSkills.name)),
    db
      .select({ skillId: skillUses.skillId, n: count(), last: max(skillUses.usedAt) })
      .from(skillUses)
      .where(eq(skillUses.userId, userId))
      .groupBy(skillUses.skillId),
    db
      .select({
        skillId: skillUses.skillId,
        day: sql<string>`to_char(${skillUses.usedAt} at time zone 'UTC', 'YYYY-MM-DD')`,
        n: count(),
      })
      .from(skillUses)
      .where(and(eq(skillUses.userId, userId), gte(skillUses.usedAt, since)))
      .groupBy(skillUses.skillId, sql`2`),
  ]);

  const index = new Map<string, number>();
  for (let i = 0; i < SKILL_USAGE_DAYS; i++) index.set(dayOf(new Date(since.getTime() + i * 86_400_000)), i);
  const usage = new Map<string, SkillUsage>();
  const of = (skillId: string) => {
    let u = usage.get(skillId);
    if (!u) {
      u = { total: 0, recent: 0, lastUsedAt: null, daily: Array.from({ length: SKILL_USAGE_DAYS }, () => 0) };
      usage.set(skillId, u);
    }
    return u;
  };
  for (const t of totals) {
    const u = of(t.skillId);
    u.total = Number(t.n);
    u.lastUsedAt = t.last ? new Date(t.last).toISOString() : null;
  }
  for (const d of days) {
    const i = index.get(d.day);
    if (i === undefined) continue;
    const u = of(d.skillId);
    u.daily[i] = (u.daily[i] ?? 0) + Number(d.n);
    u.recent += Number(d.n);
  }

  return rows.map(({ createdAt, updatedAt, ...row }) => ({
    ...row,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    usage: usage.get(row.id) ?? { total: 0, recent: 0, lastUsedAt: null, daily: Array.from({ length: SKILL_USAGE_DAYS }, () => 0) },
  }));
}

export async function skillCount(db: Database, userId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(userSkills).where(eq(userSkills.userId, userId));
  return row?.n ?? 0;
}
