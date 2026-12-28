import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { events, projects, threads, workspaces, type Database } from "@ucch/db";
import { classifyFailure, type FailureCategory } from "@ucch/protocol";
import type { BootHistoryEntry } from "./boot-record.js";
import type { EventBus } from "./bus.js";

/**
 * How often agent work needed a person to rescue it, and how often it
 * recovered by itself: read from the sessions' own logs, so the time before
 * this was measured can be compared with the time since. Main sessions only:
 * a subagent's failure is its parent's to deal with.
 */

const DAY = 24 * 60 * 60_000;
export const WINDOW_DAYS = 14;

export interface ReliabilityPeriod {
  from: string;
  to: string;
  /** Turns that ended, automatic tries that failed left out: they are part of the turn they retry. */
  turns: number;
  /** Turns that failed for good, or were stopped as stuck for the last time. A usage limit is not counted: nothing is broken. */
  neededPerson: number;
  /** `neededPerson` per 100 turns, to one decimal; null with no turns. */
  per100: number | null;
  failures: Partial<Record<FailureCategory, number>>;
  /** Failures tried again by themselves that have come to an end, and how many of those recovered. */
  retried: number;
  recovered: number;
  /** The middle time from the first failure to the turn that completed. */
  medianRecoveryMs: number | null;
  /** Times the server ended without being told to: a crash, or killed. */
  crashes: number;
}

export interface ReliabilityView {
  day: ReliabilityPeriod;
  fortnight: ReliabilityPeriod;
  /** The 14 days before failures were first recorded with their kind; null until one has been. */
  before: ReliabilityPeriod | null;
}

/** What is read of an event. */
export interface ReliabilityRow {
  threadId: string;
  at: number;
  type: string;
  error?: string | null;
  category?: string | null;
  willRetry?: boolean | null;
  limit?: boolean | null;
  stopReason?: string | null;
  action?: string | null;
  reason?: string | null;
  auto?: boolean | null;
}

const READ_TYPES = ["agent.turn_completed", "agent.turn_failed", "agent.supervised", "thread.harness_switched", "thread.resume_cancelled"] as const;

/** `rows` in log order, per thread. */
export function summarise(rows: readonly ReliabilityRow[], from: number, to: number, crashes = 0): ReliabilityPeriod {
  let turns = 0;
  let neededPerson = 0;
  const failures: Partial<Record<FailureCategory, number>> = {};
  let retried = 0;
  let recovered = 0;
  const times: number[] = [];
  /** Each thread's failure being tried again: when it began, and whether its tries have run out. */
  const open = new Map<string, { since: number; ranOut: boolean }>();
  const close = (threadId: string, at: number | null) => {
    const incident = open.get(threadId);
    if (!incident) return;
    open.delete(threadId);
    retried++;
    if (at === null) return;
    recovered++;
    times.push(at - incident.since);
  };
  for (const row of rows) {
    if (row.at < from || row.at >= to) continue;
    const incident = open.get(row.threadId);
    // Tries that ran out are over -- unless the very next thing is the server's own move to another provider.
    if (incident?.ranOut && !(row.type === "thread.harness_switched" && row.auto && row.reason === "provider")) close(row.threadId, null);
    switch (row.type) {
      case "agent.turn_completed":
        turns++;
        if (row.stopReason === "cancelled") close(row.threadId, null);
        else if (row.stopReason !== "paused" && row.stopReason !== "interrupted") close(row.threadId, row.at);
        break;
      case "agent.turn_failed": {
        const category = (row.category as FailureCategory | null | undefined) ?? classifyFailure(row.error ?? "", { limit: row.limit === true });
        failures[category] = (failures[category] ?? 0) + 1;
        if (row.willRetry) {
          if (!open.has(row.threadId)) open.set(row.threadId, { since: row.at, ranOut: false });
          break;
        }
        turns++;
        if (category !== "limit") neededPerson++;
        const tried = open.get(row.threadId);
        if (tried) tried.ranOut = true;
        break;
      }
      case "agent.supervised":
        if (row.action === "gave_up") neededPerson++;
        break;
      case "thread.harness_switched":
        // The move took the failed turn off the person's hands.
        if (incident?.ranOut && row.auto && row.reason === "provider") {
          incident.ranOut = false;
          neededPerson--;
        }
        break;
      case "thread.resume_cancelled":
        close(row.threadId, null);
        break;
    }
  }
  for (const [threadId, incident] of [...open]) if (incident.ranOut) close(threadId, null);
  times.sort((a, b) => a - b);
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    turns,
    neededPerson,
    per100: turns > 0 ? Math.round((neededPerson / turns) * 1_000) / 10 : null,
    failures,
    retried,
    recovered,
    medianRecoveryMs: times.length > 0 ? times[Math.floor((times.length - 1) / 2)]! : null,
    crashes,
  };
}

/** Threads quiet since `from` are skipped by their own row, so the log is only read where it can matter. */
async function readRows(db: Database, from: Date, to: Date): Promise<ReliabilityRow[]> {
  const text = (key: string) => sql<string | null>`${events.payload} ->> ${key}`;
  const flag = (key: string) => sql<boolean | null>`(${events.payload} ->> ${key})::boolean`;
  const rows = await db
    .select({
      threadId: threads.id,
      at: events.createdAt,
      type: events.type,
      error: sql<string | null>`left(${events.payload} ->> 'error', 500)`,
      category: text("category"),
      willRetry: flag("willRetry"),
      limit: flag("limit"),
      stopReason: text("stopReason"),
      action: text("action"),
      reason: text("reason"),
      auto: flag("auto"),
    })
    .from(threads)
    .innerJoin(events, eq(events.threadId, threads.id))
    .where(and(isNull(threads.parentThreadId), gte(threads.lastActivityAt, from), gte(events.createdAt, from), lt(events.createdAt, to), inArray(events.type, [...READ_TYPES])))
    .orderBy(events.id);
  return rows.map((row) => ({ ...row, at: row.at.getTime() }));
}

/** When failures were first stored with their kind: what came before is the baseline. */
async function measuredSince(db: Database): Promise<number | null> {
  const [row] = await db
    .select({ at: events.createdAt })
    .from(threads)
    .innerJoin(events, eq(events.threadId, threads.id))
    .where(and(eq(events.type, "agent.turn_failed"), sql`${events.payload} ->> 'category' is not null`))
    .orderBy(events.id)
    .limit(1);
  return row ? row.at.getTime() : null;
}

const crashesIn = (boots: readonly BootHistoryEntry[], from: number, to: number) =>
  boots.filter((boot) => boot.crashed && Date.parse(boot.at) >= from && Date.parse(boot.at) < to).length;

const CACHE_MS = 5 * 60_000;

export class Reliability {
  #cached: { at: number; view: Promise<ReliabilityView> } | null = null;
  #since: number | null = null;

  constructor(private readonly deps: { db: Database; boots(): readonly BootHistoryEntry[]; now?(): number }) {}

  /** Read at most once every five minutes: it goes through two weeks of log. */
  view(): Promise<ReliabilityView> {
    const now = this.deps.now?.() ?? Date.now();
    if (this.#cached && now - this.#cached.at < CACHE_MS) return this.#cached.view;
    const view = this.#read(now);
    this.#cached = { at: now, view };
    view.catch(() => {
      if (this.#cached?.view === view) this.#cached = null;
    });
    return view;
  }

  async #read(now: number): Promise<ReliabilityView> {
    this.#since ??= await measuredSince(this.deps.db);
    const boots = this.deps.boots();
    const to = now + 1;
    const from = now - WINDOW_DAYS * DAY;
    const rows = await readRows(this.deps.db, new Date(from), new Date(to));
    let before: ReliabilityPeriod | null = null;
    if (this.#since !== null) {
      const start = this.#since - WINDOW_DAYS * DAY;
      const earlier = await readRows(this.deps.db, new Date(start), new Date(this.#since));
      if (earlier.length > 0) before = summarise(earlier, start, this.#since, crashesIn(boots, start, this.#since));
    }
    return {
      day: summarise(rows, now - DAY, to, crashesIn(boots, now - DAY, to)),
      fortnight: summarise(rows, from, to, crashesIn(boots, from, to)),
      before,
    };
  }
}

export function registerReliabilityRoutes(
  app: FastifyInstance,
  deps: { reliability: Reliability; principalFor(cookies: Record<string, string | undefined>): Promise<{ userId: string } | null>; isAdmin(userId: string): Promise<boolean> },
): void {
  app.get("/api/admin/reliability", async (request, reply) => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    if (!(await deps.isAdmin(principal.userId))) return reply.code(403).send({ error: "only a server admin can see this" });
    return deps.reliability.view();
  });
}

// -- Alerts ---------------------------------------------------------------------

/** What to say when an event means a session is waiting for a person; null for every other event. Never names the session: the webhook is the whole server's. */
export function needsPerson(event: { type: string; kind?: string; action?: string; reason?: string }): string | null {
  if (event.type === "agent.choice_requested" && event.kind === "provider_down") return "An agent needs you: its AI provider is still not responding after every automatic try.";
  if (event.type === "agent.supervised" && event.action === "gave_up") return "An agent needs you: it got stuck again and was stopped.";
  if (event.type === "run.waiting" && event.reason === "no_progress") return "A run needs you: its last sessions made no progress.";
  if (event.type === "run.waiting" && event.reason === "needs_person") return "A run needs you: it cannot go on by itself.";
  return null;
}

/** Tells the alert webhook when a session needs a person. Returns what stops it. */
export function alertOnNeed(deps: {
  bus: Pick<EventBus, "tap">;
  link(threadId: string): Promise<string | null>;
  notify(alert: { key: string; alert: "agent_needs_person"; text: string; url?: string }): Promise<unknown>;
  onError(error: unknown): void;
}): () => void {
  return deps.bus.tap(({ threadId, event }) => {
    const text = threadId ? needsPerson(event as Parameters<typeof needsPerson>[0]) : null;
    if (!threadId || !text) return;
    void deps
      .link(threadId)
      .catch(() => null)
      .then((url) => deps.notify({ key: threadId, alert: "agent_needs_person", text, ...(url ? { url } : {}) }))
      .catch(deps.onError);
  });
}

/** A session's address in the web app. */
export async function sessionLink(db: Database, origin: string, threadId: string): Promise<string | null> {
  const [row] = await db
    .select({ session: threads.hash, project: projects.hash, workspace: workspaces.hash })
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(eq(threads.id, threadId))
    .limit(1);
  return row ? `${origin.replace(/\/+$/, "")}/${row.workspace}/p/${row.project}/${row.session}` : null;
}
