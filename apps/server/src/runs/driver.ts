import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import {
  agentDeliberations,
  nodes,
  projects,
  projectTasks,
  runFeatures,
  runs,
  threads,
  workspaceReplicas,
  type Database,
} from "@ucch/db";
import type { Executor } from "@ucch/agent";
import {
  ACTIVE_RUN_STATUSES,
  CONTEXT_FORCE_RATIO,
  FEATURES_FILE_NOTE,
  isEvaluatorTool,
  isRunTool,
  needsContract,
  readingNeedsCompaction,
  runContractFile,
  runFeaturesFile,
  type Command,
  type DomainEvent,
  type ProviderId,
  type RunFeature,
  type RunFeatureChange,
  type RunProposalSource,
  type RunSessionOutcome,
  type RunWaitReason,
  type StoredEvent,
  type FailureCategory,
  isRetryableFailure,
} from "@ucch/protocol";
import { progressFileFor } from "@ucch/protocol/plain";
import type { Principal } from "../auth.js";
import { applyProjection, ProjectionConflict, type EngineResult, type Reactors } from "../engine.js";
import type { EventStore } from "../eventstore.js";
import { checkpointRuns, pruneCheckpoints, recordCheckpoint, snapshotCommit, treeFingerprint } from "./checkpoint.js";
import type { RunEvaluator, RunInfo } from "./evaluator.js";
import {
  countByStatus,
  featureOf,
  featuresFromChecklist,
  featuresFromTasks,
  missingCapabilities,
  nextFeature,
  renderFeatures,
  splitProposal,
  type ProposedChange,
} from "./features.js";
import { budgetLeft, CONTRACT_NOTE, contractAgreed, recentCommits, sessionStartMessage, smokeCommand } from "./session-start.js";

/**
 * The outer loop of a run (plan15 L1): after each turn of the owner thread
 * -- the point the done gate already hooks -- it decides whether the run
 * waits, finishes, or starts another session, in this order:
 *
 * 1. the person paused or stopped it, or a question or decision card is open: it waits for them;
 * 2. the budget is spent: it waits, `budget`, for the person to extend it;
 * 3. every feature passes and the end-of-run evaluation holds: it is `done`;
 * 4. a usage limit is open with no account to move to: it waits until it resets (L3b);
 * 5. the last two sessions flipped no feature and left the tree as it was: it waits, `no_progress`;
 * 6. otherwise the next session starts.
 *
 * A session starts through the scheduled-resume path every other continue
 * takes (`AgentTurnReactor.scheduleContinue`, reason `run`), so one
 * scheduled before a restart is re-armed at boot with no code of its own,
 * and its `run.session_started` is appended in the transaction that queues
 * its turn. A session that started and never ended is carried on under the
 * same index (`recover`): the projection refuses an index twice.
 *
 * A run's steps -- a turn's end, a command, the boot's look -- are taken one
 * at a time (`#serial`). Every change to its feature list, from those steps,
 * the agent's tools and the evaluator's verdicts alike, takes a second,
 * shorter lock (`#mutate`), so no two read and write the list at once; a
 * step that waits for a verdict holds only the first.
 */

/** What the driver needs of the agent reactor: built after it, so passed in late. */
export interface RunAgent {
  scheduleContinue(
    threadId: string,
    reason: "run",
    turn: { model?: string | undefined },
    options: { message: string; run: { runId: string; index: number } },
  ): Promise<boolean>;
}

const ENV_WAITING = "The use of an environment variable is waiting for approval.";

export interface RunDriverOptions {
  db: Database;
  store: EventStore;
  /** An executor on a thread's work tree, for git and `features.json`; null when it is gone. */
  workspace(threadId: string): Promise<Executor | null>;
  /** Commands as the server's own: the first session's message, a context reset, a stop. */
  dispatch?: ((principal: Principal, command: Command) => Promise<EngineResult>) | undefined;
  evaluator: RunEvaluator;
  /**
   * The capabilities the run's project can reach (plan14 nodes): its
   * workspace's nodes and the person's own devices. The main server counts
   * for everything but `windows`, `gpu` and `signing`.
   */
  capabilities?: ((run: { projectId: string; createdByUserId: string | null }) => Promise<Set<string>>) | undefined;
  /** Whether a session has a use of an environment variable nobody has answered (`env-use.ts`): it outlives its turn. */
  envWaits?: ((threadId: string) => Promise<boolean>) | undefined;
  onError: (error: unknown) => void;
  now?: () => Date;
  /** How often runs nobody woke are looked at again. */
  tickMs?: number;
  /** How long a run's thread must have been quiet before the tick moves it on. */
  tickGraceMs?: number;
}

/** How a turn of the owner thread ended, as `AgentTurnReactor.#run` saw it. */
export interface TurnEnd {
  turnId?: string | undefined;
  /** The person's stop button: the run pauses. */
  stoppedByPerson: boolean;
  failed?: boolean;
  /** A failed turn's kind (`classifyFailure`). */
  category?: FailureCategory;
}

type RunRow = typeof runs.$inferSelect;

/** Failed verdicts in a row before a feature goes to the person (plan15 L5b). */
export const MAX_FEATURE_ATTEMPTS = 3;
/** Sessions in a row with no feature flipped and no change to the tree before the run waits. */
export const NO_PROGRESS_SESSIONS = 2;
/** Hidden refs are kept this long after a run ends. */
export const CHECKPOINT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** How long `run_feature_submit` waits for the harness's verdict before answering. */
const SUBMIT_WAIT_MS = 60_000;
const DRIVER_SESSION = "run-driver";
/** How long a run's thread must have been quiet before the tick moves it on. */
const TICK_GRACE_MS = 120_000;

export class RunDriver implements Reactors {
  readonly #chains = new Map<string, Promise<unknown>>();
  readonly #evaluating = new Map<string, Promise<void>>();
  /**
   * Submissions this process already asked about and got no verdict for
   * (`pending`): not asked again on every step -- an evaluator session costs
   * -- until the feature is submitted again. A restart asks once more.
   */
  readonly #undecided = new Set<string>();
  readonly #abort = new AbortController();
  #agent: RunAgent | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #draining = false;

  constructor(private readonly options: RunDriverOptions) {}

  /** The agent reactor, once it exists. */
  bind(agent: RunAgent): void {
    this.#agent = agent;
  }

  /** Looks at idle runs on a timer: a turn's end that reached no one (a compaction, a crash) still moves its run on. */
  start(): void {
    this.#timer ??= setInterval(() => void this.tick().catch(this.options.onError), this.options.tickMs ?? 60_000);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#abort.abort();
  }

  /** Resolves once nothing the driver started is still going: for shutdown and tests. */
  async settled(): Promise<void> {
    for (let rounds = 0; rounds < 1_000; rounds++) {
      const pending = [...this.#chains.values(), ...this.#locks.values(), ...this.#evaluating.values()];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  #now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** One run's steps, one at a time. */
  #serial<T>(runId: string, step: () => Promise<T>): Promise<T> {
    const previous = this.#chains.get(runId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(step);
    const settled = next.catch(() => {});
    this.#chains.set(runId, settled);
    void settled.then(() => {
      if (this.#chains.get(runId) === settled) this.#chains.delete(runId);
    });
    return next;
  }

  async #run(runId: string): Promise<RunRow | null> {
    const [row] = await this.options.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    return row ?? null;
  }

  /** The live run a thread owns, or -- for a subagent's thread -- its parent's. */
  async liveRunOf(threadId: string, parents = true): Promise<RunRow | null> {
    const [row] = await this.options.db
      .select()
      .from(runs)
      .where(and(eq(runs.threadId, threadId), inArray(runs.status, [...ACTIVE_RUN_STATUSES])))
      .limit(1);
    if (row || !parents) return row ?? null;
    const [thread] = await this.options.db.select({ parent: threads.parentThreadId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    return thread?.parent ? this.liveRunOf(thread.parent, false) : null;
  }

  /** Whether a thread owns a live run: its limits wait rather than ask, and its turns offer the `runs` tools. An evaluator's session does not. */
  async isRunThread(threadId: string): Promise<boolean> {
    if (this.evaluatorSession(threadId)) return false;
    return (await this.liveRunOf(threadId)) !== null;
  }

  /** The evaluator session a thread is (plan15 L5a): read-only, with the evaluator's tools and, for a browser check, the browser. */
  evaluatorSession(threadId: string): { browser: boolean } | null {
    return this.options.evaluator.session?.(threadId) ?? null;
  }

  async #features(runId: string): Promise<RunFeature[]> {
    const rows = await this.options.db.select().from(runFeatures).where(eq(runFeatures.runId, runId)).orderBy(asc(runFeatures.position));
    return rows.map(featureOf);
  }

  async #append(run: Pick<RunRow, "projectId" | "threadId">, events: DomainEvent[]): Promise<StoredEvent[]> {
    return this.options.store.append({ projectId: run.projectId, threadId: run.threadId }, events, (tx) => applyProjection(tx, events, null));
  }

  #principal(run: RunRow): Principal | null {
    return run.createdByUserId ? { userId: run.createdByUserId, sessionId: DRIVER_SESSION, scopes: ["exec"], internal: true } : null;
  }

  #info(run: RunRow): RunInfo {
    return { id: run.id, threadId: run.threadId, projectId: run.projectId, goal: run.goal, evaluate: run.evaluate as RunInfo["evaluate"], subject: run.createdByUserId };
  }

  // -- Reacting to commands ---------------------------------------------------

  react(command: Command, events: readonly DomainEvent[], principal: Principal): void {
    if (command.type === "run.feature_settle") {
      void this.#serial(command.runId, () => this.#settleByPerson(command, principal.userId)).catch(this.options.onError);
      return;
    }
    for (const event of events) {
      if (event.type === "run.started") {
        void this.#serial(event.runId, () => this.#started(event, command.type === "run.start" ? command : undefined)).catch(this.options.onError);
      } else if (event.type === "run.resumed" && command.type !== "thread.send") {
        void this.#serial(event.runId, () => this.#advance(event.runId)).catch(this.options.onError);
      } else if (event.type === "run.features_decided") {
        void this.#serial(event.runId, async () => {
          await this.#render(event.runId);
          await this.#advance(event.runId);
        }).catch(this.options.onError);
      } else if (event.type === "run.paused" || (event.type === "run.finished" && command.type === "run.stop")) {
        void this.#serial(event.runId, () => this.#cancelNextSession(event.runId)).catch(this.options.onError);
      }
    }
  }

  /** The person's own word on a feature: the one way besides a verdict that it passes. */
  async #settleByPerson(command: Extract<Command, { type: "run.feature_settle" }>, userId: string): Promise<void> {
    const run = await this.#run(command.runId);
    if (!run || !isLive(run.status)) return;
    await this.#mutate(run.id, async (features) => {
      const feature = features.find((candidate) => candidate.id === command.featureId);
      if (!feature || feature.status === command.status) return;
      const now = this.#now();
      await this.#recordOverride(run, feature, command, userId, now);
      const note = command.note ? withNote(feature, "person", command.note, now) : feature.notes;
      const settled: RunFeature = command.status === "passing"
        ? { ...feature, status: "passing", notes: note, evidence: { by: `person:${userId}`, at: now.toISOString(), checkpoint: null } }
        : { ...feature, status: command.status, notes: note, ...(command.status === "open" ? { attempts: 0 } : {}) };
      await this.#append(run, [this.#changed(run, command.status === "passing" ? "passed" : command.status === "open" ? "reopened" : "blocked", settled)]);
    });
    await this.#render(run.id);
    await this.#advance(run.id);
  }

  /**
   * The person settled a feature against the evaluator's last verdict on it
   * -- passed what it failed, or reopened what it passed: kept on that
   * evaluation's row (`agent.evaluation_overridden`), to tune the evaluator's
   * prompt and thresholds. The false-pass rate is the reopened passes.
   */
  async #recordOverride(run: RunRow, feature: RunFeature, command: Extract<Command, { type: "run.feature_settle" }>, userId: string, now: Date): Promise<void> {
    const rows = await this.options.db
      .select({ id: agentDeliberations.id, directive: agentDeliberations.directive, result: agentDeliberations.result })
      .from(agentDeliberations)
      .where(and(eq(agentDeliberations.threadId, run.threadId), eq(agentDeliberations.kind, "evaluation")))
      .orderBy(asc(agentDeliberations.createdAt));
    const last = lastVerdict(rows, run.id, feature.id);
    if (!last) return;
    const against = last.verdict === "pass" ? command.status !== "passing" : command.status === "passing";
    if (!against) return;
    await this.#append(run, [{
      type: "agent.evaluation_overridden",
      threadId: run.threadId,
      deliberationId: last.id,
      runId: run.id,
      featureId: feature.id,
      verdict: last.verdict,
      to: command.status,
      byUserId: userId,
      ...(command.note ? { note: command.note.slice(0, 4_000) } : {}),
      at: now.toISOString(),
    }]);
  }

  /** A new run: the list imported where asked for, then the first session (planning, unless the import gave a list). */
  async #started(event: Extract<DomainEvent, { type: "run.started" }>, command: Extract<Command, { type: "run.start" }> | undefined): Promise<void> {
    const run = await this.#run(event.runId);
    if (!run) return;
    if (command?.import) {
      const changes = await this.#imported(run, command.import).catch((error: unknown) => {
        this.options.onError(error);
        return [];
      });
      if (changes.length > 0) await this.#propose(run, command.import.planFile ? "plan" : "tasks", changes, !run.autoApprove);
    }
    await this.#render(run.id);
    await this.#advance(run.id, { provider: command?.provider, model: command?.model });
  }

  async #imported(run: RunRow, from: NonNullable<Extract<Command, { type: "run.start" }>["import"]>): Promise<RunFeatureChange[]> {
    const changes: RunFeatureChange[] = [];
    if (from.planFile) {
      const executor = await this.options.workspace(run.threadId);
      const text = executor ? await executor.readFile(from.planFile).catch(() => "") : "";
      changes.push(...featuresFromChecklist(text));
    }
    if (from.taskIds?.length) {
      const tasks = await this.options.db
        .select({ title: projectTasks.title, description: projectTasks.description, priority: projectTasks.priority })
        .from(projectTasks)
        .where(and(inArray(projectTasks.id, from.taskIds), eq(projectTasks.projectId, run.projectId)))
        .orderBy(asc(projectTasks.position));
      const before = changes.flatMap((change) => (change.op === "add" ? [{ ...change.feature, status: "open" as const, attempts: 0, evidence: null, notes: [], claimCheckpoint: null }] : []));
      changes.push(...featuresFromTasks(tasks, before));
    }
    return changes;
  }

  async #propose(run: RunRow, source: RunProposalSource, changes: RunFeatureChange[], needsApproval: boolean): Promise<void> {
    if (changes.length === 0) return;
    await this.#append(run, [
      { type: "run.features_proposed", threadId: run.threadId, runId: run.id, proposalId: randomUUID(), source, changes, needsApproval, at: this.#now().toISOString() },
    ]);
  }

  async #cancelNextSession(runId: string): Promise<void> {
    const run = await this.#run(runId);
    if (!run) return;
    const [thread] = await this.options.db.select({ resume: threads.scheduledResume }).from(threads).where(eq(threads.id, run.threadId)).limit(1);
    if (thread?.resume?.reason !== "run") return;
    await this.#append(run, [{ type: "thread.resume_cancelled", threadId: run.threadId, resumeId: thread.resume.resumeId }]);
  }

  // -- After a turn -------------------------------------------------------------

  /**
   * The owner thread's turn ended (`AgentTurnReactor.#run`, after the done
   * gate). A turn continued later -- a pause for resources, a limit, a
   * restart -- leaves its session open and the run waiting; otherwise the
   * session ends here and the run decides what comes next.
   */
  async afterTurn(threadId: string, end: TurnEnd): Promise<void> {
    const run = await this.liveRunOf(threadId, false);
    if (!run) return;
    await this.#serial(run.id, async () => {
      await this.#restoreFeaturesFile(run.id, end.turnId);
      const current = await this.#run(run.id);
      if (!current || !isLive(current.status)) return;
      const [thread] = await this.options.db.select({ status: threads.status, resume: threads.scheduledResume }).from(threads).where(eq(threads.id, threadId)).limit(1);
      if (!thread) return;
      // Carried on later: the same session, waiting.
      if (thread.resume && thread.resume.reason !== "run") {
        // Trying a failing provider again uses the run's hours like anything else.
        const spent = thread.resume.reason === "provider" ? budgetSpent(this.#withOpenSession(current)) : null;
        if (spent) {
          await this.#append(current, [{ type: "thread.resume_cancelled", threadId, resumeId: thread.resume.resumeId }]);
          if (current.sessionOpen) await this.#endSession(current, "failed", true);
          await this.#wait((await this.#run(current.id)) ?? current, "budget", null, spent);
          return;
        }
        await this.#wait(current, waitReasonOf(thread.resume.reason), thread.resume.at);
        return;
      }
      // Another turn of the same session is already on its way (steering, a switch to another account).
      if (thread.status !== "idle" && thread.status !== "error") return;
      if (end.stoppedByPerson) {
        if (current.sessionOpen) await this.#endSession(current, "stopped");
        if (current.status !== "paused") {
          await this.#append(current, [{ type: "run.paused", threadId: current.threadId, runId: current.id, at: this.#now().toISOString() }]);
        }
        return;
      }
      if (current.status === "paused") return;
      // Ended to wait for a person: their answer carries the same session on.
      if (await this.options.envWaits?.(threadId)) return this.#wait(current, "question", null, ENV_WAITING);
      if (current.sessionOpen) {
        // The provider let it down, not the work: no strike towards `no_progress`.
        await this.#endSession(current, end.failed ? "failed" : "completed", end.category ? isRetryableFailure(end.category) : false);
      }
      await this.#advance(current.id);
    });
  }

  /** The waits a scheduled continue stands for. */
  async noteWaiting(threadId: string, reason: RunWaitReason, resumeAt?: string): Promise<void> {
    const run = await this.liveRunOf(threadId, false);
    if (!run) return;
    await this.#serial(run.id, async () => {
      const current = await this.#run(run.id);
      if (current && (current.status === "running" || current.status === "planning" || current.status === "waiting")) await this.#wait(current, reason, resumeAt);
    });
  }

  async #wait(run: RunRow, reason: RunWaitReason, resumeAt?: string | null, detail?: string): Promise<void> {
    const at = resumeAt ? new Date(resumeAt).toISOString() : undefined;
    // Said once: the same wait again changes nothing.
    if (run.status === "waiting" && run.waitReason === reason && (run.resumeAt?.toISOString() ?? undefined) === at && (run.waitDetail ?? undefined) === detail) return;
    await this.#append(run, [
      {
        type: "run.waiting",
        threadId: run.threadId,
        runId: run.id,
        reason,
        ...(at ? { resumeAt: at } : {}),
        ...(detail ? { detail: detail.slice(0, 2_000) } : {}),
        at: this.#now().toISOString(),
      },
    ]);
  }

  /** The run with the time its open session has taken so far counted as spent. */
  #withOpenSession(run: RunRow): RunRow {
    if (!run.sessionOpen || !run.sessionStartedAt) return run;
    const seconds = Math.max(0, (this.#now().getTime() - run.sessionStartedAt.getTime()) / 1000);
    return { ...run, spent: { ...run.spent, seconds: run.spent.seconds + seconds } };
  }

  /**
   * The open session's wait was over, but the server died before the turn it
   * waited for began: it had no chance to move anything, so no strike.
   */
  async #continueLost(run: RunRow): Promise<boolean> {
    const history = (await this.options.store.threadHistory(run.threadId)).map((row) => row.event);
    const opened = history.findLastIndex((event) => event.type === "run.session_started" && event.runId === run.id && event.index === run.sessionIndex);
    const resumed = history.findLastIndex((event) => event.type === "run.resumed" && event.runId === run.id);
    return opened >= 0 && resumed > opened && !history.slice(resumed + 1).some((event) => event.type === "turn.started");
  }

  /** Closes the open session: its checkpoint, the run's spend, and whether it moved anything. */
  async #endSession(stale: RunRow, outcome: RunSessionOutcome, excused = false): Promise<void> {
    await this.#settleEvaluations(stale.id);
    // Read again: an evaluator's spend went onto the run while its verdict was worked out.
    const run = (await this.#run(stale.id)) ?? stale;
    const executor = await this.options.workspace(run.threadId);
    const checkpoint = executor ? await recordCheckpoint(executor, run.id, run.sessionIndex).catch(() => null) : null;
    const tree = executor ? await treeFingerprint(executor).catch(() => null) : null;
    const features = await this.#features(run.id);
    const passed = features.filter((feature) => feature.status === "passing").length;
    const history = (await this.options.store.threadHistory(run.threadId)).map((row) => row.event);
    const opened = history.findLastIndex((event) => event.type === "run.session_started" && event.runId === run.id && event.index === run.sessionIndex);
    const previous = history.findLast((event): event is Extract<DomainEvent, { type: "run.session_ended" }> => event.type === "run.session_ended" && event.runId === run.id);
    let cost = 0;
    for (const event of opened >= 0 ? history.slice(opened + 1) : []) if (event.type === "agent.turn_completed") cost += event.costUsd;
    const moved = passed > (previous?.featuresPassed ?? 0) || tree === null || tree !== run.lastTree;
    const now = this.#now();
    const seconds = run.sessionStartedAt ? Math.max(0, (now.getTime() - run.sessionStartedAt.getTime()) / 1000) : 0;
    await this.#append(run, [
      {
        type: "run.session_ended",
        threadId: run.threadId,
        runId: run.id,
        index: run.sessionIndex,
        outcome,
        featuresPassed: passed,
        checkpoint,
        tree,
        stalled: moved ? 0 : run.stalledSessions + (excused ? 0 : 1),
        spent: { seconds: Math.round(run.spent.seconds + seconds), costUsd: run.spent.costUsd + cost, sessions: run.sessionIndex },
        at: now.toISOString(),
      },
    ]);
  }

  // -- Deciding -----------------------------------------------------------------

  /**
   * What the run does next, when nothing is running on its thread: the
   * decision order above. `first` carries the harness the person asked for
   * to a thread that has not run yet.
   */
  async #advance(runId: string, first: { provider?: ProviderId | undefined; model?: string | undefined } = {}): Promise<void> {
    if (this.#draining) return;
    let run = await this.#run(runId);
    if (!run || run.status === "paused" || !isLive(run.status)) return;
    const [thread] = await this.options.db
      .select({ status: threads.status, resume: threads.scheduledResume, provider: threads.provider, reading: threads.contextReading, providerSessionId: threads.providerSessionId, archivedAt: threads.archivedAt })
      .from(threads)
      .where(eq(threads.id, run.threadId))
      .limit(1);
    if (!thread) return;
    // A turn is running or about to: its end comes back here.
    if (thread.status !== "idle" && thread.status !== "error") return;
    if (thread.resume) {
      if (thread.resume.reason !== "run") await this.#wait(run, waitReasonOf(thread.resume.reason), thread.resume.at);
      return;
    }
    if (await this.options.envWaits?.(run.threadId)) return this.#wait(run, "question", null, ENV_WAITING);
    // A session with no turn left in it: closed before anything else is decided.
    if (run.sessionOpen) {
      await this.#endSession(run, "interrupted", await this.#continueLost(run));
      run = (await this.#run(runId))!;
    }

    const history = (await this.options.store.threadHistory(run.threadId)).map((row) => row.event);
    // 1. A card for the person, or a list waiting for their approval.
    if (questionOpen(history)) return this.#wait(run, "question", null, "A question in the chat is waiting for an answer.");
    if (run.pendingProposals.length > 0) return this.#wait(run, "question", null, "The feature list is waiting for approval.");

    // 2. The budget.
    const spent = budgetSpent(run);
    if (spent) return this.#wait(run, "budget", null, spent);

    let features = await this.#features(run.id);
    const planning = run.status === "planning" || features.length === 0;
    if (!planning) {
      features = await this.#settleCapabilities(run, features);
      // Verdicts still owed (a restart cut one off) come first: they may flip a feature.
      await this.#reevaluate(run, features);
      features = await this.#features(run.id);

      // 3. Everything passes: the end-of-run evaluation decides.
      if (features.every((feature) => feature.status === "passing")) {
        const finished = await this.#evaluateRun(run, features);
        if (finished) return;
        features = await this.#features(run.id);
      }
    }

    // 5. Two sessions that moved nothing.
    if (run.stalledSessions >= NO_PROGRESS_SESSIONS) {
      return this.#wait(run, "no_progress", null, `The last ${run.stalledSessions} sessions passed no feature and left the work tree unchanged.`);
    }

    const next = planning ? null : nextFeature(features);
    if (!planning && !next) {
      const waiting = features.filter((feature) => feature.status === "needs_person" || feature.status === "submitted");
      // Every one that is left waits on the person or an evaluator: one card for all of them.
      return this.#wait(
        run,
        "needs_person",
        null,
        waiting.map((feature) => `${feature.id} ${feature.title}: ${feature.status === "submitted" ? "submitted, waiting for an evaluator" : (feature.notes.at(-1)?.text ?? "needs the person")}`).join("\n"),
      );
    }

    // 6. The next session (4, a limit, waits above through its scheduled resume).
    await this.#startSession(run, thread, { planning, feature: next, features, first });
  }

  async #startSession(
    run: RunRow,
    thread: { provider: string | null; reading: unknown; providerSessionId: string | null },
    plan: { planning: boolean; feature: RunFeature | null; features: RunFeature[]; first: { provider?: ProviderId | undefined; model?: string | undefined } },
  ): Promise<void> {
    const agent = this.#agent;
    const principal = this.#principal(run);
    if (!principal) return;
    const index = run.sessionIndex + 1;
    const executor = await this.options.workspace(run.threadId);
    // A fresh CLI session when the policy says so: `reset` always, `auto` past half the compaction line.
    if (index > 1 && thread.providerSessionId && this.options.dispatch) {
      const reading = thread.reading as Parameters<typeof readingNeedsCompaction>[0];
      const reset = run.contextPolicy === "reset" || (run.contextPolicy === "auto" && readingNeedsCompaction(reading, CONTEXT_FORCE_RATIO / 2));
      if (reset) {
        const cleared = await this.options.dispatch(principal, { type: "thread.clear_context", threadId: run.threadId });
        if (!cleared.ok) this.options.onError(new Error(`run ${run.id}: could not reset the session: ${cleared.message}`));
      }
    }
    const history = (await this.options.store.threadHistory(run.threadId)).map((row) => row.event);
    // Since the last session began: the harness puts the file back as that session ends.
    const lastStart = history.findLastIndex((event) => event.type === "run.session_started" && event.runId === run.id);
    const restored = history.slice(Math.max(0, lastStart)).some((event) => event.type === "run.features_restored" && event.runId === run.id);
    const message = sessionStartMessage({
      runId: run.id,
      goal: run.goal,
      index,
      budget: run.budget,
      spent: run.spent,
      planning: plan.planning,
      featuresFile: runFeaturesFile(run.id),
      progressFile: progressFileFor(run.threadId),
      gitLog: executor ? await recentCommits(executor) : null,
      smoke: executor ? await smokeCommand(executor) : null,
      feature: plan.feature,
      counts: countByStatus(plan.features),
      restored,
    });
    const session = { runId: run.id, index };
    if (thread.provider && agent) {
      const scheduled = await agent.scheduleContinue(run.threadId, "run", {}, { message, run: session }).catch((error: unknown) => {
        // Another turn took the thread since it was read as idle: its end comes back here.
        if (error instanceof ProjectionConflict) return true;
        throw error;
      });
      if (!scheduled) await this.#wait(run, "needs_person", null, "The next session could not be scheduled: the session has no account to run on.");
      return;
    }
    // A thread that has never run has no harness to continue on: its first message names one.
    if (!this.options.dispatch) return;
    const sent = await this.options.dispatch(principal, {
      type: "thread.send",
      threadId: run.threadId,
      text: message,
      run: session,
      ...(plan.first.provider ? { provider: plan.first.provider } : {}),
      ...(plan.first.model ? { model: plan.first.model } : {}),
    });
    if (!sent.ok && sent.code !== "conflict") await this.#wait(run, "needs_person", null, `The run's first session could not start: ${sent.message}`);
  }

  /** Features no node of the project can try go to the person, unattempted. */
  async #settleCapabilities(run: RunRow, listed: RunFeature[]): Promise<RunFeature[]> {
    if (!listed.some((feature) => feature.requires.length > 0)) return listed;
    const available = (await this.options.capabilities?.(run).catch(() => null)) ?? new Set<string>();
    return this.#mutate(run.id, async (features) => this.#blockUnreachable(run, features, available));
  }

  async #blockUnreachable(run: RunRow, features: RunFeature[], available: Set<string>): Promise<RunFeature[]> {
    const needing = features.filter((feature) => feature.requires.length > 0 && (feature.status === "open" || feature.status === "failing"));
    const blocked: DomainEvent[] = [];
    for (const feature of needing) {
      const missing = missingCapabilities(feature, available);
      if (missing.length === 0) continue;
      blocked.push(this.#changed(run, "blocked", {
        ...feature,
        status: "needs_person",
        notes: withNote(feature, "harness", `No machine of this project has ${missing.join(", ")}: a person has to do or check this one.`, this.#now()),
      }));
    }
    if (blocked.length === 0) return features;
    await this.#append(run, blocked);
    await this.#render(run.id);
    return this.#features(run.id);
  }

  #changed(run: Pick<RunRow, "id" | "threadId">, change: Extract<DomainEvent, { type: "run.feature_changed" }>["change"], feature: RunFeature): DomainEvent {
    return { type: "run.feature_changed", threadId: run.threadId, runId: run.id, change, feature, at: this.#now().toISOString() };
  }

  /** The end-of-run pass. True when the run finished. */
  async #evaluateRun(run: RunRow, features: RunFeature[]): Promise<boolean> {
    if (features.length === 0) return false;
    const executor = await this.options.workspace(run.threadId);
    if (!executor) return false;
    const verdict = await this.options.evaluator.evaluateRun({
      run: this.#info(run),
      features,
      executor,
      checkpoint: await snapshotCommit(executor),
      signal: this.#abort.signal,
    });
    if (verdict.passed) {
      await this.#append(run, [{ type: "run.finished", threadId: run.threadId, runId: run.id, status: "done", summary: verdict.summary.slice(0, 4_000), at: this.#now().toISOString() }]);
      return true;
    }
    // Not judged (the evaluator gave no verdict): the person decides, rather than another loop.
    if (verdict.failing.length === 0) {
      await this.#wait(run, "needs_person", null, verdict.summary);
      return true;
    }
    // Broken since it passed: failing again, never open, with what broke.
    await this.#mutate(run.id, async (now) => {
      const events = verdict.failing.flatMap(({ featureId, repro }) => {
        const feature = now.find((candidate) => candidate.id === featureId);
        return feature?.status === "passing"
          ? [this.#changed(run, "failed", { ...feature, status: "failing", notes: withNote(feature, "evaluator", `End-of-run check failed: ${repro}`, this.#now()) })]
          : [];
      });
      if (events.length > 0) await this.#append(run, events);
    });
    await this.#render(run.id);
    return false;
  }

  // -- Verdicts -----------------------------------------------------------------

  /** Waits for the verdicts of this run still being worked out. */
  async #settleEvaluations(runId: string): Promise<void> {
    const pending = [...this.#evaluating].filter(([key]) => key.startsWith(`${runId}:`)).map(([, promise]) => promise);
    await Promise.all(pending);
  }

  /** Submitted features with no verdict in flight: a restart cut it off, so it is asked again. */
  async #reevaluate(run: RunRow, features: RunFeature[]): Promise<void> {
    for (const feature of features) {
      const key = `${run.id}:${feature.id}`;
      if (feature.status === "submitted" && !this.#evaluating.has(key) && !this.#undecided.has(key)) this.#evaluate(run, feature.id);
    }
    await this.#settleEvaluations(run.id);
  }

  /** Starts a submitted feature's verdict, at most one per feature at a time. Applied in the run's order. */
  #evaluate(run: RunRow, featureId: string): Promise<void> {
    const key = `${run.id}:${featureId}`;
    const running = this.#evaluating.get(key);
    if (running) return running;
    const work = (async () => {
      const executor = await this.options.workspace(run.threadId);
      const feature = (await this.#features(run.id)).find((candidate) => candidate.id === featureId);
      if (!executor || feature?.status !== "submitted") return;
      const verdict = await this.options.evaluator.evaluateFeature({
        run: this.#info(run),
        feature,
        executor,
        checkpoint: await snapshotCommit(executor),
        signal: this.#abort.signal,
      });
      if (verdict.verdict === "pending") {
        this.#undecided.add(key);
        return;
      }
      // Applied against the list as it is then, not as it was when the check began.
      await this.#mutate(run.id, async (features) => {
        const now = features.find((candidate) => candidate.id === featureId);
        if (now?.status !== "submitted") return;
        const event = verdict.verdict === "pass"
          ? this.#changed(run, "passed", { ...now, status: "passing", evidence: verdict.evidence })
          : this.#failed(run, now, verdict.repro);
        await this.#append(run, [event]);
        await this.#render(run.id);
      });
    })()
      .catch(this.options.onError)
      .finally(() => {
        if (this.#evaluating.get(key) === work) this.#evaluating.delete(key);
      });
    this.#evaluating.set(key, work);
    return work;
  }

  /** One read-modify-write of a run's feature list at a time, whoever makes it. */
  readonly #locks = new Map<string, Promise<unknown>>();
  #mutate<T>(runId: string, change: (features: RunFeature[]) => Promise<T>): Promise<T> {
    const previous = this.#locks.get(runId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => change(await this.#features(runId)));
    const settled = next.catch(() => {});
    this.#locks.set(runId, settled);
    void settled.then(() => {
      if (this.#locks.get(runId) === settled) this.#locks.delete(runId);
    });
    return next;
  }

  #failed(run: Pick<RunRow, "id" | "threadId">, feature: RunFeature, repro: string): DomainEvent {
    const attempts = feature.attempts + 1;
    const exhausted = attempts >= MAX_FEATURE_ATTEMPTS;
    return this.#changed(run, exhausted ? "blocked" : "failed", {
      ...feature,
      attempts,
      status: exhausted ? "needs_person" : "failing",
      notes: withNote(feature, "evaluator", exhausted ? `Failed ${attempts} times; a person has to look. Last: ${repro}` : repro, this.#now()),
    });
  }

  // -- features.json -------------------------------------------------------------

  async #render(runId: string): Promise<void> {
    const run = await this.#run(runId);
    if (!run) return;
    const executor = await this.options.workspace(run.threadId);
    if (!executor) return;
    await executor.writeFile(runFeaturesFile(run.id), renderFeatures(run.id, run.goal, await this.#features(run.id))).catch(this.options.onError);
  }

  /** Puts `features.json` back when a session edited it, and tells the agent so. True when it had to. */
  async #restoreFeaturesFile(runId: string, turnId?: string): Promise<boolean> {
    const run = await this.#run(runId);
    if (!run) return false;
    const executor = await this.options.workspace(run.threadId);
    if (!executor) return false;
    const expected = renderFeatures(run.id, run.goal, await this.#features(run.id));
    const found = await executor.readFile(runFeaturesFile(run.id)).catch(() => null);
    if (found === expected) return false;
    await executor.writeFile(runFeaturesFile(run.id), expected);
    // Missing is the harness's own to write, not the agent's doing.
    if (found === null) return false;
    await this.#append(run, [{ type: "run.features_restored", threadId: run.threadId, runId: run.id, ...(turnId ? { turnId } : {}), note: FEATURES_FILE_NOTE }]);
    return true;
  }

  // -- The agent's tools -----------------------------------------------------------

  /**
   * A `run_*` tool call from a turn of the run's thread or one of its
   * subagents. Text for the model either way; nothing here sets `passing`.
   */
  async call(threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string } | { error: string }> {
    // An evaluator's session has its own tools, and none of the builder's.
    if (isEvaluatorTool(name)) {
      return this.options.evaluator.call ? this.options.evaluator.call(threadId, name, args) : { error: "this server runs no evaluator sessions" };
    }
    if (this.evaluatorSession(threadId)) return { error: "an evaluator does not change the run's features: end with run_feature_verdict" };
    if (!isRunTool(name)) return { error: `there is no run tool called ${JSON.stringify(name)}` };
    const run = await this.liveRunOf(threadId);
    if (!run) return { error: "this session is not part of a live run" };
    if (name === "run_status") return { text: this.#status(run, await this.#features(run.id)) };
    if (name === "run_feature_contract") return this.#contract(run, typeof args.id === "string" ? args.id.trim() : "");
    if (name === "run_feature_submit") {
      const submitted = await this.#mutate(run.id, (features) => this.#tool(run, name, args, features));
      if ("error" in submitted) return submitted;
      return this.#awaitVerdict(run, String(args.id).trim());
    }
    return this.#mutate(run.id, (features) => this.#tool(run, name, args, features));
  }

  /** Waits a little for a submitted feature's verdict, so the agent can fix it in the same session. */
  async #awaitVerdict(run: RunRow, id: string): Promise<{ text: string }> {
    const verdict = this.#evaluate(run, id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      verdict.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), SUBMIT_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    const after = (await this.#features(run.id)).find((candidate) => candidate.id === id);
    if (!answered || !after || after.status === "submitted") {
      const waits = after && (after.acceptance.browser || after.acceptance.commands.length === 0);
      return { text: `${id} is submitted. ${waits ? "It waits for the evaluator." : "The harness is running its acceptance commands, and the evaluator may check it after."} End your turn; the next session starts from the verdict.` };
    }
    if (after.status === "passing") {
      return { text: `${id} passes: ${after.evidence?.by.startsWith("evaluator") ? "the evaluator passed it" : "every acceptance command exited 0"}. End your turn.` };
    }
    return { text: `${id} did not pass (${after.status}):\n${after.notes.at(-1)?.text ?? ""}\nFix it and submit again, or end your turn.` };
  }

  /**
   * `run_feature_contract` (plan15 L5c): the generator's contract for a
   * claimed `ui` or `api` feature, approved or amended once by a short
   * evaluator pass before any code is written. The harness writes the agreed
   * version back, since the evaluator writes nothing.
   */
  async #contract(run: RunRow, id: string): Promise<{ text: string } | { error: string }> {
    const review = this.options.evaluator.reviewContract?.bind(this.options.evaluator);
    const feature = (await this.#features(run.id)).find((candidate) => candidate.id === id);
    if (!feature) return { error: `there is no feature ${JSON.stringify(id)}; run_status lists them` };
    if (feature.status !== "in_progress") return { error: `${id} is ${feature.status}; claim it first` };
    if (contractAgreed(feature)) return { text: `${id}'s contract is already agreed: build to it.` };
    if (!needsContract(feature) || !review) return { text: `${id} needs no contract: go ahead.` };
    const executor = await this.options.workspace(run.threadId);
    if (!executor) return { error: "the work tree is gone" };
    const file = runContractFile(run.id, id);
    const contract = await executor.readFile(file).catch(() => null);
    if (!contract?.trim()) return { error: `write the contract to ${file} first: what done looks like, and how it will be tested` };
    const reviewed = await review({ run: this.#info(run), feature, executor, contract, signal: this.#abort.signal });
    if ("error" in reviewed) return { text: `The contract could not be reviewed (${reviewed.error}). Go ahead with it as written.` };
    if (reviewed.decision === "amended") await executor.writeFile(file, reviewed.contract);
    await this.#mutate(run.id, async (features) => {
      const now = features.find((candidate) => candidate.id === id);
      if (!now) return;
      const text = `${CONTRACT_NOTE} (${reviewed.decision}).${reviewed.notes ? ` ${reviewed.notes}` : ""}`;
      await this.#append(run, [this.#changed(run, "noted", { ...now, notes: withNote(now, "evaluator", text, this.#now()) })]);
      await this.#render(run.id);
    });
    return {
      text: reviewed.decision === "approved"
        ? `The evaluator approved the contract in ${file}.${reviewed.notes ? ` ${reviewed.notes}` : ""} Build to it.`
        : `The evaluator amended the contract; the agreed version is now in ${file}. Read it again, then build to it.${reviewed.notes ? ` ${reviewed.notes}` : ""}`,
    };
  }

  async #tool(run: RunRow, name: string, args: Record<string, unknown>, features: RunFeature[]): Promise<{ text: string } | { error: string }> {
    if (name === "run_features_propose") return this.#proposeTool(run, features, args);
    const id = typeof args.id === "string" ? args.id.trim() : "";
    const feature = features.find((candidate) => candidate.id === id);
    if (!feature) return { error: `there is no feature ${JSON.stringify(id)}; run_status lists them` };
    const now = this.#now();
    switch (name) {
      case "run_feature_claim": {
        if (feature.status === "passing") return { error: `${id} already passes` };
        if (feature.status === "submitted") return { error: `${id} is submitted and waiting for its verdict` };
        if (feature.status === "needs_person") return { error: `${id} waits for the person: ${feature.notes.at(-1)?.text ?? ""}` };
        const missing = missingCapabilities(feature, (await this.options.capabilities?.(run).catch(() => null)) ?? new Set());
        if (missing.length > 0) return { error: `${id} needs ${missing.join(", ")}, which no machine of this project has; call run_feature_block` };
        const executor = await this.options.workspace(run.threadId);
        const checkpoint = executor ? await snapshotCommit(executor) : null;
        await this.#append(run, [this.#changed(run, "claimed", { ...feature, status: "in_progress", claimCheckpoint: checkpoint ?? feature.claimCheckpoint })]);
        await this.#render(run.id);
        const contract = needsContract(feature) && this.options.evaluator.reviewContract && !contractAgreed(feature)
          ? ` Before any code: write its contract to ${runContractFile(run.id, id)} -- what done looks like and exactly how it will be tested -- and call run_feature_contract(${JSON.stringify(id)}); the evaluator approves or amends it once, and judges the feature against it.`
          : "";
        return { text: `${id} is yours (in progress, from checkpoint ${checkpoint?.slice(0, 12) ?? "unknown"}).${contract} Call run_feature_submit when its acceptance passes.` };
      }
      case "run_feature_submit": {
        if (feature.status !== "in_progress" && feature.status !== "failing" && feature.status !== "open") {
          return { error: `${id} is ${feature.status}; only a claimed, open or failing feature can be submitted` };
        }
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        this.#undecided.delete(`${run.id}:${id}`);
        await this.#append(run, [this.#changed(run, "submitted", { ...feature, status: "submitted", notes: summary ? withNote(feature, "agent", `Submitted: ${summary}`, now) : feature.notes })]);
        await this.#render(run.id);
        return { text: "submitted" };
      }
      case "run_feature_note": {
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) return { error: "the note is empty" };
        await this.#append(run, [this.#changed(run, "noted", { ...feature, notes: withNote(feature, "agent", text, now) })]);
        await this.#render(run.id);
        return { text: `Noted on ${id}.` };
      }
      case "run_feature_block": {
        if (feature.status === "passing") return { error: `${id} already passes` };
        const reason = typeof args.reason === "string" ? args.reason.trim() : "";
        const needs = typeof args.needs === "string" ? args.needs.trim() : "";
        if (!reason) return { error: "say why it cannot be done here" };
        await this.#append(run, [this.#changed(run, "blocked", { ...feature, status: "needs_person", notes: withNote(feature, "agent", `Blocked: ${reason}${needs ? ` Needs: ${needs}` : ""}`, now) })]);
        await this.#render(run.id);
        return { text: `${id} waits for the person now. Go on with the next feature in its own session: end your turn.` };
      }
    }
    return { error: `there is no run tool called ${JSON.stringify(name)}` };
  }

  async #proposeTool(run: RunRow, features: RunFeature[], args: Record<string, unknown>): Promise<{ text: string } | { error: string }> {
    const changes = Array.isArray(args.changes) ? (args.changes as ProposedChange[]) : [];
    if (changes.length === 0) return { error: "changes is empty" };
    const planning = run.status === "planning" || features.length === 0;
    const split = splitProposal(changes, features, { everythingNeedsApproval: planning && !run.autoApprove });
    if ("error" in split) return { error: split.error };
    const source: RunProposalSource = planning ? "planner" : "agent";
    if (split.direct.length > 0) await this.#propose(run, source, split.direct, false);
    if (split.approval.length > 0) await this.#propose(run, source, split.approval, !run.autoApprove);
    await this.#render(run.id);
    const asked = split.approval.length > 0 && !run.autoApprove;
    return {
      text: [
        split.direct.length ? `Applied ${split.direct.length} change${split.direct.length === 1 ? "" : "s"}.` : "",
        asked ? `${split.approval.length} change${split.approval.length === 1 ? "" : "s"} wait for the person's approval${planning ? " (the first list always does)" : " (steps, acceptance and removals)"}.` : "",
        "End your turn when you are done planning.",
      ].filter(Boolean).join(" "),
    };
  }

  #status(run: RunRow, features: RunFeature[]): string {
    const counts = countByStatus(features);
    const lines = [
      `Run ${run.id}: ${run.status}${run.waitReason ? ` (${run.waitReason})` : ""}, session ${run.sessionIndex}.`,
      `Goal: ${run.goal}`,
      `Budget left: ${budgetLeft(run.budget, run.spent)}.`,
      `Features: ${Object.entries(counts).filter(([, n]) => n > 0).map(([status, n]) => `${n} ${status}`).join(", ") || "none yet"}. The list is in ${runFeaturesFile(run.id)}.`,
      ...features.map((feature) => `- ${feature.id} [${feature.status}] p${feature.priority} ${feature.title}`),
    ];
    if (run.pendingProposals.length) lines.push(`${run.pendingProposals.length} proposal(s) wait for the person's approval.`);
    return lines.join("\n");
  }

  // -- The done gate ---------------------------------------------------------------

  /**
   * What the done gate counts as open in a run's thread, in place of the
   * progress file's items (plan15 L2): the run's features that are not
   * passing and that this session has taken on, claimed and not submitted.
   * The rest -- not claimed yet, failed in an earlier session, waiting for
   * a verdict or the person -- are left to their own sessions (one feature
   * per session), so the gate never sends the agent after them.
   */
  async gateItems(threadId: string): Promise<{ file: string; open: string[] } | null> {
    const run = await this.liveRunOf(threadId, false);
    if (!run) return null;
    const features = await this.#features(run.id);
    const open = features
      .filter((feature) => feature.status === "in_progress")
      .map((feature) => `${feature.id} ${feature.title} (claimed, not submitted)`);
    return { file: runFeaturesFile(run.id), open };
  }

  // -- Restarts ----------------------------------------------------------------------

  /**
   * On SIGTERM (plan15 L3d), once turns have drained: every run still in a
   * session waits `restart`. Nothing is decided after this.
   */
  async drain(): Promise<number> {
    this.#draining = true;
    const live = await this.options.db.select().from(runs).where(inArray(runs.status, ["running", "planning"]));
    for (const run of live) {
      if (!run.sessionOpen) continue;
      await this.#serial(run.id, () => this.#wait(run, "restart", null, "The server restarted; the session carries on by itself.")).catch(this.options.onError);
    }
    return live.length;
  }

  /**
   * At boot, after restart recovery has closed the turns a restart cut off
   * and scheduled their continues: every live run is looked at again. A
   * session whose turn never began (its message was still queued) is sent
   * again under the same index; one whose turn finished, or was given up on,
   * is closed; and the run decides what is next.
   */
  async recover(): Promise<void> {
    const live = await this.options.db.select().from(runs).where(inArray(runs.status, ["planning", "running", "waiting"]));
    for (const run of live) {
      await this.#serial(run.id, () => this.#recoverOne(run.id)).catch(this.options.onError);
    }
  }

  async #recoverOne(runId: string): Promise<void> {
    const run = await this.#run(runId);
    if (!run || !isLive(run.status) || run.status === "paused") return;
    const [thread] = await this.options.db.select({ status: threads.status, resume: threads.scheduledResume }).from(threads).where(eq(threads.id, run.threadId)).limit(1);
    if (!thread || (thread.status !== "idle" && thread.status !== "error")) return;
    if (thread.resume) {
      if (thread.resume.reason !== "run") await this.#wait(run, waitReasonOf(thread.resume.reason), thread.resume.at);
      return;
    }
    if (run.sessionOpen) {
      const history = (await this.options.store.threadHistory(run.threadId)).map((row) => row.event);
      const opened = history.findLastIndex((event) => event.type === "run.session_started" && event.runId === run.id && event.index === run.sessionIndex);
      const began = opened >= 0 && history.slice(opened + 1).some((event) => event.type === "turn.started");
      if (!began && this.#agent) {
        // Queued, never started: the same session, sent again.
        const start = history[opened];
        const message = start ? history.slice(opened).find((event): event is Extract<DomainEvent, { type: "user.message" }> => event.type === "user.message")?.text : undefined;
        const executor = await this.options.workspace(run.threadId);
        const features = await this.#features(run.id);
        const text = message ?? sessionStartMessage({
          runId: run.id, goal: run.goal, index: run.sessionIndex, budget: run.budget, spent: run.spent,
          planning: run.status === "planning" || features.length === 0, featuresFile: runFeaturesFile(run.id),
          progressFile: progressFileFor(run.threadId), gitLog: executor ? await recentCommits(executor) : null,
          smoke: executor ? await smokeCommand(executor) : null, feature: nextFeature(features), counts: countByStatus(features),
        });
        if (await this.#agent.scheduleContinue(run.threadId, "run", {}, { message: text, run: { runId: run.id, index: run.sessionIndex } })) return;
      }
    }
    await this.#advance(run.id);
  }

  /**
   * Runs nobody woke: an idle thread with nothing scheduled, quiet for a
   * while, moves on. Quiet, so a turn that has just ended -- its hand-off on
   * a limit, its compaction -- is left to finish what it does after.
   */
  async tick(graceMs = this.options.tickGraceMs ?? TICK_GRACE_MS): Promise<void> {
    if (this.#draining) return;
    const live = await this.options.db
      .select({ id: runs.id, threadId: runs.threadId })
      .from(runs)
      .innerJoin(threads, eq(threads.id, runs.threadId))
      .where(and(inArray(runs.status, ["planning", "running"]), inArray(threads.status, ["idle", "error"]), isNull(threads.scheduledResume)));
    for (const { id, threadId } of live) {
      if (this.#chains.has(id)) continue;
      const last = (await this.options.store.threadHistory(threadId)).at(-1);
      if (last && this.#now().getTime() - Date.parse(last.createdAt) < graceMs) continue;
      await this.#serial(id, () => this.#recoverOne(id)).catch(this.options.onError);
    }
  }

  // -- Checkpoints ---------------------------------------------------------------------

  /** Deletes the hidden refs of runs that ended more than 30 days ago, and of runs that are gone. */
  async prune(): Promise<number> {
    const before = new Date(this.#now().getTime() - CHECKPOINT_TTL_MS);
    const old = await this.options.db
      .select({ id: runs.id, threadId: runs.threadId })
      .from(runs)
      .where(and(isNotNull(runs.finishedAt), lt(runs.finishedAt, before), isNull(runs.checkpointsPrunedAt)));
    let pruned = 0;
    for (const run of old) {
      const executor = await this.options.workspace(run.threadId);
      if (executor) pruned += await pruneCheckpoints(executor, run.id);
      await this.options.db.update(runs).set({ checkpointsPrunedAt: this.#now() }).where(eq(runs.id, run.id));
    }
    // Runs deleted with their thread: their refs live on in the project's repository.
    const withRuns = await this.options.db
      .selectDistinct({ threadId: runs.threadId, projectId: runs.projectId })
      .from(runs)
      .where(or(isNull(runs.finishedAt), gt(runs.finishedAt, before)));
    const seen = new Set<string>();
    for (const { threadId, projectId } of withRuns) {
      if (seen.has(projectId)) continue;
      seen.add(projectId);
      const executor = await this.options.workspace(threadId);
      if (!executor) continue;
      const ids = await checkpointRuns(executor);
      if (ids.length === 0) continue;
      const known = new Set((await this.options.db.select({ id: runs.id }).from(runs).where(inArray(runs.id, ids.filter(isUuid)))).map((row) => row.id));
      for (const id of ids) if (!known.has(id)) pruned += await pruneCheckpoints(executor, id);
    }
    return pruned;
  }
}

// -- Helpers -------------------------------------------------------------------------

const isUuid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export function isLive(status: string): boolean {
  return (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
}

/** What a scheduled continue's reason means for the run. */
export function waitReasonOf(reason: string | undefined): RunWaitReason {
  if (reason === "cpu" || reason === "memory") return "cpu";
  if (reason === "restart") return "restart";
  if (reason === "provider") return "provider";
  return "limit";
}

/** Why the budget is spent, or null while it is not. */
export function budgetSpent(run: Pick<RunRow, "budget" | "spent" | "sessionIndex">): string | null {
  const { budget, spent } = run;
  if (spent.seconds >= budget.maxHours * 3600) return `The run has used its ${budget.maxHours} h.`;
  if (budget.maxUsd !== null && spent.costUsd >= budget.maxUsd) return `The run has spent its $${budget.maxUsd.toFixed(2)}.`;
  if (Math.max(spent.sessions, run.sessionIndex) >= budget.maxSessions) return `The run has used its ${budget.maxSessions} sessions.`;
  return null;
}

/** A card waiting for the person: a permission prompt or a choice (a limit's, an approval's) nobody answered. */
export function questionOpen(events: readonly DomainEvent[]): boolean {
  const open = new Set<string>();
  for (const event of events) {
    if (event.type === "agent.permission_requested" || event.type === "agent.choice_requested") open.add(event.requestId);
    else if (event.type === "agent.permission_resolved" || event.type === "agent.choice_resolved") open.delete(event.requestId);
    else if (event.type === "turn.started") open.clear();
    else if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") {
      // A permission prompt ends with its turn; a choice card outlives it.
      for (const prior of events) if (prior.type === "agent.permission_requested") open.delete(prior.requestId);
    }
  }
  return open.size > 0;
}

/** The evaluator's last verdict on a feature, from its `evaluation` rows (oldest first): a contract's approval is not one. */
export function lastVerdict(
  rows: readonly { id: string; directive: unknown; result: Record<string, unknown> }[],
  runId: string,
  featureId: string,
): { id: string; verdict: "pass" | "fail" } | null {
  let found: { id: string; verdict: "pass" | "fail"; at: string } | null = null;
  for (const row of rows) {
    const directive = row.directive as { runId?: string; scope?: string } | null;
    if (directive?.runId !== runId || directive.scope === "contract") continue;
    const entry = (row.result.verdicts as Record<string, { verdict?: string; at?: string }> | undefined)?.[featureId];
    if (entry?.verdict !== "pass" && entry?.verdict !== "fail") continue;
    const at = entry.at ?? "";
    if (!found || at >= found.at) found = { id: row.id, verdict: entry.verdict, at };
  }
  return found && { id: found.id, verdict: found.verdict };
}

function withNote(feature: RunFeature, by: RunFeature["notes"][number]["by"], text: string, at: Date): RunFeature["notes"] {
  return [...feature.notes, { at: at.toISOString(), by, text: text.slice(0, 4_000) }].slice(-50);
}

/**
 * The capabilities the nodes a run can reach report (plan14): those holding
 * its project's workspace and the person's own devices, each with its
 * reported `capabilities`, its labels, its OS, and `gpu` where its metrics
 * show one.
 */
export async function nodeCapabilities(db: Database, run: { projectId: string; createdByUserId: string | null }): Promise<Set<string>> {
  const [project] = await db.select({ workspaceId: projects.workspaceId }).from(projects).where(eq(projects.id, run.projectId)).limit(1);
  const held = project
    ? (await db.select({ nodeId: workspaceReplicas.nodeId }).from(workspaceReplicas).where(eq(workspaceReplicas.workspaceId, project.workspaceId))).map((row) => row.nodeId)
    : [];
  const rows = await db
    .select({ capabilities: nodes.capabilities, labels: nodes.labels, os: nodes.os, capacity: nodes.capacity })
    .from(nodes)
    .where(and(
      eq(nodes.status, "active"),
      or(
        held.length ? inArray(nodes.id, held) : undefined,
        run.createdByUserId ? and(eq(nodes.kind, "personal"), eq(nodes.ownerUserId, run.createdByUserId)) : undefined,
      ),
    ));
  const found = new Set<string>();
  for (const row of rows) {
    for (const capability of [...row.capabilities, ...row.labels]) found.add(capability.toLowerCase());
    if (row.os) found.add(row.os.toLowerCase());
    const gpus = (row.capacity as { gpus?: unknown[] } | null)?.gpus;
    if (Array.isArray(gpus) && gpus.length > 0) found.add("gpu");
  }
  return found;
}
