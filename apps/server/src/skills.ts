import { and, asc, count, eq, sql } from "drizzle-orm";
import { userSkills, type Database } from "@ucch/db";
import type { SkillEntry } from "@ucch/protocol/plain";

/**
 * A person's skills (Settings → Account), as a turn and the settings page
 * read them. The catalog text itself is `skillCatalog` in
 * `@ucch/protocol`; this is the database side.
 */

/** The enabled skills a turn's catalog lists: names and descriptions, never bodies. */
export async function enabledSkills(db: Database, userId: string): Promise<SkillEntry[]> {
  return db
    .select({ name: userSkills.name, description: userSkills.description })
    .from(userSkills)
    .where(and(eq(userSkills.userId, userId), eq(userSkills.enabled, true)))
    .orderBy(asc(userSkills.name));
}

/** One enabled skill's instructions, or null: unknown, someone else's, or turned off since the catalog was built. */
export async function loadSkill(db: Database, userId: string, name: string): Promise<string | null> {
  const [row] = await db
    .select({ body: userSkills.body })
    .from(userSkills)
    .where(and(eq(userSkills.userId, userId), eq(userSkills.name, name), eq(userSkills.enabled, true)))
    .limit(1);
  return row ? row.body : null;
}

/** Every skill a person keeps, without bodies, for the settings list. */
export async function listSkills(db: Database, userId: string) {
  const rows = await db
    .select({
      id: userSkills.id,
      name: userSkills.name,
      description: userSkills.description,
      enabled: userSkills.enabled,
      // Characters, not the text: the list never carries a body.
      size: sql<number>`length(${userSkills.body})`.mapWith(Number),
      updatedAt: userSkills.updatedAt,
    })
    .from(userSkills)
    .where(eq(userSkills.userId, userId))
    .orderBy(asc(userSkills.name));
  return rows.map(({ updatedAt, ...row }) => ({ ...row, updatedAt: updatedAt.toISOString() }));
}

export async function skillCount(db: Database, userId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(userSkills).where(eq(userSkills.userId, userId));
  return row?.n ?? 0;
}
