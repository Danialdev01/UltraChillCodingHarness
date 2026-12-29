import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, gt, gte, lt, sql } from "drizzle-orm";
import { events, type Database, type Transaction } from "@ucch/db";
import { isTransient, type DomainEvent, type StoredEvent } from "@ucch/protocol";
import type { EventBus, Publication } from "./bus.js";

/** A logged event with its payload left as JSON text. */
export interface RawStoredEvent {
  seq: number;
  type: string;
  projectId: string;
  createdAt: string;
  payload: string;
}

/**
 * `value` as Postgres `jsonb` takes it. jsonb rejects a NUL (`\u0000`,
 * "unsupported Unicode escape sequence") and a lone UTF-16 surrogate, and
 * tool output carries both: `head` of a binary, a truncated emoji. One such
 * string used to fail the whole append, and the turn with it. Each becomes
 * U+FFFD. Returns `value` itself when nothing needed changing, so the usual
 * append copies nothing.
 */
export function jsonbSafe<T>(value: T): T {
  return clean(value) as T;
}

const REPLACEMENT = "\uFFFD";

/** A NUL, or half of a surrogate pair without its other half. */
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function cleanString(text: string): string {
  UNSTORABLE.lastIndex = 0;
  return UNSTORABLE.test(text) ? text.replace(UNSTORABLE, REPLACEMENT) : text;
}

function clean(value: unknown): unknown {
  if (typeof value === "string") return cleanString(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const next = clean(value[i]);
      if (next !== value[i]) (out ??= value.slice())[i] = next;
    }
    return out ?? value;
  }
  // Only plain objects: a Date and the like serialize themselves.
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
  let out: Record<string, unknown> | null = null;
  for (const [key, child] of Object.entries(value)) {
    const nextKey = cleanString(key);
    const next = clean(child);
    if (next === child && nextKey === key) continue;
    out ??= { ...(value as Record<string, unknown>) };
    if (nextKey !== key) delete out[key];
    out[nextKey] = next;
  }
  return out ?? value;
}

export interface AppendTarget {
  projectId: string;
  threadId: string | null;
}

/** An event with the time it happened, which was not now. */
export interface DatedEvent {
  event: DomainEvent;
  at: Date;
}

/**
 * Appends events and publishes them, in that order, inside one transaction.
 *
 * The ordering matters: subscribers must never observe an event that a later
 * crash could roll back, so publication happens only after the transaction
 * commits. The read model is updated in the same transaction by the caller's
 * projection function, which is what guarantees it cannot durably disagree
 * with the log.
 */
export interface EventStoreOptions {
  /** Events `threadHistory` keeps in memory, across all threads. */
  historyCacheEvents?: number;
  /**
   * Approximate serialized bytes `threadHistory` keeps in memory, across all
   * threads. The event count alone hides a few huge tool outputs; this
   * bounds those too. Unlimited when absent.
   */
  historyCacheBytes?: number;
  /** How long a write keeps trying to reach a database that has gone away; `RECONNECT_MS` when absent. */
  reconnectMs?: number;
}

/** How long an append waits out a database that dropped its connection. */
export const RECONNECT_MS = 60_000;
const RECONNECT_WAITS_MS = [250, 500, 1_000, 2_000, 4_000, 5_000];

/** The connection failed, or the server is starting or stopping: the same statement may work in a moment. Not when this process closed its own pool. */
const CONNECTION_CODES = new Set([
  "CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT",
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
  // admin_shutdown, crash_shutdown, cannot_connect_now, too_many_connections
  "57P01", "57P02", "57P03", "53300",
]);

export function isConnectionError(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at && typeof at === "object" && depth < 5; at = (at as { cause?: unknown }).cause, depth++) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && (CONNECTION_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code))) return true;
  }
  return false;
}

export class EventStore {
  constructor(
    private readonly db: Database,
    private readonly bus: EventBus,
    private readonly options: EventStoreOptions = {},
  ) {}

  /** Streams with a write waiting for the database: later writes to them go after it, so their order holds. */
  readonly #waiting = new Map<string, Promise<unknown>>();

  /** Runs `work` again while the database cannot be reached, for up to `reconnectMs`. Anything else it throws is thrown at once. */
  async #reconnecting<T>(work: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + (this.options.reconnectMs ?? RECONNECT_MS);
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        const wait = RECONNECT_WAITS_MS[Math.min(attempt, RECONNECT_WAITS_MS.length - 1)]!;
        if (!isConnectionError(error) || Date.now() + wait > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  /**
   * A durable write, tried again while the database is away. Writes to the
   * same stream line up behind one that is waiting.
   */
  async #durably(target: AppendTarget, write: () => Promise<void>): Promise<void> {
    const key = target.threadId ?? target.projectId;
    // Until none is left: another may have started waiting meanwhile.
    for (let ahead = this.#waiting.get(key); ahead; ahead = this.#waiting.get(key)) await ahead.catch(() => {});
    try {
      return await write();
    } catch (error) {
      if (!isConnectionError(error)) throw error;
      const ahead = this.#waiting.get(key);
      const again = (async () => {
        await ahead?.catch(() => {});
        await this.#reconnecting(write);
      })();
      this.#waiting.set(key, again);
      try {
        await again;
      } finally {
        if (this.#waiting.get(key) === again) this.#waiting.delete(key);
      }
    }
  }

  /**
   * @param project the events all belong to one project
   * @param batch   appended atomically -- all or nothing
   * @param project a projection applied in the same transaction
   */
  async append(
    target: AppendTarget,
    input: readonly DomainEvent[],
    projection?: (tx: Transaction) => Promise<void>,
  ): Promise<StoredEvent[]> {
    if (input.length === 0) return [];
    // Stored and published alike, so a live subscriber sees what a replay will.
    const batch = input.map((event) => (isTransient(event.type) ? event : jsonbSafe(event)));

    const durable = batch.filter((e) => !isTransient(e.type));
    const stored: StoredEvent[] = [];

    // Where the last try put them: a commit whose answer was lost is found
    // there, rather than written twice.
    let triedAt: number | null = null;
    if (durable.length > 0) {
      await this.#durably(target, () => this.db.transaction(async (tx) => {
        stored.length = 0;
        // One writer per stream at a time, until this transaction ends.
        // Project-scoped events are appended from many places outside the
        // engine (reactors, routes, the file watcher), and without the lock
        // two of them could read the same max(seq). The unique indexes on
        // (thread_id, seq) and (project_id, seq) stay as the backstop.
        await lockStream(tx, target);
        if (triedAt !== null) {
          const saved = await savedAt(tx, target, triedAt, durable);
          if (saved) {
            stored.push(...saved);
            return;
          }
        }
        const next = await nextSeq(tx, target);
        triedAt = next;

        // The projection runs first because `events.project_id` and
        // `events.thread_id` are foreign keys: a `project.created` event
        // cannot be inserted before the row it refers to exists. Both
        // statements share one transaction, so the ordering inside it is
        // invisible to any reader -- atomicity is what callers rely on, not
        // the internal sequence.
        if (projection) await projection(tx);

        const rows = durable.map((event, i) => ({
          projectId: target.projectId,
          threadId: target.threadId,
          seq: next + i,
          type: event.type,
          payload: event,
        }));

        const inserted = await tx.insert(events).values(rows).returning();

        for (const row of inserted) {
          stored.push({
            id: String(row.id),
            projectId: row.projectId,
            threadId: row.threadId,
            seq: row.seq,
            createdAt: row.createdAt.toISOString(),
            event: row.payload,
          });
        }
      }));
    } else if (projection) {
      await this.db.transaction(async (tx) => projection(tx));
    }

    // Committed. Now it is safe to tell subscribers.
    //
    // Keyed by position rather than by the stored event: `stored[i].event` is
    // the payload Postgres handed back, a different object from the one that
    // went in, so an identity lookup against `batch` never matches and every
    // publication would go out with a null sequence. `durable` holds the
    // original objects and lines up with `stored` one for one.
    const bySeq = new Map<DomainEvent, number>();
    durable.forEach((event, i) => {
      const row = stored[i];
      if (row) bySeq.set(event, row.seq);
    });
    for (const event of batch) {
      const publication: Publication = {
        seq: bySeq.get(event) ?? null,
        projectId: target.projectId,
        threadId: target.threadId,
        event,
      };
      this.bus.publish(publication);
    }

    return stored;
  }

  /**
   * Adds what already happened elsewhere, with numbers of this log's own and
   * the times it happened (plan17 D8). Nobody is told: a finished turn of
   * last week is no news. `projection` runs in the same transaction, for an
   * empty batch too.
   */
  async importEvents(target: AppendTarget, batch: readonly DatedEvent[], projection: (tx: Transaction) => Promise<void>): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockStream(tx, target);
      const next = await nextSeq(tx, target);
      await projection(tx);
      if (!batch.length) return;
      await tx.insert(events).values(
        batch.map(({ event, at }, i) => ({ projectId: target.projectId, threadId: target.threadId, seq: next + i, type: event.type, payload: jsonbSafe(event), createdAt: at })),
      );
    });
  }

  /**
   * Replays a thread's durable events, for resume, fork, and replay.
   *
   * With `limit`, only the newest that many after `sinceSeq`, still oldest
   * first: a client opening a long thread keeps a bounded window of it
   * anyway, and sending the rest is frames it throws away.
   */
  async readThread(
    threadId: string,
    sinceSeq = -1,
    options: { limit?: number } = {},
  ): Promise<StoredEvent[]> {
    const where = and(eq(events.threadId, threadId), gt(events.seq, sinceSeq));
    const rows =
      options.limit === undefined
        ? await this.db.select().from(events).where(where).orderBy(asc(events.seq))
        : (
            await this.db.select().from(events).where(where).orderBy(desc(events.seq)).limit(options.limit)
          ).reverse();

    return rows.map(toStored);
  }

  /**
   * `readThread` for a replay, newest `limit` events in order: each payload
   * as Postgres prints it, so it goes into a frame as it is instead of
   * being parsed into objects here only to be serialized again. With
   * `before`, only events older than that sequence number.
   */
  async readThreadRaw(threadId: string, sinceSeq: number, limit: number, before?: number): Promise<RawStoredEvent[]> {
    const rows = await this.db
      .select({
        seq: events.seq,
        type: events.type,
        projectId: events.projectId,
        createdAt: events.createdAt,
        payload: sql<string>`${events.payload}::text`,
      })
      .from(events)
      .where(and(eq(events.threadId, threadId), gt(events.seq, sinceSeq), before === undefined ? undefined : lt(events.seq, before)))
      .orderBy(desc(events.seq))
      .limit(limit);
    return rows.reverse().map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  }

  /** Where the thread's newest `turns` prompts begin; null when it has no more than that. */
  async threadTailStart(threadId: string, turns: number): Promise<number | null> {
    const prompts = await this.db
      .select({ seq: events.seq })
      .from(events)
      .where(and(eq(events.threadId, threadId), eq(events.type, "user.message")))
      .orderBy(desc(events.seq))
      .limit(turns + 1);
    return prompts.length > turns ? prompts[turns - 1]!.seq : null;
  }

  /**
   * A thread's whole durable history, for rebuilding an agent's context.
   *
   * The log is append-only, so a thread read once is kept and only what was
   * appended since is fetched on the next turn -- rather than every turn of
   * a long conversation re-reading all of it. Bounded by events, not
   * threads: a thousand-turn thread weighs what a hundred short ones do.
   * The least recently used go first, and a thread longer than half the
   * bound is read whole every time rather than pushing everyone else out.
   */
  async threadHistory(threadId: string): Promise<readonly StoredEvent[]> {
    const run = async () => {
      const cached = this.#history.get(threadId)?.events;
      const since = cached?.at(-1)?.seq ?? -1;
      const fresh = await this.readThread(threadId, since);
      const all = cached ? (fresh.length ? [...cached, ...fresh] : cached) : fresh;
      // Sized once, as each event first arrives: the cached part's size is kept.
      const bytes = (this.#history.get(threadId)?.bytes ?? 0) + fresh.reduce((sum, e) => sum + eventBytes(e), 0);
      this.#forget(threadId);
      const cap = this.options.historyCacheEvents ?? HISTORY_CACHE_EVENTS;
      const byteCap = this.options.historyCacheBytes ?? Infinity;
      if (all.length <= cap / 2 && bytes <= byteCap / 2) {
        // Re-inserted, so iteration order is least-recently-used first.
        this.#history.set(threadId, { events: all, bytes });
        this.#historyEvents += all.length;
        this.#historyBytes += bytes;
        while (this.#historyEvents > cap || this.#historyBytes > byteCap) this.#forget(this.#history.keys().next().value!);
      }
      return all;
    };
    // One read per thread at a time, so two turns' reads cannot both extend
    // the same cached array.
    const previous = this.#historyReads.get(threadId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    this.#historyReads.set(threadId, next);
    try {
      return await next;
    } finally {
      if (this.#historyReads.get(threadId) === next) this.#historyReads.delete(threadId);
    }
  }

  /** Events `threadHistory` holds in memory now, for `/metrics`. */
  get cachedHistoryEvents(): number {
    return this.#historyEvents;
  }

  /** Approximate serialized bytes `threadHistory` holds in memory now, for `/metrics`. */
  get cachedHistoryBytes(): number {
    return this.#historyBytes;
  }

  #forget(threadId: string): void {
    const kept = this.#history.get(threadId);
    if (!kept) return;
    this.#history.delete(threadId);
    this.#historyEvents -= kept.events.length;
    this.#historyBytes -= kept.bytes;
  }

  #history = new Map<string, { events: readonly StoredEvent[]; bytes: number }>();
  #historyEvents = 0;
  #historyBytes = 0;
  #historyReads = new Map<string, Promise<readonly StoredEvent[]>>();
}

/** Events `threadHistory` keeps in memory by default; `HISTORY_CACHE_EVENTS`. */
const HISTORY_CACHE_EVENTS = 20_000;

/** An event's payload size as JSON: a proxy for what it holds in memory, not the heap figure. */
function eventBytes(event: StoredEvent): number {
  try {
    return Buffer.byteLength(JSON.stringify(event.event) ?? "");
  } catch {
    return 0;
  }
}

function toStored(row: typeof events.$inferSelect): StoredEvent {
  return {
    id: String(row.id),
    projectId: row.projectId,
    threadId: row.threadId,
    seq: row.seq,
    createdAt: row.createdAt.toISOString(),
    event: row.payload,
  };
}

/**
 * Takes the stream's advisory lock, held until the transaction ends.
 *
 * Its own statement on purpose: under READ COMMITTED each statement reads
 * its own snapshot, so a `max(seq)` in the same statement as the lock could
 * see the stream as it was before the lock was granted. `nextSeq`, issued
 * after this returns, sees every append that held the lock before.
 */
async function lockStream(tx: Transaction, target: AppendTarget): Promise<void> {
  const key = target.threadId ? `thread:${target.threadId}` : `project:${target.projectId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

async function nextSeq(tx: Transaction, target: AppendTarget): Promise<number> {
  const scope = target.threadId
    ? eq(events.threadId, target.threadId)
    : and(eq(events.projectId, target.projectId), sql`${events.threadId} is null`);

  const [row] = await tx
    .select({ max: sql<number | null>`max(${events.seq})` })
    .from(events)
    .where(scope);

  return (row?.max ?? -1) + 1;
}

/**
 * The rows an earlier try wrote at `seq`, when all of them are there: its
 * connection dropped after the commit and before the answer. Null when that
 * try was rolled back.
 */
async function savedAt(tx: Transaction, target: AppendTarget, seq: number, wanted: readonly DomainEvent[]): Promise<StoredEvent[] | null> {
  const scope = target.threadId
    ? eq(events.threadId, target.threadId)
    : and(eq(events.projectId, target.projectId), sql`${events.threadId} is null`);
  const rows = await tx
    .select()
    .from(events)
    .where(and(scope, gte(events.seq, seq), lt(events.seq, seq + wanted.length)))
    .orderBy(asc(events.seq));
  // As JSON keeps them: without the properties that are undefined.
  const same = rows.length === wanted.length && rows.every((row, i) => isDeepStrictEqual(row.payload, JSON.parse(JSON.stringify(wanted[i]))));
  return same ? rows.map(toStored) : null;
}
