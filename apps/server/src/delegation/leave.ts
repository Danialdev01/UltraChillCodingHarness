import { join } from "node:path";
import { rm } from "node:fs/promises";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { threads, type Database, type Transaction } from "@ucch/db";
import { isFinalDelegation, type DelegationMoveStatus, type DelegationState, type DomainEvent } from "@ucch/protocol";
import type { EventStore } from "../eventstore.js";
import { git } from "../nodes/repo-transfer.js";
import { CannotMoveError, contentOf, readWork } from "../nodes/session-transfer.js";
import type { ProjectGit } from "../project-git.js";
import { hold, type Bundle } from "./git.js";
import { CannotPackError, lastCarried, packEvents, packFiles } from "./move.js";
import type { DelegationStore, OriginRow } from "./store.js";

/**
 * A session that leaves for another UCCH (plan17 D8), on the side it leaves.
 *
 * The order is what keeps one copy writable: everything is sent and made
 * there first; then this copy is sealed, in one transaction with the record;
 * only then may the other take over. This copy opens again only while the
 * record says that the other was never told to, or on its own stored "no".
 */

/** Until here the other side cannot have taken over: this copy may go on by itself. */
export const BEFORE_COMMIT: readonly DelegationState[] = ["requested", "waiting_consent", "sending", "prepared", "source_sealed"];

export interface LeavingSession {
  threadId: string;
  projectId: string;
  /** Its folder, the branch that is checked out there and the one it came from. */
  tree: string;
  branch: string;
  baseBranch: string;
  /** The project's own folder, which stays in use: it is copied, not taken away. */
  shared: boolean;
  /** Why it cannot leave now, or null. */
  refusal: string | null;
}

export interface LeaveDeps {
  session(threadId: string): Promise<LeavingSession | null>;
  /** Whether a turn of it is queued or running. */
  busy(threadId: string): Promise<boolean>;
  /** Its terminals and dev servers stop writing to the folder. Not asked for a shared one. */
  quiesce(session: LeavingSession): Promise<void>;
}

/** The move cannot go on; the message is for the person. */
export class MoveRefused extends Error {}

const CHANGED = "The session or its files changed while it was being sent. Nothing was moved. Try again";
/** The files the parts are in until they are sent. */
export const partFile = (spoolDir: string, id: string, part: "commits" | "events" | "files") => join(spoolDir, "out", part === "commits" ? `${id}.bundle` : `${id}.${part}`);

export async function dropParts(spoolDir: string, id: string): Promise<void> {
  await Promise.all((["commits", "events", "files"] as const).map((part) => rm(partFile(spoolDir, id, part), { force: true })));
}

export interface Packed {
  repo: string;
  sha: string;
  head: string;
  start: string;
  content: string;
  seq: number;
  events: Bundle | null;
  files: Bundle | null;
}

/** Everything of a session at rest but its commits, in files here; and the commit that holds its work. */
export async function pack(deps: { db: Database; projectGit: ProjectGit; spoolDir: string }, session: LeavingSession, id: string, names: readonly string[]): Promise<Packed> {
  const { db, projectGit, spoolDir } = deps;
  try {
    const seq = await lastCarried(db, session.threadId);
    const work = await readWork(session.tree, session.branch, session.baseBranch, { shared: session.shared });
    const repo = await projectGit.repositoryOf(session.projectId, session.tree);
    await hold(repo, id, work.snapshot);
    const content = (await git(session.tree, ["rev-parse", `${work.snapshot}^{tree}`], { read: true })).trim();
    const events = await packEvents(db, session.threadId, seq, partFile(spoolDir, id, "events"));
    const files = await packFiles(session.tree, names, partFile(spoolDir, id, "files"));
    return { repo, sha: work.snapshot, head: work.head, start: work.start, content, seq, events, files };
  } catch (error) {
    if (error instanceof CannotMoveError || error instanceof CannotPackError) throw new MoveRefused(error.message);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MoveRefused("A file that was to be sent is gone. Try again");
    throw error;
  }
}

/**
 * Seals this copy: no turn can start in it from the moment this commits.
 * False when the move was stopped meanwhile. Throws `MoveRefused` when what
 * was sent is no longer what is here.
 */
export async function seal(deps: { db: Database; store: EventStore; records: DelegationStore<"origin"> }, row: OriginRow, session: LeavingSession): Promise<boolean> {
  const { db, store, records } = deps;
  const move = row.data.move!;
  const head = (await git(session.tree, ["rev-parse", "HEAD"], { read: true })).trim();
  if (head !== move.head || (await contentOf(session.tree)) !== move.content) throw new MoveRefused(CHANGED);
  const threadId = session.threadId;
  const [before] = await db.select({ resume: threads.scheduledResume }).from(threads).where(eq(threads.id, threadId)).limit(1);
  const work = async (tx: Transaction) => {
    if (!(await records.update(row.id, { state: "source_sealed" }, { from: ["prepared"], tx }))) throw new Stopped();
    // Takes the row's lock: a message being stored now comes first, and is seen below.
    const sealed = await tx
      .update(threads)
      .set({ sealedBy: row.id, scheduledResume: null })
      .where(and(eq(threads.id, threadId), inArray(threads.status, ["idle", "error"]), isNull(threads.sealedBy)))
      .returning({ id: threads.id });
    if (!sealed.length || (await lastCarried(tx, threadId)) !== move.seq) throw new MoveRefused(CHANGED);
  };
  try {
    const resume = before?.resume as { resumeId?: string } | null | undefined;
    // A turn it was to start by itself later will not start here.
    if (resume?.resumeId) {
      const cancelled: DomainEvent = { type: "thread.resume_cancelled", threadId, resumeId: resume.resumeId };
      await store.append({ projectId: session.projectId, threadId }, [cancelled], work);
    } else await db.transaction(work);
    return true;
  } catch (error) {
    if (error instanceof Stopped) return false;
    throw error;
  }
}
class Stopped extends Error {}

/** Opens this copy again. Only with a record that ends in the same transaction. */
export async function unseal(tx: Transaction, row: OriginRow): Promise<void> {
  await tx.update(threads).set({ sealedBy: null }).where(eq(threads.sealedBy, row.id));
}

/** Why nothing can be said in a session that is leaving or has left; null when it can. */
export function leavingRefusal(row: OriginRow): string | null {
  const { move } = row.data;
  if (row.state === "active") return `this session moved to ${row.peerName}. Open it there to go on`;
  if (move?.lost) return `this session may have moved to ${row.peerName}, which knows nothing of it any more. Make a copy here to go on`;
  if (isFinalDelegation(row.state) || !move?.held) return null;
  return `this session is moving to ${row.peerName}. Wait for it, or stop the move`;
}

/** What the session's page shows of its last move, and what can be done now. */
export function moveStatus(row: OriginRow, online: boolean, mine: boolean): DelegationMoveStatus {
  const { move } = row.data;
  const over = isFinalDelegation(row.state);
  const lost = Boolean(move?.lost);
  const stuck = row.state === "committing" && (!online || row.attempts > 2);
  return {
    id: row.id,
    machine: row.peerName ?? "another computer",
    nodeId: row.peerNodeId,
    state: row.state,
    online,
    waitsForTurn: !over && !move?.held,
    message: over && row.state !== "active" ? row.error : null,
    can: !mine
      ? []
      : row.state === "source_sealed"
        ? ["continue"]
        : BEFORE_COMMIT.includes(row.state)
          ? ["stop"]
          : lost || stuck
            ? ["copy"]
            : [],
    lost,
    path: row.state === "active" ? (move?.path ?? null) : null,
    copiedTo: move?.copiedTo ?? null,
  };
}
