import { and, eq } from "drizzle-orm";
import { threads, type Database } from "@ucch/db";
import type { DelegationState, DomainEvent } from "@ucch/protocol";
import { applyProjection } from "../engine.js";
import type { EventStore } from "../eventstore.js";
import { placeReceived, verifyPlaced } from "../nodes/session-transfer.js";
import type { ProjectGit } from "../project-git.js";
import { inboxOf } from "./git.js";
import { importEvents, unpackFiles } from "./move.js";
import type { DelegationPatch, DelegationStore, HostMove, HostRow } from "./store.js";

/**
 * A session that moves here from another UCCH (plan17 D8): first a whole
 * copy that cannot run, then, on the other side's word, the session itself.
 *
 * Its thread holds `sealed_by` until that word, so no turn can begin in it.
 * Taking over and giving up are each one write to the same row, and a final
 * state is never left: whichever comes first stands, however often either is
 * asked for again.
 */

export interface ArriveDeps {
  db: Database;
  store: EventStore;
  records: DelegationStore<"host">;
  projectGit: ProjectGit;
  workspaceRoot: string;
  update(id: string, patch: DelegationPatch<"host">, from?: { from?: readonly DelegationState[] }): Promise<HostRow | null>;
  /** The session a move has already, or a new one. */
  session(row: HostRow): Promise<{ threadId: string; hash: string; branch: string } | { error: string }>;
  /** A part that is all here, or null when none was announced. */
  arrived(row: HostRow, part: "events" | "files"): Promise<string | null>;
  dropFiles(id: string): Promise<void>;
  apart(hash: string, on: boolean): void;
  /** The session's page here, as a path. */
  page(threadId: string): Promise<string | null>;
  /** Deletes a session that never became one: its row and its log. */
  removeThread(threadId: string): Promise<void>;
  onError(error: unknown): void;
  closed(): boolean;
}

export class Arrivals {
  constructor(private readonly deps: ArriveDeps) {}

  /** Makes the copy, going on where a restart stopped it. Under the move's lock. Whatever fails ends the move: the source has lost nothing. */
  async prepare(id: string): Promise<void> {
    const { deps } = this;
    let row = await deps.records.get(id);
    if (!row || row.state !== "sending" || !row.data.move?.begun || deps.closed()) return;
    try {
      const made = await deps.session(row);
      if ("error" in made) throw new Error(made.error);
      const { threadId, hash, branch } = made;
      const projectId = row.projectId!;
      deps.apart(hash, true);
      const save = async (move: Partial<HostMove>, more: DelegationPatch<"host"> = {}) => {
        const next = await deps.records.update(id, { ...more, data: { ...more.data, move: { ...row!.data.move!, ...move } } });
        if (!next) throw new Error("the move is gone");
        row = next;
      };
      if (!row.threadId) await save({}, { threadId, remoteHash: hash, data: { branch, path: await deps.page(threadId) } });
      const { move } = row.data;
      if (!move!.placed) {
        const [thread] = await deps.db.select({ base: threads.baseBranch }).from(threads).where(eq(threads.id, threadId)).limit(1);
        if (!thread) throw new Error("its session was deleted");
        const work = { head: move!.head, start: move!.start, snapshot: row.baseSha! };
        const tree = deps.projectGit.treeOf(projectId, hash);
        await deps.projectGit.withLock(projectId, () =>
          placeReceived({ from: inboxOf(deps.workspaceRoot, projectId), repo: deps.projectGit.repo(projectId), tree, branch, baseBranch: thread.base ?? "main", work }),
        );
        await verifyPlaced(tree, branch, work);
        const files = await deps.arrived(row, "files");
        if (files) await unpackFiles(tree, files);
        const ready: DomainEvent[] = [{ type: "thread.worktree_ready", threadId }];
        await deps.store.append({ projectId, threadId }, ready, (tx) => applyProjection(tx, ready, null));
        await save({ placed: true });
      }
      const conversation = await deps.arrived(row, "events");
      if (conversation) {
        await importEvents({
          db: deps.db,
          store: deps.store,
          file: conversation,
          moveId: id,
          projectId,
          threadId,
          from: row.data.move!.lines ?? 0,
          done: async (tx, lines) => {
            if (!(await deps.records.update(id, { data: { move: { ...row!.data.move!, lines } } }, { tx }))) throw new Error("the move is gone");
          },
        });
      }
      const prepared = await deps.update(id, { state: "prepared" }, { from: ["sending"] });
      if (prepared?.data.move?.copy) await this.activate(prepared);
    } catch (error) {
      if (deps.closed()) return;
      deps.onError(error);
      const now = await deps.records.get(id);
      if (now) await this.drop(now, { state: "failed", reason: "error", error: `the copy there could not be made: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4_000) });
    }
  }

  /** The session runs here from now on. Its state is stored with the switch, before anyone is told. Under the move's lock. */
  async activate(row: HostRow): Promise<HostRow> {
    const { deps } = this;
    const { id, threadId, projectId } = row;
    if (row.state !== "prepared") return row;
    if (!threadId || !projectId) return this.drop(row, { state: "failed", reason: "not_found", error: "its copy there was deleted" });
    const arrived: DomainEvent[] = [{ type: "thread.arrived", threadId, from: row.data.from ?? row.peerName ?? "another computer", ...(row.data.move?.copy ? { copy: true } : {}) }];
    await deps.store.append({ projectId, threadId }, arrived, async (tx) => {
      if (!(await deps.records.update(id, { state: "active" }, { from: ["prepared"], tx }))) throw new Error("the move is no longer waiting");
      await applyProjection(tx, arrived, null);
      const opened = await tx.update(threads).set({ sealedBy: null, lastActivityAt: new Date(), usedAt: new Date() }).where(and(eq(threads.id, threadId), eq(threads.sealedBy, id))).returning({ id: threads.id });
      if (!opened.length) throw new Error("the copy is not this move's");
    });
    await deps.dropFiles(id);
    return (await deps.records.get(id)) ?? row;
  }

  /** Gives the copy up for good. The word is stored first; what is left of the copy goes after. Under the move's lock. */
  async drop(row: HostRow, end: DelegationPatch<"host"> & { state: DelegationState }): Promise<HostRow> {
    const ended = await this.deps.update(row.id, end);
    if (!ended) return (await this.deps.records.get(row.id)) ?? row;
    await this.clear(ended).catch(this.deps.onError);
    return (await this.deps.records.get(row.id)) ?? ended;
  }

  /** Removes a copy that never took over. */
  async clear(row: HostRow): Promise<void> {
    if (row.state === "active") return;
    await this.deps.dropFiles(row.id);
    const [thread] = row.threadId
      ? await this.deps.db.select({ hash: threads.hash, projectId: threads.projectId }).from(threads).where(and(eq(threads.id, row.threadId), eq(threads.sealedBy, row.id))).limit(1)
      : [];
    if (!thread) return;
    await this.deps.projectGit.removeWorktree(thread.projectId, this.deps.projectGit.treeOf(thread.projectId, thread.hash), null).catch(this.deps.onError);
    await this.deps.removeThread(row.threadId!);
    this.deps.apart(thread.hash, false);
  }
}
