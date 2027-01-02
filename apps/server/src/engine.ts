import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  generateHash,
  hasScope,
  isFileLookupTool,
  PLACEHOLDER_TITLES,
  titleFromPrompt,
  REQUIRED_SCOPE,
  type Command,
  type ContainerState,
  type ContextReading,
  type DomainEvent,
  type PeerReviewFinding,
  type ProviderId,
  type RunStatus,
  type StoredEvent,
  ACTIVE_RUN_STATUSES,
  LOCAL_NODE_ID,
  can,
} from "@ucch/protocol";
import {
  agentDeliberations,
  agentMessages,
  agentProfiles,
  agentRuns,
  previews,
  projectProfileDefaults,
  projects,
  reviews,
  runs,
  projectStats,
  threads,
  turns,
  users,
  workspaceMembers,
  workspaces,
  type Database,
  type Transaction,
} from "@ucch/db";
import type { EventStore } from "./eventstore.js";
import type { Principal } from "./auth.js";
import { decide, type DecisionContext, type DecisionState } from "./decide.js";
import { LATENCY_BUCKETS, registry } from "./metrics.js";
import { reduceAsks, touchesAsks } from "./open-asks.js";
import { turnFailed } from "./project-stats.js";
import { KeyedWorker } from "./worker.js";
import { applyRunProjection, isRunEvent } from "./runs/projection.js";
import { toMembership } from "./workspaces.js";

export type EngineResult =
  | { ok: true; events: StoredEvent[] }
  | { ok: false; code: "unauthorized" | "forbidden" | "not_found" | "invalid" | "conflict" | "internal"; message: string };

interface QueueItem {
  principal: Principal;
  command: Command;
  resolve: (result: EngineResult) => void;
  /** `performance.now()` at dispatch, for the time spent waiting in the queue. */
  enqueuedAt: number;
}

const waitSeconds = registry.histogram(
  "engine_wait_seconds",
  "Time a command waited in the engine queue before it started",
  LATENCY_BUCKETS,
  ["command"],
);
const processSeconds = registry.histogram(
  "engine_process_seconds",
  "Time the engine spent loading, deciding and appending one command",
  LATENCY_BUCKETS,
  ["command"],
);

export interface EngineOptions {
  /** Commands processed at once across all projects. Bounded below the database pool. */
  maxParallel?: number;
  /** The Antigravity pilot's user (plan11), handed to every decision; absent, it is refused to all. */
  antigravityUserId?: string | null;
  /** A thread's project, for queueing its commands with the project's; see `keyOf`. */
  projectOfThread?: (threadId: string) => Promise<string | null>;
  /**
   * Runs in the project's queue before a message is sent into a thread:
   * an archived or settled session is made active again here (session-revive.ts).
   * A failure refuses the send with its message.
   */
  beforeSend?: (principal: Principal, threadId: string) => Promise<void>;
  /** Why a command that works on a project's folder cannot here -- it is on a person's computer -- or null. */
  checkFolder?: (command: Command) => Promise<string | null>;
  /**
   * Whether the models a person's `@reviewer` or `@council` names can run,
   * or why not: what `decide` cannot know. Refuses the command with it.
   */
  checkModels?: (principal: Principal, command: Extract<Command, { type: "thread.send" | "thread.peer_review" }>) => Promise<string | null>;
  /**
   * Why a command that would write new files may not run -- the workspace's
   * owner is over their storage limit (`storage-quota.ts`) -- or null. Asked
   * only for `QUOTA_COMMANDS` from a person, never the server itself.
   */
  checkQuota?: (command: QuotaCommand) => Promise<string | null>;
  /**
   * Why a person may not start a session or write in one -- a server admin
   * took away their chat access (`account-access.ts`) -- or null. Asked only
   * for `CHAT_COMMANDS` from a person, never the server itself.
   */
  checkChat?: (principal: Principal) => Promise<string | null>;
  /**
   * The server a command names, checked against the fleet as it is now
   * (`nodes/placement.ts`): refused with why, or the id to record -- null
   * when it is where the work would be anyway.
   */
  resolveServer?: (command: PlacedCommand) => Promise<{ nodeId: string | null } | { refusal: string }>;
  /**
   * A command for a session that runs on another machine (plan17 D4): its
   * answer when it was carried there or refused, null for any other session.
   * `mayWrite` says whether the sender may write to the session's project.
   */
  redirect?: (principal: Principal, command: Command, mayWrite: () => Promise<boolean>) => Promise<EngineResult | null>;
  /**
   * Whether the sender has provider credentials configured. Asked for a person's `thread.send`.
   */
  checkCredentials?: (principal: Principal, threadId: string) => Promise<string | null>;
}

/**
 * Everything that starts a session or puts words in front of its agent.
 * Starting and sending are one permission: stopping a turn, answering
 * nothing and reading stay open.
 */
const CHAT_COMMANDS: ReadonlySet<string> = new Set<Command["type"]>([
  "thread.create",
  "thread.fork",
  "thread.send",
  "thread.steer",
  "thread.aside",
  "thread.choice_reply",
  "thread.permission_reply",
  "thread.peer_review",
  "thread.peer_review_fix",
  "thread.handoff",
  "thread.handoff_to",
]);

/** The commands that may name a server. */
export type PlacedCommand = Extract<Command, { type: "project.create" | "thread.create" }> & { serverNodeId: string };

/** The commands a storage limit stops: each one starts something that writes to disk. */
const QUOTA_COMMANDS = new Set(["project.create", "thread.create", "thread.send", "thread.fork", "file.write"] as const);
export type QuotaCommand = Extract<Command, { type: typeof QUOTA_COMMANDS extends Set<infer T> ? T : never }>;
const isQuotaCommand = (command: Command): command is QuotaCommand =>
  (QUOTA_COMMANDS as ReadonlySet<string>).has(command.type);

/**
 * Runs state-changing commands one at a time per project, and projects side
 * by side.
 *
 * Loading state, deciding, and appending is not atomic on its own -- between
 * the read and the write, a concurrent command could invalidate the state the
 * decision was made against. Rather than take row locks across the whole
 * decision, the commands that could invalidate each other run one at a time:
 * a decision reads only its own thread, project, workspace and turn, so they
 * are the ones on the same project (`keyOf`). The rest holds without the
 * queue: sequence numbers take a stream lock (`EventStore.append`), a thread
 * takes one turn at a time by its `queued` claim, membership changes only
 * through REST, and project_stats is updated by relative SQL.
 */
export class OrchestrationEngine {
  readonly worker: KeyedWorker<QueueItem>;

  constructor(
    private readonly db: Database,
    private readonly store: EventStore,
    private readonly reactors: Reactors,
    private readonly onError: (error: unknown, command: Command) => void = () => {},
    private readonly options: EngineOptions = {},
  ) {
    this.worker = new KeyedWorker<QueueItem>("orchestration", options.maxParallel ?? 8, async (item) => {
      // Every path must settle the caller's promise. An unhandled throw here
      // would leave `dispatch()` pending forever, which surfaces as a silent
      // client hang rather than an error.
      const labels = { command: item.command.type };
      const started = performance.now();
      waitSeconds.observe(labels, (started - item.enqueuedAt) / 1000);
      try {
        item.resolve(await this.#process(item));
      } catch (error) {
        this.onError(error, item.command);
        item.resolve({ ok: false, code: "internal", message: describeError(error) });
      } finally {
        processSeconds.observe(labels, (performance.now() - started) / 1000);
      }
    });
  }

  /**
   * Queues a command and settles once it has been handled.
   *
   * With `key` (from `keyOf`), queued at once: a caller that must keep its
   * own commands in order resolves keys in order and pushes each straight
   * after (see the gateway). Without, the key is looked up first.
   */
  dispatch(principal: Principal, command: Command, key?: string): Promise<EngineResult> {
    if (key === undefined) return this.keyOf(command).then((resolved) => this.dispatch(principal, command, resolved));
    return new Promise((resolve) => {
      this.worker.push(key, { principal, command, resolve, enqueuedAt: performance.now() });
    });
  }

  /**
   * The queue a command waits in: its project's, wherever one can be named.
   *
   * A thread's commands go with its project's, found from the thread (and
   * cached by the caller); a thread that does not exist yet -- or any more --
   * gets its own queue, where `decide` refuses it. A new project queues by
   * its workspace, a preview by its address, a bare terminal command by its
   * terminal; none of those share state with anything else in the queue.
   */
  async keyOf(command: Command): Promise<string> {
    switch (command.type) {
      case "project.create":
        return `w:${command.workspaceId}`;
      case "preview.delete":
        return `preview:${command.hash}`;
      case "terminal.input":
      case "terminal.resize":
      case "terminal.close":
        return `terminal:${command.terminalId}`;
      case "terminal.create":
        // A sign-in terminal names no project: it queues on its own.
        return command.projectId ? `p:${command.projectId}` : `terminal:${command.terminalId}`;
    }
    if ("projectId" in command) return `p:${command.projectId}`;
    // Every command left names a thread and nothing else.
    const projectId = await this.options.projectOfThread?.(command.threadId).catch(() => null);
    return projectId ? `p:${projectId}` : `t:${command.threadId}`;
  }

  async #process(item: QueueItem): Promise<EngineResult> {
    const { principal, command } = item;

    const required = REQUIRED_SCOPE[command.type];
    if (!required) {
      // A command with no scope entry is a programming error, not a request
      // to allow by default.
      return { ok: false, code: "internal", message: `no scope declared for ${command.type}` };
    }
    if (!hasScope(principal.scopes, required)) {
      return { ok: false, code: "forbidden", message: `requires ${required} scope` };
    }

    // A terminal where a provider's CLI signs in changes the account's credentials.
    if (principal.apiKey && command.type === "terminal.create" && (!command.projectId || command.program?.endsWith("-login"))) {
      return { ok: false, code: "forbidden", message: "API keys cannot open sign-in terminals; use a shell in a project" };
    }

    if (this.options.redirect && "threadId" in command && command.threadId) {
      const answered = await this.options.redirect(principal, command, async () => {
        const { workspace } = await this.#loadState(command, principal);
        return Boolean(workspace?.membership && can(workspace.membership, "project.write"));
      });
      if (answered) return answered;
    }

    const elsewhere = await this.options.checkFolder?.(command);
    if (elsewhere) return { ok: false, code: "conflict", message: elsewhere };

    if (command.type === "thread.send" && !principal.internal && this.options.checkCredentials) {
      const refusal = await this.options.checkCredentials(principal, command.threadId);
      if (refusal) return { ok: false, code: "forbidden", message: refusal };
    }

    // Before `beforeSend`, which would reopen a settled session for a message that is then refused.
    if (!principal.internal && this.options.checkChat && CHAT_COMMANDS.has(command.type)) {
      const refusal = await this.options.checkChat(principal);
      if (refusal) return { ok: false, code: "forbidden", message: refusal };
    }

    if (command.type === "thread.send" && this.options.beforeSend) {
      try {
        await this.options.beforeSend(principal, command.threadId);
      } catch (error) {
        return { ok: false, code: "conflict", message: `could not reopen this session: ${describeError(error)}` };
      }
    }

    if ((command.type === "thread.send" || command.type === "thread.peer_review") && !principal.internal && this.options.checkModels) {
      const refusal = await this.options.checkModels(principal, command);
      if (refusal) return { ok: false, code: "invalid", message: refusal };
    }

    if (!principal.internal && this.options.checkQuota && isQuotaCommand(command)) {
      const refusal = await this.options.checkQuota(command);
      if (refusal) return { ok: false, code: "forbidden", message: refusal };
    }

    let state: DecisionState;
    try {
      state = await this.#loadState(command, principal);
    } catch (error) {
      return { ok: false, code: "internal", message: describeError(error) };
    }

    let serverNodeId: string | null = null;
    if ((command.type === "project.create" || command.type === "thread.create") && command.serverNodeId) {
      if (!this.options.resolveServer) return { ok: false, code: "invalid", message: "this server has no other servers" };
      const server = await this.options.resolveServer({ ...command, serverNodeId: command.serverNodeId });
      if ("refusal" in server) return { ok: false, code: "conflict", message: server.refusal };
      serverNodeId = server.nodeId;
    }

    const ctx: DecisionContext = {
      serverNodeId,
      userId: principal.userId,
      internal: principal.internal === true,
      now: new Date(),
      newId: () => randomUUID(),
      newHash: () => generateHash(),
      antigravityUserId: this.options.antigravityUserId ?? null,
    };

    const decision = decide(state, command, ctx);
    if (!decision.ok) return { ok: false, code: decision.error.code, message: decision.error.message };

    let stored: StoredEvent[] = [];
    if (decision.events.length > 0) {
      const target = {
        projectId: resolveProjectId(state, decision.events) ?? state.project?.id ?? "",
        // A thread made in another's folder has that one loaded as its
        // thread, but its `thread.created` opens its own stream.
        threadId:
          command.type === "thread.create" ? resolveThreadId(decision.events) : (state.thread?.id ?? resolveThreadId(decision.events)),
      };
      if (!target.projectId) {
        return { ok: false, code: "internal", message: "could not resolve the project for this command" };
      }

      try {
        stored = await this.store.append(target, decision.events, (tx) =>
          applyProjection(tx, decision.events, principal),
        );
      } catch (error) {
        // The transaction rolled back: nothing was recorded, and the caller
        // hears the same conflict `decide` would have given on fresher state.
        if (error instanceof ProjectionConflict) return { ok: false, code: "conflict", message: error.message };
        throw error;
      }
    }

    // Reactors run after the transaction commits, so they always observe
    // durable state.
    this.reactors.react(command, decision.events, principal);

    return { ok: true, events: stored };
  }

  async #newestTurn(threadId: string): Promise<string | null> {
    const [row] = await this.db.select({ id: turns.id }).from(turns).where(eq(turns.threadId, threadId)).orderBy(desc(turns.seq)).limit(1);
    return row?.id ?? null;
  }

  async #loadState(command: Command, principal: Principal): Promise<DecisionState> {
    const state: DecisionState = {};

    // `thread.create` names a thread only when it is made in that one's
    // folder: the thread `decide` copies the worktree from.
    const threadId =
      "threadId" in command
        ? command.threadId
        : command.type === "thread.create"
          ? (command.parentThreadId ?? command.worktreeOf)
          : undefined;
    if (threadId) {
      const [row] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
      if (row) {
        state.thread = {
          id: row.id,
          projectId: row.projectId,
          status: row.status as "idle" | "queued" | "running" | "paused" | "cancelling" | "error",
          provider: (row.provider as ProviderId | null) ?? null,
          credentialSource:
            row.credentialSource === "workspace" || row.credentialSource === "member"
              ? row.credentialSource
              : null,
          worktreeState:
            row.worktreeState === "creating" ||
            row.worktreeState === "ready" ||
            row.worktreeState === "error" ||
            row.worktreeState === "settled"
              ? row.worktreeState
              : null,
          hash: row.hash,
          branch: row.branch,
          baseBranch: row.baseBranch,
          treeHash: row.treeHash,
          nodeId: row.nodeId,
          parentThreadId: row.parentThreadId,
          role: row.role,
          orchestratorThreadId: row.orchestratorThreadId,
          ...(command.type === "thread.send" && command.answersTurnId ? { newestTurnId: await this.#newestTurn(row.id) } : {}),
          profileId: row.profileId,
          createdByUserId: row.createdByUserId,
          providerSessionId: row.providerSessionId,
          credentialUserId: row.credentialUserId,
          queuedCredentialUserId: row.queuedCredentialUserId,
          scheduledResume: row.scheduledResume,
          sealed: Boolean(row.sealedBy),
          hasActiveChildren: command.type === "thread.cancel" && (await this.db.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.parentThreadId, row.id), eq(agentRuns.status, "running"))).limit(1)).length > 0,
        };
      }
    }

    if (command.type === "thread.send" && command.subagentId && state.thread) {
      const history = await this.store.threadHistory(state.thread.id);
      const started = history.findLast(row => row.event.type === "agent.subagent_started" && row.event.subagentId === command.subagentId)?.event;
      // The handle a CLI's built-in subagent is continued by: the latest its
      // own events reported, on its start or (learned from the result) its end.
      const handle = history.findLast(row => (row.event.type === "agent.subagent_started" || row.event.type === "agent.subagent_finished")
        && row.event.subagentId === command.subagentId && row.event.resumeHandle)?.event;
      const resumeHandle = handle?.type === "agent.subagent_started" || handle?.type === "agent.subagent_finished" ? handle.resumeHandle : undefined;
      if (started?.type === "agent.subagent_started") state.subagent = { id: started.subagentId, provider: started.provider, childThreadId: started.childThreadId, ...(resumeHandle ? { resumeHandle } : {}) };
    }
    const deliberationId =
      command.type === "thread.peer_review_fix" ? command.peerReviewId : command.type === "thread.deliberation_cancel" ? command.deliberationId : undefined;
    if (deliberationId) {
      const [row] = await this.db.select().from(agentDeliberations).where(eq(agentDeliberations.id, deliberationId)).limit(1);
      if (row) {
        const reviews = Object.values((row.result as ReviewResult).reviews ?? {});
        state.deliberation = {
          id: row.id,
          threadId: row.threadId,
          kind: row.kind,
          status: row.status,
          fixable: reviews.some((review) => (review.findings?.length ?? 0) > 0 || (review.rawText && review.verdict !== "approve")),
        };
      }
    }
    if (command.type === "thread.peer_review" || (command.type === "thread.send" && state.thread && /@reviewer/i.test(command.text))) {
      state.reviewing = (await this.db.select({ id: agentDeliberations.id }).from(agentDeliberations)
        .where(and(eq(agentDeliberations.threadId, command.threadId), eq(agentDeliberations.kind, "peer_review"), eq(agentDeliberations.status, "running")))
        .limit(1)).length > 0;
    }
    if (command.type === "thread.agent_message") {
      const [source] = await this.db.select({ id: threads.id, projectId: threads.projectId, hash: threads.hash, workspaceId: projects.workspaceId })
        .from(threads).innerJoin(projects, eq(projects.id, threads.projectId)).where(eq(threads.id, command.fromThreadId)).limit(1);
      if (source) state.messageSource = source;
    }
    const projectId = "projectId" in command ? command.projectId : state.thread?.projectId;
    if (projectId) {
      const [row] = await this.db
        .select({ project: projects })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      if (row) {
        // Each person's own choice (Settings -> Preferences), whoever made the
        // project. A Native folder with no commit yet has nothing to fork.
        const [person] = command.type === "thread.create"
          ? await this.db.select({ on: users.sessionBranches }).from(users).where(eq(users.id, principal.userId)).limit(1)
          : [];
        state.project = {
          id: row.project.id,
          hash: row.project.hash,
          workspaceId: row.project.workspaceId,
          containerState: row.project.containerState as ContainerState,
          defaultBranch: row.project.defaultBranch,
          sessionBranches: person?.on === true && (row.project.location !== "native" || row.project.sessionBranches),
          requiredContext: row.project.requiredContext,
          ...(row.project.location === "native" && row.project.homeNodeId && row.project.homeNodeId !== LOCAL_NODE_ID ? { elsewhere: true as const } : {}),
        };
      }
    }

    // The subscription account a session is started on or moved to: the
    // decision checks it is the right subject's and fits the project.
    const profileId =
      command.type === "thread.create" ? command.profileId : command.type === "thread.switch_harness" ? command.targetProfileId : undefined;
    if (profileId) {
      const [row] = await this.db.select().from(agentProfiles).where(eq(agentProfiles.id, profileId)).limit(1);
      if (row) {
        state.profile = {
          id: row.id,
          subject: row.subject,
          provider: row.provider,
          context: row.context,
          isDefault: row.dirName === row.provider,
        };
        // Which account the thread runs on now, worked out as the turn does
        // (`AgentReactor.#profileFor`): its own binding, else the caller's
        // default for this project, else the provider's default account.
        const thread = state.thread;
        if (command.type === "thread.switch_harness" && thread) {
          let current: string | null = thread.profileId ?? null;
          if (!current) {
            const [chosen] = await this.db
              .select({ profileId: projectProfileDefaults.profileId })
              .from(projectProfileDefaults)
              .where(
                and(
                  eq(projectProfileDefaults.projectId, thread.projectId),
                  eq(projectProfileDefaults.userId, principal.userId),
                  eq(projectProfileDefaults.provider, row.provider),
                ),
              )
              .limit(1);
            current = chosen?.profileId ?? null;
          }
          state.profile.current = current ? current === row.id : state.profile.isDefault;
        }
      }
    }
    const workspaceId = "workspaceId" in command ? command.workspaceId : state.project?.workspaceId;
    if (workspaceId) {
      // The caller's membership comes with the workspace: it is what every
      // decision about a project or thread in it is checked against.
      const [row] = await this.db
        .select({
          id: workspaces.id,
          kind: workspaces.kind,
          role: workspaceMembers.role,
          canCreateProject: workspaceMembers.canCreateProject,
          canCreateSession: workspaceMembers.canCreateSession,
        })
        .from(workspaces)
        .leftJoin(
          workspaceMembers,
          and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, principal.userId)),
        )
        .where(eq(workspaces.id, workspaceId))
        .limit(1);
      if (row) {
        // Skill folders are worked on where they are synced from, never in a copy.
        if (row.kind === "skills" && state.project) state.project.sessionBranches = false;
        state.workspace = {
          id: row.id,
          ...(row.kind === "skills" ? { skills: true as const } : {}),
          membership: row.role
            ? toMembership({
                role: row.role,
                canCreateProject: row.canCreateProject,
                canCreateSession: row.canCreateSession,
              })
            : null,
        };
      }
    }

    // The thread's live run (plan15 L1): a message may open its session or
    // take it out of waiting; a `run.*` command names one, live or not.
    if (state.thread && (command.type === "thread.send" || command.type.startsWith("run."))) {
      const named = "runId" in command && command.type !== "run.start" ? command.runId : undefined;
      const [row] = await this.db
        .select()
        .from(runs)
        .where(named ? eq(runs.id, named) : and(eq(runs.threadId, state.thread.id), inArray(runs.status, [...ACTIVE_RUN_STATUSES])))
        .limit(1);
      if (row) {
        state.run = {
          id: row.id,
          threadId: row.threadId,
          status: row.status as RunStatus,
          waitReason: row.waitReason,
          sessionIndex: row.sessionIndex,
          sessionOpen: row.sessionOpen,
          budget: row.budget,
          pendingProposals: row.pendingProposals,
        };
      }
    }

    const turnId = "turnId" in command ? command.turnId : undefined;
    if (turnId) {
      const [row] = await this.db.select().from(turns).where(eq(turns.id, turnId)).limit(1);
      if (row) {
        state.turn = {
          id: row.id,
          threadId: row.threadId,
          seq: row.seq,
          checkpointBefore: row.checkpointBefore,
          revertedAt: row.revertedAt,
        };
      }
    }

    return state;
  }
}

/**
 * The read model refused an event: a rule `decide` checked against state
 * that changed before the append. Thrown inside the append transaction, so
 * it rolls back, and answered as `conflict`.
 */
export class ProjectionConflict extends Error {}

/**
 * Whoever the events are being projected on behalf of.
 *
 * Only `project.created` needs one, to own the new row. A reactor appending
 * turn events has no principal to speak of and passes `null` rather than
 * inventing one; a `Principal` satisfies this structurally.
 */
export interface ProjectionActor {
  userId: string;
}

/** Keeps `threads.open_asks`. Read under a lock: the engine and the agent reactor both append to a thread. */
async function projectAsks(tx: Transaction, threadId: string, event: DomainEvent): Promise<void> {
  const [row] = await tx.select({ asks: threads.openAsks }).from(threads).where(eq(threads.id, threadId)).for("update");
  if (!row) return;
  const asks = reduceAsks(row.asks, event);
  if (asks !== row.asks) await tx.update(threads).set({ openAsks: asks }).where(eq(threads.id, threadId));
}

/**
 * Applies events to the read model inside the append transaction, so the
 * projections can never durably disagree with the log.
 *
 * Every writer to the log must run this -- the engine for command events, the
 * agent reactor for turn events. An append with the projection skipped is how
 * the read model silently drifts from the log.
 *
 * Exported for its tests: these rules are the only thing keeping the read
 * model honest, and they are worth asserting statement by statement.
 */
export async function applyProjection(
  tx: Transaction,
  batch: readonly DomainEvent[],
  actor: ProjectionActor | null,
): Promise<void> {
  for (const event of batch) {
    if ("threadId" in event && event.threadId && touchesAsks(event)) await projectAsks(tx, event.threadId, event);
    switch (event.type) {
      case "project.created":
        // Only reachable through a command, which always has a principal.
        // Reaching here without one is a wiring mistake, and a loud one beats
        // a project row owned by nobody.
        if (!actor) throw new Error("project.created cannot be projected without an actor");
        await tx.insert(projects).values({
          id: event.projectId,
          hash: event.hash,
          workspaceId: event.workspaceId,
          userId: actor.userId,
          name: event.name,
          repoUrl: event.repoUrl,
          defaultBranch: event.defaultBranch,
          sessionBranches: event.sessionBranches ?? true,
          gitAccountId: event.gitAccountId ?? null,
          nodeId: event.nodeId ?? null,
          ...(event.homeNodeId ? { location: "native", homeNodeId: event.homeNodeId } : {}),
        });
        await tx.insert(projectStats).values({ projectId: event.projectId });
        break;

      case "project.cloned":
        await tx
          .update(projects)
          .set({
            stack: event.stack,
            lastActiveAt: new Date(),
            ...(event.branch ? { defaultBranch: event.branch } : {}),
          })
          .where(eq(projects.id, event.projectId));
        break;

      case "project.stack_detected":
        await tx.update(projects).set({ stack: event.stack }).where(eq(projects.id, event.projectId));
        break;

      case "container.state_changed":
        await tx
          .update(projects)
          .set({
            containerState: event.state,
            containerError: event.error ?? null,
            lastActiveAt: new Date(),
          })
          .where(eq(projects.id, event.projectId));
        break;

      case "turn.started":
        // The turn's ordinal comes from a sub-select rather than a read
        // followed by a write: one statement, evaluated against the same
        // snapshot that inserts, so there is no window for a concurrent
        // turn to take the same seq. The unique index on
        // (thread_id, seq) is the backstop if one ever tries.
        await tx.insert(turns).values({
          id: event.turnId,
          threadId: event.threadId,
          seq: sql`(select coalesce(max(${turns.seq}) + 1, 0) from ${turns} where ${turns.threadId} = ${event.threadId})`,
          model: event.model ?? null,
        });
        // Until this landed nothing ever set `running`, so `thread.cancel`
        // always failed its guard and `thread.send` never rejected a second
        // concurrent turn. Both guards start working here.
        // A newer turn: whatever idle compaction was due is not any more.
        await tx.update(threads).set({
          status: "running",
          idleCompactAt: null,
          queuedCredentialUserId: null,
          ...(event.credentialUserId ? {
            credentialUserId: event.credentialUserId,
            credentialSource: "member",
            providerSessionId: sql`case when ${threads.credentialUserId} = ${event.credentialUserId} then ${threads.providerSessionId} end`,
            sessionPrefix: sql`case when ${threads.credentialUserId} = ${event.credentialUserId} then ${threads.sessionPrefix} end`,
            contextReading: sql`case when ${threads.credentialUserId} = ${event.credentialUserId} then ${threads.contextReading} end`,
          } : {}),
        }).where(eq(threads.id, event.threadId));
        // The first turn binds the thread to its backend; later ones cannot
        // move it (see `decide()`), so a set value is left alone.
        if (event.provider) {
          await tx
            .update(threads)
            .set({ provider: sql`coalesce(${threads.provider}, ${event.provider})` })
            .where(eq(threads.id, event.threadId));
        }
        // The project's latest turn now, and not failed (yet).
        await tx
          .update(projectStats)
          .set({ lastTurnId: event.turnId, lastTurnFailed: false, updatedAt: sql`now()` })
          .where(eq(projectStats.projectId, projectOfThread(event.threadId)));
        break;

      // Frozen for server resources and back (plan6 §3): only a turn that is
      // still open, so a stray one never revives a thread that has ended.
      case "turn.paused":
        await tx
          .update(threads)
          .set({ status: "paused" })
          .where(and(eq(threads.id, event.threadId), eq(threads.status, "running")));
        break;

      case "turn.resumed":
        await tx
          .update(threads)
          .set({ status: "running" })
          .where(and(eq(threads.id, event.threadId), eq(threads.status, "paused")));
        break;

      case "agent.session_started":
        // The resume token, the moment the CLI names it. A turn killed after
        // this point still has a session to continue from.
        await tx
          .update(threads)
          .set({ provider: event.provider, providerSessionId: event.sessionId })
          .where(eq(threads.id, event.threadId));
        break;

      case "thread.updated": {
        // A hand-given title replaces whatever the first message made, and
        // is never replaced by one: it is not a placeholder.
        const set: Partial<typeof threads.$inferInsert> = {};
        if (event.title !== undefined) set.title = event.title;
        if (event.pinned !== undefined) set.pinned = event.pinned;
        if (event.archived !== undefined) set.archivedAt = event.archived ? new Date() : null;
        if (event.design !== undefined) set.design = event.design;
        await tx.update(threads).set(set).where(eq(threads.id, event.threadId));
        break;
      }

      case "agent.session_message":
        await tx.insert(agentMessages).values({ id: event.messageId, threadId: event.threadId,
          fromThreadId: event.fromThreadId, credentialUserId: event.credentialUserId, text: event.text, replyTo: event.replyTo, depth: event.depth }).onConflictDoNothing();
        break;
      case "agent.message_delivered":
        if (event.messageIds.length) await tx.update(agentMessages).set({ deliveredAt: sql`now()` })
          .where(and(eq(agentMessages.threadId, event.threadId), inArray(agentMessages.id, event.messageIds)));
        break;
      case "agent.subagent_started":
        if (event.childThreadId && event.provider) await tx.insert(agentRuns).values({ id: event.subagentId,
          parentThreadId: event.threadId, childThreadId: event.childThreadId, background: event.background ?? false,
          provider: event.provider, model: event.model, routing: event.routing }).onConflictDoNothing();
        break;
      case "agent.subagent_routed":
        await tx.update(agentRuns).set({ provider: event.provider, model: event.model, routing: event.routing }).where(eq(agentRuns.id, event.subagentId));
        break;
      case "agent.subagent_finished":
        await tx.update(agentRuns).set({ status: event.status, result: event.result }).where(eq(agentRuns.id, event.subagentId));
        break;
      case "agent.subagent_resumed":
        await tx.update(agentRuns).set({ attempts: event.attempts, resumedAt: new Date(event.at) }).where(eq(agentRuns.id, event.subagentId));
        break;
      case "agent.peer_review_requested":
      case "agent.peer_review_started":
        await tx
          .insert(agentDeliberations)
          .values({
            id: event.deliberationId,
            threadId: event.threadId,
            projectId: projectOfThread(event.threadId),
            kind: "peer_review",
            ...reviewRow(event),
          })
          .onConflictDoUpdate({ target: agentDeliberations.id, set: reviewRow(event) });
        break;
      case "agent.peer_review_completed":
      case "agent.peer_review_failed": {
        if (!event.subagentId) break;
        const { type, threadId: _thread, deliberationId, subagentId, ...review } = event;
        await tx
          .update(agentDeliberations)
          .set({
            result: merged(["reviews", subagentId], { ...review, status: type === "agent.peer_review_completed" ? "completed" : "failed" }),
          })
          .where(eq(agentDeliberations.id, deliberationId));
        break;
      }
      case "agent.peer_review_ended":
        await tx
          .update(agentDeliberations)
          .set({ status: event.status, costUsd: event.costUsd, finishedAt: sql`now()` })
          .where(and(eq(agentDeliberations.id, event.deliberationId), eq(agentDeliberations.status, "running")));
        break;
      case "agent.council_started":
        await tx.insert(agentDeliberations).values({
          id: event.deliberationId,
          threadId: event.threadId,
          projectId: projectOfThread(event.threadId),
          kind: "council",
          turnId: event.turnId,
          members: event.members,
          directive: { rounds: event.rounds, question: event.question },
        }).onConflictDoNothing();
        break;
      case "agent.council_position": {
        const { type: _type, threadId: _thread, deliberationId, round, seat, ...position } = event;
        await tx
          .update(agentDeliberations)
          .set({ result: merged(["rounds", String(round), seat], position) })
          .where(eq(agentDeliberations.id, deliberationId));
        break;
      }
      case "agent.council_dropped":
        await tx
          .update(agentDeliberations)
          .set({ result: merged(["dropped", event.seat], event.error) })
          .where(eq(agentDeliberations.id, event.deliberationId));
        break;
      case "agent.council_concluded": {
        const { type: _type, threadId: _thread, deliberationId, ...conclusion } = event;
        await tx
          .update(agentDeliberations)
          .set({ result: merged(["conclusion"], conclusion), status: "completed", costUsd: event.costUsd, finishedAt: sql`now()` })
          .where(and(eq(agentDeliberations.id, deliberationId), eq(agentDeliberations.status, "running")));
        break;
      }
      case "agent.council_failed":
        await tx
          .update(agentDeliberations)
          .set({ result: merged(["error"], event.error), status: "failed", finishedAt: sql`now()` })
          .where(and(eq(agentDeliberations.id, event.deliberationId), eq(agentDeliberations.status, "running")));
        break;
      case "agent.deliberation_cancelled":
        await tx
          .update(agentDeliberations)
          .set({
            result: merged(["cancelledBy"], event.by),
            // A restart cut it off; nobody stopped it.
            status: event.by === "restart" ? "failed" : "cancelled",
            finishedAt: sql`now()`,
          })
          .where(and(eq(agentDeliberations.id, event.deliberationId), eq(agentDeliberations.status, "running")));
        break;

      // A run's evaluator (plan15 L5): a deliberation of kind `evaluation`.
      case "agent.evaluation_started":
        await tx.insert(agentDeliberations).values({
          id: event.deliberationId,
          threadId: event.threadId,
          projectId: projectOfThread(event.threadId),
          kind: "evaluation",
          directive: { runId: event.runId, scope: event.scope, ...(event.featureId ? { featureId: event.featureId } : {}) },
          members: [event.evaluator],
        }).onConflictDoNothing();
        break;
      case "agent.evaluation_recorded": {
        const { verdict, criteria, repro, contract } = event;
        const entry = { verdict, criteria, ...(repro ? { repro } : {}), ...(contract ? { contract } : {}), at: event.at };
        // A verdict with no session behind it (a restart lost the start) still gets its row.
        await tx.insert(agentDeliberations).values({
          id: event.deliberationId,
          threadId: event.threadId,
          projectId: projectOfThread(event.threadId),
          kind: "evaluation",
          directive: { runId: event.runId, scope: event.scope, ...(event.featureId ? { featureId: event.featureId } : {}) },
        }).onConflictDoNothing();
        await tx
          .update(agentDeliberations)
          .set({
            result: merged(["verdicts", event.featureId ?? "run"], entry),
            ...(event.final ? { status: verdict === "none" ? "failed" : "completed", costUsd: event.costUsd, finishedAt: sql`now()` } : {}),
          })
          .where(eq(agentDeliberations.id, event.deliberationId));
        // The evaluator's spend is the run's (plan15 L5).
        if (event.costUsd > 0) {
          await tx
            .update(runs)
            .set({ spent: sql`jsonb_set(${runs.spent}, '{costUsd}', to_jsonb(coalesce((${runs.spent}->>'costUsd')::float8, 0) + ${event.costUsd}::float8))` })
            .where(eq(runs.id, event.runId));
        }
        break;
      }
      case "agent.evaluation_overridden": {
        const { type: _type, threadId: _thread, deliberationId, runId: _run, ...override } = event;
        await tx
          .update(agentDeliberations)
          .set({ result: merged(["overrides", event.featureId], override) })
          .where(eq(agentDeliberations.id, deliberationId));
        break;
      }

      case "user.message": {
        if (event.agentMessageIds?.length) await tx.update(agentMessages).set({ deliveredAt: sql`now()` })
          .where(and(eq(agentMessages.threadId, event.threadId), inArray(agentMessages.id, event.agentMessageIds)));

        // The message claims the thread. `decide` refuses a send unless the
        // thread is idle or errored, but two sends can both read it so; only
        // one of them gets this row, and the other's transaction rolls back.
        // `turn.started` moves it on to `running`, `turn.dequeued` back.
        const claimed = await tx
          .update(threads)
          .set({
            status: "queued",
            scheduledResume: null,
            lastActivityAt: sql`now()`,
            ...(event.credentialUserId ? { queuedCredentialUserId: event.credentialUserId } : {}),
            ...(!event.agentMessageIds ? { agentMessagesPaused: false } : {}),
          })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["idle", "error"]), isNull(threads.sealedBy)))
          .returning({ id: threads.id });
        if (claimed.length === 0) throw new ProjectionConflict("this thread already has a turn in progress");
        // The first thing said names the session, if nobody has yet: a pure
        // function of the event, so a replayed log titles it the same way.
        const title = titleFromPrompt(event.text);
        if (title) {
          await tx
            .update(threads)
            .set({ title })
            .where(and(eq(threads.id, event.threadId), inArray(threads.title, [...PLACEHOLDER_TITLES])));
          // In a session workspace the card is the project's: its name is
          // the session's title, so it is named the same way.
          await tx
            .update(projects)
            .set({ name: title })
            .where(
              and(
                eq(projects.id, projectOfThread(event.threadId)),
                inArray(projects.name, [...PLACEHOLDER_TITLES]),
                sql`exists (select 1 from ${workspaces} where ${workspaces.id} = ${projects.workspaceId} and ${workspaces.kind} = 'session')`,
              ),
            );
        }
        break;
      }

      case "turn.dequeued":
        // Only from the states a turn that never opened can leave behind: a
        // stray one must not idle a thread whose turn is running.
        await tx
          .update(threads)
          .set({ status: "idle", queuedCredentialUserId: null })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["queued", "cancelling"])));
        break;

      case "thread.cancel_requested":
        await tx.update(threads).set({ agentMessagesPaused: true }).where(eq(threads.id, event.threadId));
        // Not `idle`: the loop is still unwinding, and letting a new message
        // in before it finishes is exactly what the guard exists to stop.
        // `agent.turn_completed` (or `turn.dequeued`) moves it the rest of
        // the way. Only while there is a turn to stop: one that ended since
        // the cancel was decided would otherwise leave the thread
        // `cancelling` with nothing left to move it on.
        await tx
          .update(threads)
          .set({ status: "cancelling" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["queued", "running", "paused"])));
        break;

      case "thread.compaction_requested": {
        // Claims the thread as a message does, and for the same reason: two
        // requests, or a request and a send, that both read it idle must not
        // both run on its session. `running` rather than `queued`, so a stop
        // reaches the process; `thread.compaction_finished` releases it.
        const claimed = await tx
          .update(threads)
          .set({ status: "running" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["idle", "error"]), isNull(threads.sealedBy)))
          .returning({ id: threads.id });
        if (claimed.length === 0) throw new ProjectionConflict("this thread is busy");
        break;
      }

      case "thread.compaction_finished":
        // Only from what the request left: a stray one must not idle a
        // thread whose next turn has begun.
        await tx
          .update(threads)
          .set({ status: "idle" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["running", "cancelling"])));
        break;

      case "thread.handoff_requested": {
        // Claims the thread while its brief is written, as a compaction
        // does: `running`, so a stop reaches the OMP call.
        const claimed = await tx
          .update(threads)
          .set({ status: "running" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["idle", "error"]), isNull(threads.sealedBy)))
          .returning({ id: threads.id });
        if (claimed.length === 0) throw new ProjectionConflict("this thread is busy");
        break;
      }

      case "thread.handed_off":
        if (event.threadId === event.toThreadId) {
          await tx.update(threads).set({ handoffFromThreadId: event.fromThreadId }).where(eq(threads.id, event.threadId));
          break;
        }
        await tx
          .update(threads)
          .set({ status: "idle" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["running", "cancelling"])));
        break;

      case "thread.harness_switch_requested": {
        // Claims the thread while its brief is written, as a handoff does.
        const claimed = await tx
          .update(threads)
          .set({ status: "running" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["idle", "error"]), isNull(threads.sealedBy)))
          .returning({ id: threads.id });
        if (claimed.length === 0) throw new ProjectionConflict("this thread is busy");
        break;
      }

      case "thread.context_cleared":
        // The provider stays bound; its session does not. The next turn
        // opens a fresh one, with no `--resume` -- and with it go the
        // session's reading, its fixed prefix and any compaction due.
        await tx
          .update(threads)
          .set({ providerSessionId: null, contextReading: null, sessionPrefix: null, idleCompactAt: null })
          .where(eq(threads.id, event.threadId));
        break;

      case "context.usage":
        // Transient on the wire, but its latest is the thread's: written
        // when a batch carries it through the projection -- a turn's last
        // reading with its end, a compaction's with its result -- not once
        // per model call (plan2 §1.4).
        await tx
          .update(threads)
          .set({ contextReading: readingOf(event) })
          .where(eq(threads.id, event.threadId));
        // And the turn's, which the next turn does not overwrite: what an
        // exported session reports for each turn.
        if (event.turnId) {
          await tx
            .update(turns)
            .set({ contextReading: readingOf(event) })
            .where(and(eq(turns.id, event.turnId), eq(turns.threadId, event.threadId)));
        }
        break;

      case "thread.harness_switched":
        // The one place a bound thread's provider moves. Its old session
        // belongs to the old provider: the next turn opens a fresh one.
        await tx
          .update(threads)
          .set({
            provider: event.toProvider,
            providerSessionId: null,
            contextReading: null,
            sessionPrefix: null,
            idleCompactAt: null,
            scheduledResume: null,
            // Events from before accounts leave the binding as it was.
            ...(event.toProfileId !== undefined ? { profileId: existingProfile(event.toProfileId) } : {}),
          })
          .where(eq(threads.id, event.threadId));
        await tx
          .update(threads)
          .set({ status: "idle" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["running", "cancelling"])));
        break;

      case "thread.resume_scheduled": {
        const { type: _type, threadId: _thread, ...resume } = event;
        // Only on a thread at rest: a message sent since has overtaken it.
        const claimed = await tx
          .update(threads)
          .set({ scheduledResume: resume })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["idle", "error"]), isNull(threads.sealedBy)))
          .returning({ id: threads.id });
        if (claimed.length === 0) throw new ProjectionConflict("this thread is busy");
        break;
      }

      case "thread.resume_cancelled":
        await tx
          .update(threads)
          .set({ scheduledResume: null })
          .where(and(eq(threads.id, event.threadId), sql`${threads.scheduledResume} ->> 'resumeId' = ${event.resumeId}`));
        break;

      case "thread.harness_switch_failed":
      case "thread.handoff_failed":
        await tx
          .update(threads)
          .set({ status: "idle" })
          .where(and(eq(threads.id, event.threadId), inArray(threads.status, ["running", "cancelling"])));
        break;

      case "thread.created":
        await tx.insert(threads).values({
          id: event.threadId,
          projectId: event.projectId,
          title: event.title,
          createdByUserId: event.createdByUserId ?? null,
          credentialSource: event.credentialSource ?? null,
          // Events from before sessions had addresses replay to one derived
          // from the id, so a rebuilt table still has a unique hash per row.
          hash: event.hash ?? event.threadId.replace(/-/g, "").slice(0, 12),
          baseBranch: event.baseBranch ?? null,
          branch: event.branch ?? null,
          // Made in another thread's worktree: one that is there already.
          worktreeState: event.branch ? (event.worktreeOf ? "ready" : "creating") : null,
          treeHash: event.treeHash ?? null,
          nodeId: event.nodeId ?? null,
          parentThreadId: event.parentThreadId ?? null,
          readOnly: event.readOnly ?? false,
          role: event.role ?? null,
          orchestratorThreadId: event.orchestratorThreadId ?? null,
          staffState: event.orchestratorThreadId ? "working" : null,
          sealedBy: event.arriving ? (event.delegationId ?? null) : null,
          profileId: existingProfile(event.profileId),
        });
        // A handoff: the work is the new session's now, and only it reports.
        if (event.orchestratorThreadId && event.worktreeOf) await tx.update(threads).set({ staffState: null }).where(eq(threads.id, event.worktreeOf));
        // A subagent's session is not one of the project's sessions.
        if (event.parentThreadId) break;
        // An upsert, so a project without a row yet still counts.
        await tx
          .insert(projectStats)
          .values({ projectId: event.projectId, threadCount: 1 })
          .onConflictDoUpdate({
            target: projectStats.projectId,
            set: { threadCount: sql`${projectStats.threadCount} + 1`, updatedAt: sql`now()` },
          });
        break;

      case "thread.worktree_ready":
        await tx
          .update(threads)
          .set({ worktreeState: "ready", worktreeError: null })
          .where(eq(threads.id, event.threadId));
        break;

      case "thread.moved": {
        // The switch itself (`nodes/session-move.ts`): once per generation, or not at all.
        const moved = await tx
          .update(threads)
          .set({ nodeId: event.nodeId, placementGeneration: event.generation })
          .where(and(eq(threads.id, event.threadId), eq(threads.placementGeneration, event.generation - 1), inArray(threads.status, ["idle", "error"]), isNull(threads.sealedBy)))
          .returning({ id: threads.id });
        if (moved.length === 0) throw new ProjectionConflict("the session changed while it was being moved");
        break;
      }

      case "thread.arrived":
        // What it ran on is the other machine's: here it starts on whatever is signed in.
        await tx
          .update(threads)
          .set({ status: "idle", provider: null, providerSessionId: null, contextReading: null, sessionPrefix: null, scheduledResume: null })
          .where(eq(threads.id, event.threadId));
        break;

      case "thread.worktree_failed":
        await tx
          .update(threads)
          .set({ worktreeState: "error", worktreeError: event.error })
          .where(eq(threads.id, event.threadId));
        break;

      case "agent.turn_completed": {
        await tx
          .update(turns)
          .set({
            usage: event.usage,
            costUsd: event.costUsd,
            stopReason: event.stopReason,
            endedAt: sql`now()`,
            ...(event.gate ? { gateRounds: event.gate.rounds, gatePassed: event.gate.passed } : {}),
            ...(event.checksPending ? { gateAfter: "pending" as const } : {}),
          })
          .where(eq(turns.id, event.turnId));
        await tx
          .update(threads)
          .set({ status: "idle", lastActivityAt: sql`now()` })
          .where(eq(threads.id, event.threadId));
        // Added to, never read and written back: the agent reactor appends
        // alongside the engine, and a read-modify-write would lose one.
        const { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } = event.usage;
        await tx
          .update(projectStats)
          .set({
            tokens: sql`${projectStats.tokens} + ${inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens}`,
            costUsd: sql`${projectStats.costUsd} + ${event.costUsd}`,
            updatedAt: sql`now()`,
          })
          .where(eq(projectStats.projectId, projectOfThread(event.threadId)));
        await markLastTurnFailed(tx, event.turnId);
        break;
      }

      // The turn is over already: only its result, never the thread's status.
      case "agent.checks_finished":
        await tx
          .update(turns)
          .set({ gateAfter: "done", ...(event.gate ? { gateRounds: event.gate.rounds, gatePassed: event.gate.passed } : {}) })
          .where(eq(turns.id, event.turnId));
        break;

      case "agent.turn_failed": {
        await tx
          .update(turns)
          .set({
            error: event.error,
            endedAt: sql`now()`,
            // What it spent before failing, when the provider said: a turn
            // cut off by a usage limit is often the costliest of all.
            ...(event.usage ? { usage: event.usage } : {}),
            ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
          })
          .where(eq(turns.id, event.turnId));
        await tx
          .update(threads)
          .set({ status: "error", lastActivityAt: sql`now()` })
          .where(eq(threads.id, event.threadId));
        if (event.usage) {
          const { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } = event.usage;
          await tx
            .update(projectStats)
            .set({
              tokens: sql`${projectStats.tokens} + ${inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens}`,
              costUsd: sql`${projectStats.costUsd} + ${event.costUsd ?? 0}`,
              updatedAt: sql`now()`,
            })
            .where(eq(projectStats.projectId, projectOfThread(event.threadId)));
        }
        await markLastTurnFailed(tx, event.turnId);
        break;
      }

      case "agent.tool_use":
        // A read or a search by hand: the usage report's code index cohorts (plan7 §8).
        if (!event.subagentId && isFileLookupTool(event.name)) {
          await tx.update(turns).set({ lookupCalls: sql`${turns.lookupCalls} + 1` }).where(eq(turns.id, event.turnId));
        }
        break;

      case "agent.tool_result": {
        // Counted, not stored: the usage report's tool-call error rate, and
        // (plan12 Phase 0) how many bytes of tool output reached the model
        // against how many the tool produced. `rawBytes` is absent when nothing
        // was clamped or captured, so it falls back to what the model saw.
        // Captured outputs are counted by the output store, not here.
        const resultBytes = Buffer.byteLength(event.content, "utf8");
        const rawBytes = event.rawBytes ?? resultBytes;
        await tx
          .update(turns)
          .set({
            toolCalls: sql`${turns.toolCalls} + 1`,
            ...(event.isError ? { toolErrors: sql`${turns.toolErrors} + 1` } : {}),
            toolResultBytes: sql`${turns.toolResultBytes} + ${resultBytes}`,
            toolRawBytes: sql`${turns.toolRawBytes} + ${rawBytes}`,
          })
          .where(eq(turns.id, event.turnId));
        break;
      }

      case "checkpoint.captured":
        await tx
          .update(turns)
          .set(
            event.position === "before"
              ? { checkpointBefore: event.commitSha }
              : { checkpointAfter: event.commitSha },
          )
          .where(eq(turns.id, event.turnId));
        break;

      case "checkpoint.reverted":
        await tx.update(turns).set({ revertedAt: new Date() }).where(eq(turns.id, event.turnId));
        break;

      case "preview.published":
        await tx
          .insert(previews)
          .values({
            hash: event.hash,
            projectId: event.projectId,
            commitSha: event.commitSha,
            port: event.port,
            expiresAt: new Date(event.expiresAt),
          })
          .onConflictDoNothing();
        break;

      case "review.requested":
        await tx
          .insert(reviews)
          .values({
            id: event.reviewId,
            projectId: event.projectId,
            threadId: event.threadId,
            scope: event.scope,
            ref: event.ref,
            focus: event.focus ?? null,
            requestedBy: event.requestedBy,
          })
          .onConflictDoNothing();
        break;

      case "review.completed":
        await tx
          .update(reviews)
          .set({
            status: "completed",
            verdict: event.verdict,
            findings: event.findings,
            excluded: event.excluded,
            model: event.model,
            costUsd: event.costUsd,
            completedAt: new Date(),
          })
          .where(eq(reviews.id, event.reviewId));
        break;

      case "review.failed":
        await tx
          .update(reviews)
          .set({ status: "failed", error: event.error, completedAt: new Date() })
          .where(eq(reviews.id, event.reviewId));
        break;

      default:
        // A run's events keep `runs` and `run_features` (plan15 L1, L2).
        if (isRunEvent(event)) await applyRunProjection(tx, event);
        // Most events are pure log entries with no projection. They are
        // rebuilt by replay rather than denormalized into a table.
        break;
    }
  }
}

/** The project a thread belongs to, as a sub-select: turn events carry only the thread. */
function projectOfThread(threadId: string) {
  return sql`(select ${threads.projectId} from ${threads} where ${threads.id} = ${threadId})`;
}

/**
 * Whether the turn that just ended failed, on its project's row -- if it is
 * still the project's latest turn. An older turn ending late leaves the
 * newer one's flag alone. Reads the turns row the same transaction has just
 * updated.
 */
async function markLastTurnFailed(tx: Transaction, turnId: string): Promise<void> {
  await tx
    .update(projectStats)
    .set({
      lastTurnFailed: sql`coalesce((select ${turnFailed("t")} from ${turns} t where t.id = ${turnId}), false)`,
      updatedAt: sql`now()`,
    })
    .where(eq(projectStats.lastTurnId, turnId));
}

function resolveProjectId(
  state: DecisionState,
  batch: readonly DomainEvent[],
): string | null {
  if (state.project) return state.project.id;
  for (const event of batch) {
    if ("projectId" in event && event.projectId) return event.projectId;
  }
  return null;
}

function resolveThreadId(batch: readonly DomainEvent[]): string | null {
  for (const event of batch) {
    if ("threadId" in event && event.threadId) return event.threadId;
  }
  return null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Where side effects are dispatched. Implemented in later phases. */
export interface Reactors {
  react(
    command: Command,
    events: readonly DomainEvent[],
    principal: Principal,
  ): void;
}

/**
 * A thread's account binding as projected: the id while that account still
 * exists, else null. A replayed log can name an account deleted since,
 * which the foreign key would refuse.
 */
function existingProfile(id: string | null | undefined) {
  return id ? sql<string | null>`(select ${agentProfiles.id} from ${agentProfiles} where ${agentProfiles.id} = ${id})` : null;
}

/** A `context.usage` as the thread keeps it (`threads.context_reading`). */
export function readingOf(event: Extract<DomainEvent, { type: "context.usage" }>): ContextReading {
  return {
    usedTokens: event.usedTokens,
    windowTokens: event.windowTokens,
    compactThreshold: event.thresholdTokens,
    ...(event.cacheExpiresAt !== undefined ? { cacheExpiresAt: event.cacheExpiresAt } : {}),
    ...(event.cacheTtlMs !== undefined ? { cacheTtlMs: event.cacheTtlMs } : {}),
    ...(event.cachedTokens !== undefined ? { cachedTokens: event.cachedTokens } : {}),
    ...(event.cacheHitRatio !== undefined ? { cacheHitRatio: event.cacheHitRatio } : {}),
    status: event.status ?? (event.usedTokens === null ? "unavailable" : "complete"),
    harness: event.harness ?? null,
    model: event.model ?? null,
    at: event.at ?? new Date().toISOString(),
    turnId: event.turnId ?? null,
  };
}

/** The reverse: the event a client that opens the thread is sent for the kept reading. */
export function usageEventOf(threadId: string, reading: ContextReading): Extract<DomainEvent, { type: "context.usage" }> {
  return {
    type: "context.usage",
    threadId,
    ...(reading.turnId ? { turnId: reading.turnId } : {}),
    usedTokens: reading.usedTokens,
    windowTokens: reading.windowTokens,
    thresholdTokens: reading.compactThreshold,
    status: reading.status,
    ...(reading.cacheExpiresAt !== undefined ? { cacheExpiresAt: reading.cacheExpiresAt } : {}),
    ...(reading.cacheTtlMs !== undefined ? { cacheTtlMs: reading.cacheTtlMs } : {}),
    ...(reading.cachedTokens !== undefined ? { cachedTokens: reading.cachedTokens } : {}),
    ...(reading.cacheHitRatio !== undefined ? { cacheHitRatio: reading.cacheHitRatio } : {}),
    ...(reading.harness ? { harness: reading.harness } : {}),
    model: reading.model,
    at: reading.at,
  };
}

/** A review's row, as its request and its start each know it. */
function reviewRow(event: Extract<DomainEvent, { type: "agent.peer_review_requested" | "agent.peer_review_started" }>) {
  return event.type === "agent.peer_review_requested"
    ? { directive: event.directive, ...(event.turnId ? { turnId: event.turnId } : {}) }
    : { turnId: event.targetTurnId, members: event.reviewers };
}

/** What `agent_deliberations.result` holds of a review. */
export interface ReviewResult {
  reviews?: Record<string, { status: string; verdict?: string; summary?: string; rawText?: boolean; findings?: PeerReviewFinding[] }>;
}

/** `result` with `value` at `path`, in one statement: members finish side by side. */
function merged(path: readonly string[], value: unknown) {
  const nested = path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;
  // Two levels at most under one key: each is merged into what is there.
  let expression = sql`${JSON.stringify(nested)}::jsonb`;
  if (path.length >= 2) {
    const [first, second] = path as [string, string, ...string[]];
    const under = (nested[first] as Record<string, unknown>)[second];
    const inner =
      path.length === 2
        ? sql`${JSON.stringify({ [second]: under })}::jsonb`
        : sql`jsonb_build_object(${second}::text, coalesce(${agentDeliberations.result} #> array[${first}::text, ${second}::text], '{}'::jsonb) || ${JSON.stringify(under)}::jsonb)`;
    expression = sql`jsonb_build_object(${first}::text, coalesce(${agentDeliberations.result} -> ${first}::text, '{}'::jsonb) || ${inner})`;
  }
  return sql`${agentDeliberations.result} || ${expression}`;
}
