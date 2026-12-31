import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { delegationGrants, projects, type Database } from "@ucch/db";
import { DELEGATION_GRANT_IDLE_MS, LOCAL_NODE_ID, type DelegateRequest, type DelegationAccess, type DelegationGrant, type DelegationKind } from "@ucch/protocol";
import type { Permission } from "./host.js";
import type { DelegationStore } from "./store.js";

/**
 * What a computer's owner lets the cloud have done there (plan17 D5). A
 * grant is made only in the desktop app, and the row in the computer's own
 * database decides: main cannot add one, only pass on that one was taken
 * away. Main keeps a copy to show.
 */

type Row = typeof delegationGrants.$inferSelect;
export type GrantRow = Omit<Row, "access"> & { access: DelegationAccess };

export interface NewGrant {
  /** Null: every project. */
  projectId: string | null;
  access: DelegationAccess;
  askEachTime: boolean;
  remoteApproval: boolean;
  maxConcurrent: number;
  /** Until it is taken away: a project of the person's own folder. Others end when they are not used. */
  keep?: boolean;
}

/** An end no grant reaches. */
export const FOREVER = new Date("9999-01-01T00:00:00.000Z");

/** Where a person turns it on: said when a request has no grant. */
export const HOW_TO_ALLOW = "Nothing was started. Its owner can allow it in UCCH on that computer, from its account menu: This computer, Work from the cloud";

const asGrant = (row: GrantRow): DelegationGrant => ({
  id: row.id,
  projectName: row.projectName,
  access: row.access,
  askEachTime: row.askEachTime,
  remoteApproval: row.remoteApproval,
  maxConcurrent: row.maxConcurrent,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  expiresAt: row.expiresAt.toISOString(),
});

/** A computer's own grants. */
export class DeviceGrants {
  constructor(
    private readonly deps: {
      db: Database;
      records: DelegationStore<"host">;
      ownerUserId: string;
      /** Stops what runs under grants that ended. */
      stop(grantIds: ReadonlySet<string>): Promise<unknown>;
      /** The list changed: main is told. */
      onChange(): void;
      now?: () => number;
    },
  ) {}

  #now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  async list(): Promise<GrantRow[]> {
    const rows = await this.deps.db
      .select()
      .from(delegationGrants)
      .where(and(eq(delegationGrants.nodeId, LOCAL_NODE_ID), isNull(delegationGrants.revokedAt)))
      .orderBy(asc(delegationGrants.createdAt));
    return (rows as GrantRow[]).filter((row) => row.expiresAt.getTime() > this.#now());
  }

  /**
   * The ones that still count. Questions of this work are answered in the
   * cloud session, the only place that shows it. One made when they were
   * answered here did not agree to that: its owner has to allow it again.
   */
  async #usable(): Promise<GrantRow[]> {
    return (await this.list()).filter((row) => row.remoteApproval);
  }

  async published(): Promise<DelegationGrant[]> {
    return (await this.#usable()).map(asGrant);
  }

  /** One for each project, and one for all: allowing again replaces what was allowed. */
  async allow({ keep, ...grant }: NewGrant): Promise<GrantRow | null> {
    let name: string | null = null;
    if (grant.projectId) {
      const [project] = await this.deps.db.select({ name: projects.name }).from(projects).where(and(eq(projects.id, grant.projectId), eq(projects.location, "native"))).limit(1);
      if (!project) return null;
      name = project.name.slice(0, 200);
    }
    const before = (await this.list()).filter((row) => row.projectId === grant.projectId).map((row) => row.id);
    const [made] = await this.deps.db
      .insert(delegationGrants)
      .values({ ...grant, nodeId: LOCAL_NODE_ID, ownerUserId: this.deps.ownerUserId, projectName: name, expiresAt: keep ? FOREVER : new Date(this.#now() + DELEGATION_GRANT_IDLE_MS) })
      .returning();
    if (before.length) await this.revoke(before);
    this.deps.onChange();
    return made as GrantRow;
  }

  /** Taken away: what runs under them stops at once. */
  async revoke(ids: readonly string[]): Promise<number> {
    if (!ids.length) return 0;
    const gone = await this.deps.db
      .update(delegationGrants)
      .set({ revokedAt: new Date(this.#now()) })
      .where(and(eq(delegationGrants.nodeId, LOCAL_NODE_ID), inArray(delegationGrants.id, [...ids]), isNull(delegationGrants.revokedAt)))
      .returning({ id: delegationGrants.id });
    if (gone.length) {
      await this.deps.stop(new Set(gone.map((row) => row.id)));
      this.deps.onChange();
    }
    return gone.length;
  }

  /** Signed out: another account must not find them. */
  async revokeAll(): Promise<void> {
    await this.revoke((await this.list()).map((row) => row.id));
  }

  /** Whether a request may start, and how. The grant for its project comes before the one for all. */
  async permit(input: { projectId: string; asked: DelegationAccess; id: string; kind?: DelegationKind }): Promise<Permission> {
    const grants = await this.list();
    // Picked before it is looked at: a project's own old grant is refused, never passed over for a wider one.
    const grant = grants.find((row) => row.projectId === input.projectId) ?? grants.find((row) => row.projectId === null);
    if (!grant?.remoteApproval) {
      if (grant) {
        return { ok: false, reason: "no_grant", message: `what that computer allowed was from before its questions were answered in the cloud, and has to be allowed again. ${HOW_TO_ALLOW}` };
      }
      return grants.length
        ? { ok: false, reason: "scope", message: `that computer does not take work for this project. ${HOW_TO_ALLOW}` }
        : { ok: false, reason: "no_grant", message: `that computer does not take work from the cloud. ${HOW_TO_ALLOW}` };
    }
    const busy = (await this.deps.records.open()).filter((row) => row.id !== input.id && row.data.grantId === grant.id && row.state !== "returning" && row.kind !== "place").length;
    // Sessions in the person's own folder stay open for months; how many turns run at once is the computer's own limit.
    if (input.kind !== "place" && busy >= grant.maxConcurrent) return { ok: false, reason: "busy", message: `that computer already does ${busy === 1 ? "one task" : `${busy} tasks`} for the cloud, the most its owner allows. Try again when it is done` };
    await this.deps.db
      .update(delegationGrants)
      .set({ lastUsedAt: new Date(this.#now()), ...(grant.expiresAt.getTime() >= FOREVER.getTime() ? {} : { expiresAt: new Date(this.#now() + DELEGATION_GRANT_IDLE_MS) }) })
      .where(eq(delegationGrants.id, grant.id));
    return { ok: true, access: grant.access, ask: grant.askEachTime, grantId: grant.id, approveFromOrigin: grant.remoteApproval };
  }
}

/** Main's copy. */
export class PublishedGrants {
  constructor(private readonly db: Database) {}

  async list(nodeId: string): Promise<DelegationGrant[]> {
    const rows = (await this.db
      .select()
      .from(delegationGrants)
      .where(and(eq(delegationGrants.nodeId, nodeId), isNull(delegationGrants.revokedAt), sql`${delegationGrants.expiresAt} > now()`))
      .orderBy(asc(delegationGrants.createdAt))) as GrantRow[];
    return rows.map(asGrant);
  }

  /** What a computer says it allows now. One taken away on the web stays so, and the computer is told. */
  async take(nodeId: string, ownerUserId: string | null, { grants }: DelegateRequest<"delegate.grants">): Promise<string[]> {
    const ids = grants.map((grant) => grant.id);
    return this.db.transaction(async (tx) => {
      const taken = ids.length
        ? await tx.select({ id: delegationGrants.id, nodeId: delegationGrants.nodeId, revokedAt: delegationGrants.revokedAt }).from(delegationGrants).where(inArray(delegationGrants.id, ids))
        : [];
      const revoked = taken.filter((row) => row.nodeId === nodeId && row.revokedAt).map((row) => row.id);
      for (const grant of grants) {
        if (revoked.includes(grant.id)) continue;
        const values = { projectName: grant.projectName, access: grant.access, askEachTime: grant.askEachTime, remoteApproval: grant.remoteApproval, maxConcurrent: grant.maxConcurrent, lastUsedAt: grant.lastUsedAt ? new Date(grant.lastUsedAt) : null, expiresAt: new Date(grant.expiresAt) };
        // Another computer's row is not this one's to write.
        await tx.insert(delegationGrants).values({ id: grant.id, nodeId, ownerUserId, ...values }).onConflictDoUpdate({ target: delegationGrants.id, set: values, setWhere: eq(delegationGrants.nodeId, nodeId) });
      }
      await tx.delete(delegationGrants).where(and(eq(delegationGrants.nodeId, nodeId), isNull(delegationGrants.revokedAt), ids.length ? notInArray(delegationGrants.id, ids) : undefined));
      return revoked;
    });
  }

  /** False when that computer has no such grant. */
  async revoke(nodeId: string, id: string): Promise<boolean> {
    const rows = await this.db
      .update(delegationGrants)
      .set({ revokedAt: new Date() })
      .where(and(eq(delegationGrants.nodeId, nodeId), eq(delegationGrants.id, id), isNull(delegationGrants.revokedAt)))
      .returning({ id: delegationGrants.id });
    return rows.length > 0;
  }
}
