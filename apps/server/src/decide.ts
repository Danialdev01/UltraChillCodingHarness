import {
  frameworkChoiceError, can, normalizeWorkspacePath, parseDirectives, sessionBranch, DEFAULT_RUN_BUDGET } from "@ucch/protocol";
import type {
  Command,
  ContainerState,
  CredentialSource,
  DomainEvent,
  Membership,
  ProviderId,
  RunBudget,
  RunProposal,
  RunStatus,
  ScheduledResume,
  WorkspacePermission,
} from "@ucch/protocol";

/**
 * The decision function: given current state and a command, what actually
 * happened?
 *
 * This is pure. No database, no Docker, no clock, no randomness -- every
 * non-deterministic input arrives through `DecisionContext`. That is what
 * makes the rules here exhaustively testable as a plain table of
 * (state, command) -> events, and it is where every invariant about what the
 * system will and will not do belongs.
 *
 * Side effects are not performed here. A decision emits events that record
 * intent (`container.state_changed: creating`), and a reactor acts on them
 * and emits what resulted. The log therefore distinguishes what was asked for
 * from what happened.
 */

export interface ProjectSnapshot {
  id: string;
  hash: string;
  workspaceId: string;
  containerState: ContainerState;
  defaultBranch: string;
  /** False: sessions share the project's checkout instead of forking `ucch/{hash}`. */
  sessionBranches?: boolean;
  /** `work` or `personal`: the only accounts its turns may run on. Null: any. */
  requiredContext?: string | null;
  /** Its folder is on a person's computer: nothing of it is on this server. */
  elsewhere?: true;
}

/** A subscription account a command names (`agent_profiles`). */
export interface ProfileSnapshot {
  id: string;
  /** A user id, or `ws-<workspace id>`. */
  subject: string;
  provider: string;
  context: string;
  isDefault: boolean;
  /**
   * For a switch: whether this is the account the thread runs on now. A
   * thread bound to no account runs on the caller's default for the project
   * when there is one, and only otherwise on the provider's default -- so
   * `isDefault` alone cannot say. Absent, the decision falls back to it.
   */
  current?: boolean;
}

export interface WorkspaceSnapshot {
  /** The hidden workspace holding the account's skill folders. */
  skills?: boolean;
  id: string;
  /** The caller's membership, resolved by the engine; null when they have none. */
  membership: Membership | null;
}

export interface ThreadSnapshot {
  id: string;
  projectId: string;
  /** `queued`: a message was sent and its turn has not opened yet. */
  status: "idle" | "queued" | "running" | "paused" | "cancelling" | "error";
  /** The backend its first turn bound it to; null until one has run. */
  provider: ProviderId | null;
  /** Whose credentials it was started on; null on threads older than the column. */
  credentialSource: CredentialSource | null;
  /** creating | ready | error for a session with its own worktree; null when it shares the project's. */
  worktreeState?: "creating" | "ready" | "error" | "settled" | null;
  /** Its address; and, for a session, the branch it works on and where that came from. */
  hash?: string;
  branch?: string | null;
  baseBranch?: string | null;
  /** Set when it works in another thread's worktree: the hash naming that folder. */
  treeHash?: string | null;
  /** The server its folder is on when that is not the project's. */
  nodeId?: string | null;
  /** A subagent's session: the thread whose agent started it. */
  parentThreadId?: string | null;
  /** The project's Orchestrator (plan20). */
  role?: "orchestrator" | null;
  /** A staff session: the Orchestrator it works for. */
  orchestratorThreadId?: string | null;
  /** Its newest turn, read for an answer to one (`answersTurnId`): a turn with a later one is answered. */
  newestTurnId?: string | null;
  /** The subscription account it is bound to; null: the default. */
  profileId?: string | null;
  createdByUserId?: string | null;
  /** The CLI session its next turn resumes; null when it has none (yet, or since a clear). */
  providerSessionId?: string | null;
  credentialUserId?: string | null;
  queuedCredentialUserId?: string | null;
  hasActiveChildren?: boolean;
  /** This copy has left for another computer, is leaving, or has not arrived yet (plan17 D8). */
  sealed?: boolean;
  scheduledResume?: ScheduledResume | null;
}

export interface TurnSnapshot {
  id: string;
  threadId: string;
  seq: number;
  checkpointBefore: string | null;
  revertedAt: Date | null;
}

export interface DecisionState {
  workspace?: WorkspaceSnapshot;
  project?: ProjectSnapshot;
  thread?: ThreadSnapshot;
  turn?: TurnSnapshot;
  subagent?: { id: string; provider?: string; childThreadId?: string; resumeHandle?: string };
  messageSource?: { id: string; projectId: string; workspaceId?: string | null; hash?: string | null };
  profile?: ProfileSnapshot;
  /** The review or council a command names. */
  deliberation?: DeliberationSnapshot;
  /** A review of the thread is running. */
  reviewing?: boolean;
  /** The thread's live run (plan15 L1), or the run a `run.*` command names. */
  run?: RunSnapshot;
}

export interface RunSnapshot {
  id: string;
  threadId: string;
  status: RunStatus;
  waitReason: string | null;
  sessionIndex: number;
  sessionOpen: boolean;
  budget: RunBudget;
  pendingProposals: RunProposal[];
}

export interface DeliberationSnapshot {
  id: string;
  threadId: string;
  kind: string;
  status: string;
  /** A review with something to send back. */
  fixable: boolean;
}

/** Non-deterministic inputs, injected so decisions stay pure. */
export interface DecisionContext {
  /** The checked server a command named, when it is not where the work would be anyway. */
  serverNodeId?: string | null;
  userId: string;
  /**
   * The server acting for `userId` on its own account -- a subagent's
   * session, a switch a usage limit started -- rather than a client.
   */
  internal?: boolean;
  now: Date;
  newId: () => string;
  newHash: () => string;
  /**
   * The one user the Antigravity pilot is enabled for (plan11), lower-case;
   * absent or null, Antigravity is refused to everyone.
   */
  antigravityUserId?: string | null;
}

export type DecisionError = {
  code: "not_found" | "forbidden" | "conflict" | "invalid";
  message: string;
};

export type Decision =
  | { ok: true; events: DomainEvent[] }
  /** Accepted, but produces no durable event -- terminal streams, for example. */
  | { ok: true; events: []; passthrough: true }
  | { ok: false; error: DecisionError };

const ok = (events: DomainEvent[]): Decision => ({ ok: true, events });

/** The words every refusal of Antigravity uses: the same whether or not the pilot exists. */
export const ANTIGRAVITY_UNAVAILABLE = "Antigravity is not available to this account.";

/**
 * Whether `ctx.userId` may run Antigravity at all: the configured pilot
 * user, and no one else (plan11). Null when they may.
 */
function antigravityRefusal(ctx: DecisionContext): Decision | null {
  const pilot = ctx.antigravityUserId?.toLowerCase();
  if (!pilot || ctx.userId.toLowerCase() !== pilot) return fail("forbidden", ANTIGRAVITY_UNAVAILABLE);
  return null;
}
const passthrough = (): Decision => ({ ok: true, events: [], passthrough: true });
const fail = (code: DecisionError["code"], message: string): Decision => ({
  ok: false,
  error: { code, message },
});

/** What may still be done to a copy whose work is another computer's: its name, pin and archive are its own. */
const SEALED_MAY: ReadonlySet<Command["type"]> = new Set<Command["type"]>(["thread.update", "thread.cancel"]);

export function decide(state: DecisionState, command: Command, ctx: DecisionContext): Decision {
  if (state.thread?.sealed && !SEALED_MAY.has(command.type)) {
    const thread = requireThread(state, ctx, "project.write");
    return "error" in thread ? thread.decision : fail("conflict", "this session is moving to another computer, or has moved there");
  }
  switch (command.type) {
    // -- Projects ------------------------------------------------------------

    case "project.create": {
      // A project must land in a workspace the caller is a member of, or the
      // workspace boundary would be advisory rather than enforced.
      if (!state.workspace?.membership) return fail("not_found", "workspace not found");
      // The hidden skills workspace holds the one project the server makes.
      if (command.homeNodeId && !ctx.internal) return fail("forbidden", "only the server adds a project of a computer");
      if (state.workspace.skills && !ctx.internal) return fail("forbidden", "projects cannot be created in the skills workspace");
      if (!can(state.workspace.membership, "project.create")) {
        return fail("forbidden", "your role in this workspace cannot create projects");
      }

      // A project with no repository has no URL to fall back on, so the name
      // is the only thing that can supply one and the command is refused
      // without it.
      const name = command.name?.trim() || (command.repoUrl ? deriveName(command.repoUrl) : "");
      if (!name) {
        return fail(
          "invalid",
          command.repoUrl
            ? "could not derive a project name from the repository URL"
            : "a project with no repository needs a name",
        );
      }

      const mode = command.mode ?? "development";
      if (command.database && mode !== "development") {
        return fail("invalid", "only a development project can have a database");
      }
      if (command.framework) {
        if (mode !== "development") return fail("invalid", "only a development project can have a framework profile");
        const error = frameworkChoiceError(command.framework.id, command.framework.options);
        if (error) return fail("invalid", error);
      }

      return ok([
        {
          type: "project.created",
          projectId: ctx.newId(),
          workspaceId: state.workspace.id,
          hash: ctx.newHash(),
          name,
          // Null rather than absent: "this project has no remote" is the
          // fact the clone reactor reads to start one instead of fetching it.
          repoUrl: command.repoUrl ?? null,
          defaultBranch: command.branch ?? "main",
          mode,
          database: command.database ?? null,
          sessionBranches: command.sessionBranches ?? true,
          ...(command.syncTarget ? { syncTarget: true } : {}),
          ...(command.homeNodeId ? { homeNodeId: command.homeNodeId } : {}),
          ...(command.gitAccountId ? { gitAccountId: command.gitAccountId } : {}),
          ...(command.framework ? { framework: command.framework } : {}),
          ...(ctx.serverNodeId ? { nodeId: ctx.serverNodeId } : {}),
        },
      ]);
    }

    case "project.framework_set": {
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      if (command.framework) {
        const error = frameworkChoiceError(command.framework.id, command.framework.options);
        if (error) return fail("invalid", error);
      }
      // A starter is made only at creation, into an empty folder.
      const framework = command.framework ? { id: command.framework.id, options: command.framework.options } : null;
      return ok([{ type: "project.framework_changed", projectId: project.value.id, framework }]);
    }

    case "project.start": {
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;

      // Already where we want to be, or already on the way. Emitting a second
      // `creating` would make the reactor start a duplicate container.
      if (project.value.containerState === "running") return ok([]);
      if (project.value.containerState === "creating") return ok([]);

      return ok([
        { type: "container.state_changed", projectId: project.value.id, state: "creating" },
      ]);
    }

    case "project.stop": {
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      if (project.value.containerState === "stopped" || project.value.containerState === "absent") {
        return ok([]);
      }
      return ok([
        { type: "container.state_changed", projectId: project.value.id, state: "stopped" },
      ]);
    }

    case "project.delete": {
      const project = requireProject(state, ctx, "workspace.manage");
      if ("error" in project) return project.decision;
      return ok([
        { type: "container.state_changed", projectId: project.value.id, state: "absent" },
      ]);
    }

    // -- Threads -------------------------------------------------------------

    case "thread.create": {
      const project = requireProject(state, ctx, "session.create");
      if ("error" in project) return project.decision;

      const hash = ctx.newHash();
      if (command.delegationId && !ctx.internal) return fail("forbidden", "only the server starts a session for another machine's work");
      if (command.place && !ctx.internal) return fail("forbidden", "only the server starts a session on a person's computer");
      // Its folder is not on this server: nothing could work in it here.
      if (project.value.elsewhere && !command.place) return fail("conflict", "this project is on a computer: start a session that runs there");
      if (command.arriving && !command.delegationId) return fail("invalid", "only a session that is being moved here arrives");
      if ((command.role || command.orchestratorThreadId) && !ctx.internal) return fail("forbidden", "only the server starts an Orchestrator or its staff");
      if (command.role && (command.parentThreadId || command.worktreeOf || command.baseBranch || command.orchestratorThreadId)) return fail("invalid", "an Orchestrator works in the project's own folder and changes nothing there");
      if (command.orchestratorThreadId && (command.parentThreadId || command.worktreeOf || !command.baseBranch || !command.ownFolder)) return fail("invalid", "a staff session needs a folder and a branch of its own");
      if (command.readOnly && !command.parentThreadId && !command.delegationId) return fail("invalid", "only a subagent's session is read-only");
      if (command.parentThreadId) {
        // A subagent's session (`ucch_agent`): only the server starts one,
        // in its parent's folder, and a subagent does not start its own.
        if (!ctx.internal) return fail("forbidden", "only the server starts a subagent's session");
        if (command.baseBranch || (command.worktreeOf && command.worktreeOf !== command.parentThreadId)) {
          return fail("invalid", "a subagent's session works in its parent's folder");
        }
        const parent = requireThread(state, ctx, "session.create");
        if ("error" in parent) return parent.decision;
        if (parent.value.parentThreadId) return fail("invalid", "a subagent cannot start subagents of its own");
        const refused = worktreeRefusal(parent.value) ?? (command.profileId ? profileRefusal(state, command.profileId, ctx.userId) : null);
        if (refused) return refused;
        const tree = parent.value.branch && parent.value.worktreeState === "ready";
        // On another server there is no parent's folder to share: a clone of
        // its own, from the parent's work (`nodes/repo-transfer.ts`).
        if (ctx.serverNodeId) {
          const profile = command.profileId ?? parent.value.profileId;
          return ok([
            {
              type: "thread.created",
              threadId: ctx.newId(),
              projectId: project.value.id,
              title: command.title?.trim() || "Subagent",
              createdByUserId: ctx.userId,
              credentialSource: "member",
              hash,
              parentThreadId: parent.value.id,
              baseBranch: parent.value.branch ?? project.value.defaultBranch ?? "main",
              branch: sessionBranch(hash),
              nodeId: ctx.serverNodeId,
              ...(command.readOnly ? { readOnly: true as const } : {}),
              ...(profile ? { profileId: profile } : {}),
            },
          ]);
        }
        // It bills the account its parent runs on, unless that one is spent.
        const profileId = command.profileId ?? parent.value.profileId;
        return ok([
          {
            type: "thread.created",
            threadId: ctx.newId(),
            projectId: project.value.id,
            title: command.title?.trim() || "Subagent",
            createdByUserId: ctx.userId,
            credentialSource: "member",
            hash,
            worktreeOf: parent.value.id,
            parentThreadId: parent.value.id,
            ...(command.readOnly ? { readOnly: true as const } : {}),
            ...(profileId ? { profileId } : {}),
            ...(tree
              ? {
                  ...(parent.value.baseBranch ? { baseBranch: parent.value.baseBranch } : {}),
                  branch: parent.value.branch!,
                  treeHash: parent.value.treeHash ?? parent.value.hash!,
                  ...(parent.value.nodeId ? { nodeId: parent.value.nodeId } : {}),
                }
              : {}),
          },
        ]);
      }
      if (command.worktreeOf) {
        // In another thread's folder (solution §5.4): the engine loaded it
        // as the command's thread, and it has to be this project's.
        if (command.baseBranch) return fail("invalid", "a thread made in another's worktree cannot fork a branch of its own");
        const source = requireThread(state, ctx, "session.create");
        if ("error" in source) return source.decision;
        const refused = worktreeRefusal(source.value);
        if (refused) return refused;
        const tree = source.value.branch && source.value.worktreeState === "ready";
          if (command.profileId) {
          const refused = profileRefusal(state, command.profileId, ctx.userId);
          if (refused) return refused;
        }
        return ok([
          {
            type: "thread.created",
            threadId: ctx.newId(),
            projectId: project.value.id,
            title: command.title?.trim() || "Untitled",
            createdByUserId: ctx.userId,
            credentialSource: "member",
            hash,
            worktreeOf: source.value.id,
            // Its work carried on elsewhere is still its Orchestrator's.
            ...(source.value.orchestratorThreadId ? { orchestratorThreadId: source.value.orchestratorThreadId } : {}),
            ...(command.profileId ? { profileId: command.profileId } : {}),
            ...(tree
              ? {
                  ...(source.value.baseBranch ? { baseBranch: source.value.baseBranch } : {}),
                  branch: source.value.branch!,
                  treeHash: source.value.treeHash ?? source.value.hash!,
                  ...(source.value.nodeId ? { nodeId: source.value.nodeId } : {}),
                }
              : {}),
          },
        ]);
      }

      if (command.profileId) {
        const refused = profileRefusal(state, command.profileId, ctx.userId);
        if (refused) return refused;
      }
      const baseBranch = command.baseBranch ?? (command.place ? undefined : command.delegationId ? project.value.defaultBranch ?? "main" : ctx.serverNodeId ? project.value.defaultBranch : undefined);
      if (ctx.serverNodeId && !baseBranch) {
        return fail("invalid", "a session on another server needs a base branch to start from");
      }
      return ok([
        {
          type: "thread.created",
          threadId: ctx.newId(),
          projectId: project.value.id,
          title: command.title?.trim() || "Untitled",
          createdByUserId: ctx.userId,
          credentialSource: "member",
          hash,
          ...(command.role ? { role: command.role } : {}),
          ...(command.orchestratorThreadId ? { orchestratorThreadId: command.orchestratorThreadId } : {}),
          ...(command.profileId ? { profileId: command.profileId } : {}),
          // A parallel session: its own worktree, on its own branch, so two
          // sessions forked from the same base never share a checkout --
          // unless the project commits straight to its base, when the
          // session works in the project's checkout like the first one does.
          // On another server it always has a branch: the clone is its own.
          // So has another machine's work, wherever it runs.
          ...(command.delegationId ? { delegationId: command.delegationId, ...(command.readOnly ? { readOnly: true as const } : {}), ...(command.arriving ? { arriving: true as const } : {}), ...(command.place ? { place: true as const } : {}) } : {}),
          ...(baseBranch && (project.value.sessionBranches !== false || (command.ownFolder && !state.workspace?.skills) || ctx.serverNodeId || command.delegationId)
            ? { baseBranch, branch: sessionBranch(hash) }
            : {}),
          ...(ctx.serverNodeId ? { nodeId: ctx.serverNodeId } : {}),
        },
      ]);
    }

    case "thread.agent_message": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (!ctx.internal) return fail("forbidden", "only a running agent can send an agent message");
      // Any session of the same workspace: in a session workspace each
      // session is its own project, and they still talk to one another.
      const sameWorkspace = state.messageSource?.projectId === thread.value.projectId ||
        (Boolean(state.messageSource?.workspaceId) && state.messageSource?.workspaceId === state.project?.workspaceId);
      if (!state.messageSource || state.messageSource.id !== command.fromThreadId || !sameWorkspace) {
        return fail("not_found", "source session not found in this workspace");
      }
      return ok([{ type: "agent.session_message", threadId: command.threadId, fromThreadId: command.fromThreadId,
        messageId: ctx.newId(), fromHash: state.messageSource.hash, credentialUserId: ctx.userId, text: command.text, depth: command.depth, ...(command.replyTo ? { replyTo: command.replyTo } : {}) }]);
    }

    case "thread.send": {
      if (command.agentMessageIds && !ctx.internal) return fail("forbidden", "agent delivery is server-only");
      if ((command.peerReviewId || command.reviewer) && !ctx.internal) return fail("forbidden", "a review's fix is server-only");
      if (command.run && !ctx.internal) return fail("forbidden", "only the server opens a run's session");
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;

      // A follow-up to a built-in subagent goes through the parent harness
      // that runs it: Codex's workers, or a Claude Code agent with the
      // handle it is continued by. A `ucch_agent` one has a session of its own.
      const follow = command.subagentId ? state.subagent : undefined;
      const followable = follow !== undefined && follow.id === command.subagentId && !follow.childThreadId && (
        (follow.provider === "codex" && thread.value.provider === "codex") ||
        (!follow.provider && Boolean(follow.resumeHandle) && thread.value.provider === "claude"));
      if (command.subagentId && !followable) {
        return fail("invalid", "This native subagent is not available for follow-up in this session.");
      }
      if (command.subagentId && (command.mode || command.plan)) return fail("invalid", "A subagent follow-up uses its existing task mode");

      if (command.subagentId && thread.value.credentialUserId !== ctx.userId) {
        return fail("forbidden", "only the account that ran this turn can follow up with its provider worker");
      }

      // The first answer claims the thread, and its turn is then the newest.
      if (command.answersTurnId && (thread.value.newestTurnId !== command.answersTurnId || (thread.value.status !== "idle" && thread.value.status !== "error"))) {
        return fail("conflict", "this was answered already");
      }

      // One turn at a time per thread. Queueing a second would interleave two
      // agents editing the same working tree. A `queued` thread has a message
      // whose turn is about to open; the `user.message` projection is what
      // closes the race between two sends that both read `idle`.
      if (
        thread.value.status === "queued" ||
        thread.value.status === "running" ||
        thread.value.status === "cancelling"
      ) {
        return fail("conflict", "this thread already has a turn in progress");
      }
      if (thread.value.status === "paused") {
        return fail("conflict", "this session's turn is paused while the server is at its resource limit; it continues by itself, or press Resume now");
      }

      // A session's turn runs in its worktree. Until that exists the agent
      // would land in the project's main folder, on somebody else's branch.
      const unready = worktreeRefusal(thread.value);
      if (unready) return unready;

      // A CLI provider's session belongs to that provider: Claude Code cannot
      // resume a Codex rollout, and the native loop cannot see either. A
      // thread that has run is bound, and switching means a new thread.
      //
      // "Custom" is one choice whichever runtime serves it: with OMP_ENABLED
      // a thread asked for on the native loop is bound to OMP instead
      // (`resolveProvider`), and a composer that has not reloaded still asks
      // for `native`. That is no switch, and the binding is what runs.
      const custom = command.provider === "native" && thread.value.provider === "omp";
      if (command.provider && thread.value.provider && command.provider !== thread.value.provider && !custom) {
        return fail(
          "conflict",
          `this thread runs on ${thread.value.provider}; start a new thread to switch provider`,
        );
      }

      // Antigravity runs for its pilot user alone, and a session it started
      // is resumed only under the login that started it (plan11).
      if (command.provider === "antigravity" || thread.value.provider === "antigravity") {
        const refused = antigravityRefusal(ctx);
        if (refused) return refused;
        if (thread.value.credentialUserId && thread.value.providerSessionId && thread.value.credentialUserId !== ctx.userId) {
          return fail("forbidden", "Only the account that started this Antigravity session can continue it.");
        }
        if (thread.value.role === "orchestrator") return fail("invalid", "Antigravity cannot be held to read-only, so the Orchestrator does not run on it; pick another harness.");
        // UCCH cannot hold `agy` to read-only, so a plan draft does not run on it.
        if (command.plan === "draft") return fail("invalid", "Antigravity cannot run a read-only plan draft; pick another harness to plan.");
        if (command.subagentId) return fail("invalid", "Antigravity has no subagents to follow up with.");
      }

      // What a person typed; a message the server sends quotes no one.
      const asked = ctx.internal ? null : parseDirectives(command.text);
      if (asked?.ranges.length) {
        if (thread.value.parentThreadId) return fail("invalid", "Reviewer and Council run from the main session");
        if (command.subagentId) return fail("invalid", "A subagent follow-up cannot start a Reviewer or a Council");
        if (asked.errors[0]) return fail("invalid", asked.errors[0].message);
        if (asked.reviewer?.previous) return reviewRequested(state, thread.value.id, asked.reviewer, ctx);
      }
      const reviewer = command.reviewer ?? asked?.reviewer;
      const directives = {
        ...(reviewer ? { reviewer } : {}),
        ...(asked?.council ? { council: asked.council } : {}),
      };

      // A run's session (plan15 L1): a new index opens with this message, in
      // its transaction; the open session's own index carries it on. Any
      // message on a waiting run's thread takes it out of waiting.
      const runEvents: DomainEvent[] = [];
      const run = state.run && state.run.threadId === thread.value.id ? state.run : undefined;
      if (command.run) {
        if (!run || run.id !== command.run.runId) return fail("conflict", "this run is not live any more");
        if (run.status === "paused") return fail("conflict", "this run is paused");
        if (command.run.index <= run.sessionIndex && !(command.run.index === run.sessionIndex && run.sessionOpen)) {
          return fail("conflict", `run session ${command.run.index} has already run`);
        }
      }
      if (run?.status === "waiting") runEvents.push({ type: "run.resumed", threadId: thread.value.id, runId: run.id, at: ctx.now.toISOString() });
      const opens = command.run && run && command.run.index > run.sessionIndex ? command.run : undefined;

      return ok([
        ...runEvents,
        {
          type: "user.message",
          threadId: thread.value.id,
          credentialUserId: ctx.userId,
          text: asked?.ranges.length ? asked.text : command.text,
          ...(reviewer || asked?.council ? { directives } : {}),
          ...(command.peerReviewId ? { peerReviewId: command.peerReviewId } : {}),
          ...(command.subagentId ? { subagentId: command.subagentId } : {}),
          ...(command.subagentId && follow?.provider !== "codex" && follow?.resumeHandle ? { subagentHandle: follow.resumeHandle } : {}),
          ...(command.agentMessageIds ? { agentMessageIds: command.agentMessageIds } : {}),
          // Only when there are some: an ordinary message keeps the shape it
          // has always had, and so does the log.
          ...(command.images?.length ? { images: command.images } : {}),
          // A plan turn is a coding turn: its stage, not a pipeline mode.
          ...(command.plan ? { plan: command.plan } : command.mode ? { mode: command.mode } : {}),
        },
        ...(opens
          ? [{ type: "run.session_started" as const, threadId: thread.value.id, runId: opens.runId, index: opens.index, turnId: ctx.newId(), at: ctx.now.toISOString() }]
          : []),
      ]);
    }

    // -- Runs (plan15 L1) ----------------------------------------------------

    case "run.start": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (thread.value.parentThreadId) return fail("invalid", "A run starts from a main session, not a subagent's");
      if (state.run && state.run.threadId === thread.value.id) return fail("conflict", "this session already has a run; stop it first");
      const unready = worktreeRefusal(thread.value);
      if (unready) return unready;
      const budget: RunBudget = { ...DEFAULT_RUN_BUDGET, ...command.budget };
      return ok([
        {
          type: "run.started",
          threadId: thread.value.id,
          runId: command.runId ?? ctx.newId(),
          goal: command.goal,
          budget,
          contextPolicy: command.contextPolicy ?? "auto",
          evaluate: command.evaluate ?? "end",
          autoApprove: command.autoApprove === true,
          createdByUserId: ctx.userId,
          at: ctx.now.toISOString(),
        },
      ]);
    }

    case "run.pause":
    case "run.resume":
    case "run.stop":
    case "run.extend":
    case "run.features_decide":
    case "run.feature_settle": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      const run = state.run;
      if (!run || run.id !== command.runId || run.threadId !== thread.value.id) return fail("not_found", "run not found");
      const live = run.status === "planning" || run.status === "running" || run.status === "waiting" || run.status === "paused";
      if (!live) return fail("conflict", "this run has ended");
      const base = { threadId: thread.value.id, runId: run.id, at: ctx.now.toISOString() };
      switch (command.type) {
        case "run.pause":
          return run.status === "paused" ? ok([]) : ok([{ type: "run.paused", ...base }]);
        case "run.resume":
          if (run.status !== "paused" && run.status !== "waiting") return fail("conflict", "this run is not paused or waiting");
          return ok([{ type: "run.resumed", ...base }]);
        case "run.stop":
          return ok([{ type: "run.finished", ...base, status: "stopped", summary: "Stopped by the person." }]);
        case "run.extend": {
          if (!command.addHours && !command.addUsd && !command.addSessions) return fail("invalid", "extend the hours, the dollars or the sessions");
          const budget: RunBudget = {
            maxHours: run.budget.maxHours + (command.addHours ?? 0),
            // No cap stays no cap; a cap grows by what was added.
            maxUsd: run.budget.maxUsd === null ? null : run.budget.maxUsd + (command.addUsd ?? 0),
            maxSessions: run.budget.maxSessions + (command.addSessions ?? 0),
          };
          const events: DomainEvent[] = [{ type: "run.budget_extended", ...base, budget }];
          if (run.status === "waiting" && run.waitReason === "budget") events.push({ type: "run.resumed", ...base });
          return ok(events);
        }
        case "run.feature_settle":
          // The list is the driver's to change: it applies this in the run's order (`RunDriver.react`).
          return ok([]);
        case "run.features_decide": {
          const proposal = run.pendingProposals.find((candidate) => candidate.proposalId === command.proposalId);
          if (!proposal) return fail("conflict", "this proposal has been answered already");
          return ok([
            { type: "run.features_decided", ...base, proposalId: proposal.proposalId, approved: command.approve, changes: command.changes ?? proposal.changes },
          ]);
        }
      }
    }

    case "thread.peer_review": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (thread.value.parentThreadId) return fail("invalid", "Reviewer and Council run from the main session");
      if (thread.value.status !== "idle" && thread.value.status !== "error") {
        return fail("conflict", "wait for the answer to finish");
      }
      if (command.turnId && state.turn?.threadId !== thread.value.id) return fail("not_found", "turn not found on this thread");
      return reviewRequested(
        state,
        thread.value.id,
        { models: command.models ?? [], fix: command.fix ?? false, previous: true },
        ctx,
        command.turnId,
      );
    }

    case "thread.peer_review_fix": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      const review = state.deliberation;
      if (!review || review.threadId !== thread.value.id || review.kind !== "peer_review") {
        return fail("not_found", "review not found on this thread");
      }
      if (review.status === "running") return fail("conflict", "the review is still running");
      if (!review.fixable) return fail("invalid", "this review found nothing to fix");
      if (thread.value.status !== "idle" && thread.value.status !== "error") {
        return fail("conflict", "this thread already has a turn in progress");
      }
      // The reactor sends it: the message is made of the review's findings,
      // and goes out on the model the thread last ran on.
      return ok([]);
    }

    case "thread.deliberation_cancel": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (!state.deliberation || state.deliberation.threadId !== thread.value.id) {
        return fail("not_found", "review or council not found on this thread");
      }
      if (state.deliberation.status !== "running") return fail("conflict", "it is already over");
      return ok([]);
    }

    case "thread.update": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      const { title, pinned, archived, design } = command;
      if (title === undefined && pinned === undefined && archived === undefined && design === undefined) {
        return fail("invalid", "nothing to change");
      }
      if (archived && thread.value.role === "orchestrator") return fail("conflict", "a project keeps its Orchestrator; move the project to Archive instead");
      return ok([
        {
          type: "thread.updated",
          threadId: thread.value.id,
          ...(title !== undefined ? { title } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          ...(archived !== undefined ? { archived } : {}),
          ...(design !== undefined ? { design } : {}),
        },
      ]);
    }

    case "thread.cancel": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (thread.value.status !== "running" && thread.value.status !== "paused" && thread.value.status !== "queued" && !thread.value.hasActiveChildren) {
        return fail("conflict", "no turn is running on this thread");
      }
      // The turn is not over yet -- the reactor aborts the run in flight and
      // the loop closes it with `agent.turn_completed`, or, if it had not
      // opened, with `turn.dequeued`. This records only that stopping was
      // asked for, which is what moves the thread to `cancelling` and keeps a
      // second message out until the loop unwinds.
      return ok([{ type: "thread.cancel_requested", threadId: thread.value.id }]);
    }

    case "thread.steer": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      // Only a turn in flight can be steered. `cancelling` is still one: the
      // stop wins, and the reactor hands the message back to the composer.
      if (!["queued", "running", "paused", "cancelling"].includes(thread.value.status)) {
        return fail("conflict", "no turn in progress");
      }
      const payer = thread.value.queuedCredentialUserId ?? thread.value.credentialUserId;
      if (payer !== ctx.userId) {
        return fail("conflict", "wait for the active turn to finish before sending a message on your subscription");
      }
      return ok([{
        type: "user.steered",
        threadId: thread.value.id,
        messageId: ctx.newId(),
        text: command.text,
      }]);
    }

    case "thread.aside": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      // Nothing is recorded: the reactor answers it on the side.
      return ok([]);
    }

    case "thread.permission_reply": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (thread.value.status !== "running") {
        return fail("conflict", "no turn is waiting on this thread");
      }
      // An Antigravity approval is the pilot's own: only the account whose
      // turn is running answers it (plan11). The reactor checks the request
      // id belongs to that turn.
      if (thread.value.provider === "antigravity") {
        const refused = antigravityRefusal(ctx);
        if (refused) return refused;
        if (thread.value.credentialUserId !== ctx.userId) {
          return fail("forbidden", "Only the account running this Antigravity turn can answer its approvals.");
        }
      }
      // Nothing to record here: the CLI's stream carries the resolution as
      // `agent.permission_resolved` once the answer has actually reached
      // it, in order with the tool result that follows. The reactor is
      // handed the command and does the delivering.
      return ok([]);
    }

    case "thread.revert": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (thread.value.status === "running" || thread.value.status === "paused" || thread.value.status === "queued") {
        return fail("conflict", "cannot revert while a turn is running");
      }

      const turn = state.turn;
      if (!turn || turn.threadId !== thread.value.id) {
        return fail("not_found", "turn not found on this thread");
      }
      if (turn.revertedAt) return fail("conflict", "this turn has already been reverted");
      // Without a `before` checkpoint there is no tree to restore, and
      // reverting the chat alone would leave the files ahead of the thread.
      if (!turn.checkpointBefore) {
        return fail("conflict", "this turn has no checkpoint to revert to");
      }

      return ok([
        {
          type: "checkpoint.reverted",
          threadId: thread.value.id,
          turnId: turn.id,
          commitSha: turn.checkpointBefore,
        },
      ]);
    }

    case "thread.fork": {
      const thread = requireThread(state, ctx, "session.create");
      if ("error" in thread) return thread.decision;
      const turn = state.turn;
      if (!turn || turn.threadId !== thread.value.id) {
        return fail("not_found", "turn not found on this thread");
      }

      return ok([
        {
          type: "thread.created",
          threadId: ctx.newId(),
          projectId: thread.value.projectId,
          title: "Fork",
          hash: ctx.newHash(),
          createdByUserId: ctx.userId,
          credentialSource: "member",
        },
      ]);
    }

    case "thread.clear_context": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      // The running turn owns the session until it ends.
      if (thread.value.status !== "idle" && thread.value.status !== "error") {
        return fail("conflict", "this thread is busy; wait for the agent to finish, or stop it, first");
      }
      return ok([{ type: "thread.context_cleared", threadId: thread.value.id }]);
    }

    case "thread.compact":
    case "thread.handoff": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      if (command.type === "thread.compact" && command.idle && !ctx.internal) {
        return fail("forbidden", "only the server compacts an idle session");
      }
      if (command.type === "thread.handoff" && command.fallback && !ctx.internal) {
        return fail("forbidden", "only the server falls back to a handover");
      }
      const provider = thread.value.provider;
      const cli = provider === "claude" || provider === "codex";
      // The server's own handover past the line is a compaction in the same
      // session on every CLI (plan2 §3.2): the provider's session stays the
      // source of truth, and a new session is the fallback only.
      const auto = command.type === "thread.handoff" && command.auto === true;
      const method = command.type === "thread.compact" || (auto && !command.fallback && (cli || provider === "omp")) ? "compact" : "handoff";
      // The session is the running turn's while it runs: a second process
      // on it would write the same session file.
      const busy = thread.value.status !== "idle" && thread.value.status !== "error";
      // A handover on any harness but OMP: the server writes the brief from
      // the log and the thread's next turn opens a fresh session with it,
      // as a harness switch does -- only to the harness it is already on.
      // It sends nothing itself: the person's next message is that turn.
      if (method === "handoff" && provider && provider !== "omp") {
        if (busy) return fail("conflict", "this thread is busy; wait for the agent to finish, or stop it, first");
        const unready = worktreeRefusal(thread.value);
        if (unready) return unready;
        return ok([
          {
            type: "thread.harness_switch_requested",
            threadId: thread.value.id,
            fromProvider: provider,
            targetProvider: provider,
            ...(command.focus ? { focus: command.focus } : {}),
            reason: "context",
            ...(auto ? { auto: true } : {}),
          },
        ]);
      }
      // Compacting is the session's own: OMP's command, Claude Code's
      // `/compact`, Codex's `thread/compact/start`. The native loop folds its
      // own context mid-turn, and a thread that has never run has nothing to
      // fold yet (solution §5.3).
      if (provider !== "omp" && !(cli && thread.value.providerSessionId)) {
        return fail(
          "conflict",
          provider === "native"
            ? "this thread runs on the built-in agent, which manages its own context"
            : "this thread has no conversation to compact yet",
        );
      }
      if (busy) return fail("conflict", "this thread is busy; wait for the agent to finish, or stop it, first");
      return ok([
        {
          type: "thread.compaction_requested",
          threadId: thread.value.id,
          method,
          ...(command.focus ? { focus: command.focus } : {}),
          ...(auto ? { auto: true } : {}),
          ...(command.type === "thread.compact" && command.idle ? { idle: true } : {}),
        },
      ]);
    }

    case "thread.handoff_to": {
      // A new session, and a turn on it: both of what that takes.
      const thread = requireThread(state, ctx, "session.create");
      if ("error" in thread) return thread.decision;
      if (thread.value.parentThreadId) return fail("invalid", "a subagent's work goes back to its parent, not to a new session");
      if (thread.value.role === "orchestrator") return fail("invalid", "a project has one Orchestrator; switch its harness instead of handing it off");
      const writable = requireThread(state, ctx, "project.write");
      if ("error" in writable) return writable.decision;
      if (!thread.value.provider) return fail("conflict", "this thread has no conversation to hand off yet");
      if (command.targetProvider === "antigravity") {
        if (ctx.internal) return fail("forbidden", "an automatic handoff never moves to Antigravity");
        const refused = antigravityRefusal(ctx);
        if (refused) return refused;
      }
      // The brief is of the work so far: a turn still adding to it, or a
      // compaction folding it, would leave it out of date before it is sent.
      if (thread.value.status !== "idle" && thread.value.status !== "error") {
        return fail("conflict", "this thread is busy; wait for the agent to finish, or stop it, first");
      }
      const unready = worktreeRefusal(thread.value);
      if (unready) return unready;
      return ok([
        {
          type: "thread.handoff_requested",
          threadId: thread.value.id,
          targetProvider: command.targetProvider,
          ...(command.focus ? { focus: command.focus } : {}),
          ...(command.message ? { message: command.message } : {}),
          ...(command.reason ? { reason: command.reason } : {}),
        },
      ]);
    }

    case "thread.switch_harness": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      // A subagent's harness is its parent's agent's choice, or the
      // person's answer to its limit card -- both the server's to make.
      if (thread.value.parentThreadId && !ctx.internal) {
        return fail("forbidden", "a subagent's harness is switched from its parent's session");
      }
      const from = thread.value.provider;
      if (!from) return fail("conflict", "this thread has not run yet; pick its harness in the composer instead");
      if (command.targetProvider === "antigravity" && thread.value.role === "orchestrator") return fail("invalid", "Antigravity cannot be held to read-only, so the Orchestrator does not run on it");
      if (command.targetProvider === "antigravity") {
        // Never the server's own choice: a pilot provider is picked by its person.
        if (command.auto || ctx.internal) return fail("forbidden", "an automatic switch never moves to Antigravity");
        const refused = antigravityRefusal(ctx);
        if (refused) return refused;
      }
      // Custom is one choice whichever runtime serves it (see `thread.send`).
      const custom = (p: ProviderId) => (p === "native" ? "omp" : p);
      const sameProvider = custom(command.targetProvider) === custom(from);
      if (sameProvider) {
        // Another account of the same provider. The server moves there by
        // itself only when a usage limit stopped the session, and only to an
        // account of the person's own (`profileRefusal`, below). Plan limits
        // assume one person's use of one account: it never does so to spread
        // the load, before a limit is hit.
        if (command.auto && command.reason !== "limit") {
          return fail("forbidden", "an automatic switch moves to another account of the same provider only at a usage limit");
        }
        if (!command.targetProfileId) return fail("conflict", `this thread already runs on ${from}`);
        const bound = thread.value.profileId ?? null;
        const onIt = state.profile?.current ?? (bound ? bound === command.targetProfileId : state.profile?.isDefault);
        if (onIt) {
          return fail("conflict", "this thread already runs on that account");
        }
      }
      if (command.targetProfileId) {
        const refused = profileRefusal(state, command.targetProfileId, ctx.userId, command.targetProvider);
        if (refused) return refused;
      }
      // The brief is of the work so far, as a handoff's is.
      if (thread.value.status !== "idle" && thread.value.status !== "error") {
        return fail("conflict", "this thread is busy; wait for the agent to finish, or stop it, first");
      }
      const unready = worktreeRefusal(thread.value);
      if (unready) return unready;
      return ok([
        {
          type: "thread.harness_switch_requested",
          threadId: thread.value.id,
          fromProvider: from,
          targetProvider: command.targetProvider,
          ...(command.model ? { model: command.model } : {}),
          ...(command.effort ? { effort: command.effort } : {}),
          ...(command.focus ? { focus: command.focus } : {}),
          ...(command.message ? { message: command.message } : {}),
          ...(command.reason ? { reason: command.reason } : {}),
          // Only when an account is named: a switch that names none leaves
          // the binding as it was, for when the session comes back.
          ...(thread.value.profileId ? { fromProfileId: thread.value.profileId } : {}),
          ...(command.targetProfileId ? { toProfileId: command.targetProfileId } : {}),
          ...(command.auto ? { auto: true } : {}),
        },
      ]);
    }

    case "thread.choice_reply": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      // Whether the card is still open is the reactor's to know: it holds
      // the open ones (a subagent's) or reads them from the log. What the
      // answer picks is recorded there, once it is acted on.
      const refused = command.at ? resumeTimeRefusal(command.at, ctx.now) : null;
      return refused ?? ok([]);
    }

    case "thread.resume_update": {
      const thread = requireThread(state, ctx, "project.write");
      if ("error" in thread) return thread.decision;
      const resume = thread.value.scheduledResume;
      // Sent, cancelled or replaced since the caller last looked.
      if (!resume || resume.resumeId !== command.resumeId) return fail("conflict", "this session is not waiting to continue any more");
      if (command.at === null) {
        return ok([{ type: "thread.resume_cancelled", threadId: thread.value.id, resumeId: resume.resumeId }]);
      }
      const refused = resumeTimeRefusal(command.at, ctx.now);
      if (refused) return refused;
      return ok([
        { type: "thread.resume_scheduled", threadId: thread.value.id, ...resume, resumeId: ctx.newId(), at: command.at, scheduledBy: ctx.userId },
      ]);
    }

    // -- Terminals -----------------------------------------------------------
    //
    // Terminal traffic is a stream, not a fact worth persisting. These are
    // accepted and routed straight to the runtime; only `terminal.output` is
    // published, and it is transient.

    case "terminal.create": {
      const signIn = command.program === "claude-login" || command.program === "codex-login";
      if (!command.projectId) {
        // A sign-in opened from Settings: no project, since the login runs in
        // the account's credential folder. Anyone may sign in their own account.
        if (!signIn) return fail("invalid", "only a sign-in terminal opens without a project");
        return passthrough();
      }
      // The only one of the four that names a project, and so the only one
      // that can be checked against its members. The reactor holds the rest:
      // a session remembers who opened it, and refuses input from anyone
      // else.
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      if ((command.program === "command") !== (command.commandId !== undefined)) {
        return fail("invalid", "a command terminal names one command, and only a command terminal does");
      }
      if (command.profileId && command.program !== "claude-login" && command.program !== "codex-login") {
        return fail("invalid", "only a sign-in terminal names a subscription account");
      }
      return passthrough();
    }

    case "terminal.input":
    case "terminal.resize":
    case "terminal.close":
      return passthrough();

    // -- Files, git, previews -------------------------------------------------

    case "file.write": {
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      if (project.value.containerState !== "running") {
        return fail("conflict", "the project container is not running");
      }
      const path = normalizeWorkspacePath(command.path);
      if (!path) return fail("invalid", `path escapes the workspace: ${command.path}`);

      return ok([
        { type: "file.changed", projectId: project.value.id, path, change: "modified" },
      ]);
    }

    case "git.commit": {
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      if (project.value.containerState !== "running") {
        return fail("conflict", "the project container is not running");
      }
      // The commit sha is not knowable until git has written the object, so
      // `git.committed` is emitted by the reactor, not here.
      return ok([]);
    }

    case "git.push": {
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      if (project.value.containerState !== "running") {
        return fail("conflict", "the project container is not running");
      }
      return ok([]);
    }

    case "preview.publish": {
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      return ok([]);
    }

    case "preview.delete":
      // Names no project, so there is no owner to check it against, and no
      // reactor deletes anything. Refused until both exist.
      return fail("invalid", "deleting a preview is not supported");

    // -- Code review ---------------------------------------------------------

    case "review.run": {
      // Billed to the project as a turn is, so it takes what a turn takes.
      const project = requireProject(state, ctx, "project.write");
      if ("error" in project) return project.decision;
      if (command.threadId) {
        const thread = requireThread(state, ctx, "project.write");
        if ("error" in thread) return thread.decision;
        const unready = worktreeRefusal(thread.value);
        if (unready) return unready;
      }
      // The verdict is written by the reactor once OMP has given it.
      return ok([
        {
          type: "review.requested",
          projectId: project.value.id,
          reviewId: ctx.newId(),
          threadId: command.threadId ?? null,
          scope: command.scope,
          ref: command.ref ?? null,
          ...(command.focus?.trim() ? { focus: command.focus.trim() } : {}),
          requestedBy: ctx.userId,
        },
      ]);
    }
  }
}

// -- Helpers -----------------------------------------------------------------

type Required<T> = { value: T } | { error: true; decision: Decision };

/**
 * The caller's standing in the project's workspace. A non-member is told
 * not_found rather than forbidden: whether a project exists is itself
 * information they have no right to. A member whose role falls short is told
 * forbidden, since they can already see the project.
 */
function membershipFor(
  state: DecisionState,
  permission: WorkspacePermission,
  what: string,
): Decision | null {
  const membership =
    state.workspace && state.project && state.workspace.id === state.project.workspaceId
      ? state.workspace.membership
      : null;
  if (!membership) return fail("not_found", `${what} not found`);
  if (!can(membership, permission)) {
    return fail("forbidden", `your role in this workspace does not allow this (${permission})`);
  }
  return null;
}

function requireProject(
  state: DecisionState,
  _ctx: DecisionContext,
  permission: WorkspacePermission,
): Required<ProjectSnapshot> {
  if (!state.project) return { error: true, decision: fail("not_found", "project not found") };
  const refused = membershipFor(state, permission, "project");
  if (refused) return { error: true, decision: refused };
  return { value: state.project };
}

/** Why a session's folder cannot be worked in yet, or null when it can. */
/**
 * Why a session may not run on the account a command names, or null when it
 * may: the account must exist, be `provider`'s when one is given, belong to
 * the subject the session bills -- the person who started it, or the
 * workspace under its subscription -- and fit the project's required
 * context.
 */
function profileRefusal(
  state: DecisionState,
  profileId: string,
  userId: string,
  provider?: string,
): Decision | null {
  const profile = state.profile;
  if (!profile || profile.id !== profileId) return fail("not_found", "that subscription account was not found");
  if (provider && profile.provider !== provider) return fail("invalid", `that account is not a ${provider} account`);
  if (profile.subject !== userId) return fail("forbidden", "choose a subscription account from your own settings");
  const required = state.project?.requiredContext;
  if (required && profile.context !== required) {
    return fail("forbidden", `this project runs only on ${required} accounts, and that one is tagged ${profile.context}`);
  }
  return null;
}

/** How far ahead a session may be told to wait: past a weekly limit, and within a timer's reach. */
const MAX_RESUME_MS = 14 * 24 * 60 * 60_000;

function resumeTimeRefusal(at: string, now: Date): Decision | null {
  return Date.parse(at) - now.getTime() > MAX_RESUME_MS ? fail("invalid", "pick a time within the next 14 days") : null;
}

function worktreeRefusal(thread: ThreadSnapshot): Decision | null {
  if (thread.worktreeState === "creating") return fail("conflict", "this session's worktree is still being created");
  if (thread.worktreeState === "error") {
    return fail("conflict", "this session's worktree could not be created; start a new session");
  }
  if (thread.worktreeState === "settled") {
    return fail("conflict", "this session was settled and its worktree removed; start a new session");
  }
  return null;
}

function requireThread(
  state: DecisionState,
  _ctx: DecisionContext,
  permission: WorkspacePermission,
): Required<ThreadSnapshot> {
  if (!state.thread) return { error: true, decision: fail("not_found", "thread not found") };
  // A thread is only as private as its project: without this, anyone holding
  // a thread id could cancel, revert, fork or answer permission prompts on it.
  if (!state.project || state.project.id !== state.thread.projectId) {
    return { error: true, decision: fail("not_found", "thread not found") };
  }
  const refused = membershipFor(state, permission, "thread");
  if (refused) return { error: true, decision: refused };
  return { value: state.thread };
}

/** `owner/repo.git` -> `repo`. */
function deriveName(repoUrl: string): string {
  const trimmed = repoUrl.replace(/\.git$/, "").replace(/\/+$/, "");
  const last = trimmed.split("/").pop() ?? "";
  return last.slice(0, 100);
}

/** A review that has no turn of its own: of an answer already given. */
function reviewRequested(
  state: DecisionState,
  threadId: string,
  directive: { models: string[]; fix: boolean; previous: boolean },
  ctx: DecisionContext,
  turnId?: string,
): Decision {
  if (state.reviewing) return fail("conflict", "a review of this session is already running");
  return ok([
    {
      type: "agent.peer_review_requested",
      threadId,
      deliberationId: ctx.newId(),
      directive,
      ...(turnId ? { turnId } : {}),
    },
  ]);
}
