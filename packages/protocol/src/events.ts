import { FAILURE_CATEGORIES } from "./failure.js";
import { z } from "zod";
import { DelegationAccess, DelegationState } from "./delegation.js";
import { ProjectDatabase } from "./database.js";
import { FileDiff } from "./file-diff.js";
import { MessageKnowledge } from "./knowledge.js";
import { BranchName, PreviewHash, ProjectHash, ThreadHash } from "./ids.js";
import { COUNCIL_MAX, COUNCIL_MAX_ROUNDS, COUNCIL_MIN, PEER_REVIEW_MAX_REVIEWERS, PROJECT_MODES } from "./plain.js";
import type { ProjectTask } from "./tasks.js";
import { FrameworkChoiceSchema } from "./framework-file.js";
import {
  RunBudget,
  RunContextPolicy,
  RunCriterion,
  RunEvaluate,
  RunEvaluationScope,
  RunFeature,
  RunFeatureChange,
  RunFeatureId,
  RunProposalSource,
  RunSessionOutcome,
  RunSpent,
  RunWaitReason,
} from "./runs.js";

/** A row carried whole in an event: checked only for being an object, its type is the server's. */
const isRecord = (value: unknown): boolean => typeof value === "object" && value !== null;

/**
 * The append-only session log.
 *
 * Scope: this log records *project activity* -- containers, agent turns,
 * files, ports, git, previews. Identity and organisation (users, sessions,
 * workspaces) are plain state and are not event-sourced, which is why every
 * event here carries a project. That boundary is deliberate: replaying the
 * log rebuilds what happened inside projects, not who exists.
 *
 * Every event the agent loop, the container runtime, and the user produce is
 * appended here in order. Every other table in the database is a projection
 * that can be rebuilt by replaying this stream, which is what makes threads
 * resumable, forkable, and replayable.
 *
 * Events are immutable. To correct state, append a new event -- never rewrite
 * a past one.
 */

// -- Project and container lifecycle ----------------------------------------

/**
 * What a project is for. Stored and shown; nothing behaves differently by it
 * yet, except that only a development project may ask for a database.
 */
export const ProjectMode = z.enum(PROJECT_MODES);
export type ProjectMode = z.infer<typeof ProjectMode>;

export const ContainerState = z.enum(["absent", "creating", "running", "stopped", "error"]);
export type ContainerState = z.infer<typeof ContainerState>;

const ProjectCreated = z.object({
  type: z.literal("project.created"),
  projectId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  hash: ProjectHash,
  name: z.string(),
  /**
   * Null for a project started empty, which has no remote to clone and
   * nothing to push to until somebody adds one.
   *
   * Nullable rather than optional so the absence is recorded rather than
   * merely missing, and so every event written since this existed says which
   * kind of project it opened.
   */
  repoUrl: z.string().url().nullable(),
  defaultBranch: z.string(),
  /** Absent on events written before modes existed, which read as development. */
  mode: ProjectMode.optional(),
  /** The development database the clone reactor creates for it, if any. */
  database: ProjectDatabase.nullable().optional(),
  /** Each session on a branch of its own; absent (older events) reads as true. */
  sessionBranches: z.boolean().optional(),
  /** A native sync destination receives its README from the device. */
  syncTarget: z.boolean().optional(),
  /** The owner's git account to authenticate with. Absent: whichever matches the URL. */
  gitAccountId: z.string().uuid().optional(),
  /** The framework profile to set up (plan3); absent on older events and for "auto-detect". */
  framework: FrameworkChoiceSchema.optional(),
  /** The server it was put on by itself. Absent: its workspace's. */
  nodeId: z.string().optional(),
  /** The person's own computer whose folder it is: nothing of it is on this server. */
  homeNodeId: z.string().optional(),
});

const ProjectCloned = z.object({
  type: z.literal("project.cloned"),
  projectId: z.string().uuid(),
  headSha: z.string(),
  stack: z.string(),
  /**
   * The branch the clone actually checked out: the project's base branch
   * from here on. Differs from `project.created`'s `defaultBranch` when that
   * one did not exist and the clone fell back to the remote's own HEAD.
   * Absent on events older than the field.
   */
  branch: z.string().optional(),
  /**
   * Set when the project asked for a database and creating it failed. The
   * project itself is fine; the database is what is missing.
   */
  databaseError: z.string().optional(),
  /** The framework's starter project could not be made; the project opens without it. */
  scaffoldError: z.string().optional(),
  /** The framework chosen does not look like the repository's ("Repository looks like Laravel"). */
  frameworkWarning: z.string().optional(),
});

/**
 * A project's framework profile chosen or changed after creation (plan3
 * §3.6), or the auto-detect offer dismissed (`framework: null`). The
 * framework reactor applies it to `.agent/`; the files are the record.
 */
const ProjectFrameworkChanged = z.object({
  type: z.literal("project.framework_changed"),
  projectId: z.string().uuid(),
  framework: FrameworkChoiceSchema.nullable(),
});

/**
 * The stack looked at again after the clone, and found to have changed: a
 * project that grew a framework, or moved to another language. Checked every
 * few turns by the agent service; only a change is recorded.
 */
const ProjectStackDetected = z.object({
  type: z.literal("project.stack_detected"),
  projectId: z.string().uuid(),
  stack: z.string(),
});

const ContainerStateChanged = z.object({
  type: z.literal("container.state_changed"),
  projectId: z.string().uuid(),
  state: ContainerState,
  error: z.string().optional(),
});

// -- Threads and user input --------------------------------------------------

const ThreadCreated = z.object({
  type: z.literal("thread.created"),
  threadId: z.string().uuid(),
  projectId: z.string().uuid(),
  title: z.string(),
  /** Absent on threads created before workspaces had members. */
  createdByUserId: z.string().uuid().optional(),
  credentialSource: z.enum(["member", "workspace"]).optional(),
  /** The session's web address. Absent on threads created before it had one. */
  hash: ThreadHash.optional(),
  /**
   * Set together for a project session that works in its own worktree:
   * `branch` is created from `baseBranch` by `WorktreeReactor`.
   */
  baseBranch: BranchName.optional(),
  branch: z.string().optional(),
  /**
   * A thread made to work in another's folder (`thread.create` with
   * `worktreeOf`): the thread it took it from, and -- when that is a
   * worktree -- the hash naming its folder. `baseBranch` and `branch` are
   * then that worktree's, and no worktree is made.
   */
  worktreeOf: z.string().uuid().optional(),
  treeHash: ThreadHash.optional(),
  /** A subagent's session (`thread.create` with `parentThreadId`): the thread whose agent started it. */
  parentThreadId: z.string().uuid().optional(),
  /** The subscription account its Claude Code or Codex turns sign in as. */
  profileId: z.string().uuid().optional(),
  /** A reviewer's or council member's session: no turn of it may change anything. */
  readOnly: z.literal(true).optional(),
  /** The server its folder is on, a clone of its own. Absent: the project's. */
  nodeId: z.string().optional(),
  /** Made for work another UCCH sent (plan17 D4): its folder is a clone made from the commits that came with it. */
  delegationId: z.string().uuid().optional(),
  /** It is being moved here from another UCCH, and cannot run until it has arrived. */
  arriving: z.literal(true).optional(),
  /** With `delegationId`: it works in the project itself, not in a clone of what was sent. */
  place: z.literal(true).optional(),
});

/** The session's worktree exists and is checked out on its branch. */
const ThreadWorktreeReady = z.object({
  type: z.literal("thread.worktree_ready"),
  threadId: z.string().uuid(),
});

/**
 * The session's folder is on another server from now on (plan17 D8): this
 * event is the switch. `nodeId` null: the project's own server.
 */
const ThreadMoved = z.object({
  type: z.literal("thread.moved"),
  threadId: z.string().uuid(),
  nodeId: z.string().max(64).nullable(),
  /** The folder's write fence there; the one before it is refused. */
  generation: z.number().int().positive(),
  /** The servers' names as they were, for the row in the chat. */
  from: z.string().max(200),
  to: z.string().max(200),
  /** The agent program's own transcript came along; false: its next session starts from a recap. */
  transcript: z.boolean(),
  /** Bytes of git-ignored files the person had copied too. */
  files: z.number().int().nonnegative().optional(),
  userId: z.string().uuid().nullable().optional(),
});

/**
 * Everything above this came with the session from another UCCH (plan17 D8),
 * or, with `copy`, from a session here it was copied from. The agent
 * program's own transcript did not: its next session starts from a recap.
 */
const ThreadArrived = z.object({
  type: z.literal("thread.arrived"),
  threadId: z.string().uuid(),
  from: z.string().max(200),
  copy: z.boolean().optional(),
});

/** `git worktree add` refused; the session cannot run until it is recreated. */
const ThreadWorktreeFailed = z.object({
  type: z.literal("thread.worktree_failed"),
  threadId: z.string().uuid(),
  error: z.string(),
});

/**
 * A session renamed, pinned or archived by hand. Only the fields present
 * changed. `archived` true sets the archive time to the event's own.
 */
const ThreadUpdated = z.object({
  type: z.literal("thread.updated"),
  threadId: z.string().uuid(),
  title: z.string().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  /** Designer mode turned on or off for the session: it stays until turned off. */
  design: z.boolean().optional(),
});

/**
 * A project session is gone: settled, or removed for having nothing in it.
 * Its thread, worktree and local branch are deleted; `pushedBranch` names
 * the branch its work was pushed to first, when it had any. Project-scoped,
 * since the thread it names no longer exists to carry it.
 */
const ThreadRemoved = z.object({
  type: z.literal("thread.removed"),
  projectId: z.string().uuid(),
  threadId: z.string().uuid(),
  hash: ThreadHash.optional(),
  pushedBranch: z.string().nullable(),
});

/**
 * A project session was settled: its branch merged into the project's base
 * branch (`state: "settled"`, `mergeCommitSha` set), or the merge stopped
 * on conflicts and was aborted (`state: "failed"`, `conflicts` listing the
 * paths). Either way the thread stays; a failed one keeps its worktree and
 * branch. Project-scoped, like `thread.removed`, since it is announced
 * rather than appended to the thread's log.
 */
const ThreadSettled = z.object({
  type: z.literal("thread.settled"),
  projectId: z.string().uuid(),
  threadId: z.string().uuid(),
  hash: ThreadHash.optional(),
  state: z.enum(["settled", "failed"]),
  baseBranch: z.string(),
  mergeCommitSha: z.string().nullable(),
  conflicts: z.array(z.string()),
  error: z.string().nullable(),
});

/**
 * One image a message showed the model.
 *
 * Carries the name and type beside the id so the record is self-describing.
 * Replay must not depend on a staging lookup: the bytes are swept on a TTL,
 * and a thread read back a week later still has to say what was attached
 * even when it can no longer show it.
 */
export const MessageImage = z.object({
  uploadId: z.string().min(1).max(200),
  name: z.string().max(400),
  type: z.string().max(200),
});
export type MessageImage = z.infer<typeof MessageImage>;

/**
 * The one way a message can ask for something other than a coding turn.
 *
 * An enum rather than a boolean per mode, so the modes cannot both be on:
 * `research` runs the research pipeline, `documentation` the document
 * pipeline -- read, edit, render and check PDF, DOCX and DOC files, and
 * `design` Designer mode -- posters and pages on the session's Design board
 * (`design.ts`).
 */
export const MessageMode = z.enum(["research", "documentation", "design"]);
export type MessageMode = z.infer<typeof MessageMode>;

/**
 * Plan mode (`plan-mode.ts`): `draft` plans without changing anything and
 * asks what it needs; `run` carries out the thread's newest proposed plan.
 */
export const PlanStage = z.enum(["draft", "run"]);
export type PlanStage = z.infer<typeof PlanStage>;

const AgentSessionMessage = z.object({
  type: z.literal("agent.session_message"),
  fromHash: z.string().nullable().optional(),
  credentialUserId: z.string().uuid().optional(),
  threadId: z.string().uuid(),
  messageId: z.string().uuid(),
  fromThreadId: z.string().uuid(),
  text: z.string(),
  replyTo: z.string().uuid().optional(),
  depth: z.number().int().nonnegative(),
});
const AgentSessionMessageSent = z.object({
  type: z.literal("agent.session_message_sent"), threadId: z.string().uuid(), messageId: z.string().uuid(),
  toThreadId: z.string().uuid(), toHash: z.string().nullable(), text: z.string(), depth: z.number().int().nonnegative(),
});
/**
 * The id a CLI continues one of its built-in subagents by (Claude Code's
 * `agentId`). Harness output, spliced into a prompt on a follow-up: a
 * plain token only.
 */
export const SubagentHandle = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const AgentMessageDelivered = z.object({
  type: z.literal("agent.message_delivered"),
  threadId: z.string().uuid(),
  messageIds: z.array(z.string().uuid()),
});
/** `@reviewer` and `@council` as the message asked for them (`agent-directives.ts`). */
export const ReviewerDirectiveSchema = z.object({
  models: z.array(z.string().max(100)).max(PEER_REVIEW_MAX_REVIEWERS),
  fix: z.boolean(),
  previous: z.boolean(),
});
export const CouncilDirectiveSchema = z.object({
  models: z.array(z.string().max(100)).max(COUNCIL_MAX),
  size: z.number().int().min(COUNCIL_MIN).max(COUNCIL_MAX).nullable(),
  rounds: z.number().int().min(0).max(COUNCIL_MAX_ROUNDS).nullable(),
  implement: z.boolean(),
});

const UserMessage = z.object({
  type: z.literal("user.message"),
  /** What the message asked for besides its answer; the mentions are gone from `text`. */
  directives: z.object({ reviewer: ReviewerDirectiveSchema.optional(), council: CouncilDirectiveSchema.optional() }).optional(),
  /** A fix turn the server sent from a review's findings: which review. */
  peerReviewId: z.string().uuid().optional(),
  subagentId: z.string().optional(),
  /** A follow-up to a CLI's built-in subagent: the id its harness resumes it by, from the subagent's own events (never the client). */
  subagentHandle: SubagentHandle.optional(),
  agentMessageIds: z.array(z.string().uuid()).optional(),
  threadId: z.string().uuid(),
  credentialUserId: z.string().uuid().optional(),
  text: z.string(),
  /**
   * Attachments the model is shown as pictures rather than described to.
   *
   * Optional, and absent on every message that has none: an ordinary message
   * is not reshaped by a feature it did not use, and neither is a log full
   * of them.
   */
  images: z.array(MessageImage).max(8).optional(),
  /**
   * Recorded on the event, not only on the command: the reactor reads the
   * event to start the turn, and the chat shows a reader which of their
   * messages asked for research. Absent on an ordinary message.
   */
  mode: MessageMode.optional(),
  /** Plan mode's stage, recorded for the same reason as `mode`. */
  plan: PlanStage.optional(),
});

/**
 * A message typed to steer the turn in flight (`thread.steer`). Part of the
 * conversation, so it is stored: the chat shows it where it was sent, and the
 * native loop folds it into the history of later turns as a user message.
 * Text only: pictures go with an ordinary message.
 * Whether the agent read it mid-turn or it went on as the next message is
 * `steer.delivered`; until then it is pending.
 */
const UserSteered = z.object({
  type: z.literal("user.steered"),
  threadId: z.string().uuid(),
  messageId: z.string().uuid(),
  text: z.string(),
});

/**
 * Where steering messages went. `live`: the running agent read them mid-turn.
 * `queued`: the harness could not take input while it worked, so they were
 * sent as the next message (whose own `user.message` carries their text).
 * `dropped`: the turn was stopped first, and they were handed back to the
 * composer instead of starting another turn.
 */
const SteerDelivered = z.object({
  type: z.literal("steer.delivered"),
  threadId: z.string().uuid(),
  messageIds: z.array(z.string().uuid()).min(1),
  mode: z.enum(["live", "queued", "dropped"]),
});

/** `/btw`'s answer. Transient: shown once, never part of the conversation. */
const AsideAnswered = z.object({
  type: z.literal("aside.answered"),
  threadId: z.string().uuid(),
  asideId: z.string().uuid(),
  question: z.string(),
  answer: z.string(),
});

const AsideFailed = z.object({
  type: z.literal("aside.failed"),
  threadId: z.string().uuid(),
  asideId: z.string().uuid(),
  question: z.string(),
  error: z.string(),
});

/**
 * A cancellation was asked for. The turn is not over at this point: the
 * reactor aborts the run in flight, and the loop still closes it with an
 * `agent.turn_completed` carrying `stopReason: "cancelled"`.
 *
 * It is recorded rather than left implicit because `threads.status` is a
 * projection: without an event, the `cancelling` state could not be rebuilt
 * by replaying the log, and a reader would see a thread sitting in `running`
 * with nothing explaining why the stream had stopped.
 */
const ThreadCancelRequested = z.object({
  type: z.literal("thread.cancel_requested"),
  threadId: z.string().uuid(),
});

/**
 * `thread.compact` or `thread.handoff` was accepted: the thread is busy
 * until `thread.compaction_finished`, which a short OMP process on its
 * session emits once OMP has answered (solution §5.3). No turn opens; what
 * it produced is a `context.injected` (`compaction`) with no turn.
 */
/**
 * The thread's context was emptied (`thread.clear_context`): the agent sees
 * nothing logged before this. Its provider's session is gone -- the next
 * turn opens a fresh one -- and the native loop replays only what follows.
 */
const ThreadContextCleared = z.object({
  type: z.literal("thread.context_cleared"),
  threadId: z.string().uuid(),
});

const ThreadCompactionRequested = z.object({
  type: z.literal("thread.compaction_requested"),
  threadId: z.string().uuid(),
  method: z.enum(["compact", "handoff"]),
  focus: z.string().max(2_000).optional(),
  /**
   * The server asked for it: the session ended a turn past the line
   * (`CONTEXT_FORCE_RATIO`). Should the compaction fail, the session is
   * handed over instead.
   */
  auto: z.boolean().optional(),
  /** The server asked for it while the session sat idle with its cache still warm. */
  idle: z.boolean().optional(),
});

/** The compaction is over; `error` says why it made nothing, when it did not. */
const ThreadCompactionFinished = z.object({
  type: z.literal("thread.compaction_finished"),
  threadId: z.string().uuid(),
  method: z.enum(["compact", "handoff"]),
  error: z.string().max(2_000).optional(),
});

/**
 * A sent message that never became a turn. `user.message` claims the thread
 * (`threads.status = 'queued'`) so a second send is refused until the turn
 * opens; this releases the claim when it never does:
 * - `error`: the agent could not start it (no project, no one to bill);
 * - `cancelled`: stopped while it waited;
 * - `restart`: the server restarted before it opened.
 *
 * Recorded for the same reason as `thread.cancel_requested`: the status is a
 * projection, and replaying the log must not leave a thread `queued`.
 */
/**
 * A running turn frozen because the server is at its CPU limit (plan6 §3):
 * its processes are stopped (SIGSTOP), or the native loop waits at its next
 * step. The thread is `paused` until `turn.resumed`. The turn stays open.
 */
const TurnPaused = z.object({
  type: z.literal("turn.paused"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  reason: z.enum(["cpu", "memory"]),
});

/** A frozen turn runs again: `paused` back to `running`. */
const TurnResumed = z.object({
  type: z.literal("turn.resumed"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
});

/**
 * What a running turn has streamed and not yet stored (`threads.inflight`,
 * plan6 §4). Not an event: a row the turn overwrites every few seconds.
 */
export const InflightText = z.object({
  turnId: z.string().uuid(),
  text: z.string(),
  at: z.string().datetime(),
});
export type InflightText = z.infer<typeof InflightText>;

const TurnDequeued = z.object({
  type: z.literal("turn.dequeued"),
  threadId: z.string().uuid(),
  /**
   * `device`: a Sync project's session whose runner lease a personal device
   * holds (plan14 §3). The message stays in the log, and that device picks
   * it up through `sync.queue` and runs it there; `nodeId`/`nodeName` say which.
   */
  reason: z.enum(["error", "cancelled", "restart", "device"]),
  nodeId: z.string().max(200).optional(),
  nodeName: z.string().max(200).optional(),
});

/**
 * A sent message whose turn waits for a slot: the server is running as many
 * agents as it allows (`turn-scheduler.ts`). `ahead` is how many turns of
 * the same kind start before it. Sent whenever that changes, and to a tab
 * that subscribes to the thread meanwhile; `turn.started` or
 * `turn.dequeued` ends it. Transient: progress, not a fact about the thread.
 *
 * `reason` is what holds it back, so "0 ahead" never reads as stuck:
 * `account` -- the account already runs as many agents as it may;
 * `server` -- the server runs as many agents as it allows in all;
 * `memory` -- memory is at the server's limit; `cpu` -- CPU is, and agents
 * are paused for it. Absent from an older server.
 */
export const QueueReason = z.enum(["account", "server", "memory", "cpu", "offline"]);
export type QueueReason = z.infer<typeof QueueReason>;

const AgentQueued = z.object({
  type: z.literal("agent.queued"),
  threadId: z.string().uuid(),
  ahead: z.number().int().nonnegative(),
  reason: QueueReason.optional(),
  /**
   * The turn has started, and is held: its tool call waits for room on the
   * server, so the agent cannot go on. The session reads as queued until
   * `agent.admitted`. Absent for a turn that has not started yet.
   */
  held: z.literal(true).optional(),
});

/** A held turn (`agent.queued` with `held`) has room again, or stopped waiting. Transient. */
const AgentAdmitted = z.object({
  type: z.literal("agent.admitted"),
  threadId: z.string().uuid(),
});

/**
 * Where a turn's done-gate checks are (plan15 Phase 1): `queued` while they
 * wait for the server's check queue, with how many checks are ahead;
 * `running` once one runs; `done` when the gate has its answer. Transient,
 * like `agent.queued`: progress for the line above the composer.
 */
const AgentChecksProgress = z.object({
  type: z.literal("agent.checks_progress"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  stage: z.enum(["queued", "running", "done"]),
  ahead: z.number().int().nonnegative().optional(),
});

/**
 * The turn supervisor stepped in on a running turn (`turn-supervisor.ts`).
 * `problem`: `loop` -- the agent repeats the same tool calls with the same
 * results; `quiet` -- nothing has come from it for a long while; `long` --
 * a check-in on a turn that has run a long time. `action`: `nudged` -- a
 * follow-up was sent to the agent; `stopped` -- the turn was stopped and a
 * follow-up sent on as the next message; `gave_up` -- stopped, and left for
 * the person, after it kept getting stuck. `detail` says what was seen.
 */
export const SupervisedProblem = z.enum(["loop", "quiet", "long"]);
export type SupervisedProblem = z.infer<typeof SupervisedProblem>;

const AgentSupervised = z.object({
  type: z.literal("agent.supervised"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  problem: SupervisedProblem,
  action: z.enum(["nudged", "stopped", "gave_up"]),
  detail: z.string().max(1_000),
});

/**
 * Records anything injected into the model's context that the user did not
 * type -- the system prompt, the file tree, AGENTS.md, a compaction summary.
 * Logging these is what makes a run exactly reproducible rather than
 * approximately reproducible.
 */
const ContextInjected = z.object({
  type: z.literal("context.injected"),
  threadId: z.string().uuid(),
  /**
   * The turn it happened in, where it happened in one: a compaction mid-turn
   * draws inside that turn's answer, live as the turn streams.
   */
  turnId: z.string().uuid().optional(),
  /**
   * `research` is the brief a research phase produced for a CLI provider's
   * turn: gathered on OpenRouter, then appended to the prompt the CLI was
   * given. Recorded so the log says exactly what the CLI was handed.
   * `documentation` is the document pipeline's rules, prepended to a CLI
   * provider's prompt for the same reason. `omp_bridge` is the OMP
   * bridge's usage guide (solution §10.4), added to a Claude Code or Codex
   * turn's instructions when the turn is offered the bridge.
   */
  source: z.enum([
    "system_prompt",
    "project_context",
    "agents_md",
    "file_tree",
    "compaction",
    "research",
    "documentation",
    "design",
    "omp_bridge",
    "knowledge",
  ]),
  content: z.string(),
  tokens: z.number().int().nonnegative().optional(),
  /**
   * A `compaction`'s figures, for the chat's divider: how the provider
   * compacted (OMP's `soft`, `handoff`, ...) and the context's size before
   * and after. Each is absent when the provider did not say.
   */
  compaction: z
    .object({
      method: z.string().max(40).optional(),
      tokensBefore: z.number().int().nonnegative().optional(),
      tokensAfter: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

// -- Agent turn --------------------------------------------------------------

/**
 * Which backend answers a turn.
 *
 * `native` is the harness's own loop against OpenRouter. `claude` and `codex`
 * are the vendors' CLIs, run as processes and billed to the person's own
 * subscription. `omp` is the oh-my-pi agent, also a process, billed to the
 * workspace's OpenRouter key like `native`, which it replaces. `antigravity`
 * is Google's Antigravity CLI (`agy acp`), spoken to over the Agent Client
 * Protocol and billed to the pilot user's own Google entitlement (plan11);
 * it is enabled for one configured user only. Every provider
 * normalises into the same events below: the browser never needs to know
 * which one produced a line, and must not.
 */
export const ProviderId = z.enum(["native", "claude", "codex", "omp", "antigravity"]);
export type ProviderId = z.infer<typeof ProviderId>;

/**
 * `thread.handoff_to` was accepted: the thread is busy while its brief is
 * written, until `thread.handed_off` or `thread.handoff_failed`.
 */
const ThreadHandoffRequested = z.object({
  type: z.literal("thread.handoff_requested"),
  threadId: z.string().uuid(),
  targetProvider: ProviderId,
  focus: z.string().max(2_000).optional(),
  /** What the new thread is asked after the brief; "Continue from here." when absent. */
  message: z.string().optional(),
  /** `limit`: started by the server, the thread's provider having hit its usage limit. */
  reason: z.literal("limit").optional(),
});

/**
 * The work went on in a new thread (solution §5.4). Recorded on both, so
 * each can say where the other is: the old one "Continued in", the new one
 * "Continued from". `brief` is what the new thread was handed.
 */
const ThreadHandedOff = z.object({
  type: z.literal("thread.handed_off"),
  threadId: z.string().uuid(),
  fromThreadId: z.string().uuid(),
  fromHash: ThreadHash,
  toThreadId: z.string().uuid(),
  toHash: ThreadHash,
  targetProvider: ProviderId,
  brief: z.string(),
  reason: z.literal("limit").optional(),
  /**
   * Who wrote the brief when OMP could not: the thread's own harness in
   * one-shot mode, or the server's recap of the conversation -- and why.
   * Shown with the switch, so a fallback is never silent.
   */
  briefNote: z.string().max(2_000).optional(),
});

/** No new thread was started: why, for the thread that asked. */
const ThreadHandoffFailed = z.object({
  type: z.literal("thread.handoff_failed"),
  threadId: z.string().uuid(),
  error: z.string().max(2_000),
});

/**
 * `thread.switch_harness` was accepted: the thread is busy while its brief
 * is written, until `thread.harness_switched` or `thread.harness_switch_failed`.
 */
const ThreadHarnessSwitchRequested = z.object({
  type: z.literal("thread.harness_switch_requested"),
  threadId: z.string().uuid(),
  fromProvider: ProviderId,
  targetProvider: ProviderId,
  model: z.string().optional(),
  effort: z.string().optional(),
  focus: z.string().max(2_000).optional(),
  /** Sent once the switch is made: the message a limit stopped. */
  message: z.string().optional(),
  reason: z.enum(["limit", "manual", "context", "provider"]).optional(),
  /** The account it ran on (null: the Default or none) and the one it moves to. */
  fromProfileId: z.string().uuid().nullable().optional(),
  toProfileId: z.string().uuid().nullable().optional(),
  auto: z.boolean().optional(),
});

/**
 * The thread runs on `toProvider` from now on, in the same session (one
 * transcript). Its provider's session is gone with the switch: the next
 * turn opens a fresh one, and is handed `brief` ahead of its message.
 */
const ThreadHarnessSwitched = z.object({
  type: z.literal("thread.harness_switched"),
  threadId: z.string().uuid(),
  fromProvider: ProviderId,
  toProvider: ProviderId,
  model: z.string().optional(),
  brief: z.string(),
  reason: z.enum(["limit", "manual", "context", "provider"]).optional(),
  fromProfileId: z.string().uuid().nullable().optional(),
  toProfileId: z.string().uuid().nullable().optional(),
  /** The commit the work so far was saved in before the switch; absent without a worktree or a change. */
  checkpointSha: z.string().optional(),
  /** The server's own (an automatic switch, or a quiet context handover): not a row in the chat when `reason` is `context`. */
  auto: z.boolean().optional(),
  /**
   * Who wrote the brief when OMP could not: the thread's own harness in
   * one-shot mode, or the server's recap of the conversation -- and why.
   * Shown with the switch, so a fallback is never silent.
   */
  briefNote: z.string().max(2_000).optional(),
});

const ThreadHarnessSwitchFailed = z.object({
  type: z.literal("thread.harness_switch_failed"),
  threadId: z.string().uuid(),
  error: z.string().max(2_000),
});

/** The providers that keep a session of their own to resume. */
export const CliProviderId = z.enum(["claude", "codex", "omp", "antigravity"]);
export type CliProviderId = z.infer<typeof CliProviderId>;

/**
 * A turn has begun. The reactor mints the `turnId` and emits this before the
 * first model call, which makes it the anchor for the whole turn: the
 * projection inserts the `turns` row and moves the thread to `running`, and
 * every later event of the turn refers back to this id.
 *
 * The reactor owns it rather than `decide()` because a turn is a lifecycle,
 * not a decision -- minting an id inside the pure layer would make it
 * non-deterministic. It is deliberately durable: the `turns` row, the
 * one-turn-at-a-time guard and cancellation all depend on it surviving a
 * restart.
 */
const TurnStarted = z.object({
  type: z.literal("turn.started"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  /**
   * The model the turn will be billed against, resolved from the command's
   * choice or the harness default. Optional so events appended before the
   * field existed still parse; the usage breakdown counts those as unknown.
   */
  model: z.string().optional(),
  credentialUserId: z.string().uuid().optional(),
  /**
   * The backend the turn runs under. Optional for the same reason as
   * `model`: earlier events predate it, and absent reads as `native`.
   */
  provider: ProviderId.optional(),
});

/**
 * A CLI provider has opened or resumed its own session for this thread.
 *
 * The `sessionId` is the provider's resume token -- what `--resume` (Claude)
 * or `exec resume` (Codex) is given next turn. Durable, and recorded the
 * moment the CLI reports it rather than at the end of the turn: a turn that
 * is killed part-way still has a session to pick up, which is how the CLI
 * itself recovers an unfinished turn.
 */
const AgentSessionStarted = z.object({
  type: z.literal("agent.session_started"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  provider: CliProviderId,
  sessionId: z.string().min(1),
});

/**
 * The provider is waiting out a transient API error. Transient here too: it
 * is a progress note for whoever is watching, not a fact about the thread.
 */
const AgentRetry = z.object({
  type: z.literal("agent.retry"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  attempt: z.number().int().nonnegative(),
  maxRetries: z.number().int().nonnegative(),
  delayMs: z.number().int().nonnegative(),
  category: z.string(),
});

/**
 * A subscription's usage, as the CLI itself reported it during a turn
 * (Claude Code's `rate_limit_event`, Codex's rollout). Never looked up by the server with
 * the login's token: the CLI's own words are the only source. Transient,
 * like `context.usage`: the server keeps the latest reading per account
 * for the usage meters, and the next one supersedes it.
 */
const AgentRateLimit = z.object({
  type: z.literal("agent.rate_limit"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  provider: CliProviderId,
  /** `allowed`, `allowed_warning` or `rejected`, as the CLI says. */
  status: z.string(),
  /** When the limit this reading is about resets, ISO. */
  resetsAt: z.string().nullable(),
  windows: z.array(
    z.object({
      id: z.enum(["session", "weekly"]),
      usedPercent: z.number().min(0).max(100),
      resetsAt: z.string().nullable(),
      minutes: z.number().optional(),
    }),
  ),
});

/**
 * How full the session's context is, as the provider measured it, after
 * each model call of a turn: OMP's `get_session_stats` (solution §5.2),
 * Claude Code's per-call usage, Codex's rollout `token_count`, the native
 * loop's last completion. Transient on the wire; the server keeps a turn's
 * last one (`threads.context_reading`) and sends it again to a client that
 * opens the thread, so the meter is the same after a reload.
 *
 * `usedTokens` is null when the provider measured nothing (`status:
 * "unavailable"`): shown as unknown, never as 0, and it triggers nothing.
 * `windowTokens` is null when the provider does not know the model's
 * window, `thresholdTokens` when nothing compacts or nothing said where.
 */
const ContextUsage = z.object({
  type: z.literal("context.usage"),
  threadId: z.string().uuid(),
  /** Absent for a reading taken outside a turn, after `thread.compact`. */
  turnId: z.string().uuid().optional(),
  usedTokens: z.number().int().nonnegative().nullable(),
  windowTokens: z.number().int().positive().nullable(),
  thresholdTokens: z.number().int().positive().nullable(),
  /** Absent: `complete`, as every reading was before the field. */
  status: z.enum(["complete", "partial", "unavailable"]).optional(),
  /** When the prompt cache the last call wrote or read runs out, ISO; null when unknown. */
  cacheExpiresAt: z.string().datetime().nullable().optional(),
  /** That cache's lifetime, ms. */
  cacheTtlMs: z.number().int().positive().nullable().optional(),
  /** Of `usedTokens`, what the last call read from the cache. */
  cachedTokens: z.number().int().nonnegative().nullable().optional(),
  /** The turn's first call: the share of its input read from the cache, 0-1. */
  cacheHitRatio: z.number().min(0).max(1).nullable().optional(),
  /** The harness and model that took it: a reading belongs to them. */
  harness: z.enum(["native", "claude", "codex", "omp", "antigravity"]).optional(),
  model: z.string().max(200).nullable().optional(),
  /** When it was taken, ISO. */
  at: z.string().datetime().optional(),
});

const AgentThinkingDelta = z.object({
  type: z.literal("agent.thinking_delta"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  text: z.string(),
});

/**
 * How much the model has written in a turn that nothing else streams, for
 * the "↓ tokens" count above the composer: Claude Code's tool arguments as
 * they stream (`input_json_delta`), and its running count of the turn's
 * output tokens (`message_delta`). Transient, and only ever a progress
 * reading: the turn's usage on `agent.turn_completed` is what is billed.
 *
 * `chars` is new argument text since the last one; `outputTokens`, when
 * present, is the turn's real output so far, every call summed.
 */
const AgentOutputProgress = z.object({
  type: z.literal("agent.output_progress"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  chars: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
});

const AgentTextDelta = z.object({
  type: z.literal("agent.text_delta"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  text: z.string(),
});

const AgentToolUse = z.object({
  type: z.literal("agent.tool_use"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  toolUseId: z.string(),
  name: z.string(),
  input: z.unknown(),
  /**
   * Made by one of the turn's subagents (a CLI's built-in one, whose calls
   * act on the turn's worktree): its card, not the turn, shows the call.
   */
  subagentId: z.string().optional(),
});

/**
 * A CLI provider has paused a tool call and is waiting for a person.
 *
 * The CLI's permission mode covers edits in the workspace; anything past
 * that -- a shell command, a fetch -- comes here instead of being denied
 * behind the reader's back. Durable: a page reloaded mid-prompt must still
 * show the question, or the turn just looks hung. `agent.permission_resolved`
 * closes it; a turn that ends first closes it as denied.
 */
const AgentPermissionRequested = z.object({
  type: z.literal("agent.permission_requested"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  requestId: z.string().min(1),
  /** The call it gates, when the CLI names it; the row in the chat. */
  toolUseId: z.string().nullable(),
  toolName: z.string(),
  input: z.unknown(),
  /** The CLI's one-line gloss of the call, when it offers one. */
  description: z.string().nullable(),
});

/**
 * A question for the person with a fixed set of answers, as a card above
 * the composer. Today: which harness to carry on with when a usage limit
 * stopped the thread's turn (`harness_limit`), or one of its subagents
 * (`subagent_limit`, naming the subagent's session). Durable, so a reload
 * still shows it; `agent.choice_resolved` closes it.
 */
export const ChoiceOption = z.object({
  id: z.string().min(1).max(100),
  label: z.string(),
  detail: z.string().optional(),
  provider: ProviderId.optional(),
  model: z.string().optional(),
  /** Picking it asks for a model first: the provider's own list, or OpenRouter's for Custom. */
  pickModel: z.boolean().optional(),
  /** Picking it asks for a time: the session waits, and carries on as it is. */
  schedule: z.boolean().optional(),
  /** Why it cannot be picked now: not signed in, no key, … */
  blocker: z.string().optional(),
  /** Another subscription account of `provider` to carry on as. */
  profileId: z.string().uuid().optional(),
});
export type ChoiceOption = z.infer<typeof ChoiceOption>;

/** A turn as it was asked for, kept so that it can be asked again after a limit resets. */
export const ResumeTurn = z.object({
  message: z.string().min(1),
  model: z.string().optional(),
  effort: z.string().optional(),
  mode: MessageMode.optional(),
  plan: PlanStage.optional(),
  images: z.array(MessageImage).max(8).optional(),
  subagentId: z.string().optional(),
  knowledge: MessageKnowledge.optional(),
  /**
   * The run session this turn is (plan15 L1): a new `index` opens it with
   * `run.session_started` in the transaction that queues the turn; the open
   * session's own index carries it on after a restart.
   */
  run: z.object({ runId: z.string().uuid(), index: z.number().int().positive() }).optional(),
});
export type ResumeTurn = z.infer<typeof ResumeTurn>;

/** A turn waiting for its time, as the thread keeps it (`threads.scheduled_resume`). */
export const ScheduledResume = z.object({
  resumeId: z.string().uuid(),
  /** When it is sent. */
  at: z.string().datetime(),
  provider: ProviderId,
  turn: ResumeTurn,
  /** Who asked for it: it is sent as them. */
  scheduledBy: z.string().uuid(),
  /**
   * Why it waits (plan6 §3, §4): a usage limit (absent, the original case),
   * the server's memory or CPU limit, a restart that cut the turn off, a
   * provider that failed for a short while (`turn-retry.ts`), or a run's
   * next session (plan15 L1). Anything but a limit also waits for the
   * resource governor's go-ahead.
   */
  reason: z.enum(["limit", "memory", "cpu", "restart", "provider", "run"]).optional(),
  /**
   * Restart continues of this thread in a row (three in half an hour stop
   * the automatic continue), or tries again after a provider failure: 0
   * when a person asked for it.
   */
  attempts: z.number().int().nonnegative().optional(),
  /** `provider`: how many tries there are in all. */
  maxAttempts: z.number().int().positive().optional(),
  /** When the first of those `attempts` was (ISO). */
  firstAttemptAt: z.string().datetime().optional(),
});
export type ScheduledResume = z.infer<typeof ScheduledResume>;

/**
 * The session waits for `at`, then carries on with the same harness and
 * account. A second one replaces the first; a message and a harness
 * switch overtake it.
 */
const ThreadResumeScheduled = ScheduledResume.extend({
  type: z.literal("thread.resume_scheduled"),
  threadId: z.string().uuid(),
});

/** The scheduled turn will not be sent: cancelled, or (with `error`) refused at its time. */
const ThreadResumeCancelled = z.object({
  type: z.literal("thread.resume_cancelled"),
  threadId: z.string().uuid(),
  resumeId: z.string().uuid(),
  error: z.string().max(2_000).optional(),
});

const AgentChoiceRequested = z.object({
  type: z.literal("agent.choice_requested"),
  threadId: z.string().uuid(),
  requestId: z.string().min(1).max(100),
  /**
   * `resume_compact`: a big session idle past its cache's life is offered a compaction before it resumes.
   * `provider_down`: the provider kept failing until the automatic tries ran out.
   * `subagent_openrouter`: a subagent would run on OpenRouter (billed to a key); the person allows it first.
   * `delegation_secrets`: files that look like secrets would be sent to another machine; the person allows it first.
   */
  kind: z.enum(["harness_limit", "subagent_limit", "resume_compact", "provider_down", "subagent_openrouter", "delegation_secrets"]),
  title: z.string(),
  detail: z.string().optional(),
  options: z.array(ChoiceOption).max(12),
  /** `subagent_limit`: the subagent's session and its id in this thread. */
  childThreadId: z.string().uuid().optional(),
  subagentId: z.string().optional(),
  /** `harness_limit`: the provider that hit its limit, and the message it stopped. */
  provider: ProviderId.optional(),
  message: z.string().optional(),
  /** `harness_limit`: when the limit resets, if the CLI said; and the turn it stopped. */
  resetsAt: z.string().datetime().optional(),
  turn: ResumeTurn.optional(),
});

const AgentChoiceResolved = z.object({
  type: z.literal("agent.choice_resolved"),
  threadId: z.string().uuid(),
  requestId: z.string().min(1).max(100),
  /** null: dismissed, or overtaken (a new turn, a stop). */
  optionId: z.string().nullable(),
  model: z.string().optional(),
});

const AgentPermissionResolved = z.object({
  type: z.literal("agent.permission_resolved"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  requestId: z.string().min(1),
  behavior: z.enum(["allow", "deny"]),
});

const AgentToolResult = z.object({
  type: z.literal("agent.tool_result"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  toolUseId: z.string(),
  content: z.string(),
  isError: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  /**
   * What the tool produced, in bytes, before any clamp or capture (plan12
   * Phase 0). For Claude Code and Codex it is what the CLI reported, so a
   * lower bound. Absent on results from before it was recorded.
   */
  rawBytes: z.number().int().nonnegative().optional(),
  /** The stored output's handle when the result was captured (`out_…`). */
  outputId: z.string().optional(),
});

/**
 * What a call or a turn used, the same way for every provider:
 * `inputTokens` is the **uncached** input only, and the cache's reads and
 * writes are counted apart in `cacheReadInputTokens` and
 * `cacheCreationInputTokens` -- Anthropic's own split. Providers that report
 * input including the cache (Codex, OpenRouter) have the cached part taken
 * out when they are mapped, so the four parts never overlap and their sum is
 * everything the provider processed (`project_stats.tokens`).
 */
export const TokenUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative(),
  cacheCreationInputTokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;

/**
 * The complete assistant content blocks for one API response, stored verbatim.
 *
 * Deltas are not sufficient to rebuild this: thinking blocks carry signatures
 * that must be echoed back to the API unchanged when the thread continues on
 * the same model. Reconstructing them from text deltas would drop the
 * signature and invalidate the turn. This event is what makes a thread
 * genuinely resumable.
 */
const AgentMessage = z.object({
  type: z.literal("agent.message"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  /** Raw `Message.content` from the Anthropic SDK, passed through untouched. */
  content: z.array(z.unknown()),
  /** Text a crash cut off mid-stream, saved from `threads.inflight` (plan6 §4). */
  partial: z.boolean().optional(),
});

/**
 * How the turn came out of the done gate (plan13 Phase B): `rounds` is how
 * many times its checks sent the agent back to work, `report` what they still
 * said at the end. A run that passes first time has `rounds` 0.
 */
export const TurnGate = z.object({
  rounds: z.number().int().nonnegative(),
  passed: z.boolean(),
  report: z.string().optional(),
  /**
   * What the checks found that was not the turn's to fix (plan15 L5d):
   * errors already there at the turn's start, or, where nothing could be
   * compared, only in files it did not touch. Never sends the agent back.
   */
  info: z.string().optional(),
});
export type TurnGate = z.infer<typeof TurnGate>;

/**
 * One done-gate check's run, for where a turn's time went (plan15 Phase 0):
 * `now` on the tree as the turn left it, `every_package` the same again
 * without pnpm's bail, `setup` laying out the turn's starting tree, and
 * `baseline` the check there. `queuedSeconds` waited for the server's check
 * queue; `load` is the 1-minute load average per core when it started;
 * `cached` a comparison answered from disk without running.
 */
export const GateCheckTiming = z.object({
  label: z.string().max(80),
  run: z.enum(["now", "every_package", "setup", "baseline"]),
  seconds: z.number().nonnegative(),
  queuedSeconds: z.number().nonnegative().optional(),
  load: z.number().nonnegative().optional(),
  cached: z.literal(true).optional(),
});
export type GateCheckTiming = z.infer<typeof GateCheckTiming>;

/**
 * Where a turn's wall time went, from `turn.started` to its end (plan15
 * Phase 0): waiting on the model, running tools, and in the done gate. A
 * moment with a tool and the gate both running counts as the gate's, one
 * with several tools as one tool's. `admitLoad` is the 1-minute load
 * average per core when the turn got its slot.
 */
export const TurnTiming = z.object({
  modelSeconds: z.number().nonnegative(),
  toolSeconds: z.number().nonnegative(),
  gateSeconds: z.number().nonnegative(),
  admitLoad: z.number().nonnegative().optional(),
  checks: z.array(GateCheckTiming).max(60).optional(),
});
export type TurnTiming = z.infer<typeof TurnTiming>;

const AgentTurnCompleted = z.object({
  type: z.literal("agent.turn_completed"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  stopReason: z.string().nullable(),
  usage: TokenUsage,
  costUsd: z.number().nonnegative(),
  /** Absent when the gate did not run: nothing changed, it is off, or it could not finish. */
  gate: TurnGate.optional(),
  /** Checks that gave no answer, by label: the turn's time for them ran out, or they could not run. */
  checksUnfinished: z.array(z.string().max(80)).max(20).optional(),
  /** The turn's checks run on after this end: an `agent.checks_finished` follows, however they come out. */
  checksPending: z.literal(true).optional(),
  /** Absent from turns before plan15, and from turns that never started. */
  timing: TurnTiming.optional(),
});

/**
 * How the checks a finished turn left running (`checksPending`) came out.
 * `cancelled`: stopped by a new message, the session going away or a
 * restart; the session's next check covers the same work. With no `gate`
 * and no `checksUnfinished` either, there was nothing to say.
 */
const AgentChecksFinished = z.object({
  type: z.literal("agent.checks_finished"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  gate: TurnGate.optional(),
  checksUnfinished: z.array(z.string().max(80)).max(20).optional(),
  cancelled: z.literal(true).optional(),
  seconds: z.number().nonnegative().optional(),
  checks: z.array(GateCheckTiming).max(60).optional(),
});

const AgentTurnFailed = z.object({
  type: z.literal("agent.turn_failed"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  error: z.string(),
  /**
   * The provider refused for a usage limit or quota -- the subscription's,
   * not the request's -- so it will not work again until the limit resets,
   * and another provider can carry the work on (solution §5.4). Set by the
   * Claude Code and Codex normalisers, and for an OpenRouter key that is
   * out of credits or over its limit (OMP, native); absent on every other
   * failure.
   */
  limit: z.literal(true).optional(),
  /** What kind of failure it was (`classifyFailure`); absent on turns from before it was recorded. */
  category: z.enum(FAILURE_CATEGORIES).optional(),
  /** The session tries again by itself: a `thread.resume_scheduled` follows, or says why not. */
  willRetry: z.literal(true).optional(),
  /**
   * What the turn spent before it failed, when the provider could tell (the
   * Claude Code normaliser). A turn cut off by a usage limit has usually
   * spent the most; without this it counted as nothing.
   */
  usage: TokenUsage.optional(),
  costUsd: z.number().nonnegative().optional(),
});

// -- Subagents ----------------------------------------------------------------
//
// A worker a turn's agent started -- OMP's `task`, Claude Code's `Task`
// (solution §6). Its own prose never becomes the turn's: what it did is a
// card in the chat, keyed by `subagentId`, under the tool call that spawned
// it (`parentToolUseId`).

const AgentSubagentRouted = z.object({
  type: z.literal("agent.subagent_routed"),
  threadId: z.string().uuid(),
  subagentId: z.string(),
  provider: ProviderId,
  model: z.string().nullable(),
  routing: z.string(),
});

/**
 * A background `ucch_agent` subagent a server restart cut off, continued on
 * its own session (same CLI session id) rather than failed (plan15 L3a).
 * `attempts` counts restart continues in a row; past the cap it is failed.
 */
const AgentSubagentResumed = z.object({
  type: z.literal("agent.subagent_resumed"),
  threadId: z.string().uuid(),
  subagentId: z.string(),
  childThreadId: z.string().uuid(),
  attempts: z.number().int().positive(),
  at: z.string(),
});

// -- Runs (plan15 L1, L2) ------------------------------------------------------
//
// A run's events go into its owner thread's stream, so they replay, export
// and show in the transcript like the rest. Each names the run; `threadId`
// is the owner thread's.

/** A run began, in `planning` until its first feature list is approved (or at once with `autoApprove`). */
const RunStarted = z.object({
  type: z.literal("run.started"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  /** The person's words, unchanged. */
  goal: z.string().min(1).max(20_000),
  budget: RunBudget,
  contextPolicy: RunContextPolicy,
  evaluate: RunEvaluate,
  /** The first feature list applies without the person's approval. Off unless asked for. */
  autoApprove: z.boolean(),
  createdByUserId: z.string().uuid(),
  at: z.string(),
});

/**
 * A session of the run opened: appended with the `user.message` that queues
 * its turn, in one transaction, and refused by the projection for an index
 * already started, so a crash can never start the same session twice.
 */
const RunSessionStarted = z.object({
  type: z.literal("run.session_started"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  index: z.number().int().positive(),
  /** The turn the session opens with (`TurnOptions.turnId`). */
  turnId: z.string().uuid(),
  at: z.string(),
});

/** A session closed: how, how many features pass now, its hidden-ref checkpoint, and the run's spend so far. */
const RunSessionEnded = z.object({
  type: z.literal("run.session_ended"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  index: z.number().int().positive(),
  outcome: RunSessionOutcome,
  featuresPassed: z.number().int().nonnegative(),
  /** The commit under `refs/ucch/runs/<runId>/<index>`; null when the tree could not be read. */
  checkpoint: z.string().max(80).nullable(),
  /** The work tree's tree id, untracked files included: unchanged across sessions means no diff. */
  tree: z.string().max(80).nullable().optional(),
  /** Sessions in a row that flipped no feature and left the tree as it was. */
  stalled: z.number().int().nonnegative(),
  spent: RunSpent,
  at: z.string(),
});

/** The run waits: for the person, a limit's reset, room on the server, or a restart. */
const RunWaiting = z.object({
  type: z.literal("run.waiting"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  reason: RunWaitReason,
  resumeAt: z.string().datetime().optional(),
  detail: z.string().max(2_000).optional(),
  at: z.string(),
});

/** The run carries on from waiting or paused. */
const RunResumed = z.object({
  type: z.literal("run.resumed"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  at: z.string(),
});

/** The person paused the run (Pause, or the stop button on its session). It starts no session until resumed. */
const RunPaused = z.object({
  type: z.literal("run.paused"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  at: z.string(),
});

/** The person extended the budget: the new budget, whole. */
const RunBudgetExtended = z.object({
  type: z.literal("run.budget_extended"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  budget: RunBudget,
  at: z.string(),
});

/** The run ended: every feature passed and the end evaluation held (`done`), it gave up (`failed`), or the person stopped it. */
const RunFinished = z.object({
  type: z.literal("run.finished"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  status: z.enum(["done", "failed", "stopped"]),
  summary: z.string().max(4_000),
  at: z.string(),
});

/**
 * Changes to the feature list. Without `needsApproval` they apply at once;
 * with it they wait in `runs.pending_proposals` for `run.features_decided`.
 * The first list, edits to steps or acceptance, and every removal need the
 * person, unless the run was started with `autoApprove`.
 */
const RunFeaturesProposed = z.object({
  type: z.literal("run.features_proposed"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  proposalId: z.string().uuid(),
  source: RunProposalSource,
  changes: z.array(RunFeatureChange).max(300),
  needsApproval: z.boolean(),
  at: z.string(),
});

/** The person's answer to a proposal. Approved, `changes` (as proposed, or as the person edited them) apply. */
const RunFeaturesDecided = z.object({
  type: z.literal("run.features_decided"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  proposalId: z.string().uuid(),
  approved: z.boolean(),
  changes: z.array(RunFeatureChange).max(300),
  at: z.string(),
});

/**
 * A feature's state moved: claimed, submitted, passed, failed, blocked,
 * noted. Carries the feature whole, as the harness now has it.
 */
const RunFeatureChanged = z.object({
  type: z.literal("run.feature_changed"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  change: z.enum(["claimed", "submitted", "passed", "failed", "blocked", "noted", "reopened"]),
  feature: RunFeature,
  at: z.string(),
});

/** A turn edited `features.json`; the harness put it back and told the agent so (`FEATURES_FILE_NOTE`). */
const RunFeaturesRestored = z.object({
  type: z.literal("run.features_restored"),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  turnId: z.string().uuid().optional(),
  note: z.string().max(500),
});

const AgentSubagentStarted = z.object({
  type: z.literal("agent.subagent_started"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  subagentId: z.string().min(1),
  /** The `task` / `Task` call that spawned it. */
  parentToolUseId: z.string().nullable(),
  /** "scout", "reviewer", "Explore", … */
  agent: z.string(),
  /** What it was asked to do. */
  description: z.string().nullable(),
  model: z.string().nullable(),
  /**
   * A `ucch_agent` subagent: the harness it runs on and its own (hidden)
   * session, which has the full transcript. Absent for a CLI's built-in
   * subagent, which runs inside the parent's process.
   */
  provider: ProviderId.optional(),
  childThreadId: z.string().uuid().optional(),
  childHash: ThreadHash.optional(),
  /** How its harness was chosen: "claude-opus-5-5 on Claude Code", … */
  routing: z.string().optional(),
  background: z.boolean().optional(),
  /** A reviewer or council member: drawn on that card, not as one of its own. */
  deliberationId: z.string().uuid().optional(),
  quota: z.object({ status: z.string(), checkedAt: z.string().optional(), usedPercent: z.number().optional() }).optional(),
  /** A CLI's built-in subagent its harness can continue: the id it does so by (Claude Code's agentId). */
  resumeHandle: SubagentHandle.optional(),
});

/**
 * How far a long tool call has got: an image or a document being made.
 * Transient, like `agent.subagent_progress`: the chat draws the latest
 * reading on the call's card, and `agent.tool_result` supersedes it.
 */
const AgentToolProgress = z.object({
  type: z.literal("agent.tool_progress"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  toolUseId: z.string(),
  /** 0 to 1. */
  progress: z.number().min(0).max(1),
  /** What it is doing now, a few words: "Generating", "Saving". */
  stage: z.string().max(200).optional(),
});

/** How a running subagent is getting on. Transient, like `agent.text_delta`. */
const AgentSubagentProgress = z.object({
  type: z.literal("agent.subagent_progress"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  subagentId: z.string(),
  /** Its latest output or tool call, one line. */
  summary: z.string(),
  /**
   * What it did lately, where the provider only reports a rolling window
   * (OMP): its last few tool calls and output lines, newest last.
   */
  recentTools: z.array(z.string()).max(20).optional(),
  recentOutput: z.array(z.string()).max(20).optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  /** Once known: OMP resolves a worker's model after it starts. */
  model: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});

/**
 * A block a CLI's built-in subagent wrote -- prose, or its thinking -- for
 * its own page: what it is working through, as it goes. Durable, so the
 * page reads the same after a reload; whole blocks, not deltas.
 */
const AgentSubagentOutput = z.object({
  type: z.literal("agent.subagent_output"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  subagentId: z.string(),
  kind: z.enum(["text", "thinking"]),
  text: z.string().max(20_000),
});

/**
 * A subagent on another machine (plan17 D6): where its work has got to there.
 * Its card shows the machine and, while it waits, what for.
 */
const AgentSubagentDelegated = z.object({
  type: z.literal("agent.subagent_delegated"),
  threadId: z.string().uuid(),
  subagentId: z.string().min(1),
  state: DelegationState,
  /** The machine's name, as a person knows it. */
  machine: z.string().max(200),
  /** The level it runs at there. */
  access: DelegationAccess.optional(),
  /** What it waits for or why it ended, in words. */
  message: z.string().max(4_000).optional(),
});

const AgentSubagentFinished = z.object({
  type: z.literal("agent.subagent_finished"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  subagentId: z.string(),
  status: z.enum(["completed", "failed", "aborted"]),
  /** The observed worker model, when resolved after start; retained for replay. */
  model: z.string().optional(),
  /** What it reported, truncated. */
  result: z.string().nullable(),
  /** As on `agent.subagent_started`, when it is learned only from the result. */
  resumeHandle: SubagentHandle.optional(),
  usage: TokenUsage.optional(),
  costUsd: z.number().nonnegative().optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

// -- Reviewer and Council -----------------------------------------------------
//
// Agents the person asked for in a message (`@reviewer`, `@council`), each a
// hidden child session the server started. Not `review.*`, which is OMP's
// code review of a tree.

export const PeerReviewFinding = z.object({
  id: z.string(),
  severity: z.enum(["critical", "major", "minor", "nit"]),
  /** Relative to the worktree. */
  file: z.string().max(1_000).optional(),
  line: z.number().int().positive().optional(),
  title: z.string().max(300),
  detail: z.string().max(4_000),
});
export type PeerReviewFinding = z.infer<typeof PeerReviewFinding>;

export const PeerReviewVerdict = z.enum(["approve", "changes_requested", "incorrect"]);
export type PeerReviewVerdict = z.infer<typeof PeerReviewVerdict>;

const DeliberationMember = z.object({
  subagentId: z.string(),
  childThreadId: z.string().uuid(),
  childHash: ThreadHash,
  model: z.string().nullable(),
  provider: ProviderId,
  /** Why this model. */
  reason: z.string(),
});
const deliberation = { threadId: z.string().uuid(), deliberationId: z.string().uuid() };

/** A review with no turn of its own: `@reviewer` alone in a message, or "Review again". */
const AgentPeerReviewRequested = z.object({
  type: z.literal("agent.peer_review_requested"),
  ...deliberation,
  /** The answer to review; absent: the thread's latest. */
  turnId: z.string().uuid().optional(),
  directive: ReviewerDirectiveSchema,
});
const AgentPeerReviewStarted = z.object({
  type: z.literal("agent.peer_review_started"),
  ...deliberation,
  targetTurnId: z.string().uuid(),
  reviewers: z.array(DeliberationMember).max(PEER_REVIEW_MAX_REVIEWERS),
  fix: z.boolean(),
  /** The review this one follows up, after its fix. */
  rereviewOf: z.string().uuid().optional(),
});
const AgentPeerReviewCompleted = z.object({
  type: z.literal("agent.peer_review_completed"),
  ...deliberation,
  subagentId: z.string(),
  verdict: PeerReviewVerdict,
  summary: z.string().max(4_000),
  findings: z.array(PeerReviewFinding).max(30),
  /** The reviewer gave no readable verdict: `summary` is the start of its text. */
  rawText: z.literal(true).optional(),
  costUsd: z.number().nonnegative(),
});
/** One reviewer failed, or (no `subagentId`) none could start. */
const AgentPeerReviewFailed = z.object({
  type: z.literal("agent.peer_review_failed"),
  ...deliberation,
  subagentId: z.string().optional(),
  error: z.string().max(2_000),
});
/** Every reviewer is in. */
const AgentPeerReviewEnded = z.object({
  type: z.literal("agent.peer_review_ended"),
  ...deliberation,
  status: z.enum(["completed", "failed"]),
  costUsd: z.number().nonnegative(),
  /** Why an asked-for fix was not sent. */
  fixSkipped: z.string().max(500).optional(),
});

const CouncilSeat = z.string().regex(/^[A-E]$/);
const AgentCouncilStarted = z.object({
  type: z.literal("agent.council_started"),
  ...deliberation,
  /** The held turn: the moderator's, once the council has met. */
  turnId: z.string().uuid(),
  members: z.array(DeliberationMember.extend({ seat: CouncilSeat })).max(COUNCIL_MAX),
  rounds: z.number().int().min(0).max(COUNCIL_MAX_ROUNDS),
  question: z.string(),
});
const AgentCouncilPosition = z.object({
  type: z.literal("agent.council_position"),
  ...deliberation,
  round: z.number().int().nonnegative(),
  seat: CouncilSeat,
  recommendation: z.string().max(4_000),
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string().max(1_000)).max(10),
  risks: z.array(z.string().max(1_000)).max(10),
  changed: z.boolean(),
});
/** A member left: it failed, or ran out of time. */
const AgentCouncilDropped = z.object({
  type: z.literal("agent.council_dropped"),
  ...deliberation,
  seat: CouncilSeat,
  error: z.string().max(2_000),
});
const AgentCouncilConcluded = z.object({
  type: z.literal("agent.council_concluded"),
  ...deliberation,
  consensus: z.enum(["unanimous", "majority", "split"]),
  recommendation: z.string().max(4_000),
  dissent: z.array(z.object({ seat: CouncilSeat, position: z.string().max(4_000) })).max(COUNCIL_MAX),
  roundsRun: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  /** A member was dropped on the way. */
  partial: z.boolean().optional(),
  /** Ended before its rounds did. */
  stopped: z.enum(["budget", "timeout"]).optional(),
});
const AgentCouncilFailed = z.object({
  type: z.literal("agent.council_failed"),
  ...deliberation,
  error: z.string().max(2_000),
  /** Some members answered, too few to meet. */
  partial: z.boolean(),
});
const AgentDeliberationCancelled = z.object({
  type: z.literal("agent.deliberation_cancelled"),
  ...deliberation,
  by: z.enum(["user", "parent", "budget", "timeout", "restart"]),
});

// -- A run's evaluator (plan15 L5) ------------------------------------------
//
// An evaluation is a deliberation of kind `evaluation` on the run's owner
// thread: its child session is an `agent.subagent_started` with the same
// `deliberationId`, as a reviewer's is.

/** Who evaluates: the harness and model of its read-only child session, and why that one. */
const RunEvaluator = z.object({
  subagentId: z.string().min(1).optional(),
  childThreadId: z.string().uuid().optional(),
  provider: z.string().max(40),
  model: z.string().max(200).nullable(),
  /** "another vendor's model", "the same model, fresh context", … */
  reason: z.string().max(200),
});

/** An evaluator session began on a submitted feature, a contract, or the end-of-run pass. */
const AgentEvaluationStarted = z.object({
  type: z.literal("agent.evaluation_started"),
  ...deliberation,
  runId: z.string().uuid(),
  scope: RunEvaluationScope,
  /** Absent for the end-of-run pass, which covers every feature. */
  featureId: RunFeatureId.optional(),
  evaluator: RunEvaluator,
  at: z.string(),
});

/**
 * One verdict (plan15 L5b): per feature, so an end-of-run pass records one
 * for each feature it judged. `none`: the evaluator ended without a usable
 * verdict, and the feature waits. A contract's `pass` is its approval;
 * `contract` says whether it was amended.
 */
const AgentEvaluationRecorded = z.object({
  type: z.literal("agent.evaluation_recorded"),
  ...deliberation,
  runId: z.string().uuid(),
  scope: RunEvaluationScope,
  featureId: RunFeatureId.optional(),
  verdict: z.enum(["pass", "fail", "none"]),
  criteria: z.array(RunCriterion).max(12),
  repro: z.string().max(4_000).optional(),
  contract: z.enum(["approved", "amended"]).optional(),
  /** Spent by the evaluator's session; counted against the run's budget. Set on the last record of an evaluation only. */
  costUsd: z.number().nonnegative(),
  /** The last record of this evaluation: its row closes. */
  final: z.boolean(),
  at: z.string(),
});

/**
 * The person settled a feature against the evaluator's verdict
 * (`run.feature_settle`): passed what it failed, or reopened what it
 * passed. Kept to tune the evaluator's prompt and thresholds.
 */
const AgentEvaluationOverridden = z.object({
  type: z.literal("agent.evaluation_overridden"),
  ...deliberation,
  runId: z.string().uuid(),
  featureId: RunFeatureId,
  verdict: z.enum(["pass", "fail"]),
  to: z.enum(["open", "passing", "needs_person"]),
  byUserId: z.string().uuid(),
  note: z.string().max(4_000).optional(),
  at: z.string(),
});

// -- Checkpoints and files ---------------------------------------------------

/**
 * Who made a change, and from which browser tab.
 *
 * Carried on the live notices so the tab that made a change can recognise its
 * own echo by identity rather than by guessing from a timestamp, and so every
 * other view can say who it was -- the same person in another window today,
 * a collaborator once projects are shared.
 */
export const ChangeOrigin = z.object({
  userId: z.string().uuid(),
  clientId: z.string().min(1).max(64),
});
export type ChangeOrigin = z.infer<typeof ChangeOrigin>;

/**
 * What a tool call did to the files it changed. Apart from the call's
 * result because it can be learned later: Codex tells a change's diff in its
 * rollout, not on stdout.
 */
const AgentFileDiff = z.object({
  type: z.literal("agent.file_diff"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  toolUseId: z.string(),
  files: z.array(FileDiff),
});

/**
 * Everything a turn changed in its tree, by comparing the tree before and
 * after: it has the files a shell command changed, which no call tells of.
 */
const AgentTurnDiff = z.object({
  type: z.literal("agent.turn_diff"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  files: z.array(FileDiff),
  /** The tree is not the session's own, so another writer's changes may be among these. */
  shared: z.boolean(),
  /** Files past the event's cap, not named here. */
  omittedFiles: z.number().int().nonnegative(),
});

const CheckpointCaptured = z.object({
  type: z.literal("checkpoint.captured"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  position: z.enum(["before", "after"]),
  ref: z.string(),
  commitSha: z.string(),
});

const CheckpointReverted = z.object({
  type: z.literal("checkpoint.reverted"),
  threadId: z.string().uuid(),
  turnId: z.string().uuid(),
  commitSha: z.string(),
});

const FileChanged = z.object({
  type: z.literal("file.changed"),
  projectId: z.string().uuid(),
  path: z.string(),
  change: z.enum(["added", "modified", "deleted"]),
  /** Absent when the agent wrote it rather than a person. */
  origin: ChangeOrigin.optional(),
  /**
   * The session whose worktree the file is in, by its hash; absent for the
   * project's own checkout. A view shows one tree and skips the rest.
   */
  worktreeId: z.string().optional(),
});

/**
 * A project note was written. Notes are plain rows in Postgres, not
 * event-sourced -- like `file.changed`, this is a nudge to other open tabs to
 * refetch, not the change itself, so it is transient.
 */
const NoteChanged = z.object({
  type: z.literal("note.changed"),
  projectId: z.string().uuid(),
  noteId: z.string().uuid(),
  change: z.enum(["created", "updated", "moved", "deleted"]),
  /** Lets the tab that made the change recognise its own write and skip the refetch. */
  updatedAt: z.string().datetime(),
  origin: ChangeOrigin.optional(),
  /**
   * What an update wrote, so open tabs can apply it without a round trip.
   * `content` is left out of a page too large to be worth pushing; a tab
   * that needs it and does not find it here refetches.
   */
  fields: z
    .object({
      title: z.string().optional(),
      icon: z.string().nullable().optional(),
      cover: z.string().nullable().optional(),
      content: z.unknown().optional(),
      /** The body changed but was too large to push: refetch it. */
      contentOmitted: z.boolean().optional(),
    })
    .optional(),
  /** Where a deleted page's readers should go instead. */
  parentId: z.string().uuid().nullable().optional(),
});

/**
 * A task was written -- by a person, or by the pipeline or scheduler moving
 * it along. Sent to its creator's and assignee's own topics and to its
 * workspace's; a nudge to refetch, like `note.changed`. `projectId` is null
 * for an idea not yet filed under a project.
 */
const TaskChanged = z.object({
  type: z.literal("task.changed"),
  projectId: z.string().uuid().nullable(),
  workspaceId: z.string().uuid().nullable().optional(),
  taskId: z.string().uuid(),
  change: z.enum(["created", "updated", "deleted"]),
  updatedAt: z.string().datetime(),
  origin: ChangeOrigin.optional(),
  /** The card as saved, on a create or an update: other tabs put this one row in place. */
  task: z.custom<ProjectTask>(isRecord).optional(),
});

/**
 * A staged attachment left staging: placed into the project, or thrown
 * away. Other tabs drop the chip that still names it; a nudge, like
 * `task.changed`, so transient.
 */
const UploadChanged = z.object({
  type: z.literal("upload.changed"),
  projectId: z.string().uuid(),
  uploadId: z.string(),
  change: z.enum(["attached", "deleted"]),
  /** Where an attached file now is, from the project root. */
  path: z.string().optional(),
});

// -- Live collaboration ------------------------------------------------------

/**
 * What is typed in a thread's prompt box, shared by every tab looking at it.
 *
 * Only what can be re-shown elsewhere: an attachment travels once it is
 * staged on the server, since a file still uploading exists only in the tab
 * that picked it.
 */
export const ComposerDraft = z.object({
  text: z.string().max(200_000),
  attachments: z
    .array(
      z.object({
        id: z.string().max(400),
        name: z.string().max(400),
        size: z.number().int().nonnegative(),
        type: z.string().max(200),
        text: z.string().nullable(),
        uploadId: z.string().nullable(),
        status: z.enum(["uploading", "staged", "failed"]),
        error: z.string().optional(),
      }),
    )
    .max(50),
  reference: z
    .object({ path: z.string(), from: z.number().int(), to: z.number().int() })
    .nullable(),
  model: z.string().max(200).optional(),
  effort: z.enum(["off", "low", "medium", "high", "xhigh", "max"]).optional(),
  /** Legacy: drafts saved before `mode` existed. Read as `mode: "research"`. */
  research: z.boolean().optional(),
  mode: MessageMode.optional(),
  provider: z.string().max(40).optional(),
});
export type ComposerDraft = z.infer<typeof ComposerDraft>;

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = { text: "", attachments: [], reference: null };

/**
 * The prompt box of a thread changed. `rev` only goes up; a tab sends the rev
 * it last saw, and an update made against an older one is refused -- someone
 * else typed in between.
 */
const ComposerChanged = z.object({
  type: z.literal("composer.changed"),
  projectId: z.string().uuid(),
  threadId: z.string().uuid(),
  rev: z.number().int().nonnegative(),
  draft: ComposerDraft,
  /** Null when the server cleared it, on a send. */
  origin: ChangeOrigin.nullable(),
});

/** Where a tab is looking: `note:<id>`, `thread:<id>`, `file:<path>`, or a page name. */
export const PresenceViewer = z.object({
  userId: z.string().uuid(),
  /** Who it is, as the server knows them -- never what the client claimed. */
  name: z.string().optional(),
  avatarUrl: z.string().nullable().optional(),
  clientId: z.string(),
  location: z.string().max(600),
  /** Changing something there right now. */
  editing: z.boolean(),
});
export type PresenceViewer = z.infer<typeof PresenceViewer>;

/** Everyone with the project open, sent whole whenever any of it changes. */
const PresenceChanged = z.object({
  type: z.literal("presence.changed"),
  projectId: z.string().uuid(),
  viewers: z.array(PresenceViewer),
});

/**
 * A project's agent picked up, started or finished a turn, for the sidebars
 * of everyone in its workspace. Published to the workspace's topic rather
 * than read off each project's, so a sidebar listing twenty projects holds
 * one subscription instead of twenty. Derived on the server from the turn's
 * own events (`project-activity.ts`).
 *
 * `failed` is a turn that failed or was cut off by a limit; `idle` one that
 * was stopped, or a message that never became a turn. `waiting` is a running
 * turn held on a prompt; `running` follows once it is answered. With `ended`,
 * no turn is open: the session waits for the person between turns (a plan to
 * approve, questions, a choice card).
 * `paused` is a turn frozen for server resources, or one stopped for them
 * (or by a restart) that continues by itself (plan6).
 */
export const ProjectActivityState = z.enum(["queued", "running", "waiting", "paused", "done", "failed", "idle"]);
export type ProjectActivityState = z.infer<typeof ProjectActivityState>;

const ProjectActivity = z.object({
  type: z.literal("project.activity"),
  projectId: z.string().uuid(),
  threadId: z.string().uuid(),
  state: ProjectActivityState,
  ended: z.literal(true).optional(),
});

export const LiveResource = z.enum([
  "keys",
  /** The project's shared browser: a session or tab opened, closed, navigated, taken or handed back. */
  "browser",
  "database_connections",
  /** A workspace's saved SSH hosts (the Terminal section); `id` is the workspace. */
  "ssh_hosts",
  "project_settings",
  "account_settings",
  "projects",
  /** The project's git state: the index, branches, the remote. */
  "git",
  /** Rows or structure of a table in a database manager connection; `id` is `conn/db/table`. */
  "database_data",
  /** A workspace's members, invite links or harness subscription; `id` is the workspace. */
  "workspace_members",
  /** Where a workspace lives changed, or a move, failover or copy made progress (plan10 D3, G); `id` is the workspace. */
  "workspace_placement",
  /** A project moved to another server, or its move made progress. */
  "project_placement",
  /** A session's move to another server or computer made progress; `id` is the thread. */
  "session_placement",
  /** A diagram's generation started or ended; `id` is the diagram kind. */
  "diagrams",
  /**
   * So many files changed at once -- an install, a build -- that they are one
   * notice instead of one `file.changed` each; `id` is the session's hash,
   * absent for the project's checkout.
   */
  "files",
  /**
   * A session was renamed, pinned or archived. Published to the workspace's
   * topic, so every sidebar listing the workspace's sessions refetches.
   */
  "sessions",
  /** The project's command buttons (`.agent/commands.json`) were saved from the app. */
  "commands",
  /**
   * A project's runtime versions (`.agent/runtimes.json`) were saved, or an
   * install it waits on started, finished or failed.
   */
  "runtimes",
  /**
   * The caller's terminals in a project: one opened or closed, or a command
   * button's command ended. Published to the owner's own topic.
   */
  "terminals",
  /**
   * The account's devices: a new one waits for approval, one was approved,
   * or a pairing link was used. Published to the user's own topic.
   */
  "devices",
  /** UCCH Connect's tunnel started, stopped or changed state. Published to the admin who acted. */
  "connect",
  /** Work between this server and a person's computer changed state (plan17 D6): a session's own, or on a desktop, what the cloud asks of it. */
  "delegation",
]);
export type LiveResource = z.infer<typeof LiveResource>;

/**
 * Something without a richer notice of its own changed: a nudge to refetch.
 * `projectId` is null for what belongs to the account rather than a project,
 * which is published to the user's own topic instead.
 */
const ResourceChanged = z.object({
  type: z.literal("resource.changed"),
  projectId: z.string().uuid().nullable(),
  resource: LiveResource,
  id: z.string().optional(),
  origin: ChangeOrigin.optional(),
});

/** One line of the project's activity log. */
export const AuditEntry = z.object({
  id: z.string(),
  projectId: z.string().uuid().nullable(),
  userId: z.string().uuid().nullable(),
  /** The login or email to show, resolved when the entry is read. */
  actor: z.string().nullable(),
  clientId: z.string().nullable(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable(),
  summary: z.string(),
  details: z.record(z.unknown()),
  /** How many edits this line stands for: repeated saves of one thing coalesce. */
  count: z.number().int().positive(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

const AuditRecorded = z.object({
  type: z.literal("audit.recorded"),
  /** Null for a change to the account, published to the user's own topic. */
  projectId: z.string().uuid().nullable(),
  entry: AuditEntry,
});

// -- Runtime -----------------------------------------------------------------

const PortOpened = z.object({
  type: z.literal("port.opened"),
  projectId: z.string().uuid(),
  port: z.number().int().min(1).max(65535),
  /**
   * False when the process bound 127.0.0.1 only. Such a listener is
   * unreachable from the gateway container, so the UI surfaces a rebind hint
   * rather than a dead link.
   */
  reachable: z.boolean(),
});

const PortClosed = z.object({
  type: z.literal("port.closed"),
  projectId: z.string().uuid(),
  port: z.number().int().min(1).max(65535),
});

const TerminalOutput = z.object({
  type: z.literal("terminal.output"),
  /** Absent for a shell on a saved SSH host, which belongs to no project. */
  projectId: z.string().uuid().optional(),
  terminalId: z.string(),
  data: z.string(),
  /**
   * The terminal's recent output, sent to one subscriber as it attaches to
   * a shell that was already running: it replaces what that page holds for
   * the tab rather than adding to it, so a resubscribe never doubles it.
   */
  replay: z.boolean().optional(),
});

/**
 * A terminal ended -- closed from some page, exited, or reaped -- to its
 * own topic, so every page showing the tab drops it.
 */
const TerminalClosed = z.object({
  type: z.literal("terminal.closed"),
  /** Absent for a shell on a saved SSH host, which belongs to no project. */
  projectId: z.string().uuid().optional(),
  terminalId: z.string(),
});

/**
 * One event of the agent that works on an SSH host (the Terminal section's
 * chat), to its user's own topic. The inner event is the agent loop's own
 * -- `agent.text_delta`, `agent.tool_started`, `agent.permission_requested`
 * and the rest -- carrying `REMOTE_CHAT_PROJECT_ID` and the chat's id as its
 * thread, so the browser folds it as it would a thread's.
 */
const RemoteChatEvent = z.object({
  type: z.literal("remote_chat.event"),
  chatId: z.string().uuid(),
  event: z.record(z.string(), z.unknown()),
});

/**
 * The messages waiting behind a remote conversation's running turn, whole,
 * to its user's own topic on every change: queued, removed, or started.
 */
const RemoteChatQueue = z.object({
  type: z.literal("remote_chat.queue"),
  chatId: z.string().uuid(),
  queued: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      attachments: z.array(
        z.object({ uploadId: z.string(), name: z.string(), mediaType: z.string(), size: z.number() }),
      ),
      queuedAt: z.string(),
    }),
  ),
});

// -- Git and previews --------------------------------------------------------

const GitCommitted = z.object({
  type: z.literal("git.committed"),
  projectId: z.string().uuid(),
  threadId: z.string().uuid().nullable(),
  commitSha: z.string(),
  branch: z.string(),
  message: z.string(),
});

const GitPushed = z.object({
  type: z.literal("git.pushed"),
  projectId: z.string().uuid(),
  branch: z.string(),
  remoteSha: z.string(),
});

const PreviewPublished = z.object({
  type: z.literal("preview.published"),
  projectId: z.string().uuid(),
  hash: PreviewHash,
  commitSha: z.string(),
  port: z.number().int().min(1).max(65535),
  expiresAt: z.string().datetime(),
});

// -- Code review (OMP, solution §9) ---------------------------------------------

/** What a review looks at: the working tree, the branch since its base, or one commit. */
export const ReviewScope = z.enum(["uncommitted", "branch", "commit"]);
export type ReviewScope = z.infer<typeof ReviewScope>;

/**
 * One finding of OMP's `reviewer`. Priority is how much it matters (P0
 * blocks a merge); confidence is how sure the reviewer is, 0-1. OMP's docs:
 * "Confidence is not severity", so the two are kept apart.
 */
export const ReviewFinding = z.object({
  priority: z.enum(["P0", "P1", "P2", "P3"]),
  confidence: z.number().min(0).max(1),
  title: z.string(),
  body: z.string(),
  /** Relative to the reviewed tree. */
  file: z.string(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/** The reviewer's overall answer: is the change correct? */
export const ReviewVerdict = z.object({
  verdict: z.enum(["correct", "incorrect"]),
  explanation: z.string(),
  confidence: z.number().min(0).max(1),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

/** A review as the Git view lists it (`GET /api/projects/:hash/reviews`). */
export interface ReviewRecord {
  id: string;
  threadId: string | null;
  scope: ReviewScope;
  ref: string | null;
  focus: string | null;
  status: "running" | "completed" | "failed";
  verdict: ReviewVerdict | null;
  findings: ReviewFinding[];
  excluded: string[];
  model: string | null;
  costUsd: number;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

const ReviewRequested = z.object({
  type: z.literal("review.requested"),
  projectId: z.string().uuid(),
  reviewId: z.string().uuid(),
  /** The session whose worktree is reviewed; null for the project's checkout. */
  threadId: z.string().uuid().nullable(),
  scope: ReviewScope,
  /** The base branch for `branch`, the commit for `commit`. */
  ref: z.string().nullable(),
  focus: z.string().optional(),
  requestedBy: z.string().uuid(),
});

const ReviewCompleted = z.object({
  type: z.literal("review.completed"),
  projectId: z.string().uuid(),
  reviewId: z.string().uuid(),
  threadId: z.string().uuid().nullable(),
  scope: ReviewScope,
  ref: z.string().nullable(),
  verdict: ReviewVerdict,
  findings: z.array(ReviewFinding),
  /** Files left out of the diff the reviewer was given: lock files, generated and vendored code. */
  excluded: z.array(z.string()),
  /** The model the review ran on, as OpenRouter names it. */
  model: z.string(),
  costUsd: z.number().nonnegative(),
});

const ReviewFailed = z.object({
  type: z.literal("review.failed"),
  projectId: z.string().uuid(),
  reviewId: z.string().uuid(),
  threadId: z.string().uuid().nullable(),
  scope: ReviewScope,
  ref: z.string().nullable(),
  error: z.string(),
});

// -- Union -------------------------------------------------------------------

export const DomainEvent = z.discriminatedUnion("type", [
  ProjectCreated,
  ProjectCloned,
  ProjectFrameworkChanged,
  ProjectStackDetected,
  ContainerStateChanged,
  ThreadCreated,
  ThreadWorktreeReady,
  ThreadMoved,
  ThreadArrived,
  ThreadWorktreeFailed,
  ThreadRemoved,
  ThreadSettled,
  ThreadUpdated,
  UserMessage,
  UserSteered,
  AgentSupervised,
  SteerDelivered,
  AsideAnswered,
  AsideFailed,
  AgentSessionMessage,
  AgentSessionMessageSent,
  AgentMessageDelivered,
  AgentSubagentRouted,
  AgentSubagentResumed,
  RunStarted,
  RunSessionStarted,
  RunSessionEnded,
  RunWaiting,
  RunResumed,
  RunPaused,
  RunBudgetExtended,
  RunFinished,
  RunFeaturesProposed,
  RunFeaturesDecided,
  RunFeatureChanged,
  RunFeaturesRestored,
  ThreadCancelRequested,
  ThreadContextCleared,
  ThreadCompactionRequested,
  ThreadCompactionFinished,
  ThreadHandoffRequested,
  ThreadHandedOff,
  ThreadHandoffFailed,
  ThreadHarnessSwitchRequested,
  ThreadHarnessSwitched,
  ThreadHarnessSwitchFailed,
  ThreadResumeScheduled,
  ThreadResumeCancelled,
  TurnDequeued,
  TurnPaused,
  TurnResumed,
  AgentQueued,
  AgentAdmitted,
  AgentChecksProgress,
  ContextInjected,
  TurnStarted,
  AgentSessionStarted,
  AgentRetry,
  AgentRateLimit,
  ContextUsage,
  AgentThinkingDelta,
  AgentTextDelta,
  AgentOutputProgress,
  AgentToolUse,
  AgentPermissionRequested,
  AgentPermissionResolved,
  AgentChoiceRequested,
  AgentChoiceResolved,
  AgentToolResult,
  AgentMessage,
  AgentTurnCompleted,
  AgentChecksFinished,
  AgentTurnFailed,
  AgentSubagentStarted,
  AgentSubagentProgress,
  AgentToolProgress,
  AgentSubagentOutput,
  AgentFileDiff,
  AgentTurnDiff,
  AgentSubagentDelegated,
  AgentSubagentFinished,
  AgentPeerReviewRequested,
  AgentPeerReviewStarted,
  AgentPeerReviewCompleted,
  AgentPeerReviewFailed,
  AgentPeerReviewEnded,
  AgentCouncilStarted,
  AgentCouncilPosition,
  AgentCouncilDropped,
  AgentCouncilConcluded,
  AgentCouncilFailed,
  AgentDeliberationCancelled,
  AgentEvaluationStarted,
  AgentEvaluationRecorded,
  AgentEvaluationOverridden,
  CheckpointCaptured,
  CheckpointReverted,
  FileChanged,
  NoteChanged,
  TaskChanged,
  UploadChanged,
  ComposerChanged,
  PresenceChanged,
  ProjectActivity,
  ResourceChanged,
  AuditRecorded,
  PortOpened,
  PortClosed,
  TerminalOutput,
  TerminalClosed,
  RemoteChatEvent,
  RemoteChatQueue,
  GitCommitted,
  GitPushed,
  PreviewPublished,
  ReviewRequested,
  ReviewCompleted,
  ReviewFailed,
]);

export type DomainEvent = z.infer<typeof DomainEvent>;
export type DomainEventType = DomainEvent["type"];

/** A persisted event: the domain payload plus its position in the log. */
export const StoredEvent = z.object({
  id: z.string(),
  threadId: z.string().uuid().nullable(),
  projectId: z.string().uuid(),
  seq: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  event: DomainEvent,
});
export type StoredEvent = z.infer<typeof StoredEvent>;

/**
 * High-frequency events are streamed to clients but not worth a database row
 * each -- terminal bytes and token deltas would dominate the log and are
 * reconstructible from the completed turn. They are published to subscribers
 * and dropped from the durable stream.
 */
const TRANSIENT: ReadonlySet<DomainEventType> = new Set([
  "terminal.output",
  "terminal.closed",
  "remote_chat.event",
  "remote_chat.queue",
  "agent.thinking_delta",
  "agent.text_delta",
  "agent.output_progress",
  "agent.subagent_progress",
  "agent.tool_progress",
  "agent.retry",
  "agent.rate_limit",
  "context.usage",
  "agent.queued",
  "agent.admitted",
  "agent.checks_progress",
  "aside.answered",
  "aside.failed",
  "note.changed",
  "task.changed",
  "upload.changed",
  "composer.changed",
  "presence.changed",
  "project.activity",
  "resource.changed",
  "audit.recorded",
]);

export function isTransient(type: DomainEventType): boolean {
  return TRANSIENT.has(type);
}
