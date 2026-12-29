import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import { DEFAULT_IGNORES, sessionTree } from "@ucch/workspace-fs";
import { du, exists, rm } from "@ucch/workspace-fs/fs";
import type { ProjectGit } from "../project-git.js";
import { CLEANUP_AFTER_MS, PlacementError } from "./placement-control.js";
import type { NodeRegistry } from "./registry.js";
import { syncEndpoints, type ReplicaEndpoint, type ReplicationRelay } from "./replication.js";
import { git, ignoredNames, sendCommit } from "./repo-transfer.js";
import type { RunGate } from "./run-gate.js";
import { contentOf, letGoOfBranch, movingRef, placeAsClone, placeAsWorktree, readWork, repositoryBytes, sendToStore, verifyPlaced } from "./session-transfer.js";
import { keptRepo, type StorageResolver } from "./storage.js";
import type { NodeStore, SessionPlacement } from "./store.js";

/**
 * Moving one session to another server (plan17 D8, Phase 7).
 *
 * Its folder is a worktree of the project's repository on the project's own
 * server, and a clone of its own on any other; a move turns one into the
 * other as needed. The steps are a project's (`project-move.ts`): the commits
 * go first while work goes on, then new turns are held, the rest is copied
 * and compared, and one transaction switches. Until that switch the old
 * server has the session, so a failure anywhere before it changes nothing.
 *
 * The old copy stays a day, fenced: its server is told the session's new
 * generation, so a late call made before the move is refused there.
 */

export type SessionMovePhase = "wait" | "copy" | "final" | "swap" | "done" | "failed" | "cancelled";

export interface SessionMoveProgress {
  threadId: string;
  projectId: string;
  phase: SessionMovePhase;
  message: string;
  targetNodeId: string;
}

/** The session as the database has it now. */
export interface MovingSession {
  threadId: string;
  projectId: string;
  hash: string;
  branch: string;
  baseBranch: string;
  /** Why it cannot be moved now, or null. */
  refusal: string | null;
}

export interface SessionSwap {
  session: MovingSession;
  /** What the session's row says from now on; null: its project's own server. */
  nodeId: string | null;
  generation: number;
  from: { id: string; name: string };
  to: { id: string; name: string };
  transcript: boolean;
  files: number;
  userId: string | null;
  /** The old copy, noted for removal in the same transaction. */
  cleanup: { scope: string; nodeId: string; roots: string[]; deleteAfter: Date };
}

export interface SessionMoverOptions {
  store: NodeStore;
  registry: NodeRegistry;
  relay: Pick<ReplicationRelay, "endpoint" | "exclusive">;
  resolver: StorageResolver;
  gate: RunGate;
  projectGit: ProjectGit;
  workspaceRoot: string;
  session(threadId: string): Promise<MovingSession | null>;
  /** Whether a turn of it is queued or running. */
  busy(threadId: string): Promise<boolean>;
  /** Just before the last copy: its terminals and dev servers stop writing to the folder. */
  quiesce(session: MovingSession, nodeId: string): Promise<void>;
  /** The agent program's own transcript, copied when it can be; false when not. */
  transcript(session: MovingSession, tree: string, from: string, to: string): Promise<boolean>;
  /** The switch, in one transaction. Throws when the session is not at `generation - 1` any more. */
  swap(input: SessionSwap): Promise<void>;
  /** Moved: watchers, previews and shared files follow. A failure undoes nothing. */
  settled(session: MovingSession, from: string, to: string): Promise<void>;
  /** Why a server cannot take this many more bytes, or null. */
  room(nodeId: string, bytes: number): Promise<string | null>;
  /** The sweep of old copies under way, if any: it may be about to remove one from where this goes. */
  sweeping(): Promise<unknown>;
  nodeName(nodeId: string): Promise<string>;
  onProgress?(p: SessionMoveProgress): void;
  onPhase?(phase: SessionMovePhase, seconds: number): void;
  audit?(entry: { action: string; session: MovingSession; userId: string | null; summary: string; details?: Record<string, unknown> }): Promise<void>;
  log?(m: string): void;
  now?: () => number;
  pollMs?: number;
}

/** Over this a person is asked first (plan17 D8). */
export const MOVE_ASKS_OVER = 500 * 1024 * 1024;
/** Its screenshots and attachments, which the conversation shows. Git ignores them, so they are always sent along. */
const OWN_FILES = [".agent/session"];
const POLL_MS = 1_000;

export class MoveNeedsConfirmError extends PlacementError {
  constructor(readonly bytes: number) {
    super(`This moves up to ${size(bytes)}.`);
  }
}
class MoveCancelledError extends Error {}

export function size(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

export const OPEN_PHASES: readonly SessionMovePhase[] = ["wait", "copy", "final", "swap"];

export interface IgnoredFiles {
  files: string[];
  /** What a package manager or a build makes again, and copying would only half do. */
  rebuilt: string[];
  more: number;
}

/** What git ignores in a folder. */
export async function ignoredOf(tree: string): Promise<IgnoredFiles> {
  const { names, more } = await ignoredNames(tree, 200);
  const rebuilt = (name: string) => DEFAULT_IGNORES.includes(name.replace(/\/$/, "").split("/").at(-1)!);
  return { files: names.filter((n) => !rebuilt(n)), rebuilt: names.filter(rebuilt), more };
}

/** The most a move of a folder could send with these of its ignored files; throws for a name that is not one. */
export async function measureMove(tree: string, files: readonly string[]): Promise<number> {
  const allowed = new Set((await ignoredOf(tree)).files);
  let bytes = 0;
  for (const name of files) {
    if (!allowed.has(name)) throw new PlacementError(`“${name}” is not a file git ignores in this session's folder.`);
    bytes += await du(join(tree, name));
  }
  return bytes + (await repositoryBytes(tree));
}

export class SessionMover {
  readonly #moves = new Map<string, SessionMoveProgress & { cancelled: boolean }>();

  constructor(private readonly options: SessionMoverOptions) {}

  progress(threadId: string): SessionMoveProgress | null {
    const p = this.#moves.get(threadId);
    return p ? { threadId: p.threadId, projectId: p.projectId, phase: p.phase, message: p.message, targetNodeId: p.targetNodeId } : null;
  }

  moving(threadId: string): boolean {
    const phase = this.#moves.get(threadId)?.phase;
    return phase !== undefined && OPEN_PHASES.includes(phase);
  }

  /** Whether any session of the project is on its way: the project itself stays put meanwhile. */
  movingIn(projectId: string): boolean {
    return [...this.#moves.values()].some((m) => m.projectId === projectId && OPEN_PHASES.includes(m.phase));
  }

  /** Ends a move that has not switched yet. False when there is none, or it is too late. */
  cancel(threadId: string): boolean {
    const move = this.#moves.get(threadId);
    if (!move || !OPEN_PHASES.includes(move.phase) || move.phase === "swap") return false;
    move.cancelled = true;
    return true;
  }

  describe(threadId: string): Promise<MovingSession | null> {
    return this.options.session(threadId);
  }

  private tree(session: MovingSession): string {
    return sessionTree(this.options.workspaceRoot, session.projectId, session.hash);
  }

  /** What git ignores in the session's folder: not moved unless asked for. */
  ignored(session: MovingSession): Promise<IgnoredFiles> {
    return ignoredOf(this.tree(session));
  }

  /** The most a move could send, or why it cannot be started. */
  async measure(session: MovingSession, files: readonly string[]): Promise<number> {
    return measureMove(this.tree(session), files);
  }

  /** Checks a move and starts it. What stops it before it starts is thrown; the rest is in `progress`. */
  async start(input: { threadId: string; targetNodeId: string; files?: readonly string[]; confirmed?: boolean; userId: string | null }): Promise<{ finished: Promise<void> }> {
    const { threadId, targetNodeId, userId } = input;
    const files = [...new Set(input.files ?? [])];
    if (this.moving(threadId)) throw new PlacementError("This session is already being moved.");
    const session = await this.options.session(threadId);
    if (!session) throw new PlacementError("no such session");
    if (session.refusal) throw new PlacementError(session.refusal);
    const from = (await this.#where(session, targetNodeId)).from;
    if (from === targetNodeId) throw new PlacementError("The session is already on that server.");
    // Read now, so a folder that cannot move is refused at once. Not in the
    // middle of a turn, whose half-done merge is no reason: it is read again after.
    if (!(await this.options.busy(threadId))) await readWork(this.tree(session), session.branch, session.baseBranch);
    const bytes = await this.measure(session, files);
    const full = await this.options.room(targetNodeId, bytes * 2);
    if (full) throw new PlacementError(full);
    if (bytes > MOVE_ASKS_OVER && !input.confirmed) throw new MoveNeedsConfirmError(bytes);
    if (this.moving(threadId)) throw new PlacementError("This session is already being moved.");
    const move = { threadId, projectId: session.projectId, phase: "copy" as SessionMovePhase, message: "", targetNodeId, cancelled: false };
    this.#moves.set(threadId, move);
    // In an object, so whoever starts it does not wait: a copy can take minutes.
    const finished = this.#run(session, move, files, userId);
    finished.catch(() => {});
    return { finished };
  }

  async #where(session: MovingSession, targetNodeId: string): Promise<{ from: string; home: string; before: SessionPlacement; workspaceId: string }> {
    const { store } = this.options;
    const project = await store.projectPlacement(session.projectId);
    const before = await store.placedSession(session.threadId);
    if (!project || !before) throw new PlacementError("no such session");
    const workspace = await store.placementOf(project.workspaceId);
    if (!workspace) throw new PlacementError("no such workspace");
    if (project.placementState === "moving" || workspace.placementState === "moving" || workspace.placementState === "failing_over") {
      throw new PlacementError("Its project is being moved. Try again when that is done.");
    }
    const home = project.nodeId ?? workspace.primaryNodeId;
    for (const id of [before.nodeId ?? home, home, targetNodeId]) {
      if (id !== LOCAL_NODE_ID && !this.options.registry.isOnline(id)) throw new PlacementError(`Server “${await this.options.nodeName(id)}” is offline.`);
    }
    return { from: before.nodeId ?? home, home, before: { threadId: before.threadId, nodeId: before.nodeId, generation: before.generation }, workspaceId: project.workspaceId };
  }

  async #run(session: MovingSession, move: SessionMoveProgress & { cancelled: boolean }, files: readonly string[], userId: string | null): Promise<void> {
    const target = await this.options.nodeName(move.targetNodeId);
    let since = Date.now();
    const say = (phase: SessionMovePhase, message: string) => {
      if (move.message && move.phase !== phase) this.options.onPhase?.(move.phase, (Date.now() - since) / 1000);
      if (move.phase !== phase) since = Date.now();
      move.phase = phase;
      move.message = message;
      this.options.onProgress?.(this.progress(session.threadId)!);
    };
    const { gate, relay } = this.options;
    try {
      say("copy", `Copying to ${target}`);
      await this.#ahead(session, move.targetNodeId);
      for (;;) {
        await this.#idle(session.threadId, move, () => say("wait", `Moves to ${target} when this turn ends`));
        say("final", `Copying to ${target}`);
        const where = await this.#where(session, move.targetNodeId);
        // With its workspace's replication held: the project's folders do not change under it.
        const moved = await relay.exclusive(where.workspaceId, async () => {
          gate.pause(session.threadId, `This session is moving to ${target}. Try again in a minute.`);
          try {
            // A turn that began just before the hold: it is waited for like the last one.
            if (gate.count(session.threadId) || (await this.options.busy(session.threadId))) return false;
            await this.#carry(session, move, files, userId, target, say);
            return true;
          } finally {
            gate.resume(session.threadId);
          }
        });
        if (moved) break;
      }
      say("done", `Now on ${target}`);
    } catch (error) {
      if (error instanceof MoveCancelledError) return say("cancelled", "The move was stopped. Nothing changed.");
      say("failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  #stop(move: { cancelled: boolean }): void {
    if (move.cancelled) throw new MoveCancelledError();
  }

  async #idle(threadId: string, move: { cancelled: boolean }, waiting: () => void): Promise<void> {
    let said = false;
    for (;;) {
      this.#stop(move);
      if (!this.options.gate.count(threadId) && !(await this.options.busy(threadId))) return;
      if (!said) waiting();
      said = true;
      await new Promise((r) => setTimeout(r, this.options.pollMs ?? POLL_MS));
    }
  }

  private endpoint(scope: string, nodeId: string): ReplicaEndpoint {
    const end = this.options.relay.endpoint(scope, nodeId);
    if (!end) throw new PlacementError("The server went offline.");
    return end;
  }

  /** The commits there are now, sent while the session still works: less to hold it for later. */
  async #ahead(session: MovingSession, targetNodeId: string): Promise<void> {
    const { projectGit, workspaceRoot } = this.options;
    const { home } = await this.#where(session, targetNodeId);
    const tree = this.tree(session);
    await projectGit.withLock(session.projectId, async () => {
      const from = await projectGit.repositoryOf(session.projectId, tree);
      const sha = (await git(from, ["rev-parse", "--verify", `refs/heads/${session.branch}`], { read: true })).trim();
      const ref = movingRef(session.threadId);
      if (targetNodeId === home) await sendCommit({ from, to: projectGit.repo(session.projectId), sha, ref });
      else await sendToStore({ from, store: keptRepo(workspaceRoot, session.projectId, targetNodeId), sha, ref });
    });
  }

  async #carry(session: MovingSession, move: { cancelled: boolean; targetNodeId: string }, files: readonly string[], userId: string | null, targetName: string, say: (phase: SessionMovePhase, message: string) => void): Promise<void> {
    const { store, resolver, projectGit, workspaceRoot } = this.options;
    const to = move.targetNodeId;
    // As it is now: a turn may have changed anything since the start.
    const now = await this.options.session(session.threadId);
    if (!now) throw new PlacementError("The session is gone.");
    if (now.refusal) throw new PlacementError(now.refusal);
    const { from, home, before } = await this.#where(session, to);
    if (from === to) throw new PlacementError("The session is already on that server.");
    const tree = this.tree(session);
    const roots = [`.worktrees/${session.projectId}/${session.hash}`, `.snapshots/${session.projectId}/${session.hash}`];
    const after: SessionPlacement = { threadId: session.threadId, nodeId: to === home ? null : to, generation: before.generation + 1 };
    const here = <T>(work: () => Promise<T>) => resolver.as(session, before, work);
    const there = <T>(work: () => Promise<T>) => resolver.as(session, after, work);
    const deleteAfter = () => new Date((this.options.now ?? Date.now)() + CLEANUP_AFTER_MS);

    // Refused before anything of it is closed.
    await here(() => readWork(tree, session.branch, session.baseBranch));
    await this.options.quiesce(session, from);
    const sink = this.endpoint(session.threadId, to);
    // What is there is an older copy of this session, or half of one.
    await store.cancelCleanups(session.threadId, to);
    await this.options.sweeping();
    await store.addCleanup({ scope: session.threadId, nodeId: to, roots, deleteAfter: deleteAfter() });
    let switched = false;
    try {
      await sink.promote(after.generation, "primary");
      const work = await projectGit.withLock(session.projectId, async () => {
        await there(async () => {
          for (const root of roots) await rm(join(workspaceRoot, root), { recursive: true, force: true });
        });
        const work = await here(() => readWork(tree, session.branch, session.baseBranch));
        const ref = movingRef(session.threadId);
        const source = await here(() => projectGit.repositoryOf(session.projectId, tree));
        const repo = projectGit.repo(session.projectId);
        this.#stop(move);
        if (after.nodeId === null) {
          await here(() => sendCommit({ from: source, to: repo, sha: work.snapshot, ref, known: [work.start, work.head] }));
          await there(() => placeAsWorktree({ repo, tree, branch: session.branch, work }));
          await git(repo, ["update-ref", "-d", ref]);
        } else {
          const kept = keptRepo(workspaceRoot, session.projectId, to);
          await here(() => sendToStore({ from: source, store: kept, sha: work.snapshot, ref }));
          await there(() => placeAsClone({ store: kept, ref, tree, branch: session.branch, baseBranch: session.baseBranch, remoteOf: repo, work }));
          await git(kept, ["update-ref", "-d", ref]);
        }
        return work;
      });
      this.#stop(move);
      const copied = await this.#files(from, to, roots[0]!, files, (work) => here(work));
      await there(() => verifyPlaced(tree, session.branch, work));
      const transcript = await this.options.transcript(session, tree, from, to).catch((error: unknown) => {
        this.options.log?.(`a session's transcript was not copied: ${String(error)}`);
        return false;
      });
      // Somebody may have saved a file meanwhile: that must not be left behind.
      const again = await here(async () => ({ head: (await git(tree, ["rev-parse", "HEAD"], { read: true })).trim(), content: await contentOf(tree) }));
      if (again.head !== work.head || again.content !== (await there(() => contentOf(tree)))) throw new PlacementError("Files in the session were still changing. Nothing was switched. Try again.");
      this.#stop(move);

      say("swap", `Switching to ${targetName}`);
      await this.options.swap({
        session,
        nodeId: after.nodeId,
        generation: after.generation,
        from: { id: from, name: await this.options.nodeName(from) },
        to: { id: to, name: targetName },
        transcript,
        files: copied,
        userId,
        cleanup: { scope: session.threadId, nodeId: from, roots, deleteAfter: deleteAfter() },
      });
    } catch (error) {
      // An error from the switch can hide that it went through: only its row
      // says. Unread, both copies stay, and the cleanup asks again in a day.
      const row = await store.placedSession(session.threadId).catch(() => undefined);
      if (row === undefined) throw error;
      switched = row?.generation === after.generation && row.nodeId === after.nodeId;
      // Half a copy does not stay to be taken for the session, or to hold its branch.
      if (!switched) {
        await there(async () => {
          await rm(tree, { recursive: true, force: true });
          if (after.nodeId === null) await projectGit.prune(session.projectId);
        }).catch(() => {});
        await sink.promote(after.generation, "secondary").catch(() => {});
        resolver.forgetSession(session.threadId);
        throw error;
      }
    }

    // Switched. Nothing below undoes that.
    resolver.forgetSession(session.threadId);
    const step = async (what: string, work: () => Promise<unknown>) => {
      await work().catch((error: unknown) => this.options.log?.(`after moving session ${session.threadId}, ${what}: ${String(error)}`));
    };
    await step("reading where it is", () => resolver.warm([session]));
    await step("cancelling the cleanup", () => store.cancelCleanups(session.threadId, to));
    if (before.nodeId === null) await step("letting go of its branch", () => here(() => letGoOfBranch(tree)));
    await step("fencing the old server", () => this.endpoint(session.threadId, from).promote(after.generation, "secondary"));
    await step("settling in", () => this.options.settled(session, from, to));
    await step("the audit log", async () =>
      this.options.audit?.({ action: "session.move", session, userId, summary: `Moved a session to ${targetName}`, details: { from, to } }),
    );
  }

  /** Copies the ignored files asked for, and the session's own, byte for byte. Returns how many bytes. */
  async #files(from: string, to: string, root: string, chosen: readonly string[], here: (work: () => Promise<boolean>) => Promise<boolean>): Promise<number> {
    const names = [...chosen.map((n) => n.replace(/\/$/, ""))];
    for (const own of OWN_FILES) if (await here(() => exists(join(this.options.workspaceRoot, root, own)))) names.push(own);
    if (!names.length) return 0;
    // A journal of its own: it holds these files and nothing from before.
    const id = randomUUID();
    const source = this.endpoint(id, from);
    const sink = this.endpoint(id, to);
    try {
      const result = await syncEndpoints(source, sink, names.map((n) => `${root}/${n}`), 0, 1);
      if (!result.matched) throw new PlacementError("Some of the files git ignores could not be copied, for example links that point outside them. Nothing was switched. Try again without them.");
      return result.bytes;
    } finally {
      for (const end of [source, sink]) {
        await end.promote(1, "secondary").then(() => end.drop([])).catch(() => {});
      }
    }
  }
}
