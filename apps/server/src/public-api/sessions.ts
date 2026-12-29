import { and, asc, desc, eq, gt, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { events, projects, threads, turns, workspaceMembers, workspaces, type Database } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";

/** What the public API says about sessions: read from the same tables the app shows. */

export const SESSION_STATUSES = ["idle", "queued", "running", "paused", "cancelling", "error"] as const;
type SessionStatus = (typeof SESSION_STATUSES)[number];
/** While a session is in one of these, its turn is open and can still ask for permission. */
const OPEN: ReadonlySet<string> = new Set(["queued", "running", "paused"]);
/** How far back an unanswered question is looked for: it is among a session's newest events, or it is stale. */
const PENDING_WINDOW = 500;

interface PendingPermission {
  requestId: string;
  toolName: string;
  description: string | null;
  input: unknown;
}
interface PendingChoice {
  requestId: string;
  kind: string;
  title: string;
  detail?: string;
  options: unknown[];
}
export interface Pending {
  permissions: PendingPermission[];
  choices: PendingChoice[];
}

const at = sql<string>`to_char(date_trunc('milliseconds', ${threads.lastActivityAt}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const COLUMNS = {
  id: threads.id,
  hash: threads.hash,
  title: threads.title,
  status: threads.status,
  provider: threads.provider,
  branch: threads.branch,
  baseBranch: threads.baseBranch,
  worktreeState: threads.worktreeState,
  settleState: threads.settleState,
  archivedAt: threads.archivedAt,
  lastActivityAt: at,
  createdAt: threads.createdAt,
  projectId: projects.id,
  projectHash: projects.hash,
  projectName: projects.name,
  workspaceId: workspaces.id,
  workspaceHash: workspaces.hash,
};

export interface SessionFilter {
  workspaceId?: string | undefined;
  /** A project's hash. */
  project?: string | undefined;
  status?: readonly SessionStatus[] | undefined;
  archived?: boolean | undefined;
  /** What `nextCursor` said. */
  cursor?: string | undefined;
  limit: number;
}

const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([0-9a-f-]{36})$/;
export const isSessionCursor = (value: string): boolean => CURSOR.test(value);

export class PublicSessions {
  constructor(
    private readonly db: Database,
    private readonly origin: () => string,
  ) {}

  #query(userId: string, where: SQL | undefined) {
    return this.db
      .select(COLUMNS)
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId)))
      .where(where);
  }

  /** The person's sessions in every workspace they belong to, newest activity first. Subagents' are left out. */
  async list(userId: string, filter: SessionFilter) {
    const cursor = filter.cursor ? CURSOR.exec(filter.cursor) : null;
    const moment = sql`date_trunc('milliseconds', ${threads.lastActivityAt})`;
    const rows = await this.#query(
      userId,
      and(
        isNull(threads.parentThreadId),
        filter.archived ? undefined : isNull(threads.archivedAt),
        filter.workspaceId ? eq(workspaces.id, filter.workspaceId) : undefined,
        filter.project ? eq(projects.hash, filter.project) : undefined,
        filter.status?.length ? inArray(threads.status, [...filter.status]) : undefined,
        cursor ? sql`(${moment}, ${threads.id}) < (${cursor[1]!}::timestamptz, ${cursor[2]!}::uuid)` : undefined,
      ),
    )
      .orderBy(sql`${moment} desc`, desc(threads.id))
      .limit(filter.limit + 1);
    const page = rows.slice(0, filter.limit);
    const pending = await this.pending(page);
    const last = page.at(-1);
    return {
      sessions: page.map((row) => this.#shape(row, waiting(pending.get(row.id)))),
      nextCursor: rows.length > filter.limit && last ? `${last.lastActivityAt}_${last.id}` : null,
    };
  }

  /** One session the person may open, with its turn, its cost and what it waits for; else null. */
  async get(userId: string, id: string) {
    const [row] = await this.#query(userId, eq(threads.id, id)).limit(1);
    if (!row) return null;
    const [[turn], [total], pending] = await Promise.all([
      this.db
        .select({
          id: turns.id,
          model: turns.model,
          costUsd: turns.costUsd,
          stopReason: turns.stopReason,
          error: turns.error,
          endedAt: turns.endedAt,
        })
        .from(turns)
        .where(eq(turns.threadId, id))
        .orderBy(desc(turns.seq))
        .limit(1),
      this.db
        .select({ costUsd: sql<number>`coalesce(sum(${turns.costUsd}), 0)::float8`, turns: sql<number>`count(*)::int` })
        .from(turns)
        .where(eq(turns.threadId, id)),
      this.pending([row]),
    ]);
    const asks = pending.get(id) ?? { permissions: [], choices: [] };
    return {
      ...this.#shape(row, waiting(asks)),
      latestTurn: turn ?? null,
      turns: total?.turns ?? 0,
      costUsd: total?.costUsd ?? 0,
      pending: asks,
    };
  }

  /** How many sessions are in each state, and those that are working or waiting. */
  async status(userId: string) {
    const active = await this.list(userId, { limit: 200, status: ["queued", "running", "paused", "cancelling"] });
    // A question about a usage limit or a failed provider is asked after the turn has ended.
    const recent = await this.list(userId, { limit: 200, status: ["idle", "error"] });
    const sessions = [...active.sessions, ...recent.sessions.filter((session) => session.waiting)];
    return {
      running: active.sessions.filter((session) => session.status === "running" || session.status === "cancelling").length,
      queued: active.sessions.filter((session) => session.status === "queued" || session.status === "paused").length,
      waiting: sessions.filter((session) => session.waiting).length,
      sessions,
    };
  }

  /** The unanswered permission requests and choices of each session. */
  async pending(sessions: readonly { id: string; status: string }[]): Promise<Map<string, Pending>> {
    const found = new Map<string, Pending>();
    if (sessions.length === 0) return found;
    const open = new Map(sessions.map((session) => [session.id, OPEN.has(session.status)]));
    const ids = sql.join(sessions.map((session) => sql`(${session.id}::uuid)`), sql`, `);
    const result = await this.db.execute<{ thread_id: string; payload: DomainEvent | string }>(sql`
      select t.id as thread_id, e.payload
      from (values ${ids}) as t(id)
      cross join lateral (
        select seq, type, payload from ${events} where thread_id = t.id order by seq desc limit ${PENDING_WINDOW}
      ) e
      where e.type in ('agent.permission_requested', 'agent.permission_resolved', 'agent.choice_requested', 'agent.choice_resolved',
        'agent.turn_completed', 'agent.turn_failed')
      order by t.id, e.seq
    `);
    const rows = (Array.isArray(result) ? result : (result as unknown as { rows: typeof result }).rows) as { thread_id: string; payload: DomainEvent | string }[];
    for (const row of rows) {
      const event = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as DomainEvent;
      const asks = found.get(row.thread_id) ?? { permissions: [], choices: [] };
      found.set(row.thread_id, asks);
      if (event.type === "agent.permission_requested") {
        const { requestId, toolName, description, input } = event;
        if (open.get(row.thread_id)) asks.permissions.push({ requestId, toolName, description, input });
      } else if (event.type === "agent.permission_resolved") {
        asks.permissions = asks.permissions.filter((ask) => ask.requestId !== event.requestId);
      } else if (event.type === "agent.choice_requested") {
        const { requestId, kind, title, detail, options } = event;
        asks.choices.push({ requestId, kind, title, ...(detail ? { detail } : {}), options });
      } else if (event.type === "agent.choice_resolved") {
        asks.choices = asks.choices.filter((ask) => ask.requestId !== event.requestId);
      } else {
        // The turn that asked is over, and with it the prompt.
        asks.permissions = [];
      }
    }
    return found;
  }

  /**
   * A page of a session's stored events, oldest first. With `after`, what
   * follows that sequence number; otherwise the newest, or the newest before
   * `before`.
   */
  async events(threadId: string, page: EventPage, types?: readonly DomainEvent["type"][]) {
    const forward = page.after !== undefined;
    const rows = await this.db
      .select({ seq: events.seq, createdAt: events.createdAt, projectId: events.projectId, event: events.payload })
      .from(events)
      .where(
        and(
          eq(events.threadId, threadId),
          page.after !== undefined ? gt(events.seq, page.after) : undefined,
          page.before !== undefined ? lt(events.seq, page.before) : undefined,
          types ? inArray(events.type, [...types]) : undefined,
        ),
      )
      .orderBy(forward ? asc(events.seq) : desc(events.seq))
      .limit(page.limit + 1);
    const kept = rows.slice(0, page.limit);
    if (!forward) kept.reverse();
    return {
      events: kept.map((row) => ({ seq: row.seq, at: row.createdAt.toISOString(), projectId: row.projectId, sessionId: threadId, event: row.event })),
      hasMore: rows.length > page.limit,
    };
  }

  /** What was said in a session, without the tools: the person's messages and the agent's text. */
  async messages(threadId: string, page: EventPage) {
    const { events: found, hasMore } = await this.events(threadId, page, ["user.message", "agent.message"]);
    const messages = found.flatMap(({ seq, at: when, event }): PublicMessage[] => {
      if (event.type === "user.message") return [{ seq, at: when, role: "user", turnId: null, text: event.text }];
      if (event.type !== "agent.message") return [];
      const text = textOf(event.content);
      return text ? [{ seq, at: when, role: "agent", turnId: event.turnId, text }] : [];
    });
    // Said apart from the messages: a page of tool calls alone has none, and is still not the end.
    return { messages, firstSeq: found[0]?.seq ?? null, lastSeq: found.at(-1)?.seq ?? null, hasMore };
  }

  #shape(row: Row, isWaiting: boolean) {
    const { projectId, projectHash, projectName, workspaceId, workspaceHash, hash, ...session } = row;
    return {
      ...session,
      waiting: isWaiting,
      project: { id: projectId, hash: projectHash, name: projectName },
      workspaceId,
      url: `${this.origin().replace(/\/+$/, "")}/${workspaceHash}/p/${projectHash}/${hash}`,
    };
  }
}

interface PublicMessage {
  seq: number;
  at: string;
  role: "user" | "agent";
  turnId: string | null;
  text: string;
}

export interface EventPage {
  after?: number | undefined;
  before?: number | undefined;
  limit: number;
}

interface Row {
  id: string;
  hash: string;
  title: string;
  status: string;
  provider: string | null;
  branch: string | null;
  baseBranch: string | null;
  worktreeState: string | null;
  settleState: string | null;
  archivedAt: Date | null;
  lastActivityAt: string;
  createdAt: Date;
  projectId: string;
  projectHash: string;
  projectName: string;
  workspaceId: string;
  workspaceHash: string;
}

const waiting = (pending: Pending | undefined): boolean => Boolean(pending && (pending.permissions.length > 0 || pending.choices.length > 0));

function textOf(content: readonly unknown[]): string {
  return content
    .flatMap((block) => {
      const { type, text } = (block ?? {}) as { type?: unknown; text?: unknown };
      return type === "text" && typeof text === "string" ? [text] : [];
    })
    .join("\n\n")
    .trim();
}
