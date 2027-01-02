import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { projects, threads, turns, type Database } from "@ucch/db";
import type { Command, DomainEvent, GitLandingOutcome, GitLandingStaff, ProviderId, ReasoningEffort } from "@ucch/protocol";
import {
  MAX_CONFLICT_TRIES,
  MAX_WORKING_STAFF,
  ORCHESTRATOR_TOOLS,
  STAFF_REPORT_TOOL,
  STAFF_SIZES,
  STAFF_SUMMARY_CHARS,
  type StaffReport,
  type StaffSize,
  type StaffState,
} from "@ucch/protocol/plain";
import type { OrchestratorHooks } from "../agent.js";
import { CONTINUE_OPTION } from "../agent-messaging.js";
import type { Principal } from "../auth.js";
import { applyProjection, type EngineResult } from "../engine.js";
import type { EventStore } from "../eventstore.js";
import { awaitsPerson } from "../open-asks.js";
import { FOLLOWUP_MAX } from "../session-queue.js";
import type { SessionRecord } from "../session-lifecycle.js";
import { exchangesOf, recentExchanges } from "../thread-transcript.js";

type Thread = typeof threads.$inferSelect;
type Result = { text: string } | { error: string };

const BUSY = ["queued", "running", "paused", "cancelling"];
/** Work that is not merged yet. */
const UNMERGED: StaffState[] = ["working", "reported", "checking", "merging", "blocked"];
/** A failed check whose follow-up turn never came is final after this. */
const FOLLOWUP_LOST_MS = 2 * 60_000;
const FOLDER_WAIT_MS = 3 * 60_000;
/** What a person's "merge it" writes on the work. */
const APPROVED: Partial<StaffReport> = { approved: true, conflictTries: 0, problem: undefined };

export interface StaffRoute {
  provider: ProviderId;
  model: string | null;
  label: string;
  profileId?: string;
}

export interface OrchestratorDeps {
  db: Database;
  store: Pick<EventStore, "append" | "threadHistory">;
  dispatch(principal: Principal, command: Command): Promise<EngineResult>;
  /** Whose account the session runs on, with access checked again. */
  principalOf(threadId: string): Promise<Principal>;
  /** Sends a message from one session to another, as its agent would. Why not, when it could not. */
  message(from: string, to: string, text: string): Promise<string | null>;
  deliver(threadId: string): void;
  route(orchestrator: { threadId: string; projectId: string }, userId: string, input: { title: string; brief: string; model?: string | undefined; size: StaffSize }, signal: AbortSignal): Promise<StaffRoute | { error: string }>;
  harnesses(threadId: string, userId: string): Promise<unknown[]>;
  landing: {
    waiting(session: SessionRecord): Promise<boolean>;
    land(session: SessionRecord, resolved?: string[]): Promise<GitLandingOutcome | { state: "nothing" }>;
    fix(session: SessionRecord, userId: string): Promise<string[]>;
  };
  session(threadId: string): Promise<SessionRecord | null>;
  /** Paths a session has changed since it left its base. Null when its folder cannot be read here. */
  changedFiles(session: SessionRecord): Promise<string[] | null>;
  tasks: {
    open(projectId: string, userId: string): Promise<unknown[]>;
    start(taskId: string, projectId: string, threadId: string): Promise<string | null>;
    merged(threadId: string): Promise<void>;
  };
  /** The lists that show sessions read them again. */
  changed(projectId: string): void;
  onError(error: unknown): void;
}

/**
 * Projects' Orchestrators (plan20): makes them, answers their tools, and
 * sees each staff session's work through its checks into the project's
 * branch. Where a session's work stands is on its row (`staff_state`,
 * `staff_report`), so a restart carries on from there (`sweep`).
 */
export class OrchestratorService implements OrchestratorHooks {
  /** One step at a time a project: two sessions' merges never cross. */
  readonly #chains = new Map<string, Promise<unknown>>();
  /** Starts under way, which count as sessions at work. */
  readonly #starting = new Map<string, number>();

  constructor(private readonly deps: OrchestratorDeps) {}

  // -- The Orchestrator itself ------------------------------------------------

  /** The project's Orchestrator, made the first time somebody opens it. */
  async open(projectId: string, userId: string): Promise<{ id: string; hash: string } | { error: string }> {
    const found = await this.#orchestratorOf(projectId);
    if (found) return found;
    const made = await this.deps.dispatch(internal(userId), { type: "thread.create", projectId, title: "Orchestrator", role: "orchestrator" });
    // Refused when two people opened it at once: the other one's is the project's.
    const thread = await this.#orchestratorOf(projectId);
    if (!thread) return { error: made.ok ? "the Orchestrator could not be made" : made.message };
    this.deps.changed(projectId);
    return thread;
  }

  async #orchestratorOf(projectId: string): Promise<{ id: string; hash: string } | null> {
    const [row] = await this.deps.db.select({ id: threads.id, hash: threads.hash }).from(threads)
      .where(and(eq(threads.projectId, projectId), eq(threads.role, "orchestrator"))).limit(1);
    return row ?? null;
  }

  // -- Tools ------------------------------------------------------------------

  async call(threadId: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Result> {
    try {
      const thread = await this.#thread(threadId);
      if (!thread) return { error: "the session is gone" };
      if (name === STAFF_REPORT_TOOL) return await this.#report(thread, args);
      if (thread.role !== "orchestrator" || !(ORCHESTRATOR_TOOLS as readonly string[]).includes(name)) return { error: `${name} is only for a project's Orchestrator` };
      const principal = await this.deps.principalOf(threadId);
      switch (name) {
        case "orchestrator_start":
          return await this.#start(thread, principal, args, signal);
        case "orchestrator_sessions":
          return json({ sessions: await this.#sessions(thread) });
        case "orchestrator_overlaps":
          return json(await this.#overlaps(thread));
        case "orchestrator_models":
          return json({ harnesses: await this.deps.harnesses(threadId, principal.userId) });
        case "orchestrator_tasks":
          return json({ tasks: await this.deps.tasks.open(thread.projectId, principal.userId) });
        default: {
          const target = typeof args.sessionId === "string" ? await this.#thread(args.sessionId) : null;
          if (!target || target.projectId !== thread.projectId || target.id === thread.id) return { error: "no such session in this project" };
          const stopped = await this.deps.dispatch(principal, { type: "thread.cancel", threadId: target.id });
          return stopped.ok ? { text: "Stop requested." } : { error: stopped.message };
        }
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  async #start(orchestrator: Thread, principal: Principal, args: Record<string, unknown>, signal: AbortSignal): Promise<Result> {
    const title = text(args.title, 120);
    const brief = text(args.brief, 40_000);
    if (!title || !brief) return { error: "a title and a brief are required" };
    const size = STAFF_SIZES.find((s) => s === args.size) ?? "standard";
    const model = text(args.model, 200) ?? undefined;
    const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === "string").slice(0, 50) : [];
    const { projectId } = orchestrator;

    // Counted before anything is awaited on: several starts come in one reply.
    const starting = this.#starting.get(projectId) ?? 0;
    this.#starting.set(projectId, starting + 1);
    try {
      const working = await this.#working(projectId);
      if (working + starting >= MAX_WORKING_STAFF) return { error: `${MAX_WORKING_STAFF} staff sessions are at work already. Start this when one reports` };
      const [project] = await this.deps.db.select({ branch: projects.defaultBranch }).from(projects).where(eq(projects.id, projectId)).limit(1);
      if (!project) return { error: "the project is gone" };
      const overlapping = files.length ? await this.#expected(projectId, files) : [];

      const route = await this.deps.route({ threadId: orchestrator.id, projectId }, principal.userId, { title, brief, model, size }, signal);
      if ("error" in route) return route;
      if (signal.aborted) return { error: "the start was stopped" };
      const made = await this.deps.dispatch(principal, {
        type: "thread.create", projectId, title, baseBranch: project.branch, ownFolder: true, orchestratorThreadId: orchestrator.id,
        ...(route.profileId ? { profileId: route.profileId } : {}),
      });
      if (!made.ok) return { error: made.message };
      const created = made.events.find((stored) => stored.event.type === "thread.created")?.event;
      if (created?.type !== "thread.created") return { error: "the session could not be made" };
      const staffId = created.threadId;
      if (files.length) await this.#save(staffId, {}, { files });

      const notReady = await this.#folder(staffId, signal);
      const sent = notReady ? null : await this.deps.dispatch(principal, {
        type: "thread.send", threadId: staffId, text: brief, provider: route.provider,
        ...(route.model ? { model: route.model } : {}),
        ...(typeof args.effort === "string" ? { effort: args.effort as ReasoningEffort } : {}),
      });
      if (notReady || !sent?.ok) {
        const why = notReady ?? (sent && !sent.ok ? sent.message : "it did not start");
        await this.#save(staffId, { staffState: "blocked" }, { problem: why, told: "start" });
        this.deps.changed(projectId);
        return { error: `the session "${title}" was made but could not start: ${why}` };
      }
      const task = typeof args.task_id === "string" ? await this.deps.tasks.start(args.task_id, projectId, staffId) : null;
      this.deps.changed(projectId);
      return json({
        sessionId: staffId, title, runsOn: route.label,
        ...(task ? { taskProblem: task } : {}),
        ...(overlapping.length ? { warning: "Other unmerged sessions change or expect to change these", overlapping } : {}),
      });
    } finally {
      const left = (this.#starting.get(projectId) ?? 1) - 1;
      if (left > 0) this.#starting.set(projectId, left);
      else this.#starting.delete(projectId);
    }
  }

  async #working(projectId: string): Promise<number> {
    const [row] = await this.deps.db.select({ n: sql<number>`count(*)::int` }).from(threads)
      .where(and(eq(threads.projectId, projectId), isNotNull(threads.staffState), inArray(threads.status, BUSY)));
    return row?.n ?? 0;
  }

  /** Waits for the session's folder; why it is not there, else null. */
  async #folder(threadId: string, signal: AbortSignal): Promise<string | null> {
    const until = Date.now() + FOLDER_WAIT_MS;
    for (;;) {
      const thread = await this.#thread(threadId);
      if (!thread) return "the session is gone";
      if (thread.worktreeState === "ready") return null;
      if (thread.worktreeState !== "creating") return thread.worktreeError ?? "its folder could not be made";
      if (signal.aborted) return "the start was stopped";
      if (Date.now() > until) return "its folder took too long to make";
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async #report(thread: Thread, args: Record<string, unknown>): Promise<Result> {
    if (!thread.orchestratorThreadId || !thread.staffState) return { error: "this session does not work for an Orchestrator" };
    const summary = text(args.summary, 8_000);
    const status = args.status === "done" || args.status === "blocked" ? args.status : null;
    if (!summary || !status) return { error: "status must be done or blocked, with a summary" };
    await this.#save(thread.id, { staffState: status === "done" ? "reported" : "blocked" }, { status, summary, told: undefined, problem: undefined });
    this.deps.changed(thread.projectId);
    return { text: status === "done" ? "Reported. End your turn: the checks run and the work is merged by itself." : "Reported. End your turn." };
  }

  async #sessions(orchestrator: Thread) {
    const model = sql<string | null>`(select t2."model" from "turns" t2 where t2."thread_id" = "threads"."id" order by t2."seq" desc limit 1)`;
    const rows = await this.deps.db.select({ thread: threads, model }).from(threads)
      .where(and(eq(threads.projectId, orchestrator.projectId), isNull(threads.parentThreadId), isNull(threads.archivedAt), isNull(threads.role)))
      .orderBy(desc(threads.lastActivityAt)).limit(60);
    return rows.map(({ thread, model }) => ({
      sessionId: thread.id,
      title: thread.title,
      startedBy: thread.orchestratorThreadId ? "you" : "the person",
      status: BUSY.includes(thread.status) ? thread.status : "idle",
      ...(thread.staffState ? { work: thread.staffState } : {}),
      ...(thread.staffReport?.problem ? { problem: thread.staffReport.problem } : {}),
      ...(thread.settleState === "settled" ? { settled: true } : {}),
      ...(awaitsPerson(thread.openAsks, BUSY.includes(thread.status)) ? { waitsOnPerson: thread.openAsks!.open.map((ask) => ask.kind) } : {}),
      harness: thread.provider,
      model,
      branch: thread.branch ? thread.baseBranch : "the project's own folder",
      lastActivityAt: thread.lastActivityAt.toISOString(),
    }));
  }

  /** Files each unmerged session has changed, and the ones more than one of them has. */
  async #overlaps(orchestrator: Thread) {
    const changed = await this.#changes(orchestrator.projectId);
    const by = new Map<string, string[]>();
    for (const { title, files } of changed) for (const file of files ?? []) by.set(file, [...(by.get(file) ?? []), title]);
    return {
      overlaps: [...by].filter(([, titles]) => titles.length > 1).slice(0, 100).map(([file, sessions]) => ({ file, sessions })),
      sessions: changed.map(({ id, title, files }) => ({ sessionId: id, title, ...(files ? { changedFiles: files.length } : { unknown: "its folder is on another server" }) })),
    };
  }

  async #changes(projectId: string): Promise<{ id: string; title: string; expects: string[]; files: string[] | null }[]> {
    const rows = await this.deps.db.select().from(threads)
      .where(and(eq(threads.projectId, projectId), isNull(threads.parentThreadId), isNull(threads.archivedAt), isNotNull(threads.branch), eq(threads.worktreeState, "ready")))
      .orderBy(desc(threads.lastActivityAt)).limit(30);
    const read: { id: string; title: string; expects: string[]; files: string[] | null }[] = [];
    // One at a time: each is a few git processes, and this is no hurry.
    for (const thread of rows) {
      const session = await this.deps.session(thread.id);
      const files = session ? await this.deps.changedFiles(session).catch(() => null) : null;
      const unmerged = thread.staffState === null || UNMERGED.includes(thread.staffState);
      if (files?.length === 0 && !(unmerged && thread.staffReport?.files?.length)) continue;
      read.push({ id: thread.id, title: thread.title, expects: unmerged ? thread.staffReport?.files ?? [] : [], files });
    }
    return read;
  }

  async #expected(projectId: string, files: string[]): Promise<{ file: string; session: string }[]> {
    const near = (a: string, b: string) => a === b || a.startsWith(`${b.replace(/\/$/, "")}/`) || b.startsWith(`${a.replace(/\/$/, "")}/`);
    const found: { file: string; session: string }[] = [];
    for (const other of await this.#changes(projectId)) {
      for (const file of files) if ([...other.expects, ...(other.files ?? [])].some((theirs) => near(file, theirs))) found.push({ file, session: other.title });
    }
    return found.slice(0, 50);
  }

  // -- Seeing work through ----------------------------------------------------

  /** Every event goes through here: what a staff session does moves its work on. */
  heard(event: DomainEvent): void {
    if (event.type === "user.message") {
      // Checks sent back, or a conflict to settle, are the same piece of work.
      if (event.text.startsWith("Automatic follow-up ") || event.text.startsWith("Your changes and newer changes on ")) return;
      void this.#again(event.threadId).catch(this.deps.onError);
      return;
    }
    if (event.type === "thread.settled") {
      if (event.state === "settled") void this.#inTurn(event.projectId, () => this.#settled(event.threadId, event.baseBranch)).catch(this.deps.onError);
      return;
    }
    const ended = event.type === "agent.turn_completed" || (event.type === "agent.turn_failed" && !event.willRetry) || event.type === "agent.checks_finished";
    if (ended) void this.advance(event.threadId).catch(this.deps.onError);
  }

  /** New words to a staff session: its work is open again, until it reports once more. */
  async #again(threadId: string): Promise<void> {
    const [row] = await this.deps.db.select({ state: threads.staffState, projectId: threads.projectId, report: threads.staffReport }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!row?.state) return;
    const files = row.report?.files;
    // Conflict markers still in its folder stay known: the merge must not take them for its work.
    const conflicts = row.report?.conflicts;
    await this.deps.db.update(threads).set({ staffState: "working", staffReport: { ...(files ? { files } : {}), ...(conflicts ? { conflicts } : {}) } }).where(eq(threads.id, threadId));
    this.deps.changed(row.projectId);
  }

  /** How a session's work stands with its Orchestrator: null when it has none, or the work is merged. */
  async standing(threadId: string): Promise<GitLandingStaff | null> {
    const [row] = await this.deps.db.select({ state: threads.staffState, report: threads.staffReport }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!row?.state || row.state === "merged") return null;
    if (row.state !== "blocked") return { state: "held", problem: null };
    return { state: "blocked", problem: row.report?.problem ?? row.report?.summary ?? null };
  }

  /** A person merges blocked work themselves, whatever its checks said: as "Merge it" on a card does. Why not, when it did not start. */
  async mergeByPerson(threadId: string): Promise<string | null> {
    const thread = await this.#thread(threadId);
    if (!thread?.staffState || thread.staffState === "merged") return null;
    if (awaitsPerson(thread.openAsks, false)) return "This session waits for an answer from you. Answer it first.";
    if (!["idle", "error"].includes(thread.status) || thread.scheduledResume) return "This session is still working. Merge it when it has stopped.";
    // One press wins, whoever else presses, and its report is saved with the state: a restart goes on from there.
    const claimed = await this.#save(threadId, { staffState: "merging" }, APPROVED, "blocked");
    if (!claimed) return "The Orchestrator is seeing to this work already.";
    this.deps.changed(thread.projectId);
    await this.advance(threadId);
    return null;
  }

  /** After a restart, and now and then: whatever stopped halfway goes on. */
  async sweep(): Promise<void> {
    const rows = await this.deps.db.select({ id: threads.id }).from(threads)
      .where(and(inArray(threads.staffState, UNMERGED), inArray(threads.status, ["idle", "error"]), isNull(threads.archivedAt)))
      .orderBy(asc(threads.lastActivityAt)).limit(200);
    for (const row of rows) await this.advance(row.id).catch(this.deps.onError);
  }

  /** Takes one staff session's work as far as it can go now. Safe to call at any time. */
  async advance(threadId: string): Promise<void> {
    const [row] = await this.deps.db.select({ projectId: threads.projectId, state: threads.staffState }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!row?.state) return;
    await this.#inTurn(row.projectId, () => this.#advance(threadId));
  }

  /** One step at a time in a project: merges do not overtake each other. */
  async #inTurn(projectId: string, work: () => Promise<void>): Promise<void> {
    const before = this.#chains.get(projectId) ?? Promise.resolve();
    const step = before.catch(() => {}).then(work);
    this.#chains.set(projectId, step);
    try {
      await step;
    } finally {
      if (this.#chains.get(projectId) === step) this.#chains.delete(projectId);
    }
  }

  /** A person settled it, which merges its work: nothing is left for the Orchestrator to see to. */
  async #settled(threadId: string, branch: string): Promise<void> {
    const thread = await this.#thread(threadId);
    if (thread?.staffState && thread.staffState !== "merged") await this.#merged(thread, `A person settled it: merged into ${branch}, not pushed.`);
  }

  async #advance(threadId: string): Promise<void> {
    const thread = await this.#thread(threadId);
    if (!thread?.staffState || !thread.orchestratorThreadId || thread.staffState === "merged") return;
    // At work, waiting to go on by itself, or waiting on the person: not over.
    if (!["idle", "error"].includes(thread.status) || thread.scheduledResume || thread.archivedAt) return;
    if (awaitsPerson(thread.openAsks, false)) return;
    const recent = await this.deps.db.select().from(turns).where(eq(turns.threadId, threadId)).orderBy(desc(turns.seq)).limit(20);
    const last = recent[0];
    if (!last) return;

    if (thread.staffState === "working" || thread.staffState === "blocked") {
      const report = thread.staffReport;
      if (thread.staffState === "blocked") return this.#tell(thread, `blocked:${last.id}`, `is blocked. ${report?.problem ?? report?.summary ?? ""}`);
      const how = last.error ? `failed: ${last.error.slice(0, 500)}` : last.stopReason === "cancelled" ? "was stopped." : "ended its turn without reporting. Its last words:";
      const words = last.error ? "" : recentExchanges(exchangesOf(await this.deps.store.threadHistory(threadId)), 1, 2 * STAFF_SUMMARY_CHARS).at(-1)?.reply ?? "";
      return this.#tell(thread, `ended:${last.id}`, `${how} ${words}\nNothing of it is merged. Message the session to go on, or start the work another way.`);
    }

    // Reported done, and its turn is over.
    const session = await this.deps.session(threadId);
    if (!session || session.worktreeState !== "ready") return this.#stuck(thread, "its folder is gone, so there is nothing to merge");
    if (!(await this.deps.landing.waiting(session))) return this.#merged(thread, "It changed no files, so there was nothing to merge.");

    const gate = thread.staffReport?.approved ? "passed" : await this.#checks(thread, recent);
    if (gate === "pending") return this.#state(thread, "checking");
    if (gate === "failed") return this.#stuck(thread, "its checks still fail after it was asked to fix them");
    if (gate === "none") {
      return this.#ask(thread, `Merge "${thread.title}" without checks?`, "It reported its work done, but no checks passed: the project has none, they are turned off, or they could not finish.", [
        { id: "merge", label: "Merge it" },
        { id: "leave", label: "Leave unmerged" },
      ]);
    }
    await this.#state(thread, "merging");
    const outcome = await this.deps.landing.land(session, thread.staffReport?.conflicts);
    if (outcome.state === "nothing") return this.#merged(thread, "Its changes were in the branch already.");
    if (outcome.state === "landed") return this.#merged(thread, `Merged into ${session.baseBranch ?? "the project's branch"} (${outcome.files} ${outcome.files === 1 ? "file" : "files"}, not pushed).`);
    const tries = thread.staffReport?.conflictTries ?? 0;
    if (outcome.reason === "conflict" && tries < MAX_CONFLICT_TRIES) {
      const principal = await this.deps.principalOf(threadId);
      // Saved first: its turn may end before this returns. Checks cover the settled files too.
      await this.#save(threadId, {}, { conflictTries: tries + 1, approved: undefined, conflicts: outcome.files });
      try {
        const conflicts = await this.deps.landing.fix(session, principal.userId);
        if (conflicts.length) return void (await this.#save(threadId, {}, { conflicts }));
        // It merged cleanly after all: once more around, with nothing to settle.
        await this.#save(threadId, {}, { conflicts: undefined });
        return this.#advance(threadId);
      } catch (error) {
        outcome.error = error instanceof Error ? error.message : String(error);
      }
    }
    const files = outcome.files.length ? `\n\n${outcome.files.slice(0, 20).map((file) => `- ${file}`).join("\n")}` : "";
    await this.#ask(thread, `"${thread.title}" could not be merged`, `${outcome.error}${files}`, [
      { id: "merge", label: "Try again" },
      { id: "leave", label: "Leave unmerged" },
    ]);
  }

  /**
   * How the newest work's checks came out. A turn that changed nothing has no
   * result of its own, so the one before it counts; one whose checks could
   * not finish has none at all.
   */
  async #checks(thread: Thread, recent: readonly (typeof turns.$inferSelect)[]): Promise<"passed" | "failed" | "pending" | "none"> {
    const [project] = await this.deps.db.select({ gate: projects.doneGate }).from(projects).where(eq(projects.id, thread.projectId)).limit(1);
    if (!project?.gate) return "none";
    for (const turn of recent) {
      if (turn.gateAfter === "pending") return "pending";
      if (turn.gatePassed === true) return "passed";
      if (turn.gatePassed === false) {
        const sentBack = (turn.gateRounds ?? 0) < FOLLOWUP_MAX && Date.now() - thread.lastActivityAt.getTime() < FOLLOWUP_LOST_MS;
        return sentBack ? "pending" : "failed";
      }
      if (turn.gateAfter === "done" || turn.error) return "none";
    }
    return "none";
  }

  async #merged(thread: Thread, how: string): Promise<void> {
    await this.#save(thread.id, { staffState: "merged" }, { conflicts: undefined, problem: undefined, approved: undefined, conflictTries: undefined });
    await this.deps.tasks.merged(thread.id).catch(this.deps.onError);
    this.deps.changed(thread.projectId);
    await this.#tell(thread, "merged", `is done. ${how}\n${thread.staffReport?.summary ?? ""}`);
  }

  async #stuck(thread: Thread, problem: string): Promise<void> {
    await this.#save(thread.id, { staffState: "blocked" }, { problem });
    this.deps.changed(thread.projectId);
    const [last] = await this.deps.db.select({ id: turns.id }).from(turns).where(eq(turns.threadId, thread.id)).orderBy(desc(turns.seq)).limit(1);
    await this.#tell(thread, `blocked:${last?.id}`, `is not merged: ${problem}.`);
  }

  async #state(thread: Thread, state: StaffState): Promise<void> {
    if (thread.staffState === state) return;
    await this.#save(thread.id, { staffState: state }, {});
    this.deps.changed(thread.projectId);
  }

  /** Tells the Orchestrator something once, short enough for its context. */
  async #tell(thread: Thread, key: string, what: string): Promise<void> {
    const current = (await this.#thread(thread.id))?.staffReport;
    if (current?.told === key) return;
    const said = what.trim();
    const body = said.length > STAFF_SUMMARY_CHARS ? `${said.slice(0, STAFF_SUMMARY_CHARS)}… (ucch_session_read has the rest)` : said;
    const refused = await this.deps.message(thread.id, thread.orchestratorThreadId!, `Staff session "${thread.title}" ${body}`);
    if (refused) return this.deps.onError(new Error(`an Orchestrator could not be told about ${thread.id}: ${refused}`));
    await this.#save(thread.id, {}, { told: key });
  }

  // -- Cards ------------------------------------------------------------------

  /** A card on the staff session, so it is answered there or beside the Orchestrator's chat, like any question. */
  async #ask(thread: Thread, title: string, detail: string, options: { id: string; label: string }[]): Promise<void> {
    await this.#append(thread, [{ type: "agent.choice_requested", threadId: thread.id, requestId: randomUUID(), kind: "orchestrator_merge", title, detail, options }]);
    this.deps.changed(thread.projectId);
  }

  /** The Orchestrator has gone on long enough without a person: they say whether it goes on. */
  async askToContinue(threadId: string): Promise<void> {
    const thread = await this.#thread(threadId);
    if (!thread || thread.openAsks?.open.length) return;
    await this.#append(thread, [{
      type: "agent.choice_requested", threadId, requestId: randomUUID(), kind: "orchestrator_continue",
      title: "Keep going?",
      detail: "The Orchestrator has worked for a long time without a message from you. Reports are waiting for it.",
      options: [{ id: CONTINUE_OPTION, label: "Keep going" }],
    }]);
    this.deps.changed(thread.projectId);
  }

  async choice(threadId: string, requestId: string, optionId: string | null, _userId: string): Promise<boolean> {
    const thread = await this.#thread(threadId);
    if (!thread) return false;
    const history = (await this.deps.store.threadHistory(threadId)).map(({ event }) => event);
    const card = history.findLast((event) => event.type === "agent.choice_requested" && event.requestId === requestId);
    if (card?.type !== "agent.choice_requested" || (card.kind !== "orchestrator_merge" && card.kind !== "orchestrator_continue")) return false;
    // Answered elsewhere, or overtaken by a new turn: taken, and nothing more to do.
    if (!thread.openAsks?.open.some((ask) => ask.id === requestId)) return true;
    const picked = optionId !== null && card.options.some((option) => option.id === optionId) ? optionId : null;
    await this.#append(thread, [{ type: "agent.choice_resolved", threadId, requestId, optionId: picked }]);
    this.deps.changed(thread.projectId);
    if (card.kind === "orchestrator_continue") {
      if (picked) this.deps.deliver(threadId);
      return true;
    }
    if (picked === "merge") {
      await this.#save(threadId, { staffState: "merging" }, APPROVED);
      void this.advance(threadId).catch(this.deps.onError);
    } else {
      await this.#stuck(thread, "it was left unmerged by a person");
    }
    return true;
  }

  // -- Rows -------------------------------------------------------------------

  async #append(thread: Thread, events: DomainEvent[]): Promise<void> {
    await this.deps.store.append({ projectId: thread.projectId, threadId: thread.id }, events, (tx) => applyProjection(tx, events, null));
  }

  async #thread(threadId: string): Promise<Thread | null> {
    return (await this.deps.db.select().from(threads).where(eq(threads.id, threadId)).limit(1))[0] ?? null;
  }

  /**
   * Changes named fields of the report and keeps the rest, whoever else writes
   * it; `undefined` takes one away. With `from`, only while the work is there:
   * false when it is not.
   */
  async #save(threadId: string, columns: { staffState?: StaffState }, report: Partial<StaffReport>, from?: StaffState): Promise<boolean> {
    return this.deps.db.transaction(async (tx) => {
      const [row] = await tx.select({ report: threads.staffReport, state: threads.staffState }).from(threads).where(eq(threads.id, threadId)).for("update");
      if (!row || (from && row.state !== from)) return false;
      const next = Object.fromEntries(Object.entries({ ...row.report, ...report }).filter(([, value]) => value !== undefined)) as StaffReport;
      await tx.update(threads).set({ ...columns, staffReport: next }).where(eq(threads.id, threadId));
      return true;
    });
  }
}

function internal(userId: string): Principal {
  return { userId, sessionId: "orchestrator", scopes: ["exec"], internal: true };
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

function json(value: unknown): Result {
  return { text: JSON.stringify(value) };
}
