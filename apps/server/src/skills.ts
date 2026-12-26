import { createHash } from "node:crypto";
import { and, asc, count, eq, getTableColumns, gte, inArray, max, ne, sql } from "drizzle-orm";
import { skillGrants, skillUses, userSkillFiles, userSkills, users, type Database } from "@ucch/db";
import type { SkillAuditStatus, SkillEntry, SkillFinding, SkillUsageMode } from "@ucch/protocol/plain";

/**
 * A person's skills (Settings → Skills), as turns and the settings page read
 * them: the database side. The folders they are built in are
 * `skill-folders.ts`, the audit `skill-audit.ts`, loading one in a turn
 * `skill-use.ts`. The catalog text itself is `skillCatalog` in
 * `@ucch/protocol`.
 */

/** How many days the Skills page's trend covers, today included. */
export const SKILL_USAGE_DAYS = 30;

/** The file every skill folder holds. Kept with the others, as written, but served as `body`. */
export const SKILL_FILE_NAME = "SKILL.md";

export interface SkillFile {
  /** Relative to the skill's folder, `/` separated. */
  path: string;
  /** UTF-8 text, or base64 when `binary`. */
  content: string;
  binary: boolean;
}

export interface SkillRecord {
  id: string;
  userId: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
  trigger: string | null;
  usageMode: SkillUsageMode | null;
  auditStatus: SkillAuditStatus;
  findings: SkillFinding[];
  /** Empty for a skill kept since before folders: see `hashOf`. */
  contentHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export type SkillPatch = Partial<
  Pick<SkillRecord, "name" | "description" | "body" | "enabled" | "trigger" | "usageMode" | "auditStatus" | "findings" | "contentHash" | "updatedAt">
>;

export type NewSkill = SkillPatch & Pick<SkillRecord, "name" | "description" | "body">;

export interface SkillStore {
  list(userId: string): Promise<SkillRecord[]>;
  byId(userId: string, id: string): Promise<SkillRecord | null>;
  insert(userId: string, values: NewSkill, files: readonly SkillFile[]): Promise<SkillRecord>;
  /**
   * Writes a skill, and its files with it when given. With `expect`, only
   * while the row still says that (`contentHash`, and not approved by the
   * person meanwhile). False when nothing was written.
   */
  update(id: string, patch: SkillPatch, options?: { files?: readonly SkillFile[]; expect?: { contentHash: string; unapproved?: boolean } }): Promise<boolean>;
  remove(userId: string, id: string): Promise<boolean>;
  /** Every file kept for a skill, `SKILL.md` included. */
  files(skillId: string): Promise<SkillFile[]>;
  userMode(userId: string): Promise<SkillUsageMode>;
  setUserMode(userId: string, mode: SkillUsageMode): Promise<void>;
  grant(threadId: string, skillId: string, contentHash: string): Promise<void>;
  /** Whether one of these threads was allowed this very content. */
  granted(threadIds: readonly string[], skillId: string, contentHash: string): Promise<boolean>;
  recordUse(userId: string, skillId: string, threadId: string | null): Promise<void>;
  uses(userId: string, since: Date): Promise<{ totals: { skillId: string; n: number; last: Date | null }[]; days: { skillId: string; day: string; n: number }[] }>;
}

export function dbSkillStore(db: Database): SkillStore {
  const record = (row: typeof userSkills.$inferSelect): SkillRecord => ({
    ...row,
    usageMode: row.usageMode === "auto" || row.usageMode === "permission" ? row.usageMode : null,
    auditStatus: row.auditStatus as SkillAuditStatus,
    findings: row.auditFindings,
  });
  const columns = ({ findings, ...patch }: SkillPatch) => ({ ...patch, ...(findings !== undefined ? { auditFindings: findings } : {}) });
  const fileRows = (skillId: string, files: readonly SkillFile[]) => files.map((file) => ({ skillId, ...file }));
  return {
    async list(userId) {
      return (await db.select(getTableColumns(userSkills)).from(userSkills).where(eq(userSkills.userId, userId)).orderBy(asc(userSkills.name))).map(record);
    },
    async byId(userId, id) {
      const [row] = await db.select().from(userSkills).where(and(eq(userSkills.id, id), eq(userSkills.userId, userId))).limit(1);
      return row ? record(row) : null;
    },
    async insert(userId, values, files) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(userSkills)
          .values({ userId, ...(columns(values) as NewSkill) })
          .returning();
        if (files.length) await tx.insert(userSkillFiles).values(fileRows(row!.id, files));
        return record(row!);
      });
    },
    async update(id, patch, options = {}) {
      return db.transaction(async (tx) => {
        const rows = await tx
          .update(userSkills)
          .set(Object.keys(patch).length ? columns(patch) : { id })
          .where(
            and(
              eq(userSkills.id, id),
              options.expect ? eq(userSkills.contentHash, options.expect.contentHash) : undefined,
              options.expect?.unapproved ? ne(userSkills.auditStatus, "approved") : undefined,
            ),
          )
          .returning({ id: userSkills.id });
        if (rows.length === 0) return false;
        if (options.files) {
          await tx.delete(userSkillFiles).where(eq(userSkillFiles.skillId, id));
          if (options.files.length) await tx.insert(userSkillFiles).values(fileRows(id, options.files));
        }
        return true;
      });
    },
    async remove(userId, id) {
      const rows = await db.delete(userSkills).where(and(eq(userSkills.id, id), eq(userSkills.userId, userId))).returning({ id: userSkills.id });
      return rows.length > 0;
    },
    async files(skillId) {
      return db
        .select({ path: userSkillFiles.path, content: userSkillFiles.content, binary: userSkillFiles.binary })
        .from(userSkillFiles)
        .where(eq(userSkillFiles.skillId, skillId))
        .orderBy(asc(userSkillFiles.path));
    },
    async userMode(userId) {
      const [row] = await db.select({ mode: users.skillUsageMode }).from(users).where(eq(users.id, userId)).limit(1);
      return row?.mode === "permission" ? "permission" : "auto";
    },
    async setUserMode(userId, mode) {
      await db.update(users).set({ skillUsageMode: mode }).where(eq(users.id, userId));
    },
    async grant(threadId, skillId, contentHash) {
      await db
        .insert(skillGrants)
        .values({ threadId, skillId, contentHash })
        .onConflictDoUpdate({ target: [skillGrants.threadId, skillGrants.skillId], set: { contentHash } });
    },
    async granted(threadIds, skillId, contentHash) {
      const rows = await db
        .select({ skillId: skillGrants.skillId })
        .from(skillGrants)
        .where(and(inArray(skillGrants.threadId, [...threadIds]), eq(skillGrants.skillId, skillId), eq(skillGrants.contentHash, contentHash)))
        .limit(1);
      return rows.length > 0;
    },
    async recordUse(userId, skillId, threadId) {
      await db.insert(skillUses).values({ userId, skillId, threadId });
    },
    async uses(userId, since) {
      const [totals, days] = await Promise.all([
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
      return { totals, days };
    },
  };
}

/** The files a skill has besides `SKILL.md`: what is served and hashed with its body. */
export const extraFiles = (files: readonly SkillFile[]): SkillFile[] => files.filter((file) => file.path !== SKILL_FILE_NAME);

/** A hash of everything a session is given: what an audit, an approval and a grant speak for. */
export function hashSkill(skill: Pick<SkillRecord, "name" | "description" | "body">, files: readonly SkillFile[]): string {
  const extras = extraFiles(files)
    .map((f) => [f.path, f.binary, f.content])
    .sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([skill.name, skill.description, skill.body, extras])).digest("hex");
}

/** A skill's content hash, computed for one kept since before folders. */
export const hashOf = (skill: SkillRecord, files: readonly SkillFile[]): string => skill.contentHash || hashSkill(skill, files);

/** Whether sessions may be given it at all. */
export const isServed = (skill: SkillRecord): boolean => skill.enabled && (skill.auditStatus === "passed" || skill.auditStatus === "approved");

export async function servedSkills(store: SkillStore, userId: string): Promise<SkillRecord[]> {
  return (await store.list(userId)).filter(isServed);
}

/** The skills a turn's catalog lists: names, descriptions and triggers, never bodies. */
export async function enabledSkills(store: SkillStore, userId: string): Promise<SkillEntry[]> {
  return (await servedSkills(store, userId)).map((s) => ({ name: s.name, description: s.description, trigger: s.trigger }));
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
export async function listSkills(store: SkillStore, userId: string, now = new Date()) {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (SKILL_USAGE_DAYS - 1)));
  const [rows, { totals, days }] = await Promise.all([store.list(userId), store.uses(userId, since)]);

  const index = new Map<string, number>();
  for (let i = 0; i < SKILL_USAGE_DAYS; i++) index.set(dayOf(new Date(since.getTime() + i * 86_400_000)), i);
  const blank = (): SkillUsage => ({ total: 0, recent: 0, lastUsedAt: null, daily: Array.from({ length: SKILL_USAGE_DAYS }, () => 0) });
  const usage = new Map<string, SkillUsage>();
  const of = (skillId: string) => {
    let u = usage.get(skillId);
    if (!u) usage.set(skillId, (u = blank()));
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

  return Promise.all(
    rows.map(async (row) => {
      const files = await store.files(row.id);
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        enabled: row.enabled,
        // Characters, not the text: the list never carries a body.
        size: row.body.length,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        usage: usage.get(row.id) ?? blank(),
        trigger: row.trigger,
        usageMode: row.usageMode,
        auditStatus: row.auditStatus,
        findings: row.findings,
        contentHash: hashOf(row, files),
        fileCount: extraFiles(files).length,
      };
    }),
  );
}
