import type { DomainEvent, GitLanding, GitLandingOutcome, GitLandingStaff } from "@ucch/protocol";
import type { GitAuth } from "./git-auth.js";
import type { GitAuthor, GitChangedPath } from "./git.js";
import { type Landed, type LandingState, type LandInput, type MergeFailure, type ProjectGit, SettleRefusedError } from "./project-git.js";
import type { ProjectSettleSettings, SessionRecord } from "./session-lifecycle.js";
import { sessionTree, treeHashOf } from "./trees.js";

/** The most sessions whose last outcome is remembered; the oldest goes first. */
const MAX_KEPT = 500;
/** How long after a turn's end a waiting merge starts: a follow-up sent at once goes first. */
const AFTER_TURN_MS = 1_500;

export interface SessionLandingDeps {
  projectGit: ProjectGit;
  workspaceRoot: string;
  projectSettings(projectId: string): Promise<ProjectSettleSettings>;
  credentials(projectId: string): Promise<{ auth: GitAuth | null; author: GitAuthor }>;
  /** The session as it is now, or null when it is gone. */
  session(threadId: string): Promise<SessionRecord | null>;
  /** Why its folder must be left alone now: a turn in it, a move. Null when it is free. */
  busy(session: SessionRecord): Promise<string | null>;
  /** How its work stands with its Orchestrator, which merges it (plan20): looking at the changes does not. Null for any other session. */
  staff?(session: SessionRecord): Promise<GitLandingStaff | null>;
  /** Merges blocked staff work on a person's word. Why not, when it did not start. */
  mergeStaff?(session: SessionRecord): Promise<string | null>;
  /** Git's part of the answer, shared between viewers until something changes. */
  cached(session: SessionRecord, read: () => Promise<LandingState>): Promise<LandingState>;
  /** The session, and any other in its folder, works for another branch from now on. */
  setBase(session: SessionRecord, baseBranch: string): Promise<void>;
  /** Sends the session's agent a message; why not, when it could not. */
  ask(session: SessionRecord, userId: string, text: string): Promise<string | null>;
  /** Tells the project's open views. Never throws. */
  announce(projectId: string, events: DomainEvent[]): Promise<void>;
  /** Its git state is not what it was. */
  changed(projectId: string): void;
  onError(error: unknown, threadId: string): void;
  afterTurnMs?: number;
}

interface Pending {
  threadId: string;
  projectId: string;
  /** The files its agent was asked to resolve; absent for a plain merge that waits. */
  resolving?: string[];
}

/** What a session's agent is asked when its work and the branch conflict. */
export function resolvePrompt(branch: string, files: readonly string[]): string {
  return [
    `Your changes and newer changes on ${branch} touch the same lines. I have started the merge in your working folder. These files hold conflict markers:`,
    files.map((file) => `- ${file}`).join("\n"),
    "Edit each file so that it keeps the intent of both sides, and remove every conflict marker. Check the result. Do not commit, abort the merge, switch branches or push: UCCH finishes the merge when you are done. If the two sides contradict each other and you cannot tell which is meant, leave that file's markers in place and say what I need to decide.",
  ].join("\n\n");
}

/**
 * Brings the work of sessions with a folder of their own to the branch they
 * work for, without a person having to know there is another branch: when
 * they look at the changes, or once the agent that is still working stops.
 *
 * What waits for a turn to end is kept in memory. After a restart, opening
 * the changes asks for it again.
 */
export class SessionLanding {
  /** By the folder's hash: sessions that share a folder land together. */
  readonly #pending = new Map<string, Pending>();
  readonly #last = new Map<string, GitLandingOutcome>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: SessionLandingDeps) {}

  /**
   * Whether a session has a folder, and so a hidden branch, of its own. A
   * subagent's goes back to the session that asked for it, and work done for
   * another machine goes back there: neither is merged from here.
   */
  static applies(session: SessionRecord): boolean {
    return session.branch !== null && session.worktreeState === "ready" && !session.parentThreadId && !session.hosted;
  }

  async state(session: SessionRecord): Promise<GitLanding> {
    const key = treeHashOf(session);
    const [baseBranch, busy, staff] = await Promise.all([this.#base(session), this.deps.busy(session), this.staff(session)]);
    const git = await this.deps.cached(session, () => this.deps.projectGit.landing({ projectId: session.projectId, tree: this.#tree(session), baseBranch }));
    const pending = this.#pending.get(key);
    return { branch: baseBranch, ...git, busy: busy !== null, pending: pending !== undefined, fixing: pending?.resolving !== undefined, last: this.#last.get(key) ?? null, staff };
  }

  async staff(session: SessionRecord): Promise<GitLandingStaff | null> {
    return (await this.deps.staff?.(session)) ?? null;
  }

  /** A person merges a staff session's blocked work. Merged meanwhile is fine; anything else is refused with the reason. */
  async mergeStaff(session: SessionRecord): Promise<void> {
    if (!(await this.staff(session))) return;
    const refused = this.deps.mergeStaff ? await this.deps.mergeStaff(session) : "this session's work cannot be merged from here";
    if (refused) throw new SettleRefusedError(refused);
  }

  /** Merges what is waiting, now or when the agent at work has finished. */
  async land(session: SessionRecord, options: { update?: boolean } = {}): Promise<void> {
    if (await this.staff(session)) return;
    const key = treeHashOf(session);
    if (await this.deps.busy(session)) {
      if (!this.#pending.has(key)) this.#pending.set(key, { threadId: session.id, projectId: session.projectId });
      return;
    }
    const pending = this.#pending.get(key);
    // Asked to resolve, and not started yet: that message's turn is what it
    // waits for, unless the merge was given up meanwhile.
    if (pending?.resolving && (await this.state(session)).merging) return;
    this.#pending.delete(key);
    await this.#land(session, options);
  }

  /**
   * Merges a staff session's work now and says how it went. Never pushes,
   * whatever the project is set to. `nothing`: there was nothing to merge.
   */
  async landStaff(session: SessionRecord, resolved?: string[]): Promise<GitLandingOutcome | { state: "nothing" }> {
    const input = { ...(await this.#input(session)), autoPush: false, ...(resolved?.length ? { resolved } : {}) };
    try {
      const outcome = await this.deps.projectGit.land(input);
      if (outcome.state === "failed") {
        this.#failed(session, outcome);
        return { state: "failed", reason: outcome.reason, files: outcome.conflicts, error: outcome.error };
      }
      await this.#landed(session, input.baseBranch, outcome);
      return outcome.merged ? { state: "landed", files: outcome.files, sha: outcome.commitSha, pushed: false, pushError: null } : { state: "nothing" };
    } catch (error) {
      if (!(error instanceof SettleRefusedError)) throw error;
      return { state: "failed", reason: "refused", files: [], error: error.message };
    } finally {
      this.deps.changed(session.projectId);
    }
  }

  /** Starts the merge in a staff session's folder and has it settle the conflicts: the files, none when it merged cleanly. */
  async fixStaff(session: SessionRecord, userId: string): Promise<string[]> {
    const input = { ...(await this.#input(session)), autoPush: false };
    const { conflicts, changed } = await this.deps.projectGit.startResolving(input);
    await this.#files(session, [], changed);
    this.deps.changed(session.projectId);
    if (!conflicts.length) return [];
    const refused = await this.deps.ask(session, userId, resolvePrompt(input.baseBranch, conflicts));
    if (refused) throw new SettleRefusedError(refused);
    return conflicts;
  }

  /** Keeps the session's work on a new branch, which it works for from then on. */
  async saveAs(session: SessionRecord, name: string): Promise<void> {
    const input = await this.#input(session);
    const { changed, pushed, pushError } = await this.deps.projectGit.saveAs(input, name);
    await this.#moved(session, name);
    if (pushed || pushError) this.#keep(session, { state: "landed", files: 0, sha: "", pushed, pushError });
    await this.#files(session, [], changed);
  }

  /** Lands what is waiting, then moves the session to another branch. False when it did not land. */
  async switchTo(session: SessionRecord, name: string): Promise<boolean> {
    const input = await this.#input(session);
    const result = await this.deps.projectGit.switchBase(input, name);
    if (result.state === "failed") {
      this.#failed(session, result);
      return false;
    }
    await this.#landed(session, input.baseBranch, result.landed);
    await this.#moved(session, name);
    await this.#files(session, [], result.changed);
    return true;
  }

  /** Has the session's own agent resolve what would not merge; it lands when the turn ends. */
  async fix(session: SessionRecord, userId: string): Promise<void> {
    const key = treeHashOf(session);
    const input = await this.#input(session);
    const { conflicts, changed } = await this.deps.projectGit.startResolving(input);
    await this.#files(session, [], changed);
    if (!conflicts.length) return this.#land(session, {});
    this.#pending.set(key, { threadId: session.id, projectId: session.projectId, resolving: conflicts });
    const refused = await this.deps.ask(session, userId, resolvePrompt(input.baseBranch, conflicts));
    if (refused) {
      this.#pending.delete(key);
      throw new SettleRefusedError(refused);
    }
    this.#last.delete(key);
    this.deps.changed(session.projectId);
  }

  /** The person gave up the merge: nobody is resolving it any more. */
  forget(session: SessionRecord): void {
    const key = treeHashOf(session);
    this.#pending.delete(key);
    this.#last.delete(key);
  }

  /** Every event goes through here; a turn's end is when waiting work lands. */
  heard(projectId: string, event: DomainEvent): void {
    if (this.#pending.size === 0) return;
    if (event.type !== "agent.turn_completed" && event.type !== "agent.turn_failed" && event.type !== "turn.dequeued") return;
    if (event.type === "agent.turn_failed" && event.willRetry) return;
    // Only an agent that finished has resolved anything.
    const finished = event.type === "agent.turn_completed" && event.stopReason !== "cancelled" && event.stopReason !== "paused";
    for (const [key, pending] of this.#pending) {
      if (pending.projectId !== projectId) continue;
      if (pending.resolving && pending.threadId === event.threadId && !finished) delete pending.resolving;
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        void this.#retry(key, pending).catch((error: unknown) => this.deps.onError(error, pending.threadId));
      }, this.deps.afterTurnMs ?? AFTER_TURN_MS);
      timer.unref?.();
      this.#timers.add(timer);
    }
  }

  dispose(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }

  async #retry(key: string, pending: Pending): Promise<void> {
    if (this.#pending.get(key) !== pending) return;
    const session = await this.deps.session(pending.threadId);
    if (!session || !SessionLanding.applies(session)) {
      this.#pending.delete(key);
      return;
    }
    // Still, or again, at work: the next turn's end asks once more.
    if (await this.deps.busy(session)) return;
    if (this.#pending.get(key) !== pending) return;
    this.#pending.delete(key);
    try {
      await this.#land(session, pending.resolving ? { resolved: pending.resolving } : {});
    } finally {
      this.deps.changed(session.projectId);
    }
  }

  async #land(session: SessionRecord, options: Pick<LandInput, "update" | "resolved">): Promise<void> {
    const input = { ...(await this.#input(session)), ...options };
    try {
      const outcome = await this.deps.projectGit.land(input);
      if (outcome.state === "failed") return this.#failed(session, outcome);
      await this.#landed(session, input.baseBranch, outcome);
    } catch (error) {
      if (!(error instanceof SettleRefusedError)) throw error;
      // Started again between the two looks: it lands after that turn.
      if (await this.deps.busy(session)) {
        this.#pending.set(treeHashOf(session), { threadId: session.id, projectId: session.projectId, ...(options.resolved ? { resolving: [...options.resolved] } : {}) });
        return;
      }
      this.#keep(session, { state: "failed", reason: "refused", files: [], error: error.message });
    }
  }

  async #landed(session: SessionRecord, baseBranch: string, outcome: Landed): Promise<void> {
    if (outcome.treeError) this.deps.onError(new Error(outcome.treeError), session.id);
    if (outcome.merged) {
      this.#keep(session, { state: "landed", files: outcome.files, sha: outcome.commitSha, pushed: outcome.pushed, pushError: outcome.pushError });
      await this.deps.announce(session.projectId, [
        { type: "git.committed", projectId: session.projectId, threadId: null, commitSha: outcome.commitSha, branch: baseBranch, message: session.title },
        ...(outcome.pushed ? [{ type: "git.pushed" as const, projectId: session.projectId, branch: baseBranch, remoteSha: outcome.commitSha }] : []),
      ]);
    } else if (this.#last.get(treeHashOf(session))?.state === "failed") {
      this.#last.delete(treeHashOf(session));
    }
    await this.#files(session, outcome.checkoutChanged, outcome.treeChanged);
  }

  #failed(session: SessionRecord, failure: MergeFailure): void {
    this.#keep(session, { state: "failed", reason: failure.reason, files: failure.conflicts, error: failure.error });
  }

  #keep(session: SessionRecord, outcome: GitLandingOutcome): void {
    const key = treeHashOf(session);
    this.#last.delete(key);
    this.#last.set(key, outcome);
    if (this.#last.size > MAX_KEPT) this.#last.delete(this.#last.keys().next().value!);
  }

  async #moved(session: SessionRecord, baseBranch: string): Promise<void> {
    await this.deps.setBase(session, baseBranch);
    this.forget(session);
  }

  async #files(session: SessionRecord, checkout: readonly GitChangedPath[], tree: readonly GitChangedPath[]): Promise<void> {
    const { projectId } = session;
    const worktreeId = treeHashOf(session);
    const events: DomainEvent[] = [
      ...checkout.map((c) => ({ type: "file.changed" as const, projectId, path: c.path, change: c.change })),
      ...tree.map((c) => ({ type: "file.changed" as const, projectId, path: c.path, change: c.change, worktreeId })),
    ];
    if (events.length) await this.deps.announce(projectId, events);
  }

  #tree(session: SessionRecord): string {
    return sessionTree(this.deps.workspaceRoot, session.projectId, treeHashOf(session));
  }

  async #base(session: SessionRecord): Promise<string> {
    const settings = await this.deps.projectSettings(session.projectId);
    return this.deps.projectGit.baseFor(session.projectId, session.baseBranch, settings.baseBranch);
  }

  async #input(session: SessionRecord): Promise<LandInput> {
    const [baseBranch, settings, { auth, author }] = await Promise.all([this.#base(session), this.deps.projectSettings(session.projectId), this.deps.credentials(session.projectId)]);
    return {
      projectId: session.projectId,
      hash: treeHashOf(session),
      tree: this.#tree(session),
      branch: session.branch!,
      baseBranch,
      title: session.title,
      author,
      auth,
      autoPush: settings.autoPushBase,
      busy: () => this.deps.busy(session),
    };
  }
}
