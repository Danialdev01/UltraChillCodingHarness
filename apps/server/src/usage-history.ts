import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { projects, threads, turns, usageDays, users, workspaces, type Database } from "@ucch/db";
import {
  USAGE_HISTORY_VERSION,
  type UsageDay,
  type UsageDayBreakdown,
  type UsageDayFigures,
  type UsageDayMeta,
  type UsageDayModel,
  type UsageDayProject,
  type UsageDaySession,
} from "@ucch/protocol/plain";
import type { TokenUsage } from "@ucch/protocol";

/**
 * Usage history: each person's AI usage, one record per UTC day, kept in
 * `usage_days` after the sessions it counts are gone (a session's turns are
 * deleted with it; these records are not).
 *
 * The job (`UsageHistoryJob`) writes today's record every hour, so it is
 * never more than an hour behind, and closes yesterday's once the day is
 * over. On start it writes any day of the last month that has turns and no
 * closed record, so a server that was down at midnight loses nothing.
 *
 * A turn counts on the UTC day it started, for the person who pays for its
 * session -- the same attribution as the usage report (`usage-report.ts`):
 * the session's credential owner, else who started it, else the project's
 * creator.
 */

const DAY_MS = 86_400_000;
/** How far back the start-up catch-up looks. */
export const CATCH_UP_DAYS = 30;
/** How often the job runs. */
export const RUN_EVERY_MS = 60 * 60_000;
/**
 * How long after midnight a day is closed: a turn still running at midnight
 * gets this long to end, so its time and tokens are in the closed record.
 */
export const CLOSE_AFTER_MS = 60 * 60_000;

/** One turn as the day's record reads it. */
export interface UsageTurnRow {
  userId: string;
  userEmail: string | null;
  userName: string | null;
  threadId: string;
  threadTitle: string;
  provider: string | null;
  projectId: string;
  projectName: string;
  projectHash: string;
  workspaceId: string;
  workspaceName: string;
  model: string | null;
  costUsd: number;
  usage: TokenUsage | null;
  createdAt: Date;
  endedAt: Date | null;
  error: string | null;
  toolCalls: number;
  toolErrors: number;
  toolResultBytes: number;
  toolRawBytes: number;
  capturedOutputs: number;
  capturedBytes: number;
}

/** The UTC calendar day of an instant, `YYYY-MM-DD`. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** The day `delta` days from `day`. */
export function addDays(day: string, delta: number): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS));
}

export function dayBounds(day: string): { from: Date; to: Date } {
  const from = new Date(`${day}T00:00:00Z`);
  return { from, to: new Date(from.getTime() + DAY_MS) };
}

function zero(): UsageDayFigures {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    tokens: 0,
    costUsd: 0,
    timeSpentMs: 0,
    failed: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolResultBytes: 0,
    toolRawBytes: 0,
    capturedOutputs: 0,
    capturedBytes: 0,
  };
}

const FIGURE_KEYS = Object.keys(zero()) as (keyof UsageDayFigures)[];

/**
 * A figure a record written before it was counted lacks (the tool-output
 * bytes, plan12) adds as 0, so merging an old session never makes NaN.
 */
function add(into: UsageDayFigures, more: UsageDayFigures): void {
  for (const key of FIGURE_KEYS) into[key] = (into[key] ?? 0) + (more[key] ?? 0);
}

/** Keeps only the figures, whatever else the object carries. */
function figuresOf(from: UsageDayFigures): UsageDayFigures {
  const out = zero();
  add(out, from);
  return out;
}

function turnFigures(row: UsageTurnRow): UsageDayFigures {
  const usage = row.usage;
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const cacheRead = usage?.cacheReadInputTokens ?? 0;
  const cacheWrite = usage?.cacheCreationInputTokens ?? 0;
  const spent = row.endedAt ? Math.max(0, row.endedAt.getTime() - row.createdAt.getTime()) : 0;
  return {
    requests: 1,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    tokens: input + output + cacheRead + cacheWrite,
    costUsd: row.costUsd,
    timeSpentMs: spent,
    failed: row.error ? 1 : 0,
    toolCalls: row.toolCalls,
    toolErrors: row.toolErrors,
    toolResultBytes: row.toolResultBytes,
    toolRawBytes: row.toolRawBytes,
    capturedOutputs: row.capturedOutputs,
    capturedBytes: row.capturedBytes,
  };
}

const byCost = <T extends { costUsd: number; tokens: number }>(a: T, b: T) => b.costUsd - a.costUsd || b.tokens - a.tokens;

/** Each person's sessions that day, from the day's turns, with their figures per model. */
export function sessionsFromTurns(rows: readonly UsageTurnRow[]): Map<string, { sessions: UsageDaySession[]; projects: Map<string, ProjectInfo>; user: UserInfo }> {
  const out = new Map<string, { sessions: Map<string, UsageDaySession>; projects: Map<string, ProjectInfo>; user: UserInfo }>();
  for (const row of rows) {
    let person = out.get(row.userId);
    if (!person) {
      person = { sessions: new Map(), projects: new Map(), user: { email: row.userEmail, name: row.userName } };
      out.set(row.userId, person);
    }
    person.projects.set(row.projectId, {
      id: row.projectId,
      name: row.projectName,
      hash: row.projectHash,
      workspaceId: row.workspaceId,
      workspaceName: row.workspaceName,
    });
    const figures = turnFigures(row);
    const started = row.createdAt.toISOString();
    const ended = (row.endedAt ?? row.createdAt).toISOString();
    let session = person.sessions.get(row.threadId);
    if (!session) {
      session = {
        id: row.threadId,
        title: row.threadTitle,
        projectId: row.projectId,
        provider: row.provider,
        models: [],
        firstAt: started,
        lastAt: ended,
        ...zero(),
      };
      person.sessions.set(row.threadId, session);
    }
    add(session, figures);
    if (started < session.firstAt) session.firstAt = started;
    if (ended > session.lastAt) session.lastAt = ended;
    let model = session.models.find((m) => m.model === row.model);
    if (!model) {
      model = { model: row.model, ...zero() };
      session.models.push(model);
    }
    add(model, figures);
  }
  return new Map(
    [...out].map(([userId, person]) => [
      userId,
      { sessions: [...person.sessions.values()], projects: person.projects, user: person.user },
    ]),
  );
}

interface ProjectInfo {
  id: string;
  name: string;
  hash: string;
  workspaceId: string;
  workspaceName: string;
}

interface UserInfo {
  email: string | null;
  name: string | null;
}

/**
 * The day's record from its sessions: totals, per model and per project are
 * sums of the sessions, so nothing can disagree. `projects` names them;
 * a project missing from it (deleted since) keeps the name it had before.
 */
export function deriveDay(
  sessions: readonly UsageDaySession[],
  projectInfo: ReadonlyMap<string, ProjectInfo>,
): { totals: UsageDay["totals"]; breakdown: UsageDayBreakdown } {
  const totals = zero();
  const models = new Map<string | null, UsageDayModel>();
  const projectsOut = new Map<string, UsageDayProject>();
  for (const session of sessions) {
    add(totals, session);
    for (const m of session.models) {
      let model = models.get(m.model);
      if (!model) {
        model = { model: m.model, ...zero() };
        models.set(m.model, model);
      }
      add(model, m);
    }
    let project = projectsOut.get(session.projectId);
    if (!project) {
      const info = projectInfo.get(session.projectId);
      project = {
        id: session.projectId,
        name: info?.name ?? "Deleted project",
        hash: info?.hash ?? "",
        workspaceId: info?.workspaceId ?? "",
        workspaceName: info?.workspaceName ?? "",
        sessions: 0,
        ...zero(),
      };
      projectsOut.set(session.projectId, project);
    }
    project.sessions += 1;
    add(project, session);
  }
  return {
    totals: { ...totals, sessions: sessions.length, projects: projectsOut.size },
    breakdown: {
      models: [...models.values()].sort(byCost),
      projects: [...projectsOut.values()].sort(byCost),
      sessions: [...sessions].sort((a, b) => a.firstAt.localeCompare(b.firstAt)),
    },
  };
}

/**
 * The records to write for a day: each person's sessions from the turns,
 * merged with what was written before. A session the turns still have is
 * taken from them; one they no longer have (deleted since) is kept as it
 * was written, so a record never loses work it once counted.
 */
export function buildUsageDays(
  rows: readonly UsageTurnRow[],
  previous: readonly UsageDay[],
  day: string,
  complete: boolean,
  now: Date,
): UsageDay[] {
  const fresh = sessionsFromTurns(rows);
  const before = new Map(previous.map((record) => [record.userId, record]));
  const userIds = new Set([...fresh.keys(), ...before.keys()]);
  const out: UsageDay[] = [];
  for (const userId of userIds) {
    const current = fresh.get(userId);
    const old = before.get(userId);
    const sessions = new Map<string, UsageDaySession>();
    for (const s of old?.breakdown.sessions ?? []) sessions.set(s.id, s);
    for (const s of current?.sessions ?? []) sessions.set(s.id, s);
    const info = new Map<string, ProjectInfo>();
    for (const p of old?.breakdown.projects ?? []) {
      info.set(p.id, { id: p.id, name: p.name, hash: p.hash, workspaceId: p.workspaceId, workspaceName: p.workspaceName });
    }
    for (const [id, p] of current?.projects ?? []) info.set(id, p);
    const { totals, breakdown } = deriveDay([...sessions.values()], info);
    const meta: UsageDayMeta = {
      version: USAGE_HISTORY_VERSION,
      userEmail: current?.user.email ?? old?.meta.userEmail ?? null,
      userName: current?.user.name ?? old?.meta.userName ?? null,
      timeZone: "UTC",
      generatedAt: now.toISOString(),
    };
    out.push({ userId, day, complete, totals, breakdown, meta, updatedAt: now.toISOString() });
  }
  return out;
}

// -- Database ----------------------------------------------------------------

const payer = sql<string>`coalesce(${threads.credentialUserId}, ${threads.createdByUserId}, ${projects.userId})`;

/** Every turn that started on `day` (UTC), with whom it counts for. */
export async function readDayTurns(db: Database, day: string): Promise<UsageTurnRow[]> {
  const { from, to } = dayBounds(day);
  const rows = await db
    .select({
      userId: users.id,
      userEmail: users.email,
      userName: users.name,
      threadId: threads.id,
      threadTitle: threads.title,
      provider: threads.provider,
      projectId: projects.id,
      projectName: projects.name,
      projectHash: projects.hash,
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
      model: turns.model,
      costUsd: turns.costUsd,
      usage: turns.usage,
      createdAt: turns.createdAt,
      endedAt: turns.endedAt,
      error: turns.error,
      toolCalls: turns.toolCalls,
      toolErrors: turns.toolErrors,
      toolResultBytes: turns.toolResultBytes,
      toolRawBytes: turns.toolRawBytes,
      capturedOutputs: turns.capturedOutputs,
      capturedBytes: turns.capturedBytes,
    })
    .from(turns)
    .innerJoin(threads, eq(turns.threadId, threads.id))
    .innerJoin(projects, eq(threads.projectId, projects.id))
    .innerJoin(workspaces, eq(projects.workspaceId, workspaces.id))
    .innerJoin(users, sql`${users.id} = ${payer}`)
    .where(and(gte(turns.createdAt, from), lt(turns.createdAt, to)));
  return rows.map((row) => ({ ...row, costUsd: Number(row.costUsd) || 0 }));
}

type UsageDayRow = typeof usageDays.$inferSelect;

export function recordOf(row: UsageDayRow): UsageDay {
  return {
    userId: row.userId,
    day: row.day,
    complete: row.complete,
    totals: {
      requests: row.requests,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      tokens: row.tokens,
      costUsd: row.costUsd,
      timeSpentMs: row.timeSpentMs,
      failed: row.breakdown.sessions.reduce((n, s) => n + s.failed, 0),
      toolCalls: row.breakdown.sessions.reduce((n, s) => n + s.toolCalls, 0),
      toolErrors: row.breakdown.sessions.reduce((n, s) => n + s.toolErrors, 0),
      // Not columns: summed from the sessions like the tool counts; 0 on older records.
      toolResultBytes: row.breakdown.sessions.reduce((n, s) => n + (s.toolResultBytes ?? 0), 0),
      toolRawBytes: row.breakdown.sessions.reduce((n, s) => n + (s.toolRawBytes ?? 0), 0),
      capturedOutputs: row.breakdown.sessions.reduce((n, s) => n + (s.capturedOutputs ?? 0), 0),
      capturedBytes: row.breakdown.sessions.reduce((n, s) => n + (s.capturedBytes ?? 0), 0),
      sessions: row.sessions,
      projects: row.projects,
    },
    breakdown: row.breakdown,
    meta: row.meta,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Writes `day`'s records; returns how many people it counted. */
export async function writeUsageDay(db: Database, day: string, complete: boolean, now: Date): Promise<number> {
  const rows = await readDayTurns(db, day);
  return db.transaction(async (tx) => {
    // Locked so two writers of the same day (two server processes) merge in turn.
    const previous = await tx.select().from(usageDays).where(eq(usageDays.day, day)).for("update");
    const records = buildUsageDays(rows, previous.map(recordOf), day, complete, now);
    for (const record of records) {
      const values = {
        complete: record.complete,
        requests: record.totals.requests,
        inputTokens: record.totals.inputTokens,
        outputTokens: record.totals.outputTokens,
        cacheReadTokens: record.totals.cacheReadTokens,
        cacheWriteTokens: record.totals.cacheWriteTokens,
        tokens: record.totals.tokens,
        costUsd: record.totals.costUsd,
        timeSpentMs: record.totals.timeSpentMs,
        sessions: record.totals.sessions,
        projects: record.totals.projects,
        breakdown: record.breakdown,
        meta: record.meta,
        updatedAt: now,
      };
      await tx
        .insert(usageDays)
        .values({ userId: record.userId, day, ...values })
        .onConflictDoUpdate({ target: [usageDays.userId, usageDays.day], set: values });
    }
    return records.length;
  });
}

/** Days of the last `days` (before today) with turns but no closed record. */
export async function daysToCatchUp(db: Database, today: string, days: number): Promise<string[]> {
  const from = dayBounds(addDays(today, -days)).from;
  const to = dayBounds(today).from;
  const withTurns = await db
    .selectDistinct({ day: sql<string>`to_char(${turns.createdAt} at time zone 'UTC', 'YYYY-MM-DD')` })
    .from(turns)
    .where(and(gte(turns.createdAt, from), lt(turns.createdAt, to)));
  if (withTurns.length === 0) return [];
  const closed = await db
    .selectDistinct({ day: usageDays.day })
    .from(usageDays)
    .where(and(eq(usageDays.complete, true), inArray(usageDays.day, withTurns.map((r) => r.day))));
  const done = new Set(closed.map((r) => r.day));
  return withTurns.map((r) => r.day).filter((d) => !done.has(d)).sort();
}

/** A person's records (or everyone's, without `userId`) from `days` days back to today, newest first. */
export async function listUsageDays(
  db: Database,
  scope: { userId?: string },
  days: number,
  today: string,
): Promise<UsageDay[]> {
  const from = addDays(today, -(days - 1));
  const rows = await db
    .select()
    .from(usageDays)
    .where(and(gte(usageDays.day, from), scope.userId ? eq(usageDays.userId, scope.userId) : undefined))
    .orderBy(desc(usageDays.day), desc(usageDays.costUsd));
  return rows.map(recordOf);
}

export async function usersOf(db: Database, ids: readonly string[]): Promise<{ id: string; email: string | null; name: string | null }[]> {
  if (ids.length === 0) return [];
  return db.select({ id: users.id, email: users.email, name: users.name }).from(users).where(inArray(users.id, [...ids]));
}

// -- The job -----------------------------------------------------------------

export interface UsageHistoryJobDeps {
  db: Database;
  onError(error: unknown, context: string): void;
  onWritten?(day: string, people: number): void;
  now?: () => Date;
}

/**
 * The daily usage job: every hour it rewrites today's records (still open)
 * and closes yesterday's; at start it closes any missed day of the last
 * month. Runs one pass at a time.
 */
export class UsageHistoryJob {
  #running: Promise<void> | null = null;
  #timer: NodeJS.Timeout | null = null;
  /** The last day this process closed, so the hourly pass does not close it again. */
  #closed: string | null = null;
  lastRunAt: Date | null = null;

  constructor(private readonly deps: UsageHistoryJobDeps) {}

  #now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  start(): void {
    void this.run({ catchUp: true });
    this.#timer = setInterval(() => void this.run(), RUN_EVERY_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One pass; a second call while one runs waits for it rather than starting another. */
  run(options: { catchUp?: boolean } = {}): Promise<void> {
    this.#running ??= this.#pass(options).finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #pass({ catchUp = false }: { catchUp?: boolean }): Promise<void> {
    const now = this.#now();
    const today = utcDay(now);
    const yesterday = addDays(today, -1);
    const closed = new Set<string>();
    const write = async (day: string, complete: boolean): Promise<boolean> => {
      try {
        const people = await writeUsageDay(this.deps.db, day, complete, now);
        this.deps.onWritten?.(day, people);
        return true;
      } catch (error) {
        this.deps.onError(error, `usage history: writing ${day}`);
        return false;
      }
    };
    if (catchUp) {
      const missed = await daysToCatchUp(this.deps.db, today, CATCH_UP_DAYS).catch((error: unknown) => {
        this.deps.onError(error, "usage history: finding missed days");
        return [] as string[];
      });
      // Yesterday waits for its closing time like any other pass.
      for (const day of missed.filter((d) => d !== yesterday)) {
        await write(day, true);
        closed.add(day);
      }
    }
    // Yesterday stays open (rewritten each pass) until its closing time, then is closed once.
    const closeYesterday = now.getTime() >= dayBounds(yesterday).to.getTime() + CLOSE_AFTER_MS;
    if (this.#closed !== yesterday && !closed.has(yesterday)) {
      if ((await write(yesterday, closeYesterday)) && closeYesterday) this.#closed = yesterday;
    }
    await write(today, false);
    this.lastRunAt = now;
  }
}
