import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { delegations, threads, type Database, type Transaction } from "@ucch/db";
import { FINAL_DELEGATION_STATES, isFinalDelegation, type DelegateRequest, type DelegationAccess, type DelegationKind, type DelegationPart, type DelegationProject, type DelegationQuestion, type DelegationReason, type DelegationResult, type DelegationState } from "@ucch/protocol";
import type { Bundle } from "./git.js";

export type DelegationRole = "origin" | "host";

/** What the asking side needs to go on after a restart. */
export interface OriginData {
  description?: string;
  task?: string;
  model?: string;
  provider?: string;
  /** The host's server the work was asked onto. */
  server?: string;
  project?: DelegationProject;
  /** Where its card is. The thread is a plain id: the row must outlive the parent. */
  parentThreadId?: string;
  turnId?: string;
  subagentId?: string;
  /** The parent goes on without waiting: it is told when this ends. */
  background?: boolean;
  /** The parent's folder, to bring the result into. */
  parentTree?: string;
  /** The repository that folder's commits are in: where the result's branch goes. */
  repo?: string;
  /** The branch the result comes back as. */
  branch?: string;
  bundle?: Bundle | null;
  /** The host said its copy does not fit: everything is sent. */
  full?: boolean;
  /** Messages and answers the host has not confirmed yet, oldest first. */
  outbox?: OutboxItem[];
  /** The hosted agent's question the parent was told of. */
  asked?: DelegationQuestion;
  /** The last one it was told of, answered or not. */
  askedLast?: string;
  result?: DelegationResult;
  /** The parent session was deleted: nobody is to be woken. */
  orphan?: boolean;
  approveFromOrigin?: boolean;
  /** Asked at least once: until then the host knows nothing of it. */
  offered?: boolean;
  /** Files that look like secrets a person allowed to be sent. */
  secrets?: string[];
  startedAt?: string;
  move?: OriginMove;
  /** A `place`: it gets a branch and a folder of its own there. */
  ownBranch?: boolean;
  /** A `place`: the session there that this one shows, when it was there first. */
  adopt?: string;
}

/** A session on its way out (plan17 D8). */
export interface OriginMove {
  /** Files git ignores that a person chose to send too. */
  names: string[];
  /** New turns are refused from here on. */
  held?: boolean;
  /** Everything below is there. */
  packed?: boolean;
  head?: string;
  start?: string;
  /** Its folder's files as one id, to tell whether they changed since. */
  content?: string;
  /** The last event that is sent. */
  seq?: number;
  events?: Bundle | null;
  files?: Bundle | null;
  /** Its page on the other side, a path on that side's own address. */
  path?: string | null;
  /** The other side knows nothing of it any more, after it may have taken over. */
  lost?: boolean;
  /** The session a person made from this copy instead. */
  copiedTo?: string;
}

/** A session on its way in. */
export interface HostMove {
  head: string;
  start: string;
  /** Everything has arrived, and the copy is being made. */
  begun?: boolean;
  /** Its folder is whole. */
  placed?: boolean;
  /** Lines of its conversation that are stored. */
  lines?: number;
  /** Not a move: a new session from one here that may have left. */
  copy?: boolean;
}

export type OutboxItem =
  | { type: "send"; messageId: string; text: string; model?: string; provider?: string }
  | { type: "answer"; answer: DelegateRequest<"delegate.answer"> }
  | { type: "cancel-turn" };

/** What the host needs. */
export interface HostData {
  from?: string;
  project?: DelegationProject;
  server?: string;
  serverName?: string;
  bytes?: number;
  /** The person here is asked before it starts, and until when. */
  ask?: boolean;
  consentUntil?: string;
  /** What was announced of each part, to tell when it is all here. */
  parts?: Partial<Record<DelegationPart, { total: number; sha256: string }>>;
  /** Messages already taken, by the id the origin gave them: a repeat is not sent again. */
  messages?: string[];
  /** Those the session has not had yet, oldest first. `first`: the task itself. */
  queue?: { messageId: string; text: string; model?: string; provider?: string; first?: boolean }[];
  question?: DelegationQuestion;
  result?: DelegationResult;
  /** The branch in its clone, and the commits it was given. */
  branch?: string;
  startedAt?: string;
  /** It was asked to stop: what its turn's end then means, and why when that was not the origin's wish. */
  stopping?: boolean;
  stopSaid?: string;
  grantId?: string;
  approveFromOrigin?: boolean;
  /** The inbox was dropped: the origin is to send everything. */
  full?: boolean;
  /** The session's page here, as a path. */
  path?: string;
  move?: HostMove;
  ownBranch?: boolean;
}

type Row = typeof delegations.$inferSelect;
export type Delegation<D> = Omit<Row, "data" | "state" | "access" | "kind" | "reason"> & {
  data: D;
  state: DelegationState;
  access: DelegationAccess;
  kind: DelegationKind;
  reason: DelegationReason | null;
};
export type OriginRow = Delegation<OriginData>;
export type HostRow = Delegation<HostData>;
type DataOf<R extends DelegationRole> = R extends "origin" ? OriginData : HostData;

export type DelegationPatch<R extends DelegationRole> = Partial<Omit<typeof delegations.$inferInsert, "id" | "role" | "data" | "state" | "access" | "kind" | "reason">> & {
  state?: DelegationState;
  access?: DelegationAccess;
  reason?: DelegationReason | null;
  /** Merged into what is there; a key set to `undefined` stays, to `null` goes. */
  data?: { [K in keyof DataOf<R>]?: DataOf<R>[K] | null };
};

const OPEN = notInArray(delegations.state, [...FINAL_DELEGATION_STATES]);

/** The `delegations` table (plan17 D6), one role at a time. */
export class DelegationStore<R extends DelegationRole> {
  constructor(
    private readonly db: Database,
    readonly role: R,
  ) {}

  #is(id: string): SQL {
    return and(eq(delegations.id, id), eq(delegations.role, this.role))!;
  }

  async get(id: string): Promise<Delegation<DataOf<R>> | null> {
    const [row] = await this.db.select().from(delegations).where(this.#is(id)).limit(1);
    return (row as Delegation<DataOf<R>> | undefined) ?? null;
  }

  /** The newest on a thread: the mirror at the origin, the session's own at the host. */
  async ofThread(threadId: string): Promise<Delegation<DataOf<R>> | null> {
    const [row] = await this.db.select().from(delegations).where(and(eq(delegations.role, this.role), eq(delegations.threadId, threadId))).orderBy(desc(delegations.createdAt)).limit(1);
    return (row as Delegation<DataOf<R>> | undefined) ?? null;
  }

  /** Everything not over: what a restart goes on with. A finished one the origin has not told its parent of counts. */
  async open(): Promise<Delegation<DataOf<R>>[]> {
    return (await this.db.select().from(delegations).where(and(eq(delegations.role, this.role), OPEN)).orderBy(asc(delegations.createdAt))) as Delegation<DataOf<R>>[];
  }

  /** Ended here, though the host has not confirmed that it knows. */
  async unconfirmed(): Promise<Delegation<DataOf<R>>[]> {
    return this.all(and(isNotNull(delegations.finishedAt), isNull(delegations.ackedAt), gt(delegations.finishedAt, sql`now() - interval '30 days'`))!);
  }

  async openOf(peerNodeId: string | null): Promise<Delegation<DataOf<R>>[]> {
    return (await this.open()).filter((row) => row.peerNodeId === peerNodeId);
  }

  async all(where?: SQL): Promise<Delegation<DataOf<R>>[]> {
    return (await this.db.select().from(delegations).where(and(eq(delegations.role, this.role), where)).orderBy(asc(delegations.createdAt)).limit(1_000)) as Delegation<DataOf<R>>[];
  }

  async ofProject(projectId: string): Promise<Delegation<DataOf<R>>[]> {
    return this.all(eq(delegations.projectId, projectId));
  }

  /** Threads this role still keeps a record of. */
  async withThread(): Promise<{ id: string; kind: DelegationKind; threadId: string; access: DelegationAccess; hash: string; projectId: string }[]> {
    return (await this.db
      .select({ id: delegations.id, kind: delegations.kind, threadId: threads.id, access: delegations.access, hash: threads.hash, projectId: threads.projectId })
      .from(delegations)
      .innerJoin(threads, eq(threads.id, delegations.threadId))
      .where(eq(delegations.role, this.role))) as { id: string; kind: DelegationKind; threadId: string; access: DelegationAccess; hash: string; projectId: string }[];
  }

  /** Adds it once; a second try answers with the one that is there. */
  async create(row: Omit<typeof delegations.$inferInsert, "role" | "data"> & { data: DataOf<R> }, tx?: Transaction): Promise<{ row: Delegation<DataOf<R>>; made: boolean }> {
    const [made] = await (tx ?? this.db).insert(delegations).values({ ...row, role: this.role, data: row.data as Record<string, unknown> }).onConflictDoNothing().returning();
    if (made) return { row: made as Delegation<DataOf<R>>, made: true };
    return { row: (await this.get(row.id))!, made: false };
  }

  /**
   * Changes one, and says how it is now; null when it is gone, or no longer
   * in one of `from`. A final state is never left, whatever is asked: an
   * answer that comes late must not reopen what has ended.
   */
  async update(id: string, patch: DelegationPatch<R>, options: { from?: readonly DelegationState[]; tx?: Transaction } = {}): Promise<Delegation<DataOf<R>> | null> {
    const { data, ...columns } = patch;
    const entries = Object.entries(data ?? {}).filter(([, value]) => value !== undefined);
    const gone = entries.filter(([, value]) => value === null).map(([key]) => key);
    const kept = Object.fromEntries(entries.filter(([, value]) => value !== null));
    let merged = entries.length ? sql`${delegations.data} || ${JSON.stringify(kept)}::jsonb` : undefined;
    for (const key of gone) merged = sql`(${merged}) - ${key}::text`;
    const [row] = await (options.tx ?? this.db)
      .update(delegations)
      .set({
        ...columns,
        ...(patch.state && isFinalDelegation(patch.state) ? { finishedAt: sql`coalesce(${delegations.finishedAt}, now())` } : {}),
        ...(merged ? { data: merged } : {}),
        updatedAt: sql`now()`,
      })
      .where(and(this.#is(id), patch.state ? OPEN : undefined, options.from ? inArray(delegations.state, [...options.from]) : undefined))
      .returning();
    return (row as Delegation<DataOf<R>> | undefined) ?? null;
  }

  async remove(id: string): Promise<void> {
    await this.db.delete(delegations).where(this.#is(id));
  }

  /** Finished ones whose origin confirmed before `at`, or never did and is long gone. Not a session that moved here: its record says where its folder is. */
  async stale(ackedBefore: Date, finishedBefore: Date): Promise<Delegation<DataOf<R>>[]> {
    // Nor one in the project's own folder: its record says that the cloud has it too.
    return this.all(and(isNotNull(delegations.finishedAt), ne(delegations.kind, "place"), or(ne(delegations.state, "active"), isNull(delegations.threadId)), or(lt(delegations.ackedAt, ackedBefore), lt(delegations.finishedAt, finishedBefore)))!);
  }

  async states(): Promise<{ state: string; count: number }[]> {
    return this.db.select({ state: delegations.state, count: sql<number>`count(*)::int` }).from(delegations).where(eq(delegations.role, this.role)).groupBy(delegations.state);
  }
}

/**
 * For a query over `threads`: sessions that only show work done elsewhere.
 * Nothing here runs their turns, so nothing here may recover one. A session
 * that is moving away ran here until it left, and is not one.
 */
export const isMirror: SQL<boolean> = sql<boolean>`exists (select 1 from "delegations" d where d."thread_id" = "threads"."id" and d."role" = 'origin' and d."kind" <> 'move')`;
