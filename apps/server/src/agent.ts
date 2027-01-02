import { nativeRouter } from "./native-router.js";
import { createHash, randomUUID } from "node:crypto";
import { ReportingRunMap } from "./native-shell.js";
import { pullRefsOf } from "./pull-mentions.js";
import { GATE_BUDGET_MS, type GateObserver } from "./done-gate.js";
import { TurnChecks } from "./turn-checks.js";
import { cpuLoad, recordGate, TurnClock } from "./turn-timing.js";
import { followupOf, type FollowupRequest, type FollowupTurn } from "./session-queue.js";
import { RoutedExecutor } from "./nodes/remote-executor.js";
import { contextAllowed, isDefaultRow, toRef, toView, type AgentProfiles } from "./agent-profiles.js";
import { quotaSpent, type SessionQuota } from "./quotas.js";
import type { ProfileRef } from "./profile-ref.js";
import { mkdir, readdir, rm, stat, writeFile } from "@ucch/workspace-fs/fs";
import { basename, delimiter, dirname, join } from "node:path";
import { and, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { agentDeliberations, agentRuns, events, projects, threads, turns, users, workspaces, type AgentProfile, type Database } from "@ucch/db";
import {
  KNOWLEDGE_TOOL_NAMES,
  KNOWLEDGE_WRITE_TOOLS,
  DB_TOOL_NAMES,
  hostToolSchemas,
  invalidateTree,
  type HeavyJobGate,
  runTool,
  runTurn,
  type ApprovalDecision,
  type ApprovalRequest,
  type Executor,
  type RegistryOptions,
  type DocumentsBackends,
  type ResearchBackends,
  type UploadStaging,
} from "@ucch/agent";
import {
  AgentPermissionMode,
  effectiveEffort,
  modelProfile,
  parseDirectives,
  resolveHarness,
  SAME_MODEL,
  type PickHarness,
  type ReviewerDirective,
  cliContextWindow,
  clipToBytes,
  estimateTokens,
  FRESH_PREFIX_TOKENS,
  handoffBudgetChars,
  handoffBudgetTokens,
  IDLE_COMPACT_LEAD_MS,
  idleCompactAt,
  idleCompactionSkip,
  offerCompactOnResume,
  overWindow,
  readingNeedsCompaction,
  handoffRatioOf,
  type ContextReading,
  type SessionPrefix,
  DEFAULT_AGENT_PERMISSION_MODE,
  isTransient,
  isRiskyCommand,
  isOpenRouterLimit,
  isUcchAgentTool,
  isSubscription,
  limitFallback,
  planDraftPrompt,
  planRoundOf,
  planRunPrompt,
  proposedPlanIn,
  type PlanRound,
  type PlanStage,
  UCCH_AGENT_ARGS,
  UCCH_AGENT_DESCRIPTION,
  UCCH_AGENT_GUIDE,
  UCCH_SUBAGENT_RULES,
  UCCH_AGENT_TOOL,
  SHOW_WIDGET_TOOL,
  WIDGET_TURN_NUDGE,
  asksForWidget,
  CODE_INDEX_RULES,
  isCodeIndexTool,
  needsApproval,
  readAgentSettings,
  classifyFailure,
  type FailureCategory,
  type ResumeTurn,
  continueMessage,
  ProviderRequestError,
  progressFileFor,
  previewNote,
  type PreviewContext,
  type InterruptedCall,
  REMOTE_CHAT_PROJECT_ID,
  isModelImageType,
  parseAttachmentManifest,
  type CliProviderId,
  type Command,
  type DelegationAccess,
  type DomainEvent,
  type QueueReason,
  type MessageImage,
  type MessageMode,
  type MessageKnowledge,
  ProviderId,
  type ComposerDraft,
  type ReasoningEffort,
  type TokenUsage,
  type WorkspaceAgentSettings,
  stoppedShort,
  PLAIN_LANGUAGE_RULE,
  isEvaluatorTool,
  isRunTool,
  DELEGATION_PARENT,
  routeSubagent,
  wantsOpenRouter,
  ENV_TOOL_NAMES,
  ENV_TOOLS_GUIDE,
  envRefsOf,
  formatEnvRef,
  type GateCheckTiming,
} from "@ucch/protocol";
import { effortByIntent, capturedExcerpt, IMAGE_GENERATE_TOOL, IMAGE_PROMPT_MAX, isOrchestratorTool, isRemoteSshTool, ORCHESTRATOR_TOOLS, STAFF_REPORT_TOOL, type SubagentEffort, OUTPUT_STORE_REQUEST, OUTPUT_TOOL_NAMES, USE_SKILL_TOOL, skillCatalog, type RemoteSshTool } from "@ucch/protocol/plain";
import type { RemoteCliTurnRunner } from "./remote-chat.js";
import {
  claudeSshToolNames,
  foldRemoteCliEvent,
  remoteCliInstructions,
  remoteCliPermission,
  remoteCliResult,
  remoteCliTally,
  REMOTE_CLI_DENIAL,
  remoteImageName,
  remoteScratchDir,
  remoteSshHostTools,
} from "./remote-cli-turn.js";
import {
  OMP_BRIDGE_READ_TOOLS,
  ompBridgeToolName,
  type AgentRun,
  type HostToolCall,
  type HostToolResult,
  type OmpMaintenanceInput,
  type OmpProvider,
  type OmpRunFiles,
  type ProviderImage,
  type ProviderRunInput,
  type RunContext,
} from "@ucch/providers";
import { detectStack } from "./clone.js";
import { previewContextFor } from "./preview-context.js";
import { decryptSecret } from "./crypto.js";
import { ensureProjectInfo, readProjectKnowledge } from "./dev-database.js";
import type { ProviderService } from "./providers.js";
import { ANTIGRAVITY_UNAVAILABLE } from "./decide.js";
import { applyProjection, readingOf, type ReviewResult } from "./engine.js";
import { projectRoot, treeFor, worktreeIdOf } from "./trees.js";
import { TurnSnapshots } from "./turn-snapshot.js";
import { WarmRuns, type WarmEntry } from "./warm-runs.js";
import type { Principal } from "./auth.js";
import type { EngineResult } from "./engine.js";
import { cliTranscriptExistsFor } from "./cli-session-files.js";
import { conversationRecap, exchangesOf } from "./thread-transcript.js";
import { buildHandoffBrief, handoffMessage, handoffPrompt, handoffTitle, renderTranscript, type BriefAsker } from "./omp-handoff.js";
import { messageText, RETAIN_PROMPT, retainStdin } from "./omp-memory.js";
import { runReview } from "./omp-review.js";
import { runGit } from "./git-exec.js";
import { isConnectionError, type EventStore } from "./eventstore.js";
import { contextLengthFor, openRouterBase, streamCompletion, supportsImages } from "./openrouter.js";
import { describeGenerated, generateImage, ImageGenerationError } from "./image-generation.js";
import { stagedImageDescriber } from "./describe-image.js";
import { documentationPrompt } from "./documents.js";
import { designInstructions, designPrompt, listDesigns } from "./design.js";
import type { KnowledgeService } from "./knowledge.js";
import { briefedPrompt, EMPTY_BRIEF, researchAsk } from "./research.js";
import { DeltaCoalescer, isDelta } from "./delta-coalescer.js";
import type { TurnSlots } from "./fleet-scheduler.js";
import { LOCAL_NODE_ID } from "@ucch/protocol";
import { TurnScheduler, type TurnKind } from "./turn-scheduler.js";
import type { ResourceGovernor } from "./resource-governor.js";
import { CouncilRunner } from "./council.js";
import { deliberationSettings, reviewAfterTurn, type DeliberationDeps, type DeliberationParent } from "./deliberations.js";
import { PeerReviewer } from "./peer-review.js";
import { DEFAULT_OMP_SETTINGS, writeOmpOverlay, type OmpPreset } from "./omp-overlay.js";
import { bridgeServer, hookCommand, writeCaptureEnv, writeClaudeMcpConfig, writeCodexBridge } from "./omp-bridge-config.js";
import type { ArgvWrapper } from "./child-priority.js";
import { registry as metrics } from "./metrics.js";
import type { EventBus } from "./bus.js";
import { catalogue } from "./openrouter.js";
import type { EvaluatorHost } from "./runs/agent-evaluator.js";
import { accountOpenRouterKey, anonCatalogue, baseUrlFor, parseKeyedModel, type ModelKeyStore } from "./model-keys.js";
import type { Complete } from "@ucch/agent";
import type { BrowserManager } from "@ucch/browser";
import { browserSpec, isBrowserOp, type BrowserProvider, type BrowserResult } from "@ucch/browser/tools";
import { ChoiceWaiters, accountBlocker, harnessAvailability, harnessLabel, limitOptions, limitReset, waitOption, type LimitAccount } from "./choices.js";
import { AgentMessaging, COLLABORATION_GUIDE, limitStillOpen } from "./agent-messaging.js";
import { roleGuide, roleOf, type SessionRole } from "./orchestrator/guide.js";
import { decideRetry, lastTurnWorked, recentlyFailed, type RetryDecision } from "./turn-retry.js";
import type { AgentKnowledge } from "./agent-knowledge.js";
import type { AgentOutputs } from "./agent-outputs.js";
import type { AgentDatabase, DbWriteRequest } from "./agent-database.js";
import type { EnvUseService } from "./env-use.js";
import { KNOWLEDGE_TOOLS_GUIDE, type KnowledgeCatalog } from "./knowledge-catalog.js";
import { SKILL_CHAT_RULES } from "./skill-chat.js";
import { SkillUse, type MatchedSkills, type SkillReply } from "./skill-use.js";
import { dbSkillStore, enabledSkills, type SkillStore } from "./skills.js";
import { assembleCliInstructions, planSessionPrefix } from "./cli-instructions.js";
export { ompInstructions } from "./cli-instructions.js";
import { limitResumeAt, subagentsToRecreate } from "./handoff-subagents.js";
import { SubagentRunner, type SubagentHarness, type SubagentMachines, type SubagentServers, type SubagentCall, type SubagentRequest } from "./subagents.js";
import { TurnSupervisor, type Finding, type SupervisorPolicy } from "./turn-supervisor.js";
import type { OpenedMemory, SessionMemory } from "./session-memory.js";

/** The code index as the agent turns use it (`code-index/tools.ts`, `code-index/service.ts`). */
export interface AgentCodeIndex {
  /** One `code_*` call, bound to the session; never throws for a refusal. */
  call(threadId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: string; isError?: boolean }>;
  /** Whether a turn of this harness in this project gets the tools. */
  offersTools(projectId: string, provider: "native" | "claude" | "codex" | "omp"): Promise<boolean>;
  /** The `<workspace_projects>` block, or null. */
  workspaceMap(projectId: string): Promise<string | null>;
}

export interface AgentOptions {
  secretKey: string | undefined;
  /**
   * How long before a Claude Code session's prompt cache runs out its idle
   * compaction starts (plan2 §3.3). `IDLE_COMPACT_LEAD_MS` when absent.
   */
  idleCompactLeadMs?: number;
  /**
   * A stored OpenRouter key was decrypted for a call: its ciphertext, for
   * the account's "last used" (`KeyUsage.touchCiphertext`). Never the key.
   */
  onKeyUsed?: (encrypted: string) => void;
  /**
   * The account's named model keys (OpenRouter, AnonRouter). A native turn
   * on a model id of the form `@<keyId>/<model>` bills that key instead of
   * the default one.
   */
  modelKeys?: ModelKeyStore;
  defaultModel: string;
  /** For `web_search` and for compaction. Never the coding model. */
  searchModel: string;
  /**
   * The OpenRouter model `image_generate` draws with (`IMAGE_MODEL`). Absent
   * or empty, no harness is offered the tool.
   */
  imageModel?: string;
  /** Host directory the project workspaces live under. */
  workspaceRoot: string;
  maxIterations: number;
  registry: RegistryOptions;
  /** The account's skills; the database's when absent. */
  skillStore?: SkillStore;
  /**
   * The workspace's knowledge -- notes, Resources, knowledge bases -- for the
   * agents' `knowledge_*`, `note_write` and `resource_write` tools, on every
   * harness. Absent, no turn is offered them.
   */
  knowledgeTools?: AgentKnowledge;
  /**
   * Large tool output kept out of the context (plan12): captured by the
   * native loop and, through the bridge's hook, by Claude Code; searched
   * with `output_search` / `output_read`. Absent, results are cut as they
   * always were and no turn is offered the tools.
   */
  outputs?: AgentOutputs;
  effortByIntent?: boolean;
  /**
   * Agents started while their message is typed (`warm-runs.ts`). `room`:
   * whether the server has any to spare. Absent, every turn starts its own.
   */
  warm?: { max: number; idleMs: number; room?: () => boolean };
  verification?: {
    run(input: {
      executor: Executor;
      stack: string | null;
      threadId: string;
      paths: string[];
      base: string | null;
      shadow: { dir: string; tree: string };
      signal: AbortSignal;
      /** Subagents whose changes this gate covers, by who made them (plan15 Phase 2). */
      subagents?: { label: string; paths: string[] }[];
      observe?: GateObserver;
      budgetMs?: number;
    }): Promise<string | null>;
    /** How long a turn's checks may take in all; `GATE_BUDGET_MS` when absent. */
    budgetMs?: number;
    diagnose(workspace: string, paths: string[], shadow: { dir: string; tree: string }): Promise<string>;
    /** Sends a failed report back as the session's next message, for a harness with no stop hook. */
    followUp?(request: FollowupRequest): boolean;
  };
  /** The one-line-per-item index of each workspace's knowledge, handed to every agent beside the tools. */
  knowledgeCatalog?: KnowledgeCatalog;
  /**
   * The workspace's saved database connections, for the `db_*` tools.
   * Offered beside the knowledge tools, whose catalog lists them.
   */
  databaseTools?: AgentDatabase;
  /** The project's environment variables, for the `env_*` tools: each use waits for a person (`env-use.ts`). */
  envUse?: EnvUseService;
  /**
   * The code index (plan7): the `code_*` tools on every harness, for a
   * session whose project has a serving index. Absent, no turn is offered them.
   */
  codeIndex?: AgentCodeIndex;
  /**
   * Attachment staging, for `attach_upload`. Optional so a harness can run
   * without it; the tool then says so rather than failing obscurely.
   */
  uploads?: UploadStaging;
  /**
   * The research pipeline's backends, for a turn sent in research mode.
   * Built once at boot from the server's configuration; the search half is
   * bound to each turn's own key inside the loop.
   */
  research: ResearchBackends;
  /**
   * The document pipeline -- the doc kit's path, its interpreter, and the
   * vision model -- for a turn sent in documentation mode.
   */
  documents: DocumentsBackends;
  /**
   * The public address of a project's preview (`projectUrl`), for the
   * person: a turn whose dev server is up is told it beside the loopback
   * address its own browser opens (`preview-context.ts`).
   */
  previewUrl?: (hash: string, port: number) => string | null;
  /** How a turn finds its project's dev server; tests replace the loopback probe. */
  previewProbe?: (port: number, projectId: string) => Promise<string | null>;
  /**
   * The workspace's knowledge bases, for a message sent with some picked
   * (`thread.send`'s `knowledge`). Absent, such a message runs as usual.
   */
  knowledge?: KnowledgeService;
  /**
   * The pull requests a message names as `#123`, written out for the
   * agent: title, state, branches, description, files and the latest
   * comments, read with `userId`'s git account. Null when the project has no
   * host the account reaches, or none of them exists.
   */
  pullRequests?: (projectId: string, userId: string, numbers: number[]) => Promise<string | null>;
  /**
   * Where the native loop's document renders wait for one another: one gate
   * for the whole server, so `DOC_JOBS_MAX` holds across every turn.
   */
  heavyJobs?: HeavyJobGate;
  /** Puts the native loop's tool calls behind a lower priority (child-priority.ts). */
  wrapArgv?: ArgvWrapper;
  /**
   * The folder to put first on PATH for a command run in a workspace: that
   * project's runtime versions (runtimes/manager.ts `pathFor`).
   */
  runtimePath?: (cwd: string) => string | null;
  /** The project's other variables for a process in `cwd` (plan3 §2.6). */
  runtimeEnv?: (cwd: string, threadId?: string) => Record<string, string> | null;
  /**
   * The CLI providers. Optional so a harness can run with the native loop
   * alone; a turn that asks for one then fails with a message saying so.
   */
  providers?: ProviderService;
  /**
   * Named subscription accounts. Absent: every Claude Code and Codex turn
   * runs on the subject's Default account, as before profiles.
   */
  profiles?: AgentProfiles;
  /** False refuses `claude` and `codex` outright: see `cliProvidersEnabled`. */
  cliEnabled?: boolean;
  /**
   * Where turns wait for a slot (`turn-scheduler.ts`). Absent: two CLI turns
   * per account, and no limit beyond that.
   */
  scheduler?: TurnSlots;
  /** The server a thread's folder is on (`StorageResolver.nodeOfThread`). Absent: always main. */
  /** Other servers a subagent can be put on by name, and its work brought back from. */
  subagentServers?: SubagentServers;
  /** Work sent to and taken from another UCCH (`delegation/`, plan17 D4). */
  delegation?: {
    machines: Omit<SubagentMachines, "accessOf">;
    /** The mode a session that works for another machine is held to; null for any other. */
    modeOf(threadId: string): AgentPermissionMode | null;
    /** Such a session's question to the agent that sent its task. */
    question(threadId: string, messageId: string, text: string): Promise<{ text: string } | { error: string }>;
  };
  serverOf?: (thread: { projectId: string; nodeId?: string | null }) => Promise<string>;
  /**
   * Pauses running turns at the server's CPU and memory limits (plan6 §3).
   * Absent: nothing is ever paused.
   */
  governor?: ResourceGovernor;
  /**
   * The supervisor over running turns (`turn-supervisor.ts`): its policy, or
   * false to turn it off. On, with its defaults, when absent. It acts on
   * `superviseTick`, which the server calls on a timer.
   */
  supervisor?: Partial<SupervisorPolicy> | false;
  /** How often a running turn saves what it has streamed so far (`threads.inflight`). 5 s when absent. */
  inflightEveryMs?: number;
  /** The waits before a turn its provider failed is tried again (`PROVIDER_RETRY_MS`). */
  providerRetryMs?: readonly number[];
  /** How often a turn's end is stored again while the database is away (`SAVE_RETRY_MS`). */
  saveRetryMs?: number;
  /** How long a handover's brief waits for room to be written before the conversation goes over as it is. Default `BRIEF_WAIT_MS`. */
  briefWaitMs?: number;
  /** How long a restart's continues are spaced apart, so a recovered server is not stampeded. 5 s when absent. */
  continueSpacingMs?: number;
  /** How long streamed tokens are held to be sent together; see `DeltaCoalescer`. 40 ms when absent. */
  streamFlushMs?: number;
  /** Subagents one OMP turn may run at once (`OMP_WORKERS_PER_TURN`). 4 when absent. */
  ompWorkersPerTurn?: number;
  /** `OMP_ENABLED`: new "Custom" threads run on OMP; see `resolveProvider`. */
  ompEnabled?: boolean;
  /**
   * The engine, for what a handoff starts as the person who asked for it:
   * the new thread and its first message (solution §5.4). Without it a
   * handoff fails with why.
   */
  dispatch?: (principal: Principal, command: Command) => Promise<EngineResult>;
  /**
   * Sync mode's runner lease (plan14 §3, `SyncService`). Asked only for a
   * `sync` project's turns: a session a personal device holds is not run
   * here, and main's own turns are recorded so a handover waits for their
   * boundary. Absent, or any other project: turns run as always.
   */
  sync?: SyncTurnGate;
  /**
   * The OMP bridge (solution §10), offered to a Claude Code or Codex turn
   * when its workspace turns it on (`agent_settings.ompBridge`). Absent: never.
   */
  ompBridge?: OmpBridgeOptions;
  /**
   * The bus, for following a subagent's session (`ucch_agent`). Without it
   * (and `dispatch`), no turn is offered subagents on other harnesses.
   */
  bus?: Pick<EventBus, "subscribe">;
  /**
   * Which sessions' memories a run recalls (`session-memory.ts`). Without
   * it every run reads and writes its project's one bank.
   */
  memory?: SessionMemory;
  /**
   * The agents' shared browser (`@ucch/browser`). Absent: no Chromium on
   * this server, or `BROWSER_ENABLED=false`; no turn gets browser tools.
   */
  browser?: BrowserManager;
  /** What one review may cost before it stops (`PEER_REVIEW_MAX_COST_USD`). 2 when absent. */
  peerReviewMaxCostUsd?: number;
  /** What one council may cost before it concludes (`COUNCIL_MAX_COST_USD`). 5 when absent. */
  councilMaxCostUsd?: number;
  /**
   * Runs (plan15 L1): told when a turn ends, asked whether a thread is in
   * one (its limits wait rather than ask, its turns get the `runs` tools),
   * and handed the `run_*` tool calls. Absent: no runs on this server.
   */
  runs?: RunHooks | undefined;
  /** Projects' Orchestrators and their staff (plan20): their tools, and cards that outlive a restart. */
  orchestrator?: OrchestratorHooks | undefined;
  /**
   * The Terminal section's agent's `ssh_*` tools, for a CLI harness's turn
   * there (`runRemoteCliTurn`): from its bridge (`collaboration`) or OMP's
   * host tools. Runs one on the conversation's live SSH connection after
   * the person approves it. Absent: those turns' tool calls fail.
   */
  remoteTools?: RemoteSshTools;
}

/** Runs the Terminal agent's `ssh_*` tools (`remote-cli-turn.ts`, wired in `index.ts`). */
export interface RemoteSshTools {
  call(
    turn: { chatId: string; turnId?: string | undefined },
    name: RemoteSshTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ text: string } | { error: string }>;
}

/** What the agent reactor asks of the Orchestrators (`orchestrator/service.ts`). */
export interface OrchestratorHooks {
  call(threadId: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string } | { error: string }>;
  /** Takes the answer to a card of its own; false when the card is not one. */
  choice(threadId: string, requestId: string, optionId: string | null, userId: string): Promise<boolean>;
}

/** What the agent reactor asks of the run driver (`runs/driver.ts`). */
export interface RunHooks {
  afterTurn(threadId: string, end: { turnId?: string | undefined; stoppedByPerson: boolean; failed?: boolean; category?: FailureCategory }): Promise<void>;
  isRunThread(threadId: string): Promise<boolean>;
  call(threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string } | { error: string }>;
  /**
   * The run evaluator a thread's session is (plan15 L5a), if it is one: its
   * turns are read-only on code but not sealed -- shell commands, the
   * evaluator's tools, and the browser where `browser`.
   */
  evaluatorSession?(threadId: string): { browser: boolean } | null;
}

/** What the server knows about the OMP bridge: where it is, and where its calls take a slot. */
export interface OmpBridgeOptions {
  /** `OMP_BRIDGE_BIN`. */
  bin: string;
  /** `OMP_BIN`: the `omp` each bridge call starts. */
  ompBin: string;
  /** The scheduler socket `leases` listens on. */
  socket: string;
  /** `OMP_BRIDGE_MAX_SECONDS`. */
  maxSeconds: number;
  /** One token per turn, revoked when it ends (`bridge-leases.ts`). */
  leases: {
    register(holder: { ownerId: string; threadId: string; turnId?: string; remote?: boolean }): { token: string; revoke(): void };
    /** A token refused until its turn starts (`BridgeLeases.reserve`). Absent: no agent is started ahead of its message. */
    reserve?(holder: { ownerId: string; threadId: string }): { token: string; activate(turnId: string): void; revoke(): void };
  };
}

/** The bridge of one CLI run: what its argv names, and the files and token behind it. */
type OpenedBridge = Pick<ProviderRunInput, "mcpConfigPath" | "codexMcp" | "captureHook"> & {
  doneHook?: { command: string };
  captureEnv?: Record<string, string>;
  omp: boolean;
  /** Its MCP server as the CLI is told of it, the token aside: part of what a warm run is matched on. */
  config: string;
  /** A reserved bridge starts answering, for this turn. */
  activate(turnId: string): void;
  dispose(): Promise<void>;
};

/** How a turn was asked for: carried on the command, not the event. */
interface TurnOptions {
  subagentId?: string;
  /** The handle a Claude Code subagent is continued by, from its own events. */
  subagentHandle?: string | undefined;
  model?: string | undefined;
  effort?: ReasoningEffort | undefined;
  provider?: ProviderId | undefined;
  mode?: MessageMode | undefined;
  /** Plan mode's stage (`plan-mode.ts`): a read-only draft, or running the approved plan. */
  plan?: PlanStage | undefined;
  /** The pictures this message shows the model (`thread.send`'s `images`). */
  images?: readonly MessageImage[] | undefined;
  /** The knowledge bases this message is answered from, and whether the web is allowed too. */
  knowledge?: MessageKnowledge | undefined;
  /** Nobody is there to answer: a turn a limit stopped, sent at its time. */
  unattended?: boolean | undefined;
  /** Something reads this turn's result as it ends (the task pipeline): its checks hold it open. */
  checksFirst?: boolean | undefined;
  /** This message is the done gate's own follow-up, and which. */
  followup?: FollowupTurn | undefined;
  /** The message's `@reviewer` and `@council`, from its event. */
  directives?: Extract<DomainEvent, { type: "user.message" }>["directives"];
  /** The turn's id, when it was named before it opened. */
  turnId?: string | undefined;
  /** What a council left for the turn to answer from. */
  moderator?: string | undefined;
  /** A person wrote the message: its `/word` and trigger words bring skills with them. */
  person?: boolean | undefined;
  /** Where to look for skills when the message is not a person's as a whole: the plan in a task's prompt. */
  skillText?: string | undefined;
}

/** A steering message waiting to be read. */
interface PendingSteer {
  messageId: string;
  text: string;
  principal: Principal | undefined;
  supervisor?: true;
  /** It with its skills, worked out once. */
  prepared?: Promise<{ prompt: string; attachment: string }>;
  ready?: { prompt: string; attachment: string };
}

const withAttachment = (ready: { prompt: string; attachment: string }) =>
  ready.attachment ? `${ready.attachment}\n\n${ready.prompt}` : ready.prompt;

/** Whether a message is a person's own words, rather than the harness's or another agent's. */
function personAuthored(principal: Principal | undefined): boolean {
  return Boolean(principal) && !principal!.internal && principal!.sessionId !== "task-pipeline";
}

/** Checks running on after their turn's end. */
interface AfterChecks {
  projectId: string;
  workspace: string;
  controller: AbortController;
  /** Where the work they cover began. */
  start: FollowupTurn["start"];
  /** The session is being deleted: nothing more is written to it. */
  gone: boolean;
}

/** How a turn came out, for what follows it. */
interface TurnReport {
  /** It reached its own end: whatever asked it to stop came too late. */
  finished?: boolean;
  /** A Sync project's turn main recorded in the session's lease: its end is recorded too. */
  syncTurn?: boolean;
  turnId?: string;
  end?: "completed" | "cancelled" | "failed";
  /** A failed turn's harness, what kind of failure it was, and whether it is tried again. */
  failure?: { provider: ProviderId; category: FailureCategory; retry: RetryDecision; resume?: Extract<DomainEvent, { type: "thread.resume_scheduled" }> };
}

/** What a turn asks of sync mode's runner lease (`SyncService`). */
export interface SyncTurnGate {
  /** Refused (`ok: false`) with the device in `holder` when one holds the session. */
  mainTurnStarted(threadId: string, turnId: string, alive?: (turnId: string) => boolean): Promise<{ ok: boolean; reason: string | null; holder: string | null }>;
  mainTurnEnded(threadId: string, turnId: string): Promise<unknown>;
  deviceName(nodeId: string): Promise<string | null>;
}

/** A turn that stopped on a usage limit: whose, and when it resets if the CLI said. */
interface LimitHit {
  provider: ProviderId;
  resetsAt: string | null;
}

/** What a reviewer's or council member's session is told when a tool would need asking. */
const READ_ONLY_DENIAL = "This session is read-only, and nobody is there to ask. Use the tools that read.";

/** The session a scheduled resume is sent under. */
const RESUME_SESSION = "scheduled-resume";

/** What a turn that had begun its work is asked when its limit has reset. */
const RESUME_MESSAGE = "The usage limit has reset. Carry on with the task from where you left off.";

/** How long a limit card waits on another account's usage meter before offering it unchecked. */
const ACCOUNT_QUOTA_MS = 5_000;

/** `promise`, or a rejection once `ms` have passed. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** How soon a resume whose thread was busy at its time is tried again. */
const RESUME_RETRY_MS = 60_000;

/** How soon a continue that waits for the server's resources looks again. */
const CONTINUE_RETRY_MS = 15_000;

/** How often what ended while the database was away is stored again. */
const SAVE_RETRY_MS = 15_000;

/** How long a handover's brief waits for room on the server to be written. */
const BRIEF_WAIT_MS = 60_000;
/** A place for one of a brief's writers, or an error when none came free in time. */
type BriefSlot = (request: Pick<Parameters<TurnSlots["acquire"]>[0], "ownerId" | "kind" | "nodeId">) => Promise<() => void>;

/** The most of a turn's streamed text kept in `threads.inflight`. */
const MAX_INFLIGHT_CHARS = 200_000;

/** The account a turn is billed to; see `#owner`. */
interface TurnOwner {
  id: string;
  /** The person behind the turn, even when `id` is the workspace's subject. */
  personId: string;
  openrouterKeyEncrypted: string | null;
  defaultModel: string | null;
  defaultProvider: string | null;
  agentPermissionMode: string | null;
}

/** How many turns pass between looks at a project's stack. */
export const STACK_RECHECK_TURNS = 5;

/** Whether the project's `turns`th turn is one after which its stack is looked at again. */
export function shouldRecheckStack(turns: number): boolean {
  return turns > 0 && turns % STACK_RECHECK_TURNS === 0;
}

/**
 * Which model a turn runs on.
 *
 * Narrowest first: what this turn asked for, then the account's default from
 * Settings, then the server's `DEFAULT_MODEL`. Empty strings count as absent,
 * because that is what a cleared field and an absent column both arrive as --
 * and a turn started against the model id `""` fails at OpenRouter with an
 * error nobody can place.
 */
export function resolveModel(
  requested: string | undefined,
  accountDefault: string | null,
  serverDefault: string,
): string {
  return requested?.trim() || accountDefault?.trim() || serverDefault;
}

/** `ucch_agent` as an OMP host tool: the bridge's tool, described the same way. */
const UCCH_AGENT_HOST_TOOL = {
  name: UCCH_AGENT_TOOL,
  label: "Subagent (any harness)",
  description: UCCH_AGENT_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      description: { type: "string", description: UCCH_AGENT_ARGS.description },
      task: { type: "string", description: UCCH_AGENT_ARGS.task },
      model: { type: "string", description: UCCH_AGENT_ARGS.model },
      background: { type: "boolean", description: UCCH_AGENT_ARGS.background },
      server: { type: "string", description: UCCH_AGENT_ARGS.server },
    },
    required: ["description", "task"],
    additionalProperties: false,
  },
};

const EFFORTS: ReadonlySet<string> = new Set(["off", "low", "medium", "high", "xhigh", "max"]);
const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

function isEffort(value: string): value is ReasoningEffort {
  return EFFORTS.has(value);
}

/** Which of the scheduler's limits a provider's turn counts against. */
export function turnKindOf(provider: ProviderId): TurnKind {
  return provider === "native" ? "native" : provider === "omp" ? "omp" : "cli";
}

/**
 * Which backend a turn runs on.
 *
 * A bound thread wins over everything: its CLI session cannot move. Then
 * what the turn asked for, then the account's default, then the native loop.
 * `decide()` has already refused a request that disagrees with the binding,
 * so the first two never conflict by the time this runs.
 *
 * With `ompEnabled` (`OMP_ENABLED`), "Custom" is OMP: a thread not yet bound
 * that would start on the native loop starts on OMP instead. A thread
 * already bound to the native loop stays on it, because its history is the
 * native session log, which OMP cannot resume (solution §11).
 */
export function resolveProvider(
  requested: ProviderId | undefined,
  threadBound: string | null,
  accountDefault: string | null,
  options: { ompEnabled?: boolean; antigravityEnabled?: boolean } = {},
): ProviderId {
  const known = (value: string | null | undefined): ProviderId | null =>
    value === "native" || value === "claude" || value === "codex" || value === "omp" || value === "antigravity" ? value : null;
  const bound = known(threadBound);
  if (bound) return bound;
  // An account default of Antigravity left behind by a pilot since turned
  // off falls back as no default would (plan11); one asked for by name is
  // refused by `decide()` instead.
  const fallback = known(accountDefault);
  const usableDefault = fallback === "antigravity" && !options.antigravityEnabled ? null : fallback;
  const chosen = known(requested) ?? usableDefault ?? "native";
  return chosen === "native" && options.ompEnabled ? "omp" : chosen;
}

/**
 * The reactor that answers a user message.
 *
 * `decide()` records that the person said something; this is what happens
 * next. It runs after the transaction that appended `user.message` commits,
 * so the history it reads back already includes the message it is replying
 * to -- there is no ordering trick here, just the engine's guarantee.
 *
 * The turn itself lives in `@ucch/agent`. What stays here is everything the
 * loop must not know about: the database, the key, the event store, and the
 * workspace directory.
 */
/**
 * Subagents the turns ran (OMP OM5.4), counted as each ends: OMP's `task`
 * workers and Claude Code's `Agent` subagents, by provider and how they
 * ended. Named for OMP, whose worker fan-out is what it watches.
 */
const failuresTotal = metrics.counter("agent_turn_failures_total", "Agent turns that failed, by the kind of failure", ["category"]);
const retriesTotal = metrics.counter("agent_turn_retries_total", "Automatic tries scheduled after a provider failure, by provider", ["provider"]);
const subagentsTotal = metrics.counter("omp_subagents_total", "Subagents agent turns ran, by provider and how they ended", [
  "provider",
  "status",
]);

/**
 * Where the wait before a reply goes, phase by phase, so a slow first token
 * can be pinned on a step rather than guessed at:
 * - `slot_wait`: the turn waiting for a CLI slot (`TurnScheduler`).
 * - `pre_turn`: attachments, the tree snapshot and the knowledge and pull
 *   request lookups, up to `turn.started`.
 * - `snapshot`: the tree snapshot alone, most of `pre_turn` in a new session.
 * - `cli_setup`: the bridge, instructions and provider, up to the spawn.
 * - `first_event`: spawn to the CLI's first event (its own start-up).
 * - `first_text`: spawn to the first streamed word of the reply.
 */
const turnPhaseSeconds = metrics.histogram(
  "turn_phase_seconds",
  "Time each step before an agent turn's first output took, by provider and phase",
  undefined,
  ["provider", "phase"],
);
const observePhase = (provider: string, phase: string, since: number) =>
  turnPhaseSeconds.observe({ provider, phase }, (performance.now() - since) / 1000);

/**
 * The wait as the person has it: from the message being taken up to the first
 * sign of the reply (`first`: `thinking`, when the model thinks first, and
 * `text`), and whether the CLI was waiting for it (`start`: `warm` or `cold`).
 */
const firstOutputSeconds = metrics.histogram(
  "turn_first_output_seconds",
  "Time from a message to the first thinking and the first word of its reply, by provider and start (warm or cold)",
  [0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 15, 20, 30, 60, 120],
  ["provider", "start", "first"],
);

/**
 * From the message being taken up to the CLI's first event, which says it has
 * the prompt: the part of the wait that is UCCH's, held to 2 s (plan19).
 */
const startSeconds = metrics.histogram(
  "turn_start_seconds",
  "Time from a message to its agent's first event, by provider and start (warm or cold)",
  [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 15, 30, 60],
  ["provider", "start"],
);

/** How long a tree read ahead of a message stays recent enough not to be read again while it is typed. */
const SNAPSHOT_AHEAD_MS = 60_000;

/** `/btw`: how long a side question may take, and how long its answer may run. */
const ASIDE_TIMEOUT_MS = 120_000;
const ASIDE_MAX_TOKENS = 2_000;
/** How long Codex's list of models is trusted for its small one. */
const CODEX_SMALL_TTL_MS = 60 * 60_000;

/** The frame a `/btw` question is asked in: the conversation, then the question. */
export function asidePrompt(transcript: string, question: string): string {
  return [
    "You are answering a quick side question about the coding session below, while its agent may still be working.",
    "Answer briefly, from the conversation alone. You have no tools: do not offer to run, read or change anything.",
    PLAIN_LANGUAGE_RULE,
    "",
    "<transcript>",
    transcript || "(nothing has been said yet)",
    "</transcript>",
    "",
    "Side question:",
    question,
  ].join("\n");
}

/** Whether a turn reached its own end, rather than being stopped, cut off by a limit or ended without saying how. */
function finishedItself(stopReason: string | null): boolean {
  return stopReason !== null && stopReason !== "cancelled" && !stoppedShort(stopReason);
}

export class AgentTurnReactor {
  /**
   * One controller per running turn.
   *
   * `thread.cancel` produces no side effect of its own -- the decision
   * records the request, and the reactor is handed the command, which is the
   * hook that reaches in here and stops the run. Cleared in `finally`, so a
   * finished turn never leaves a controller behind for the next one to abort.
   */
  /** Reports turn start and end to the UCCH Native shell idle gate (plan14 §6); a plain Map elsewhere. */
  readonly #running = new ReportingRunMap<AbortController>();
  /** This process is going down: nothing waits for the database any more. */
  #stopping = false;

  /** CLI runs in flight, to kill on shutdown. */
  readonly #cliRuns = new Set<AgentRun>();
  /** Whose login each CLI run is on, for stopping one subject's runs of one provider. */
  readonly #cliRunOwners = new Map<AgentRun, { ownerId: string; provider: ProviderId }>();

  /** The CLI run per thread, for delivering a permission answer to it. */
  readonly #cliByThread = new Map<string, AgentRun>();
  /**
   * Steering messages not yet handed to the agent, per thread, with who sent
   * each. A CLI run that takes input gets them at once (`#steerLive`); the
   * native loop takes them at its next step (`#drainSteers`); what is left
   * when the turn ends goes on as the next message, or back to the composer
   * when the turn was stopped (`#afterSteers`).
   */
  readonly #steers = new Map<string, PendingSteer[]>();
  /** The turn a thread's steering can bring skills into (`#steerPrompt`). */
  readonly #skillTurns = new Map<string, { turnId: string; userId: string; dedupe: boolean }>();
  /** `use_skill` waiting for a person in Permission mode, per thread. */
  readonly #skillPrompts = new Map<string, Map<string, (reply: SkillReply) => void>>();
  /** Every skill card ever raised: a late answer to one must not allow anything else. */
  readonly #skillRequests = new Set<string>();
  #skillUseMade: SkillUse | undefined;
  /** Whether a project is the hidden Skills project. */
  readonly #skillProjects = new Map<string, boolean>();
  /** Watches open turns for one stuck in a loop or gone quiet; null when turned off. */
  readonly #supervisor: TurnSupervisor | null;
  /** Each supervised turn: what the supervisor's actions reach it through. */
  readonly #supervised = new Map<string, { turnId: string; controller: AbortController; append: (events: readonly DomainEvent[]) => Promise<unknown> }>();
  /** Turns the supervisor is stopping, and whether a follow-up goes on after. */
  readonly #supervisorStops = new Map<string, { followUp: boolean }>();
  /** When the supervisor stopped each thread's recent turns: after two in an hour it leaves the next to the person. */
  readonly #supervisorStopTimes = new Map<string, number[]>();
  /** Turns the resource governor is stopping, and why: they continue by themselves (plan6 §3). */
  readonly #pausing = new Map<string, "cpu" | "memory">();
  /** Each thread's tool calls that have started and not yet returned, oldest first. */
  readonly #inFlight = new Map<string, Map<string, InterruptedCall>>();
  /** The call that was running when the governor stopped a thread's turn, for its continue message. */
  readonly #stoppedDuring = new Map<string, InterruptedCall>();
  /** A frozen native turn's gate, awaited by its loop before each step. */
  readonly #gates = new Map<string, () => Promise<void>>();
  /**
   * Idle compactions armed, per thread (plan2 §3.3). The due time itself is
   * `threads.idle_compact_at`, so a restart re-arms them
   * (`rearmIdleCompactions`); this is only the timer.
   */
  readonly #idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Scheduled resumes armed, per thread: only the timer, as above (`threads.scheduled_resume`). */
  readonly #resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Threads whose prompt someone answered with "Allow All": every later
   * question on them is allowed without asking. In memory on purpose -- it
   * is "this session", and a restart is a fair place for it to end.
   */
  readonly #allowAll = new Set<string>();

  /**
   * Questions a person has not answered yet, per thread: the native loop's,
   * which wait on a promise here, and the CLI's, which wait on its stdin.
   * "Allow All" answers every one of them, not only the one it was on.
   */
  readonly #nativePrompts = new Map<string, Map<string, (decision: ApprovalDecision) => void>>();
  readonly #cliPrompts = new Map<string, Set<string>>();
  /**
   * SQL waiting for a person (`#approveDatabaseWrite`), per thread. Apart
   * from `#nativePrompts` on purpose: "Allow All" never answers these.
   */
  readonly #dbPrompts = new Map<string, Map<string, (decision: ApprovalDecision) => void>>();

  readonly #scheduler: TurnSlots;

  /** Choice cards a subagent is waiting on (`SubagentRunner`). */
  readonly #choices = new ChoiceWaiters();

  /** `ucch_agent` subagents: absent without a bus and a dispatcher. */
  readonly #subagents: SubagentRunner | null;
  readonly messaging: AgentMessaging | null;
  readonly #reviewer: PeerReviewer | null;
  readonly #council: CouncilRunner | null;
  #ompProbe: { at: number; value: Promise<boolean> } | null = null;

  readonly #snapshots: TurnSnapshots;

  /**
   * Each running turn's `ucch_agent` calls not yet matched to the subagent
   * they started: a bridge call reaches the server without the CLI's tool
   * call id, so it is matched here by its task (`#claimCall`).
   */
  readonly #checks = new Map<string, TurnChecks>();
  /** The checks running after a session's last turn ended, by thread. */
  readonly #afterChecks = new Map<string, AfterChecks>();
  /** Where work began whose checks were stopped: the thread's next checks start from there, so none of it goes unchecked. */
  readonly #unchecked = new Map<string, { workspace: string; start: FollowupTurn["start"] }>();
  /** A Sync project's turn running here, per thread, as its lease records it. */
  readonly #syncTurns = new Map<string, string>();
  readonly #spawnCalls = new Map<string, { turnId: string; calls: { toolUseId: string; task: string | null }[] }>();
  /** When each session's tree was last read ahead of its message. */
  readonly #readAhead = new Map<string, number>();
  /** Agents started while their message is typed; null when turned off. */
  readonly #warm: WarmRuns<OpenedBridge | null> | null;

  constructor(
    private readonly db: Database,
    private readonly store: EventStore,
    private readonly options: AgentOptions,
    private readonly onError: (error: unknown) => void,
  ) {
    this.#snapshots = new TurnSnapshots(options.workspaceRoot);
    this.#warm = options.warm ? new WarmRuns({ max: options.warm.max, idleMs: options.warm.idleMs, onError }) : null;
    this.#supervisor =
      options.supervisor === false
        ? null
        : new TurnSupervisor(
            {
              nudge: (threadId, turnId, finding) => void this.#supervisorNudge(threadId, turnId, finding).catch(onError),
              stop: (threadId, turnId, finding) => void this.#supervisorStop(threadId, turnId, finding).catch(onError),
            },
            options.supervisor ? { policy: options.supervisor } : {},
          );
    this.#scheduler =
      options.scheduler ?? new TurnScheduler({ cliPerUser: 2, cliTotal: Infinity, nativeTotal: Infinity });
    const { bus, dispatch } = options;
    this.messaging = dispatch ? new AgentMessaging(db, store, dispatch, onError) : null;
    this.#subagents =
      bus && dispatch
        ? new SubagentRunner({
            db,
            store,
            bus,
            dispatch,
            harnesses: (subject, model, parent) => this.#routingHarnesses(subject, model, parent),
            freeAccount: (threadId, subject, provider) => this.#freeAccount(threadId, subject, provider),
            limitReset: async (threadId, subject, provider) => {
              const limited = await this.#limitedThread(threadId, subject);
              return limited ? this.#resetOf(limited.projectId, limited.owner, threadId, provider, null) : null;
            },
            manage: (child) => this.messaging?.manage(child),
            release: (child) => this.messaging?.release(child),
            notify: async (parent, child, text) => { await this.messaging?.notify(parent, child, text); },
            ...(options.subagentServers ? { servers: options.subagentServers } : {}),
            ...(options.delegation ? { machines: { ...options.delegation.machines, accessOf: (threadId: string, subject: string) => this.#accessOf(threadId, subject) } } : {}),
            catalogue: () => catalogue(),
            customProvider: this.#customProvider(),
            claimCall: (threadId, request) => this.#claimCall(threadId, request),
            choices: this.#choices,
            allowAllFor: (threadId) => this.allowAllFor(threadId),
            onError,
          })
        : null;
    const deliberation: DeliberationDeps | null =
      this.#subagents && dispatch
        ? {
            store,
            runner: this.#subagents,
            dispatch,
            harnesses: (subject) => this.#pickHarnesses(subject),
            catalogue: () => catalogue(),
            settings: (projectId) => deliberationSettings(db, projectId),
            onError,
          }
        : null;
    this.#reviewer = deliberation && new PeerReviewer(deliberation, { maxCostUsd: options.peerReviewMaxCostUsd ?? 2 });
    this.#council = deliberation && new CouncilRunner(deliberation, { maxCostUsd: options.councilMaxCostUsd ?? 5 });
  }

  /** `#routingHarnesses`, with the models each is known to offer. */
  async #pickHarnesses(subject: string): Promise<PickHarness[]> {
    const [harnesses, cards] = await Promise.all([this.#routingHarnesses(subject), this.options.providers?.cards(subject)]);
    return harnesses.map((h) =>
      h.provider === "claude" || h.provider === "codex" ? { ...h, knownModels: cards?.[h.provider].models ?? [] } : h,
    );
  }

  /** Who a thread's reviewers or council answer to: its payer, and what its answers run on. */
  async #deliberationParent(
    threadId: string,
    asked: { provider?: ProviderId | undefined; model?: string | undefined } = {},
    userId?: string,
  ): Promise<{ parent: DeliberationParent; thread: typeof threads.$inferSelect } | null> {
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    const owner = thread ? await this.#owner(thread.projectId, thread, userId) : null;
    if (!thread || !owner) return null;
    const provider = resolveProvider(asked.provider, thread.provider, owner.defaultProvider, {
      ompEnabled: this.options.ompEnabled ?? false,
      // Asked only when it matters: a default of Antigravity.
        antigravityEnabled: owner.defaultProvider === "antigravity" && (this.options.providers?.antigravityEligible(owner.id) ?? false),
    });
    const [last] = await this.db
      .select({ model: turns.model })
      .from(turns)
      .where(eq(turns.threadId, threadId))
      .orderBy(desc(turns.seq))
      .limit(1);
    // Of a turn before a harness switch, the last model is the other harness's.
    const vendor = provider === "claude" ? "anthropic" : provider === "codex" ? "openai" : null;
    const runsHere = (model: string) => vendor === null || (!model.includes("/") && modelProfile(model).vendor === vendor);
    const model =
      asked.model ??
      (last?.model && runsHere(last.model) ? last.model : null) ??
      (provider === "native" || provider === "omp" ? resolveModel(undefined, owner.defaultModel, this.options.defaultModel) : null);
    return { parent: { projectId: thread.projectId, threadId, subject: owner.id, author: { provider, model } }, thread };
  }

  /** A review of an answer of the thread; its events say how it went. */
  async #peerReview(
    threadId: string,
    directive: ReviewerDirective,
    principal: Principal | undefined,
    of: { turnId?: string | undefined; deliberationId?: string | undefined; failed?: string },
  ): Promise<void> {
    const found = await this.#deliberationParent(threadId, {}, principal?.userId);
    if (!found) return;
    const { parent, thread } = found;
    const by = principal ?? (await this.#internalPrincipal(thread));
    if (!this.#reviewer || !by) return;
    if (of.failed) return this.#reviewer.fail(parent, of.turnId ?? randomUUID(), directive, of.failed, of.deliberationId);
    await this.#reviewer.run({
      parent,
      turnId: of.turnId,
      directive,
      principal: by,
      deliberationId: of.deliberationId,
    });
  }

  /** The findings a person sent back, to the agent that answered. */
  async #peerReviewFix(command: Extract<Command, { type: "thread.peer_review_fix" }>, principal: Principal | undefined): Promise<void> {
    const found = await this.#deliberationParent(command.threadId, {}, principal?.userId);
    const [row] = await this.db.select().from(agentDeliberations).where(eq(agentDeliberations.id, command.peerReviewId)).limit(1);
    if (!found || !row || !this.#reviewer) return;
    const by = principal ?? (await this.#internalPrincipal(found.thread));
    if (by) await this.#reviewer.fix(found.parent, by, row.id, row.result as ReviewResult, command.findingIds);
  }

  /** A person stopped a review or a council. */
  async #cancelDeliberation(threadId: string, deliberationId: string): Promise<void> {
    const reviewing = this.#reviewer?.running.cancel(deliberationId, "user");
    const meeting = this.#council?.running.cancel(deliberationId, "user");
    if (reviewing || meeting) return;
    // Nothing here runs it: only its card is still open.
    const [row] = await this.db.select().from(agentDeliberations).where(eq(agentDeliberations.id, deliberationId)).limit(1);
    if (row?.status !== "running") return;
    const events: DomainEvent[] = [{ type: "agent.deliberation_cancelled", threadId, deliberationId, by: "user" }];
    await this.store.append({ projectId: row.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
  }

  /**
   * Why a message's `@reviewer` or `@council` cannot run the models it
   * names, or null (`EngineOptions.checkModels`).
   */
  async checkModels(principal: Principal, command: Extract<Command, { type: "thread.send" | "thread.peer_review" }>): Promise<string | null> {
    let named: string[];
    if (command.type === "thread.peer_review") named = command.models ?? [];
    else {
      const asked = parseDirectives(command.text);
      if (asked.errors.length) return null; // `decide` says so.
      named = [...(asked.reviewer?.models ?? []), ...(asked.council?.models ?? [])];
      if (asked.ranges.length && !this.#reviewer) return "this server does not run subagents";
    }
    named = named.filter((model) => model !== SAME_MODEL);
    if (named.length === 0) return null;
    const found = await this.#deliberationParent(command.threadId, {}, principal?.userId);
    if (!found) return null; // Nor a thread: `decide` says so.
    const { parent } = found;
    const listed = await catalogue().catch(() => []);
    for (const model of named) {
      const routing = resolveHarness(model, {
        parent: parent.author,
        harnesses: await this.#routingHarnesses(parent.subject, model),
        customProvider: this.#customProvider(),
        catalogue: listed,
      });
      if (!routing.ok) return `${routing.reason}${routing.candidates.length ? `: ${routing.candidates.join(", ")}` : ""}`;
    }
    return null;
  }

  /**
   * A council's deliberation, before the turn that asked for it opens: the
   * thread stays `queued` and holds no slot. Null when it was stopped.
   */
  async #deliberate(threadId: string, text: string, options: TurnOptions, signal: AbortSignal, userId?: string): Promise<TurnOptions | null> {
    const directive = options.directives?.council;
    if (!directive || !this.#council) return options;
    const found = await this.#deliberationParent(threadId, options, userId);
    if (!found) return options;
    const turnId = randomUUID();
    const outcome = await this.#council.run({ parent: found.parent, turnId, directive, question: text, signal });
    return outcome.kind === "cancelled" ? null : { ...options, turnId, moderator: outcome.text };
  }

  /** Checks the sender's own provider setup before opening a turn. */
  async credentialRefusal(principal: Pick<Principal, "userId">, _threadId: string): Promise<string | null> {
    if (!this.options.providers) return null;
    if ((await this.#harnesses(principal.userId)).some((harness) => harness.usable)) return null;
    return "Set up your own AI subscription in Settings → AI Provider to send messages. Sign in to Claude Code or Codex, or add an API key.";
  }

  /**
   * The plan usage of the account this session's turns run on, for its
   * info card: the account it is bound to, else the person's default for
   * the project, else their Default -- the same choice a turn makes
   * (`#profileFor`), so switching a session to another Claude account moves
   * its meter with it instead of leaving the Default account's reading.
   * `profileId` is the account the chat shows picked, which may not be saved
   * on the session until its next turn; it counts only if it is the
   * person's own account of `provider`, as a turn would check.
   * Null when the harness has no plan usage (OMP, Custom) or the session is gone.
   */
  async threadQuota(
    principal: Pick<Principal, "userId">,
    threadId: string,
    provider: "claude" | "codex",
    profileId?: string | null,
  ): Promise<{ quota: SessionQuota; account: { id: string; label: string; isDefault: boolean } | null } | null> {
    const quotas = this.options.providers?.quotas;
    if (!quotas) return null;
    const [thread] = await this.db
      .select({ projectId: threads.projectId, profileId: threads.profileId })
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!thread) return null;
    // As a turn this person sends would run: on their own credentials.
    const owner = await this.#owner(thread.projectId, undefined, principal.userId);
    if (!owner) return null;
    let account: AgentProfile | null;
    try {
      account = await this.#profileFor(thread.projectId, owner, profileId ?? thread.profileId, provider);
    } catch (error) {
      // The project refuses the account (its tag): the turn would not run on it either.
      return { quota: { provider, status: "unavailable", error: error instanceof Error ? error.message : String(error) }, account: null };
    }
    const quota = await quotas.get(owner.id, provider, account ? toRef(account) : null);
    return {
      quota,
      account: account ? { id: account.id, label: account.label, isDefault: isDefaultRow(account) } : null,
    };
  }

  /** What runs OpenRouter models: OMP with `OMP_ENABLED`, else the native loop. */
  #customProvider(): "omp" | "native" {
    return this.options.ompEnabled && this.options.cliEnabled ? "omp" : "native";
  }

  /** The harnesses a subject could run a turn on now. */
  async #harnesses(subject: string, known?: Awaited<ReturnType<ProviderService["cards"]>>) {
    const cards = known ?? (await this.options.providers?.cards(subject, { signInsOnly: true }));
    if (!cards) {
      return [{ provider: "native" as const, label: "Custom (OpenRouter)", usable: true, blocker: null, custom: true }];
    }
    return harnessAvailability(cards, { cliEnabled: this.options.cliEnabled ?? false, ompEnabled: this.options.ompEnabled ?? false });
  }

  async #routingHarnesses(subject: string, model?: string, parentThreadId?: string): Promise<SubagentHarness[]> {
    // The last probe, however old: a send never waits on CLI starts (`ProviderService.cards`).
    const cards = await this.options.providers?.cards(subject);
    const available = await this.#harnesses(subject, cards);
    // Antigravity, for the models it lists: the person's own Google entitlement, tried before a key is billed.
    const agy = cards?.antigravity;
    const antigravity = agy?.availability === "ready" && agy.modelsAuthoritative && agy.models.length > 0
      ? [{ provider: "antigravity" as const, label: agy.label, usable: true, blocker: null, custom: false, models: agy.models }]
      : [];
    const routed = await Promise.all(available.map(async (h) => {
      if (h.custom) {
        if (h.provider !== "omp" || !h.usable) return { ...h, usable: false, blocker: h.blocker ?? "Enable OMP to run cross-harness OpenRouter agents" };
        if (!this.#ompProbe || Date.now() - this.#ompProbe.at >= 30_000) {
          this.#ompProbe = { at: Date.now(), value: (async () => {
            if (!this.options.providers?.provider("omp")) return false;
            const resolved = await this.options.providers.resolve(subject, "omp");
            return (await resolved.provider.probe(resolved.ctx(this.options.workspaceRoot))).installed;
          })().catch(() => false) };
        }
        const installed = await this.#ompProbe.value;
        return { ...h, usable: installed, blocker: installed ? null : "OMP is not installed on this server" };
      }
      const provider = h.provider as "claude" | "codex";
      // The account its parent runs on; another of the person's once that is spent.
      const account = parentThreadId ? await this.#accountReading(parentThreadId, subject, provider) : null;
      const quota = await this.options.providers?.quotas.get(subject, provider, account?.profile);
      const windows = quota?.status === "ok"
        ? quota.windows.filter((w) => !w.model || model?.toLowerCase().includes(w.model)).map((w) => (quota.limited ? { ...w, usedPercent: 100 } : w))
        : [];
      return { ...h, ...(account?.moved ? { profileId: account.profile.id } : {}), usable: h.usable && cards?.[provider].authMode !== "api-key",
        quota: { status: quota?.status ?? "unavailable", ...(quota?.status === "ok" ? { checkedAt: quota.checkedAt } : {}), ...(windows.length ? { usedPercent: Math.max(...windows.map((w) => w.usedPercent)) } : {}) },
        ...(windows.length ? { usedPercent: Math.max(...windows.map((w) => w.usedPercent)) } : {}),
        ...(cards?.[provider].modelsAuthoritative ? { models: cards[provider].models } : {}) };
    }));
    return [...routed, ...antigravity];
  }

  /**
   * The account a new subagent of `parentThreadId` would run on at
   * `provider`: its parent's, or (`moved`) another that is free when that
   * one is at its limit. Null when the server keeps no accounts.
   */
  async #accountReading(parentThreadId: string, subject: string, provider: "claude" | "codex"): Promise<{ profile: ProfileRef; moved: boolean } | null> {
    if (!this.options.profiles) return null;
    try {
      const parent = await this.#limitedThread(parentThreadId, subject);
      if (!parent) return null;
      const own = await this.#profileFor(parent.projectId, parent.owner, parent.profileId, provider);
      if (!own) return null;
      const quota = await this.options.providers?.quotas.get(subject, provider, toRef(own));
      const spent = toView(own).limitedUntil !== null || (quota !== undefined && quotaSpent(quota));
      const free = spent ? await this.#freeAccount(parentThreadId, subject, provider) : null;
      return free ? { profile: { id: free.id, dirName: free.dirName }, moved: true } : { profile: toRef(own), moved: false };
    } catch (error) {
      // A project that refuses the account says so when the turn starts.
      this.onError(error);
      return null;
    }
  }

  /** A thread's project and account, and who its turns bill; null when that is not `subject`. */
  async #limitedThread(threadId: string, subject: string): Promise<{ projectId: string; profileId: string | null; owner: TurnOwner } | null> {
    const [row] = await this.db
      .select({ projectId: threads.projectId, profileId: threads.profileId, createdByUserId: threads.createdByUserId, credentialUserId: threads.credentialUserId })
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    const owner = row ? await this.#owner(row.projectId, row, subject) : null;
    return row && owner ? { projectId: row.projectId, profileId: row.profileId, owner } : null;
  }

  /** The first of the subject's other accounts of `provider` a thread at its limit could move to now. */
  async #freeAccount(threadId: string, subject: string, provider: ProviderId): Promise<LimitAccount | null> {
    if (!this.options.profiles) return null;
    const limited = await this.#limitedThread(threadId, subject);
    if (!limited) return null;
    return (await this.#otherAccounts(limited.projectId, limited.owner, threadId, provider)).find((account) => !account.blocker) ?? null;
  }

  /** The shared browser is on for a workspace: the server has one, and the workspace has not turned it off. */
  #browserOn(settings: WorkspaceAgentSettings | undefined | null): boolean {
    return Boolean(this.options.browser) && settings?.browser?.enabled !== false;
  }

  /** Threads known to have used the browser: they are offered every browser tool from the start of a turn. */
  readonly #browserUsed = new Set<string>();

  /**
   * Which browser tools a turn is offered. A thread that has never used the
   * browser gets `browser_open` alone, whose description says when a browser
   * is worth it; opening one unlocks the rest (the native loop and the
   * bridge do that mid-turn). A thread that has used it gets them all.
   * `history` is the thread's events when the caller has them in hand.
   */
  async #browserToolset(settings: WorkspaceAgentSettings | undefined | null, threadId: string, history?: readonly { event: DomainEvent }[]): Promise<false | "entry" | "full"> {
    if (!this.#browserOn(settings)) return false;
    if (this.#browserUsed.has(threadId)) return "full";
    // A person opened a tab for it: the tools to use that tab come with it.
    if (this.options.browser?.ownsTabs(threadId)) return "full";
    const used = history
      ? history.some(({ event }) => event.type === "agent.tool_use" && /browser_/.test(event.name))
      : (
          await this.db
            .select({ id: events.id })
            .from(events)
            .where(and(eq(events.threadId, threadId), eq(events.type, "agent.tool_use"), sql`${events.payload}->>'name' like '%browser\_%'`))
            .limit(1)
        ).length > 0;
    if (!used) return "entry";
    this.#browserUsed.add(threadId);
    return "full";
  }

  /** The project's dev server, when it is serving now; null otherwise, or when anything goes wrong finding out. */
  async #livePreview(projectId: string, project: { hash?: string; previewPort?: number | null; previewStaticDir?: string | null } | undefined): Promise<PreviewContext | null> {
    if (!project?.hash || !project.previewPort) return null;
    return previewContextFor(
      { hash: project.hash, previewPort: project.previewPort, previewStaticDir: project.previewStaticDir ?? null },
      this.options.previewUrl,
      this.options.previewProbe ? (port) => this.options.previewProbe!(port, projectId) : undefined,
    ).catch(() => null);
  }

  /** The browser bound to one agent session: its private session, its worktree for files. */
  #browserFor(projectId: string, threadId: string, worktree: string): BrowserProvider | undefined {
    const browser = this.options.browser;
    if (!browser) return undefined;
    const scope = { projectId, agentId: threadId, worktree };
    return { call: (op, args, signal) => browser.call(scope, op, args, signal) };
  }

  /**
   * A Claude Code or Codex turn's browser call, from its bridge over the
   * scheduler socket. The token already says the turn is live and was
   * offered the browser; the session's worktree is where its files go.
   */
  async browserCall(holder: { threadId: string }, op: string, args: unknown, signal: AbortSignal): Promise<BrowserResult> {
    const browser = this.options.browser;
    if (!browser) return { text: "The browser is not available on this server.", isError: true };
    if (op.startsWith("browser_")) this.#browserUsed.add(holder.threadId);
    if (!isBrowserOp(op)) return { text: `There is no browser tool called ${JSON.stringify(op)}.`, isError: true };
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, holder.threadId)).limit(1);
    if (!thread) return { text: "The session is gone.", isError: true };
    const worktree = treeFor(this.options.workspaceRoot, thread.projectId, thread);
    return browser.call({ projectId: thread.projectId, agentId: thread.id, worktree }, op, args, signal);
  }

  async collaboration(
    holder: { threadId: string; turnId?: string; ownerId?: string; remote?: boolean },
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ) {
    // The Terminal agent's tools, only for a token issued to one of its
    // turns (`runRemoteCliTurn`): `threadId` is then its conversation.
    if (isRemoteSshTool(name)) {
      if (!holder.remote) return { error: `${name} is only for the Terminal section's agent` };
      if (!this.options.remoteTools) return { error: "the ssh tools are unavailable on this server" };
      return this.options.remoteTools.call({ chatId: holder.threadId, turnId: holder.turnId }, name, args, signal);
    }
    if (name === "done_gate" || name === "edit_diagnostics") {
      const checks = holder.turnId && this.#checks.get(holder.turnId);
      if (!checks || checks.threadId !== holder.threadId) return { text: "" };
      if (name === "done_gate") return { text: (await checks.beforeDone()) ?? "" };
      const paths = Array.isArray(args.paths)
        ? args.paths.filter((path): path is string => typeof path === "string" && path.length <= 4096).slice(0, 100)
        : [];
      return { text: paths.length ? await checks.diagnose(paths) : "" };
    }
    // A Claude Code or Codex turn's skill, from its bridge: the skills of
    // the person the turn's token was issued for.
    if (name === USE_SKILL_TOOL) {
      const skill = typeof args.name === "string" ? args.name.trim() : "";
      if (!skill) return { error: "name is empty: use a name from <skills>" };
      const ownerId = holder.ownerId ?? (await this.#threadOwnerId(holder.threadId));
      if (!ownerId) return { error: "the session is gone" };
      const body = await this.#useSkill(ownerId, holder.threadId, holder.turnId ?? this.#spawnCalls.get(holder.threadId)?.turnId ?? null, skill);
      if (body === null) return { error: `there is no enabled skill called ${JSON.stringify(skill)}; use a name from <skills>` };
      return typeof body === "string" ? { text: body } : body;
    }
    // A Claude Code turn's picture, from its bridge: the same generator a
    // native turn's `image_generate` calls.
    if (name === IMAGE_GENERATE_TOOL) {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) return { error: "prompt is empty: describe the picture" };
      const outcome = await this.#generateImage(holder.threadId, holder.turnId ?? holder.threadId, {
        prompt: prompt.slice(0, IMAGE_PROMPT_MAX),
        aspectRatio: typeof args.aspect_ratio === "string" ? args.aspect_ratio : null,
        referenceImage: typeof args.reference_image === "string" && args.reference_image.trim() ? args.reference_image.trim() : null,
      });
      return outcome.isError ? { error: outcome.content } : { text: outcome.content };
    }
    // The code tools too (plan7 §5): the server resolves the session's
    // project and workspace from the holder alone.
    if (isCodeIndexTool(name)) {
      if (!this.options.codeIndex) return { error: "the code index is unavailable; use grep and read" };
      const outcome = await this.options.codeIndex.call(holder.threadId, name, args);
      return outcome.isError ? { error: outcome.content } : { text: outcome.content };
    }
    // The knowledge tools ride the bridge's collaboration request: the same
    // token-bound holder, the same reply.
    // The workspace's databases, beside its knowledge: a write waits for a
    // person in the chat, so the bridge lets `db_query` wait that long.
    if (DB_TOOL_NAMES.includes(name)) {
      const tools = this.options.databaseTools;
      if (!tools || !this.options.knowledgeTools) return { error: "the workspace's databases are unavailable" };
      const outcome = await tools.call(holder.threadId, name, args, (request) =>
        this.#approveDatabaseWrite({ threadId: holder.threadId, turnId: holder.turnId ?? null, toolUseId: null, request }),
      );
      return outcome.isError ? { error: outcome.content } : { text: outcome.content };
    }
    if ((ENV_TOOL_NAMES as readonly string[]).includes(name)) {
      const outcome = await this.#useEnv({ threadId: holder.threadId, turnId: holder.turnId ?? null, toolUseId: null, signal }, name, args);
      return outcome.isError ? { error: outcome.content } : { text: outcome.content };
    }
    if (KNOWLEDGE_TOOL_NAMES.includes(name)) {
      if ((KNOWLEDGE_WRITE_TOOLS as readonly string[]).includes(name) && (await this.#isOrchestrator(holder.threadId))) return { error: "the Orchestrator changes nothing itself: start a staff session for this" };
      if (!this.options.knowledgeTools) return { error: "workspace knowledge is unavailable" };
      const outcome = await this.options.knowledgeTools.call(holder.threadId, name, args);
      return outcome.isError ? { error: outcome.content } : { text: outcome.content };
    }
    // Hidden tool output (plan12): the capture hook and wrapper store one,
    // the two tools read it back -- the holder's thread only, every time.
    if (name === OUTPUT_STORE_REQUEST || OUTPUT_TOOL_NAMES.includes(name)) {
      const outputs = this.options.outputs;
      if (!outputs) return { error: "hidden output is unavailable on this server" };
      if (name !== OUTPUT_STORE_REQUEST) {
        const outcome = await outputs.call(name, args, { threadId: holder.threadId });
        return outcome.isError ? { error: outcome.content } : { text: outcome.content };
      }
      if (typeof args.text !== "string" || !args.text) return { error: "nothing to store" };
      const kept = await outputs.store({
        threadId: holder.threadId,
        turnId: holder.turnId ?? null,
        tool: typeof args.tool === "string" ? args.tool : "tool",
        title: typeof args.title === "string" ? args.title : "",
        text: args.text,
        ...(typeof args.raw_bytes === "number" && Number.isFinite(args.raw_bytes) ? { rawBytes: args.raw_bytes } : {}),
      });
      return { text: JSON.stringify(kept) };
    }
    if (isOrchestratorTool(name)) {
      if (!this.options.orchestrator) return { error: "Orchestrators are unavailable on this server" };
      return this.options.orchestrator.call(holder.threadId, name, args, signal);
    }
    // A run's feature-list tools (plan15 L2), from a native turn or a bridge alike.
    if (isRunTool(name) || isEvaluatorTool(name)) {
      if (!this.options.runs) return { error: "runs are unavailable on this server" };
      return this.options.runs.call(holder.threadId, name, args);
    }
    // Another machine's work reaches only the agent that sent it, never this
    // account's other sessions (plan17 D4).
    if (this.options.delegation?.modeOf(holder.threadId)) {
      if (name !== "ucch_message" || args.sessionId !== DELEGATION_PARENT) return { error: `this session works for another machine: only ucch_message to sessionId "${DELEGATION_PARENT}" is available` };
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text || text.length > 60_000) return { error: "message must contain 1–60000 characters" };
      return this.options.delegation.question(holder.threadId, randomUUID(), text);
    }
    if (!this.messaging) return { error: "project messaging is unavailable" };
    return this.messaging.call(holder.threadId, name, args);
  }

  async #isOrchestrator(threadId: string): Promise<boolean> {
    const [thread] = await this.db.select({ role: threads.role }).from(threads).where(eq(threads.id, threadId)).limit(1);
    return thread?.role === "orchestrator";
  }

  /** Whose turn a thread's is, for a call that came without it. */
  async #threadOwnerId(threadId: string): Promise<string | null> {
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    const owner = thread ? await this.#owner(thread.projectId, thread) : null;
    return owner?.id ?? null;
  }

  /**
   * The person's enabled skills for one turn: the catalog its prompt
   * carries, and the loader `use_skill` answers from. Null when nothing is
   * enabled, so the turn carries neither -- and never fails a turn.
   */
  async #skillsFor(userId: string, threadId: string, turnId: string): Promise<{ catalog: string; load: NonNullable<RegistryOptions["skills"]> } | null> {
    try {
      const catalog = skillCatalog(await enabledSkills(this.#skillStore, userId));
      return catalog ? { catalog, load: (name) => this.#useSkill(userId, threadId, turnId, name) } : null;
    } catch (error) {
      this.onError(error);
      return null;
    }
  }

  get #skillStore(): SkillStore {
    return this.options.skillStore ?? dbSkillStore(this.db);
  }

  /** Every harness's `use_skill`, and the skills a message asks for (`skill-use.ts`). */
  get #skillUse(): SkillUse {
    return (this.#skillUseMade ??= new SkillUse({
      store: this.#skillStore,
      thread: async (threadId) => {
        const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
        if (!thread) return null;
        return { parentThreadId: thread.parentThreadId ?? null, tree: treeFor(this.options.workspaceRoot, thread.projectId, thread) };
      },
      history: async (threadId) => (await this.store.threadHistory(threadId)).map((row) => row.event),
      ask: (request) => this.#askSkill(request),
      onError: this.onError,
    }));
  }

  #useSkill(userId: string, threadId: string, turnId: string | null, name: string): Promise<string | null | { error: string }> {
    return this.#skillUse.load({ userId, threadId, turnId, name }).catch((error: unknown) => {
      this.onError(error);
      return { error: "The skill could not be loaded." };
    });
  }

  /** Whether this is the hidden project the skill folders are built in (`skill-chat.ts`). */
  async #isSkillsProject(projectId: string): Promise<boolean> {
    // A project never changes its workspace's kind: a turn's own read fills this.
    const known = this.#skillProjects.get(projectId);
    if (known !== undefined) return known;
    try {
      const [row] = await this.db
        .select({ kind: workspaces.kind })
        .from(projects)
        .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
        .where(eq(projects.id, projectId))
        .limit(1);
      return row?.kind === "skills";
    } catch (error) {
      this.onError(error);
      return false;
    }
  }

  /**
   * A skill in Permission mode, put to a person: the card a tool permission
   * is (`agent.permission_requested`, tool `use_skill`). Like a database
   * write's, no permission mode answers it. The turn stopping denies it.
   */
  async #askSkill(input: { threadId: string; turnId: string; skill: string; description: string; trigger: string | null }): Promise<SkillReply> {
    const { threadId, turnId } = input;
    const signal = this.#running.get(threadId)?.signal;
    if (signal?.aborted) return { behavior: "deny" };
    const requestId = randomUUID();
    this.#skillRequests.add(requestId);
    let open = this.#skillPrompts.get(threadId);
    if (!open) this.#skillPrompts.set(threadId, (open = new Map()));
    const decision = new Promise<SkillReply>((resolve) => {
      const onAbort = () => resolve({ behavior: "deny" });
      signal?.addEventListener("abort", onAbort, { once: true });
      open.set(requestId, (reply) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(reply);
      });
    });
    try {
      await this.#appendTo(threadId, [
        {
          type: "agent.permission_requested",
          threadId,
          turnId,
          requestId,
          toolUseId: null,
          toolName: USE_SKILL_TOOL,
          input: { skill: input.skill, description: input.description, trigger: input.trigger },
          description: `Use the skill ${input.skill}`,
        },
      ]);
      const reply = await decision;
      await this.#appendTo(threadId, [{ type: "agent.permission_resolved", threadId, turnId, requestId, behavior: reply.behavior }]);
      return reply;
    } finally {
      open.delete(requestId);
      if (open.size === 0) this.#skillPrompts.delete(threadId);
    }
  }

  /** The code tools' callback, bound for the registry; undefined when the server has no code index. */
  get #codeIndex(): RegistryOptions["codeIndex"] {
    const index = this.options.codeIndex;
    return index ? (name, args, ctx) => index.call(ctx.threadId, name, args, ctx.signal) : undefined;
  }

  /**
   * Whether this turn gets the code tools (plan7 §2's effective rule), and
   * the workspace's projects beside them. Never fails a turn: a code index
   * that cannot answer leaves the turn without the tools.
   */
  async #codeIndexFor(projectId: string, provider: "native" | "claude" | "codex" | "omp"): Promise<{ on: boolean; map: string | null }> {
    const index = this.options.codeIndex;
    if (!index) return { on: false, map: null };
    try {
      if (!(await index.offersTools(projectId, provider))) return { on: false, map: null };
      return { on: true, map: await index.workspaceMap(projectId) };
    } catch (error) {
      this.onError(error);
      return { on: false, map: null };
    }
  }

  /** Marks the turn as one that had the code tools, for the usage report's two cohorts (plan7 §8). */
  async #tagCodeIndexTurn(turnId: string): Promise<void> {
    await this.db.update(turns).set({ codeIndex: true }).where(eq(turns.id, turnId)).catch(this.onError);
  }

  /** The knowledge tools' callback, bound for the registry; undefined when the server has none. */
  get #knowledge(): RegistryOptions["knowledge"] {
    const tools = this.options.knowledgeTools;
    return tools ? (name, args, ctx) => tools.call(ctx.threadId, name, args) : undefined;
  }

  /**
   * The database tools' callback, bound for the registry: offered with the
   * knowledge tools, whose catalog lists the connections. Undefined when
   * the server has either missing.
   */
  get #database(): RegistryOptions["database"] {
    const tools = this.options.databaseTools;
    if (!tools || !this.options.knowledgeTools) return undefined;
    return (name, args, ctx) =>
      tools.call(ctx.threadId, name, args, (request) =>
        this.#approveDatabaseWrite({ threadId: ctx.threadId, turnId: ctx.turnId, toolUseId: ctx.toolUseId, request, signal: ctx.signal }),
      );
  }

  /**
   * Whether a turn gets the `env_*` tools: its project has variables, and
   * someone here can approve a use. Work from another machine has no one
   * who holds this project's key.
   */
  async #envOffered(projectId: string, threadId: string): Promise<boolean> {
    if (!this.options.envUse || this.options.delegation?.modeOf(threadId)) return false;
    return this.options.envUse.offered(projectId);
  }

  /** The environment variable tools' callback, bound for the registry. */
  get #env(): RegistryOptions["env"] {
    return this.options.envUse ? (name, args, ctx) => this.#useEnv(ctx, name, args) : undefined;
  }

  /**
   * One `env_*` call. The question shows as `agent.permission_requested`,
   * which marks the session as waiting everywhere; its answer comes through
   * the approval route alone, which takes the project key, and never from
   * a permission mode, "Allow All" or `thread.permission_reply`.
   */
  async #useEnv(
    context: { threadId: string; turnId: string | null; toolUseId: string | null; signal: AbortSignal },
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; isError: boolean }> {
    const { threadId, turnId } = context;
    const running = this.#running.get(threadId)?.signal;
    const [thread] = await this.db.select({ projectId: threads.projectId, readOnly: threads.readOnly }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!this.options.envUse || !running || !thread || thread.readOnly || !(await this.#envOffered(thread.projectId, threadId))) {
      return { content: "Environment variables are not available in this session.", isError: true };
    }
    return this.options.envUse.call(
      {
        threadId,
        turnId,
        signal: running,
        gone: context.signal,
        requested: async (requestId, toolName, input, description) => {
          if (turnId) await this.#appendTo(threadId, [{ type: "agent.permission_requested", threadId, turnId, requestId, toolUseId: context.toolUseId, toolName, input, description }]);
        },
        resolved: async (requestId, behavior) => {
          if (turnId) await this.#appendTo(threadId, [{ type: "agent.permission_resolved", threadId, turnId, requestId, behavior }]);
        },
      },
      name,
      args,
    );
  }

  /** What a turn is told about the variables its message names, or null. */
  async #envNote(projectId: string, threadId: string, text: string, able: boolean): Promise<string | null> {
    const names = envRefsOf(text);
    if (!names.length) return null;
    const refs = names.slice(0, 20).map(formatEnvRef).join(", ");
    return able && (await this.#envOffered(projectId, threadId))
      ? `<environment-variables>\nThe message names ${refs}: saved secrets you see by name only. Naming one is not an approval. Use it with env_request (an API call) or env_run (a command); the person is then asked. If one is unknown, env_list gives the names.\n</environment-variables>`
      : `<environment-variables>\nThe message names ${refs}: saved secrets, which cannot be used here (this harness or mode has no tools for them, or the project has no variables). Say so rather than asking for the value.\n</environment-variables>`;
  }

  /**
   * SQL that may write, put to a person: the same card a tool permission
   * is (`agent.permission_requested`, tool `db_query`), answered by
   * `thread.permission_reply` -- which only a member who may write in the
   * project can send. Never answered by a permission mode or "Allow All":
   * every such statement is asked. The turn stopping, or the bridge call
   * going away, denies it.
   */
  async #approveDatabaseWrite(input: {
    threadId: string;
    turnId: string | null;
    toolUseId: string | null;
    request: DbWriteRequest;
    signal?: AbortSignal | undefined;
  }): Promise<ApprovalDecision> {
    const { threadId, request } = input;
    const turnSignal = this.#running.get(threadId)?.signal;
    const signals = [input.signal, turnSignal].filter((s): s is AbortSignal => Boolean(s));
    if (signals.some((s) => s.aborted)) return { behavior: "deny", message: "The turn was cancelled." };
    const turnId = input.turnId;
    if (!turnId) return { behavior: "deny", message: "No turn is running to ask the person in." };

    const requestId = randomUUID();
    let prompts = this.#dbPrompts.get(threadId);
    if (!prompts) {
      prompts = new Map();
      this.#dbPrompts.set(threadId, prompts);
    }
    const open = prompts;
    const decision = new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => resolve({ behavior: "deny", message: "The turn was cancelled." });
      for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });
      open.set(requestId, (reply) => {
        for (const signal of signals) signal.removeEventListener("abort", onAbort);
        resolve(reply);
      });
    });
    try {
      await this.#appendTo(threadId, [
        {
          type: "agent.permission_requested",
          threadId,
          turnId,
          requestId,
          toolUseId: input.toolUseId,
          toolName: "db_query",
          input: {
            connection: request.connection,
            connectionRef: request.connectionRef,
            engine: request.engine,
            database: request.database,
            sql: request.sql,
            statements: request.statements,
          },
          description: `Run ${request.statements === 1 ? "this statement" : `these ${request.statements} statements`} on ${request.connection}${request.database ? ` · ${request.database}` : ""}`,
        },
      ]);
      const reply = await decision;
      await this.#appendTo(threadId, [{ type: "agent.permission_resolved", threadId, turnId, requestId, behavior: reply.behavior }]);
      return reply;
    } finally {
      open.delete(requestId);
      if (open.size === 0) this.#dbPrompts.delete(threadId);
    }
  }

  /**
   * `image_generate` for every harness: the native loop and OMP's host
   * tools through the registry, Claude Code through its bridge
   * (`collaboration`). The session's owner's OpenRouter key pays -- the same
   * key that describes pictures for models that cannot see -- and the
   * picture lands in the session's own worktree.
   */
  get #images(): RegistryOptions["images"] {
    if (!this.options.imageModel) return undefined;
    return (request, context) => this.#generateImage(context.threadId, context.turnId, request, context.signal, context.onProgress);
  }

  async #generateImage(
    threadId: string,
    turnId: string,
    request: { prompt: string; aspectRatio: string | null; referenceImage: string | null },
    signal?: AbortSignal,
    onProgress?: (progress: number, stage: string) => void,
  ): Promise<{ content: string; isError?: boolean; display?: { title?: string; path?: string } }> {
    const model = this.options.imageModel;
    if (!model) return { content: "Image generation is not configured on this server (IMAGE_MODEL).", isError: true };
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread) return { content: "The session is gone.", isError: true };
    if (thread.readOnly || thread.role === "orchestrator") return { content: "This session is read-only, so it cannot save a picture.", isError: true };
    const owner = await this.#owner(thread.projectId, thread);
    if (!owner) return { content: "The session's project is gone.", isError: true };
    let apiKey: string;
    try {
      apiKey = this.#decryptKey(owner.openrouterKeyEncrypted);
    } catch {
      return { content: "Image generation needs an OpenRouter key. Add one in Settings → Keys, then ask again.", isError: true };
    }
    try {
      const image = await generateImage({
        apiKey,
        model,
        baseUrl: openRouterBase(),
        prompt: request.prompt,
        aspectRatio: request.aspectRatio,
        referenceImage: request.referenceImage,
        worktree: treeFor(this.options.workspaceRoot, thread.projectId, thread),
        // A bridge call has no turn of its own to name: the folder is per session then.
        turnId: /^[\w-]+$/.test(turnId) ? turnId : thread.id,
        ...(signal ? { signal } : {}),
        ...(onProgress ? { onProgress } : {}),
      });
      return { content: describeGenerated(image), display: { title: "Generated image", path: image.path } };
    } catch (error) {
      if (signal?.aborted) return { content: "Image generation was cancelled.", isError: true };
      if (error instanceof ImageGenerationError) return { content: error.message, isError: true };
      this.onError(error);
      return { content: `Image generation failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, isError: true };
    }
  }

  async #coordinate(name: string, args: Record<string, unknown>, context: { threadId: string; turnId: string; toolUseId: string; signal: AbortSignal }) {
    if (name === UCCH_AGENT_TOOL) {
      const [thread] = await this.db.select().from(threads).where(eq(threads.id, context.threadId)).limit(1);
      const owner = thread ? await this.#owner(thread.projectId, thread) : null;
      if (!owner) return { content: "session not found", isError: true };
      return this.#hostSubagent({ id: context.toolUseId, toolCallId: context.toolUseId, toolName: name, arguments: args }, context.signal,
        { ownerId: owner.id, threadId: context.threadId, turnId: context.turnId });
    }
    const outcome = await this.collaboration(context, name, args);
    return "error" in outcome ? { content: outcome.error, isError: true } : { content: outcome.text, isError: false };
  }

  /**
   * A bridge's `ucch_agent` call, matched to the tool call it came from in
   * its turn's stream: by its task, else the oldest unmatched. The CLI may
   * run the tool a moment before its stream line reaches the server, so
   * this waits a little for one to arrive.
   */
  async #claimCall(threadId: string, request: SubagentRequest): Promise<SubagentCall | null> {
    for (let waited = 0; ; waited += 100) {
      const entry = this.#spawnCalls.get(threadId);
      if (!entry) return null;
      const at = entry.calls.findIndex((call) => call.task === request.task);
      const index = at >= 0 ? at : entry.calls.length > 0 ? 0 : -1;
      if (index >= 0) {
        const [call] = entry.calls.splice(index, 1);
        return { turnId: entry.turnId, toolUseId: call!.toolUseId };
      }
      if (waited >= 3_000) return { turnId: entry.turnId, toolUseId: null };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * One `ucch_agent` subagent a Claude Code or Codex turn's bridge asked
   * for over the scheduler socket (`BridgeLeases.setSpawner`). `holder` is
   * the turn's lease: whose subscriptions pay, and the parent session.
   */
  spawnSubagent(
    holder: { ownerId: string; threadId: string },
    request: SubagentRequest,
    signal: AbortSignal,
  ): Promise<{ text: string } | { error: string }> {
    if (!this.#subagents) return Promise.resolve({ error: "this server does not run subagents" });
    if (this.options.delegation?.modeOf(holder.threadId)) return Promise.resolve({ error: "this session works for another machine and cannot start subagents" });
    return this.#subagents.spawn(holder.threadId, holder.ownerId, request, signal);
  }

  /**
   * Starts a turn for each user message, and stops one on a cancel.
   * `principal` is who dispatched the command: a handoff starts its new
   * thread as them.
   */
  react(command: Command, batch: readonly DomainEvent[], principal?: Principal): void {
    if (command.type === "thread.cancel") {
      this.#cancelThread(command.threadId);
      return;
    }

    if (command.type === "thread.steer") {
      for (const event of batch) {
        if (event.type !== "user.steered") continue;
        const pending = this.#steers.get(event.threadId) ?? [];
        pending.push({ messageId: event.messageId, text: event.text, principal });
        this.#steers.set(event.threadId, pending);
      }
      void this.#steerLive(command.threadId).catch(this.onError);
      return;
    }

    if (command.type === "thread.aside") {
      void this.#aside(command.threadId, command.asideId, command.question, principal?.userId).catch(this.onError);
      return;
    }

    if (command.type === "thread.peer_review_fix") {
      void this.#peerReviewFix(command, principal).catch(this.onError);
      return;
    }
    if (command.type === "thread.deliberation_cancel") {
      void this.#cancelDeliberation(command.threadId, command.deliberationId).catch(this.onError);
      return;
    }

    if (command.type === "thread.permission_reply") {
      // A skill's card is its own: "allow for the session" there is that one
      // skill, never every tool.
      const skill = this.#skillPrompts.get(command.threadId)?.get(command.requestId);
      if (skill) {
        skill({ behavior: command.behavior, scope: command.scope });
        return;
      }
      if (this.#skillRequests.has(command.requestId)) return;
      // A reply to a prompt that is gone -- answered from another tab, or
      // the turn ended -- is dropped: the log already says what happened.
      const reply: ApprovalDecision = {
        behavior: command.behavior,
        ...(command.message ? { message: command.message } : {}),
      };
      if (command.scope === "session" && command.behavior === "allow" && !this.options.delegation?.modeOf(command.threadId)) {
        this.#allowAll.add(command.threadId);
        this.#answerAll(command.threadId);
        return;
      }
      this.#answer(command.threadId, command.requestId, reply);
      return;
    }

    if (command.type === "thread.choice_reply") {
      const answer = {
        optionId: command.optionId === "dismiss" ? null : command.optionId,
        ...(command.model ? { model: command.model } : {}),
        ...(command.at ? { at: command.at } : {}),
      };
      // A subagent waiting in this process takes it; otherwise it is a
      // card of the thread's own, read back from its log.
      if (this.#choices.answer(command.requestId, answer)) return;
      void (async () => {
        if (principal && (await this.options.orchestrator?.choice(command.threadId, command.requestId, answer.optionId, principal.userId))) return;
        await this.#answerLimitCard(command.threadId, command.requestId, answer, principal);
      })().catch(this.onError);
      return;
    }

    for (const event of batch) {
      if (event.type === "thread.resume_scheduled") {
        this.#armResume(event.threadId, event.resumeId, Date.parse(event.at));
        continue;
      }
      if (event.type === "thread.resume_cancelled") {
        this.#clearResume(event.threadId);
        continue;
      }
      if (event.type === "thread.harness_switch_requested") {
        void this.#switchHarness(event, principal).catch(this.onError);
        continue;
      }
      if (event.type === "thread.compaction_requested") {
        void this.#compact(event.threadId, event.method, event.focus, { auto: event.auto === true, idle: event.idle === true }, principal?.userId).catch(this.onError);
        continue;
      }
      if (event.type === "thread.handoff_requested") {
        void this.#handoffTo(event, principal).catch(this.onError);
        continue;
      }
      if (event.type === "review.requested") {
        void this.#review(event).catch(this.onError);
        continue;
      }
      if (event.type === "agent.peer_review_requested") {
        void this.#peerReview(event.threadId, event.directive, principal, { turnId: event.turnId, deliberationId: event.deliberationId }).catch(this.onError);
        continue;
      }
      if (event.type !== "user.message") continue;
      // The model and effort ride on the command rather than the event: they
      // are how this turn was asked for, not something that happened.
      const sent = command.type === "thread.send" ? command : undefined;
      if (!sent?.agentMessageIds) this.messaging?.resume(event.threadId);
      // A run's session opened with this message: its turn is the one the session names.
      const session = batch.find((candidate) => candidate.type === "run.session_started" && candidate.threadId === event.threadId);
      void this.#run(
        event.threadId,
        event.text,
        {
          subagentId: event.subagentId,
          subagentHandle: event.subagentHandle,
          model: sent?.model,
          effort: sent?.effort,
          provider: sent?.provider,
          // From the event, not the command: it is recorded there, and a turn
          // replayed from the log runs the same pipeline the original did.
          mode: event.mode,
          plan: event.plan,
          images: event.images,
          knowledge: sent?.knowledge,
          unattended: principal?.sessionId === RESUME_SESSION,
          followup: followupOf(principal),
          ...(principal?.sessionId === "task-pipeline" ? { checksFirst: true } : {}),
          directives: event.directives,
          person: personAuthored(principal) && !event.agentMessageIds && !event.peerReviewId,
          skillText: principal?.skillText,
          ...(session?.type === "run.session_started" ? { turnId: session.turnId } : {}),
        },
        principal,
      )
        // The run driver decides what follows (plan15 L1), after everything the turn does at its end.
        .then((end) => (end && this.options.runs ? this.options.runs.afterTurn(event.threadId, end) : undefined))
        .catch(this.onError);
    }
  }

  /**
   * Stops the checks a session's last turn left running. Their work is
   * covered by its next ones, unless the session is `gone`.
   */
  stopChecks(threadId: string, gone = false): void {
    const job = this.#afterChecks.get(threadId);
    this.#afterChecks.delete(threadId);
    if (gone) this.#unchecked.delete(threadId);
    else if (job) this.#unchecked.set(threadId, { workspace: job.workspace, start: job.start });
    if (!job) return;
    job.gone = gone;
    job.controller.abort();
  }

  /** The same for every session of a project whose folder is about to move. */
  stopProjectChecks(projectId: string): void {
    for (const [threadId, job] of [...this.#afterChecks]) if (job.projectId === projectId) this.stopChecks(threadId);
  }

  /** Stops a thread's turn as the stop button does. */
  #cancelThread(threadId: string): void {
    // The loop notices between tool calls and unwinds itself; a tool
    // already dispatched still records its result rather than vanishing.
    this.messaging?.pause(threadId);
    this.#reviewer?.running.cancelThread(threadId, "user");
    this.#council?.running.cancelThread(threadId, "user");
    this.#subagents?.cancel(threadId);
    this.#running.get(threadId)?.abort();
  }

  /**
   * A forced **Run here** moved a Sync session's lease off main mid-turn
   * (`SyncServiceDeps.onLease`, a `cancel-turn` for main): stops that turn
   * as the stop button would. False when main is not running that turn.
   */
  cancelSyncTurn(threadId: string, turnId: string): boolean {
    if (this.#syncTurns.get(threadId) !== turnId) return false;
    this.#cancelThread(threadId);
    return true;
  }

  /**
   * **Run on server** for a turn a device left interrupted
   * (`SyncRouteDeps.rerun`): the request it was answering, the session's
   * last message, is sent again here as `userId`, through the same
   * dispatch a scheduled resume uses. False when there is nothing to send.
   */
  async rerunOnServer(threadId: string, turnId: string, userId: string): Promise<boolean> {
    const dispatch = this.options.dispatch;
    if (!dispatch) return false;
    const history = await this.store.threadHistory(threadId);
    const asks = sinceCleared(history.map((row) => row.event)).filter(
      (event): event is Extract<DomainEvent, { type: "user.message" }> => event.type === "user.message" && !event.subagentId,
    );
    const last = asks.at(-1);
    if (!last) return false;
    const result = await dispatch(
      { userId, sessionId: "sync-rerun", scopes: ["exec"], internal: true },
      {
        type: "thread.send",
        threadId,
        text: `The turn that ran on a device (${turnId}) was interrupted before it finished. Run this request again here, from where the files are now:\n\n${last.text}`,
      },
    );
    if (!result.ok) throw new Error(`could not rerun the interrupted turn: ${result.message}`);
    return true;
  }

  /**
   * Where a Sync project's turn runs: null when main records it in the
   * session's lease and runs it, else the device that holds the session.
   */
  async #syncTurnStart(sync: SyncTurnGate, threadId: string, turnId: string): Promise<{ nodeId: string; name: string | null } | null> {
    const view = await sync.mainTurnStarted(threadId, turnId, (running) => this.#syncTurns.get(threadId) === running);
    if (view.ok) {
      this.#syncTurns.set(threadId, turnId);
      return null;
    }
    if (view.holder !== null) return { nodeId: view.holder, name: await sync.deviceName(view.holder).catch(() => null) };
    throw new Error(`the session's runner lease refused a turn on the server (${view.reason ?? "unknown"}); try again`);
  }

  /**
   * What a run's evaluator (`runs/agent-evaluator.ts`) starts its sessions
   * with: the harnesses the payer could use, and a managed read-only child of
   * the run's thread whose commands run without asking. Null without the
   * subagent runner.
   */
  evaluatorHost(): EvaluatorHost | null {
    const runner = this.#subagents;
    if (!runner) return null;
    return {
      harnesses: (subject) => this.#pickHarnesses(subject),
      catalogue: () => catalogue(),
      start: ({ browser: _browser, ...request }) => runner.startManaged({ ...request, evaluator: true }),
    };
  }

  /**
   * Lets every tool call on a thread run without asking, as "allow for this
   * session" does. For threads nobody is watching to answer -- the Tasks
   * board's -- where a question would leave the turn waiting for ever.
   */
  allowAllFor(threadId: string): void {
    this.#allowAll.add(threadId);
  }

  /** Delivers one answer to whichever runtime is waiting on it. */
  #answer(threadId: string, requestId: string, reply: ApprovalDecision): void {
    const sql = this.#dbPrompts.get(threadId)?.get(requestId);
    if (sql) {
      sql(reply);
      return;
    }
    const native = this.#nativePrompts.get(threadId)?.get(requestId);
    if (native) {
      native(reply);
      return;
    }
    this.#cliByThread.get(threadId)?.answerPermission?.(requestId, reply);
  }

  /** Allows every question still open on a thread. */
  #answerAll(threadId: string): void {
    for (const resolve of [...(this.#nativePrompts.get(threadId)?.values() ?? [])]) {
      resolve({ behavior: "allow" });
    }
    const run = this.#cliByThread.get(threadId);
    for (const requestId of [...(this.#cliPrompts.get(threadId) ?? [])]) {
      run?.answerPermission?.(requestId, { behavior: "allow" });
    }
  }

  /** The most a session may do: what its work on another machine is held to. */
  async #accessOf(threadId: string, subject: string): Promise<DelegationAccess> {
    const [thread] = await this.db.select({ readOnly: threads.readOnly }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread || thread.readOnly) return "readOnly";
    const asked = (await this.store.threadHistory(threadId)).findLast(({ event }) => event.type === "user.message")?.event;
    // Planning changes nothing, here or anywhere.
    if (asked?.type === "user.message" && asked.plan === "draft") return "readOnly";
    const [owner] = await this.db.select({ agentPermissionMode: users.agentPermissionMode }).from(users).where(eq(users.id, subject)).limit(1);
    return owner ? this.#modeFor(threadId, owner) : "readOnly";
  }

  /**
   * The harness and model for a task another machine sent (plan17 D4):
   * chosen here, where the sign-ins are, as for a subagent. OpenRouter bills
   * a key, and nobody here is asked, so only when the task names it.
   */
  /** The harnesses a person can start a session on here, with their models. */
  async harnessesOf(subject: string): Promise<{ provider: string; models: { id: string; name: string }[] }[]> {
    const cards = await this.options.providers?.cards(subject);
    if (!cards) return [];
    const usable = new Set((await this.#harnesses(subject, cards)).filter((h) => h.usable).map((h) => h.provider as string));
    if (cards.antigravity?.availability === "ready") usable.add("antigravity");
    return Object.entries(cards)
      .filter(([provider, card]) => usable.has(provider) && card.enabled)
      .map(([provider, card]) => ({ provider, models: card.models.slice(0, 200).map(({ id, name }) => ({ id, name })) }));
  }

  async routeDelegated(subject: string, input: { model?: string | undefined; provider?: string | undefined; description: string; task: string }): Promise<{ provider: ProviderId; model: string | null } | { error: string }> {
    const [owner] = await this.db.select({ provider: users.defaultProvider }).from(users).where(eq(users.id, subject)).limit(1);
    if (input.provider) {
      // Picked by the person, from what this computer said it has.
      const picked = (await this.harnessesOf(subject)).find((h) => h.provider === input.provider);
      if (!picked) return { error: `${input.provider} is not signed in on that computer any more` };
      return { provider: picked.provider as ProviderId, model: input.model ?? null };
    }
    const harnesses = await this.#routingHarnesses(subject, input.model);
    const own = resolveProvider(undefined, null, owner?.provider ?? null, { ompEnabled: this.options.ompEnabled ?? false, antigravityEnabled: false });
    const routing = routeSubagent(input.model, {
      harnesses,
      catalogue: input.model ? await catalogue().catch(() => []) : [],
      parent: { provider: own, model: null },
      customProvider: this.#customProvider(),
      description: input.description,
      task: input.task,
    });
    if (!routing.ok) return { error: routing.candidates.length ? `${routing.reason}: ${routing.candidates.join(", ")}` : routing.reason };
    if (routing.via === "openrouter" && isSubscription(own) && !wantsOpenRouter(input.model, input.description, input.task)) return { error: `${routing.label} would be billed to a key there. Name OpenRouter to allow it, or a model a subscription there offers` };
    return { provider: routing.provider, model: routing.model };
  }

  /**
   * The harness and model for a staff session (plan20): the person's
   * subscriptions by what is left on them, as for a subagent. A billed key
   * only after the person said yes on the Orchestrator's own card.
   */
  async routeStaff(
    orchestrator: { threadId: string; projectId: string },
    subject: string,
    input: { title: string; brief: string; model?: string | undefined; size: SubagentEffort },
    signal: AbortSignal,
  ): Promise<{ provider: ProviderId; model: string | null; label: string; profileId?: string } | { error: string }> {
    const [last] = await this.db.select({ model: turns.model, provider: threads.provider }).from(threads).leftJoin(turns, eq(turns.threadId, threads.id))
      .where(eq(threads.id, orchestrator.threadId)).orderBy(desc(turns.seq)).limit(1);
    const harnesses = await this.#routingHarnesses(subject, input.model, orchestrator.threadId);
    const routing = routeSubagent(input.model, {
      harnesses,
      catalogue: input.model ? await catalogue().catch(() => []) : [],
      parent: { provider: (last?.provider as ProviderId | null) ?? this.#customProvider(), model: last?.model ?? null },
      customProvider: this.#customProvider(),
      description: input.title,
      task: input.brief,
      effort: input.size,
    });
    if (!routing.ok) return { error: routing.candidates.length ? `${routing.reason}: ${routing.candidates.join(", ")}` : routing.reason };
    if (routing.via === "openrouter" || (routing.via === "inherit" && !isSubscription(routing.provider))) {
      const requestId = randomUUID();
      const append = (events: DomainEvent[]) => this.store.append(orchestrator, events, (tx) => applyProjection(tx, events, null));
      await append([{
        type: "agent.choice_requested", threadId: orchestrator.threadId, requestId, kind: "subagent_openrouter",
        title: `Run "${input.title}" on a billed key?`,
        detail: `${routing.label}. It is billed to your key, not to a subscription.`,
        options: [{ id: "allow", label: `Use ${routing.model ?? "the key"}`, provider: routing.provider, ...(routing.model ? { model: routing.model } : {}) }],
      }]);
      const answer = await this.#choices.wait(requestId, signal);
      await append([{ type: "agent.choice_resolved", threadId: orchestrator.threadId, requestId, optionId: answer.optionId }]).catch(this.onError);
      if (answer.optionId !== "allow") return { error: "the person did not allow a billed key for this. No subscription can run it now" };
    }
    const profileId = harnesses.find((h) => h.provider === routing.provider)?.profileId;
    return { provider: routing.provider, model: routing.model, label: routing.label, ...(profileId ? { profileId } : {}) };
  }

  /** What can run a staff session now, for `orchestrator_models`. */
  async staffHarnesses(threadId: string, subject: string) {
    return (await this.#routingHarnesses(subject, undefined, threadId)).map((h) => ({
      harness: h.label, usable: h.usable, ...(h.blocker ? { why: h.blocker } : {}), billed: h.custom,
      ...(h.usedPercent !== undefined ? { planUsedPercent: h.usedPercent } : {}),
      ...(h.models ? { models: h.models.map((m) => m.id).slice(0, 30) } : {}),
    }));
  }

  /** The mode a thread's next question is judged under. */
  #modeFor(threadId: string, owner: { agentPermissionMode: string | null }): AgentPermissionMode {
    // Another machine's work keeps the level it came with, "Allow all" or not.
    const held = this.options.delegation?.modeOf(threadId);
    if (held) return held;
    if (this.#allowAll.has(threadId)) return "allow_all";
    const parsed = AgentPermissionMode.safeParse(owner.agentPermissionMode);
    return parsed.success ? parsed.data : DEFAULT_AGENT_PERMISSION_MODE;
  }

  /**
   * The native loop's gate. Under the thread's mode, either the call runs
   * at once or a person is asked: the question is recorded as
   * `agent.permission_requested` -- the same event a CLI's prompt becomes,
   * so the chat shows one card for both -- and the tool waits for the
   * answer. A cancelled turn resolves it as a deny.
   */
  async #approveNative(input: {
    threadId: string;
    turnId: string;
    owner: { agentPermissionMode: string | null };
    request: ApprovalRequest;
    signal: AbortSignal;
    append: (events: readonly DomainEvent[]) => Promise<unknown>;
  }): Promise<ApprovalDecision> {
    const { threadId, turnId, request } = input;
    const command = shellCommandOf(request.input);
    const mode = this.#modeFor(threadId, input.owner);
    if (!needsApproval(mode, { kind: request.permission, command })) return { behavior: "allow" };
    if (input.signal.aborted) return { behavior: "deny", message: "The turn was cancelled." };

    const requestId = randomUUID();
    let prompts = this.#nativePrompts.get(threadId);
    if (!prompts) {
      prompts = new Map();
      this.#nativePrompts.set(threadId, prompts);
    }
    const open = prompts;
    const decision = new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => resolve({ behavior: "deny", message: "The turn was cancelled." });
      input.signal.addEventListener("abort", onAbort, { once: true });
      open.set(requestId, (reply) => {
        input.signal.removeEventListener("abort", onAbort);
        resolve(reply);
      });
    });

    try {
      await input.append([
        {
          type: "agent.permission_requested",
          threadId,
          turnId,
          requestId,
          toolUseId: request.toolUseId,
          toolName: request.toolName,
          input: request.input,
          description: null,
        },
      ]);
      const reply = await decision;
      await input.append([
        { type: "agent.permission_resolved", threadId, turnId, requestId, behavior: reply.behavior },
      ]);
      return reply;
    } finally {
      open.delete(requestId);
      if (open.size === 0) this.#nativePrompts.delete(threadId);
    }
  }

  /** The threads with a turn in flight: what a server going down cut off (plan10 G6). */
  runningThreads(): string[] {
    return [...this.#running.keys()];
  }

  /** Whether a turn is in flight. For tests and for shutdown. */
  get activeTurns(): number {
    return this.#running.size;
  }

  /**
   * Someone is writing a message: starts the agent that will answer it, so
   * the reply does not wait for the CLI to load (`warm-runs.ts`). `maySend`
   * is asked once per agent started, not at every keystroke.
   */
  composing(threadId: string, draft: Pick<ComposerDraft, "provider" | "model" | "effort" | "mode" | "research" | "plan">, userId: string, maySend: () => Promise<boolean>): void {
    const warm = this.#warm;
    if (this.#stopping || this.#running.has(threadId)) return;
    if (!warm || draft.research || (draft.provider !== undefined && draft.provider !== "claude")) {
      void warm?.drop(threadId).catch(this.onError);
      // Nothing to start ahead, but its tree can still be read: `#prepareWarm` does both.
      if (Date.now() - (this.#readAhead.get(threadId) ?? -Infinity) < SNAPSHOT_AHEAD_MS) return;
      this.#readAhead.set(threadId, Date.now());
      void maySend().then((may) => (may ? this.snapshotAhead(threadId) : undefined)).catch(this.onError);
      return;
    }
    if (!(this.options.warm?.room?.() ?? true)) return;
    const asked = JSON.stringify([draft.provider ?? null, draft.model ?? null, draft.effort ?? null, draft.mode ?? null, draft.plan ?? null]);
    warm.offer(threadId, userId, asked, async () => ((await maySend()) ? this.#prepareWarm(threadId, draft, userId) : null));
  }

  /**
   * Reads a session's tree before its message comes, whatever agent it goes
   * to, so the snapshot at the send has only the changes since: reading a new
   * worktree for the first time can take seconds.
   */
  async snapshotAhead(threadId: string): Promise<void> {
    if (!this.#mayReadAhead(threadId)) return;
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread || thread.status !== "idle" || thread.readOnly || thread.archivedAt) return;
    if (thread.worktreeState && thread.worktreeState !== "ready") return;
    await this.#readTree(thread.projectId, treeFor(this.options.workspaceRoot, thread.projectId, thread), threadId);
  }

  /** The same for a project just cloned: its sessions' trees start out as this one. */
  async projectSnapshotAhead(projectId: string): Promise<void> {
    if (this.#mayReadAhead()) await this.#readTree(projectId, projectRoot(this.options.workspaceRoot, projectId));
  }

  /** Not on a server short of room, nor under running checks: they compare against what this could tidy away. */
  #mayReadAhead(threadId?: string): boolean {
    return !this.#stopping && !(threadId && (this.#running.has(threadId) || this.#afterChecks.has(threadId))) && (this.options.warm?.room?.() ?? true);
  }

  async #readTree(projectId: string, tree: string, threadId?: string): Promise<void> {
    const [project] = await this.db.select({ location: projects.location }).from(projects).where(eq(projects.id, projectId)).limit(1);
    // A device's own folder is not read here.
    if (!project || project.location === "sync" || !this.#mayReadAhead(threadId)) return;
    await this.#snapshots.ahead(projectId, tree);
  }

  /** The message being written was sent or given up. */
  composed(threadId: string): void {
    if (this.#running.has(threadId)) return;
    this.#readAhead.delete(threadId);
    this.#warm?.emptied(threadId);
  }

  /** The session's waiting agent, if any, no longer fits: it was cleared, moved, archived or deleted. */
  dropWarm(threadId: string): void {
    void this.#warm?.drop(threadId).catch(this.onError);
  }

  /** A person's sign-ins changed: agents waiting on them are ended. */
  dropWarmOf(ownerId: string): void {
    this.#warm?.dropOwner(ownerId);
  }

  /** Ends the agents waiting for a message, for their memory. How many there were. */
  async reclaimWarm(): Promise<number> {
    return (await this.#warm?.clear()) ?? 0;
  }

  /**
   * The agent a message to this session would start now, started and waiting;
   * null for a turn that is not an ordinary Claude Code one on this server.
   * It makes the choices `#turn` will make: one made differently there only
   * means the turn starts its own.
   */
  async #prepareWarm(
    threadId: string,
    draft: Pick<ComposerDraft, "provider" | "model" | "effort" | "mode" | "plan">,
    userId: string,
  ): Promise<WarmEntry<OpenedBridge | null> | null> {
    const providers = this.options.providers;
    if (!providers || !this.options.cliEnabled || draft.mode === "research") return null;
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread || thread.status !== "idle" || thread.readOnly || thread.parentThreadId || thread.archivedAt) return null;
    // Its folder is still being made, or is gone.
    if (thread.worktreeState && thread.worktreeState !== "ready") return null;
    const [project] = await this.db
      .select({
        agent: workspaces.agentSettings,
        ompTrusted: projects.ompTrusted,
        location: projects.location,
        workspaceKind: workspaces.kind,
      })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(projects.id, thread.projectId))
      .limit(1);
    if (project) this.#skillProjects.set(thread.projectId, project.workspaceKind === "skills");
    if (!project || project.location === "sync") return null;
    const workspace = treeFor(this.options.workspaceRoot, thread.projectId, thread);
    // Whatever comes of the rest: the scan at the send then has only what changes from here on.
    if (this.#mayReadAhead(threadId)) void this.#snapshots.ahead(thread.projectId, workspace).catch(this.onError);
    const owner = await this.#owner(thread.projectId, thread, userId);
    if (!owner) return null;
    const asked = ProviderId.safeParse(draft.provider);
    const provider = resolveProvider(asked.success ? asked.data : undefined, thread.provider, owner.defaultProvider, { ompEnabled: this.options.ompEnabled ?? false, antigravityEnabled: false });
    if (provider !== "claude" || (await this.#serverOf(thread)) !== LOCAL_NODE_ID) return null;
    if (!(await this.#harnesses(userId)).some((harness) => harness.provider === "claude" && harness.usable)) return null;
    const resumeToken = thread.providerSessionId;
    // These start from a recap, or may be compacted first: a new session either way.
    if (resumeToken && (thread.credentialUserId !== owner.id || thread.placementGeneration > 1 || offerCompactOnResume(thread.contextReading, Date.now()))) return null;
    const account = await this.#profileFor(thread.projectId, owner, thread.profileId, provider);
    const profile = account ? toRef(account) : null;
    if (resumeToken && !(await cliTranscriptExistsFor(providers.credsRoot, providers.credsDir(owner.id, provider, profile), provider, resumeToken, workspace))) return null;
    const isRepo = await stat(join(workspace, ".git")).then(() => true, () => false);
    const planning = draft.plan === "draft";
    // Designer mode is the session's: the message says so, its draft does not.
    const mode = planning ? undefined : (draft.mode ?? (thread.design ? "design" : undefined));
    let entry: WarmEntry<OpenedBridge | null> | null = null;
    await this.#runCli(provider, {
      ownerId: owner.id,
      owner,
      profile,
      threadId,
      // Names its files; the turn that claims it has an id of its own.
      turnId: randomUUID(),
      projectId: thread.projectId,
      workspace,
      text: "",
      resumeToken,
      model: draft.model,
      effort: draft.effort,
      signal: new AbortController().signal,
      append: async () => {},
      agentSettings: readAgentSettings(project.agent),
      trusted: project.ompTrusted === true,
      ...(mode ? { mode } : {}),
      ...(planning || thread.role === "orchestrator" ? { readOnly: true } : {}),
      role: roleOf(thread),
      session: { sessionPrefix: thread.sessionPrefix, contextReading: thread.contextReading },
      prepare: { checks: isRepo && !planning && thread.role !== "orchestrator" && Boolean(this.options.verification), keep: (made) => (entry = made) },
    });
    return entry;
  }

  /**
   * Stops every run of `provider` on `ownerId`'s login, as the stop button
   * does: an Antigravity sign-out ends the profile's runs (plan11). The
   * turns end cancelled; their history stays.
   */
  async stopProviderRuns(ownerId: string, provider: ProviderId): Promise<number> {
    const runs = [...this.#cliRunOwners].filter(([, owner]) => owner.ownerId === ownerId && owner.provider === provider).map(([run]) => run);
    await Promise.all(runs.map((run) => run.interrupt().catch(this.onError)));
    return runs.length;
  }

  /**
   * The first half of a shutdown (plan15 L3d), once the caller has stopped
   * admitting turns: running turns get up to `ms` to reach a tool boundary --
   * no tool call open -- so the kill after it cuts no command off midway.
   * Whatever is still running then is closed `interrupted` at the next boot
   * and continues by itself (`recoverInterruptedTurns`). Returns the threads
   * still running, and whether every one of them was at a boundary.
   */
  async drain(ms = 20_000): Promise<{ running: string[]; atBoundary: boolean }> {
    const deadline = Date.now() + ms;
    const busy = () => [...this.#running.keys()].filter((threadId) => (this.#inFlight.get(threadId)?.size ?? 0) > 0);
    while (busy().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
    return { running: [...this.#running.keys()], atBoundary: busy().length === 0 };
  }

  /** Hard-stops every CLI run: the teardown path, not the stop button. */
  async killAll(): Promise<void> {
    this.#stopping = true;
    // Left `pending`: the next boot says they were stopped.
    for (const threadId of [...this.#afterChecks.keys()]) this.stopChecks(threadId);
    for (const timer of this.#idleTimers.values()) clearTimeout(timer);
    this.#idleTimers.clear();
    for (const timer of this.#resumeTimers.values()) clearTimeout(timer);
    this.#resumeTimers.clear();
    this.messaging?.shutdown();
    this.options.envUse?.shutdown();
    this.#reviewer?.running.shutdown();
    this.#council?.running.shutdown();
    this.#subagents?.shutdown();
    await this.#warm?.close();
    await Promise.all([...this.#cliRuns].map((run) => run.kill().catch(() => {})));
  }

  /**
   * The turn a `user.message` asked for, from the queued thread it left.
   *
   * Registered before anything is awaited, so a `thread.cancel` that comes
   * while the thread is still `queued` finds the turn and stops it before it
   * opens.
   */
  async #run(threadId: string, text: string, options: TurnOptions, principal?: Principal): Promise<{ turnId?: string | undefined; stoppedByPerson: boolean; failed?: boolean; category?: FailureCategory } | undefined> {
    const controller = new AbortController();
    this.#running.set(threadId, controller);
    // The session is at work again: what its last turn left running is overtaken.
    this.stopChecks(threadId);
    let limited: LimitHit | undefined;
    const report: TurnReport = {};
    // False when the turn never ran to its end here: dequeued, or thrown.
    let reached = false;
    // Stopped by the supervisor: with a follow-up, the stop is not a person's.
    let supervised: { followUp: boolean } | undefined;
    try {
      const ready = await this.#deliberate(threadId, text, options, controller.signal, principal?.userId).catch(async (error: unknown) => {
        await this.#dequeue(threadId, "error");
        throw error;
      });
      if (!ready) {
        await this.#dequeue(threadId, "cancelled");
        return { stoppedByPerson: true };
      }
      limited = await this.#turn(threadId, text, ready, controller, report, principal?.userId);
      // Asked to stop for the server's resources, but it finished first: there
      // is nothing left to carry on, and a continue scheduled anyway would
      // leave a finished session waiting as "Paused".
      if (report.finished) {
        this.#pausing.delete(threadId);
        this.#stoppedDuring.delete(threadId);
      }
      reached = true;
    } finally {
      // The lease's turn boundary, on every way out: a handover waiting on it happens now.
      if (report.syncTurn && report.turnId) {
        if (this.#syncTurns.get(threadId) === report.turnId) this.#syncTurns.delete(threadId);
        await this.options.sync?.mainTurnEnded(threadId, report.turnId).catch(this.onError);
      }
      // The next message's tree has this turn's changes to read.
      this.#readAhead.delete(threadId);
      await this.#warm?.turnEnded(threadId);
      // Only if it is still ours: a turn that overran its own cancellation
      // must not clear a controller the next turn has already registered.
      if (this.#running.get(threadId) === controller) this.#running.delete(threadId);
      supervised = this.#supervisorStops.get(threadId);
      this.#supervisorStops.delete(threadId);
      // The supervisor's own messages were for this turn: unread, they go
      // nowhere -- unless it stopped the turn to send its follow-up on.
      if (!supervised?.followUp) this.#dropSupervisorSteers(threadId);
      // Steering left over goes first (`#afterSteers`); the inbox after it.
      if (!controller.signal.aborted && !this.#steers.get(threadId)?.length) {
        setImmediate(() => void this.messaging?.deliver(threadId).catch(this.onError));
      }
      // Nothing to send them on to: they go back to the composer.
      if (!reached && !this.#pausing.has(threadId)) void this.#afterSteers(threadId, options, true).catch(this.onError);
    }
    // Paused for resources, the continue takes them; otherwise they are
    // sent on, or handed back on a stop or a limit.
    const stoppedByPerson = controller.signal.aborted && !supervised?.followUp;
    // For the run driver: a stop the governor made is not the person's.
    const ended = { turnId: report.turnId, stoppedByPerson: stoppedByPerson && !this.#pausing.has(threadId), failed: report.end === "failed", ...(report.failure ? { category: report.failure.category } : {}) };
    if (!this.#pausing.has(threadId) && (await this.#afterSteers(threadId, options, stoppedByPerson || limited !== undefined).catch((error: unknown) => {
      this.onError(error);
      return false;
    }))) {
      return ended;
    }
    // Stopped for the server's resources: it continues on its own session
    // once there is room again (plan6 §3).
    const pausedFor = this.#pausing.get(threadId);
    if (pausedFor) {
      this.#pausing.delete(threadId);
      await this.scheduleContinue(threadId, pausedFor, { model: options.model, effort: options.effort, mode: options.mode }).catch(this.onError);
      return ended;
    }
    // The provider failed for a moment: tried again later, or, once that has
    // gone on long enough, moved or left to the person.
    if (report.failure && !controller.signal.aborted && report.failure.retry.kind !== "no") {
      const { resume, provider } = report.failure;
      // Stored with the failure itself: only its timer is left to set. One overtaken since is gone when it fires.
      if (resume) {
        this.#armResume(threadId, resume.resumeId, Date.parse(resume.at));
        retriesTotal.inc({ provider });
      } else await this.#retriesExhausted(threadId, provider, text, options, principal).catch(this.onError);
      return ended;
    }
    const reviewer = options.directives?.reviewer;
    const review = reviewer ? reviewAfterTurn(report) : null;
    if (reviewer && review) void this.#peerReview(threadId, reviewer, principal, review).catch(this.onError);
    // After the turn has let go of the thread: the handoff claims it anew.
    if (limited) await this.#handOffOnLimit(threadId, limited, text, options, principal);
    else if (!controller.signal.aborted) {
      const compacting = await this.#handOverIfFull(threadId, principal).catch((error: unknown) => {
        this.onError(error);
        return false;
      });
      if (!compacting) await this.#scheduleIdleCompaction(threadId).catch(this.onError);
    }
    return ended;
  }

  /** What a failed turn's error was, and whether the turn is tried again: decided before its end is stored, which says so. */
  async #judgeFailure(
    threadId: string,
    event: Extract<DomainEvent, { type: "agent.turn_failed" }>,
    signal: AbortSignal,
    refusal: ProviderRequestError | null,
    subagent: boolean,
    text: string,
    asked: TurnOptions,
  ): Promise<{ category: FailureCategory; retry: RetryDecision; resume?: Extract<DomainEvent, { type: "thread.resume_scheduled" }> }> {
    const category = classifyFailure(event.error, { limit: event.limit, status: refusal?.status });
    if (signal.aborted) return { category, retry: { kind: "no" } };
    try {
      const history = (await this.store.threadHistory(threadId)).map((row) => row.event);
      const retry = decideRetry(history, { category, retryAfterMs: refusal?.retryAfterMs, subagent, waits: this.options.providerRetryMs });
      if (retry.kind !== "retry") return { category, retry };
      const resume = await this.#retryEvent(threadId, retry, text, asked, history);
      return resume ? { category, retry, resume } : { category, retry: { kind: "no" } };
    } catch (error) {
      // Asked again with the end itself, once the database is back.
      if (isConnectionError(error)) throw error;
      // The end of the turn is stored whatever else happens here.
      this.onError(error);
      return { category, retry: { kind: "no" } };
    }
  }

  #serverOf(thread: { projectId: string; nodeId?: string | null }): Promise<string> {
    return this.options.serverOf?.(thread) ?? Promise.resolve(LOCAL_NODE_ID);
  }

  /**
   * Puts an open turn under the resource governor (plan6 §3). Freezing a CLI
   * or OMP turn stops its process group; a native turn waits at its loop's
   * next step. Either way the thread goes `paused` until it thaws. A
   * checkpoint stop aborts the turn as the stop button does -- the CLI ends
   * it cleanly and keeps its session -- and `#run` schedules the continue.
   * Returns what to call when the turn ends.
   */
  #govern(
    threadId: string,
    turnId: string,
    kind: TurnKind,
    server: string,
    controller: AbortController,
    append: (events: readonly DomainEvent[]) => Promise<unknown>,
  ): () => void {
    const unsupervise = this.#supervise(threadId, turnId, controller, append);
    const governor = this.options.governor;
    // The governor keeps this machine inside its limits: a process on
    // another one is no part of them, and stopping it would free nothing.
    if (!governor || (server !== LOCAL_NODE_ID && kind !== "native")) return unsupervise;
    let gate: { promise: Promise<void>; release: () => void } | null = null;
    const open = () => {
      gate?.release();
      gate = null;
    };
    const record = (event: DomainEvent) => void append([event]).catch(this.onError);
    const unregister = governor.register({
      threadId,
      turnId,
      kind,
      startedAt: Date.now(),
      pid: () => this.#cliByThread.get(threadId)?.pid ?? null,
      toolCallRunning: () => (this.#inFlight.get(threadId)?.size ?? 0) > 0,
      freeze: (reason) => {
        if (controller.signal.aborted || gate) return false;
        if (kind === "native") {
          let release!: () => void;
          const promise = new Promise<void>((resolve) => (release = resolve));
          gate = { promise, release };
        } else {
          const run = this.#cliByThread.get(threadId);
          if (!run?.suspend) return false;
          run.suspend();
        }
        record({ type: "turn.paused", threadId, turnId, reason });
        return true;
      },
      thaw: () => {
        if (kind === "native") open();
        else this.#cliByThread.get(threadId)?.resume?.();
        record({ type: "turn.resumed", threadId, turnId });
      },
      checkpointStop: (reason) => {
        if (controller.signal.aborted) return;
        this.#pausing.set(threadId, reason);
        // Taken now: once aborted, the CLI answers the call as rejected.
        const running = [...(this.#inFlight.get(threadId)?.values() ?? [])].at(-1);
        if (running) this.#stoppedDuring.set(threadId, running);
        else this.#stoppedDuring.delete(threadId);
        open();
        // A frozen CLI is thawed by the interrupt itself (SIGCONT first).
        controller.abort();
      },
    });
    // A cancel lets a frozen native turn go, so it can see it.
    controller.signal.addEventListener("abort", open, { once: true });
    const gateOf = () => gate?.promise ?? Promise.resolve();
    this.#gates.set(threadId, gateOf);
    return () => {
      unsupervise();
      unregister();
      controller.signal.removeEventListener("abort", open);
      if (this.#gates.get(threadId) === gateOf) this.#gates.delete(threadId);
      open();
    };
  }

  /**
   * Schedules the turn that carries a stopped one on (plan6 §3, §4): a turn
   * the governor stopped, or one a restart cut off. It goes out through the
   * scheduled-resume path a usage limit uses, on the same harness and
   * session, once the governor says there is room. `attempts` counts
   * restart continues in a row, which `restart-recovery.ts` caps.
   */
  async scheduleContinue(
    threadId: string,
    reason: "cpu" | "memory" | "restart" | "provider" | "run",
    turn: { model?: string | undefined; effort?: string | undefined; mode?: MessageMode | undefined } = {},
    options: {
      delayMs?: number;
      attempts?: number;
      maxAttempts?: number;
      firstAttemptAt?: string;
      progressFile?: string;
      /** What the turn is asked with besides its message, model and effort: a plan stays a plan, a picture is shown again. */
      with?: Pick<ResumeTurn, "plan" | "images" | "subagentId" | "knowledge">;
      /** A run's session (plan15 L1): its own first message, and the session it opens or carries on. */
      message?: string;
      run?: { runId: string; index: number };
    } = {},
  ): Promise<boolean> {
    const made = await this.#resumeEvent(threadId, reason, turn, options);
    if (!made) return false;
    await this.store.append({ projectId: made.projectId, threadId }, [made.event], (tx) => applyProjection(tx, [made.event], null));
    this.#armResume(threadId, made.event.resumeId, Date.parse(made.event.at));
    return true;
  }

  /** The event `scheduleContinue` stores; null when the thread has no harness or nobody to run as. */
  async #resumeEvent(
    threadId: string,
    reason: "cpu" | "memory" | "restart" | "provider" | "run",
    turn: { model?: string | undefined; effort?: string | undefined; mode?: MessageMode | undefined } = {},
    options: {
      delayMs?: number;
      attempts?: number;
      maxAttempts?: number;
      firstAttemptAt?: string;
      progressFile?: string;
      /** What the turn is asked with besides its message, model and effort: a plan stays a plan, a picture is shown again. */
      with?: Pick<ResumeTurn, "plan" | "images" | "subagentId" | "knowledge">;
      /** A run's session (plan15 L1): its own first message, and the session it opens or carries on. */
      message?: string;
      run?: { runId: string; index: number };
    } = {},
  ): Promise<{ projectId: string; event: Extract<DomainEvent, { type: "thread.resume_scheduled" }> } | null> {
    const [row] = await this.db
      .select({ provider: threads.provider, projectId: threads.projectId, createdByUserId: threads.createdByUserId, credentialUserId: threads.credentialUserId })
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row?.provider) return null;
    const by = row.credentialUserId ? await this.#internalPrincipal(row) : null;
    if (!by) return null;
    // The model the cut-off turn ran on, unless told: a CLI given none picks its own default.
    const model =
      turn.model ??
      (await this.db.select({ model: turns.model }).from(turns).where(eq(turns.threadId, threadId)).orderBy(desc(turns.seq)).limit(1))[0]?.model ??
      undefined;
    const interrupted = reason === "restart" || reason === "provider" || reason === "run" ? undefined : this.#stoppedDuring.get(threadId);
    if (reason !== "run") this.#stoppedDuring.delete(threadId);
    const resumeId = randomUUID();
    const at = new Date(Date.now() + (options.delayMs ?? 0)).toISOString();
    return {
      projectId: row.projectId,
      event: {
        type: "thread.resume_scheduled",
        threadId,
        resumeId,
        at,
        provider: row.provider as ProviderId,
        turn: {
          message: reason === "run" ? (options.message ?? RESUME_MESSAGE) : (options.message ?? continueMessage(reason, interrupted, options.progressFile)),
          ...(options.run ? { run: options.run } : {}),
          ...(model ? { model } : {}),
          ...(turn.effort ? { effort: turn.effort } : {}),
          ...(turn.mode ? { mode: turn.mode } : {}),
          ...options.with,
        },
        scheduledBy: by.userId,
        reason,
        ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
        ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
        ...(options.firstAttemptAt ? { firstAttemptAt: options.firstAttemptAt } : {}),
      },
    };
  }

  /**
   * The next try of a turn its provider failed. One that had done something
   * carries on in its own session; one refused before that is asked again,
   * with what it was asked with. Null: the session has no account to run on.
   */
  async #retryEvent(threadId: string, retry: Extract<RetryDecision, { kind: "retry" }>, text: string, asked: TurnOptions, history: readonly DomainEvent[]) {
    const [thread] = await this.db.select({ provider: threads.provider, session: threads.providerSessionId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    const carriesOn = lastTurnWorked(history) && (thread?.provider === "native" || Boolean(thread?.session));
    const { plan, images, subagentId, knowledge } = asked;
    const made = await this.#resumeEvent(
      threadId,
      "provider",
      { model: asked.model, effort: asked.effort, mode: asked.mode },
      {
        delayMs: retry.delayMs,
        attempts: retry.attempt,
        maxAttempts: retry.maxAttempts,
        ...(carriesOn ? {} : { message: text }),
        with: {
          ...(plan ? { plan } : {}),
          ...(knowledge ? { knowledge } : {}),
          ...(subagentId ? { subagentId } : {}),
          ...(!carriesOn && images?.length ? { images: [...images] } : {}),
        },
      },
    );
    return made?.event ?? null;
  }

  /**
   * The automatic tries ran out and the provider is still failing. A run's
   * own session moves to another subscription the person is signed in to --
   * the workspace's fallback first, never a paid key, and none that failed
   * here lately. Anyone else is asked, on a card. A subagent's parent has
   * its failure already.
   */
  async #retriesExhausted(threadId: string, provider: ProviderId, text: string, asked: TurnOptions, principal: Principal | undefined): Promise<void> {
    const dispatch = this.options.dispatch;
    if (!dispatch || !principal) return;
    const [row] = await this.db
      .select({
        agent: workspaces.agentSettings,
        projectId: threads.projectId,
        parentThreadId: threads.parentThreadId,
        createdByUserId: threads.createdByUserId,
        credentialUserId: threads.credentialUserId,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row || row.parentThreadId) return;
    const payer = await this.#owner(row.projectId, row, principal.userId);
    if (!payer) return;
    const history = async () => (await this.store.threadHistory(threadId)).map(({ event }) => event);
    if (await this.options.runs?.isRunThread(threadId).catch(() => false)) {
      const failed = recentlyFailed(await history());
      const fallback = limitFallback(readAgentSettings(row.agent), provider);
      const targets = (await this.#routingHarnesses(payer.id, undefined, threadId).catch((error: unknown) => {
        this.onError(error);
        return [];
      }))
        .filter((h) => !h.custom && isSubscription(h.provider) && h.usable && h.provider !== provider && !failed.has(h.provider) && (h.usedPercent ?? 0) < 99)
        .sort((a, b) => Number(b.provider === fallback) - Number(a.provider === fallback));
      for (const target of targets) {
        if (!failureStillLast(await history())) return;
        const result = await dispatch(principal, {
          type: "thread.switch_harness",
          threadId,
          targetProvider: target.provider,
          ...(target.profileId ? { targetProfileId: target.profileId } : {}),
          message: text,
          reason: "provider",
          auto: true,
        });
        if (result.ok) return;
        this.onError(new Error(`automatic switch of ${threadId} away from a failing provider refused: ${result.message}`));
      }
    }
    const options = limitOptions(
      await this.#harnesses(payer.id).catch((error: unknown) => {
        this.onError(error);
        return [];
      }),
      provider,
    );
    const { model, effort, mode, plan, images, subagentId, knowledge } = asked;
    const name = harnessLabel(provider);
    if (!failureStillLast(await history())) return;
    await this.#appendTo(threadId, [
      {
        type: "agent.choice_requested",
        threadId,
        requestId: randomUUID(),
        kind: "provider_down",
        title: `${name} is still not working`,
        detail: `The automatic tries ran out. Try again, or carry on with another harness: the work so far goes over as a brief, and your last message is sent again.`,
        options: [{ id: "again", label: `Try ${name} again`, provider, detail: "Same account and conversation" }, ...options].slice(0, 12),
        provider,
        message: text,
        turn: {
          message: text,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(mode ? { mode } : {}),
          ...(plan ? { plan } : {}),
          ...(images?.length ? { images: [...images] } : {}),
          ...(subagentId ? { subagentId } : {}),
          ...(knowledge ? { knowledge } : {}),
        },
      },
    ]);
  }

  /**
   * "Resume now" on a paused session: a frozen turn thaws, a stopped one
   * continues at once whatever the governor would say. False with nothing
   * paused on the thread.
   */
  async resumeNow(threadId: string, userId: string): Promise<boolean> {
    const [row] = await this.db.select({
      payer: threads.credentialUserId,
      resume: threads.scheduledResume,
    }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (row?.payer === userId && this.options.governor?.thaw(threadId)) return true;
    const resume = row?.resume;
    if (!resume || resume.scheduledBy !== userId || !resume.reason || resume.reason === "limit") return false;
    this.#clearResume(threadId);
    await this.#resumeDue(threadId, resume.resumeId, { force: true });
    return true;
  }

  /** Lets a `queued` thread go without a turn. */
  /** Appends to a thread's log from outside a turn. */
  /**
   * A started turn held back by the server's limits (a tool call of it waits
   * for a slot), or free again (null): told to the chat and, through
   * `project.activity`, to the sidebars, which show the session as queued.
   */
  announceHeld(threadId: string, wait: { ahead: number; reason: QueueReason } | null): void {
    // One after another per thread: a wait that begins and ends at once must
    // not reach the sidebars as queued after running.
    const previous = this.#heldNotices.get(threadId) ?? Promise.resolve();
    const notice = previous.then(async () => {
      const [thread] = await this.db
        .select({ projectId: threads.projectId, status: threads.status })
        .from(threads)
        .where(eq(threads.id, threadId))
        .limit(1);
      // Only while the turn is open: a wait that ended with its turn (the
      // calls' sockets close as the CLI exits) must not mark a finished
      // session running again.
      if (thread?.status !== "running") return;
      const event: DomainEvent = wait
        ? { type: "agent.queued", threadId, ahead: wait.ahead, reason: wait.reason, held: true }
        : { type: "agent.admitted", threadId };
      await this.store.append({ projectId: thread.projectId, threadId }, [event], (tx) => applyProjection(tx, [event], null));
    }).catch(this.onError);
    this.#heldNotices.set(threadId, notice);
    void notice.then(() => {
      if (this.#heldNotices.get(threadId) === notice) this.#heldNotices.delete(threadId);
    });
  }

  /** The last held-turn notice per thread, so the next waits for it. */
  readonly #heldNotices = new Map<string, Promise<void>>();

  async #appendTo(threadId: string, events: DomainEvent[]): Promise<void> {
    const [thread] = await this.db.select({ projectId: threads.projectId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread) return;
    await this.store.append({ projectId: thread.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
  }

  /** Looks over the running turns for one gone quiet or running long: the server calls it on a timer. */
  superviseTick(): void {
    this.#supervisor?.tick();
  }

  /** Puts an open turn under the supervisor. Returns what to call when it ends. */
  #supervise(
    threadId: string,
    turnId: string,
    controller: AbortController,
    append: (events: readonly DomainEvent[]) => Promise<unknown>,
  ): () => void {
    const supervisor = this.#supervisor;
    if (!supervisor) return () => {};
    const entry = { turnId, controller, append };
    const end = supervisor.watch(threadId, turnId);
    this.#supervised.set(threadId, entry);
    return () => {
      end();
      if (this.#supervised.get(threadId) === entry) this.#supervised.delete(threadId);
    };
  }

  /** The supervisor's follow-up: the chat says what was seen, and the agent is told, as a steering message is. */
  async #supervisorNudge(threadId: string, turnId: string, finding: Finding): Promise<void> {
    const entry = this.#supervised.get(threadId);
    if (!entry || entry.turnId !== turnId || entry.controller.signal.aborted) return;
    await entry.append([{ type: "agent.supervised", threadId, turnId, problem: finding.problem, action: "nudged", detail: finding.detail.slice(0, 1_000) }]);
    this.#queueSupervisorSteer(threadId, supervisorNudgeText(finding));
    await this.#steerLive(threadId);
  }

  /**
   * The nudge did not help: the turn is stopped, and the follow-up goes on
   * as the next message (`#run`). The third stop in an hour leaves the
   * session to the person instead, so a stuck task is never retried forever.
   */
  async #supervisorStop(threadId: string, turnId: string, finding: Finding): Promise<void> {
    const entry = this.#supervised.get(threadId);
    if (!entry || entry.turnId !== turnId || entry.controller.signal.aborted) return;
    const now = Date.now();
    const recent = (this.#supervisorStopTimes.get(threadId) ?? []).filter((at) => now - at < 60 * 60_000);
    const giveUp = recent.length >= 2;
    recent.push(now);
    this.#supervisorStopTimes.set(threadId, recent);
    // Before anything is awaited: no steering reaches the turn from here on.
    this.#supervisorStops.set(threadId, { followUp: !giveUp });
    await entry.append([
      { type: "agent.supervised", threadId, turnId, problem: finding.problem, action: giveUp ? "gave_up" : "stopped", detail: finding.detail.slice(0, 1_000) },
    ]).catch(this.onError);
    if (!giveUp) this.#queueSupervisorSteer(threadId, supervisorFollowUpText(finding));
    entry.controller.abort();
  }

  #queueSupervisorSteer(threadId: string, text: string): void {
    const pending = this.#steers.get(threadId) ?? [];
    pending.push({ messageId: randomUUID(), text, principal: undefined, supervisor: true });
    this.#steers.set(threadId, pending);
  }

  #dropSupervisorSteers(threadId: string): void {
    const pending = this.#steers.get(threadId);
    if (!pending) return;
    const left = pending.filter((steer) => !steer.supervisor);
    if (left.length) this.#steers.set(threadId, left);
    else this.#steers.delete(threadId);
  }

  /**
   * Hands the thread's pending steering messages to its CLI run, if it has
   * one that takes input. Those it took are delivered; the rest wait.
   */
  async #steerLive(threadId: string): Promise<void> {
    // Being stopped by the supervisor: its follow-up goes on as the next message.
    if (this.#supervisorStops.has(threadId)) return;
    if (!this.#cliByThread.get(threadId)?.steer) return;
    // Skills first, for what asks for them. Without any, nothing is awaited.
    const unprepared = (this.#steers.get(threadId) ?? []).filter((steer) => !steer.ready && this.#bringsSkills(threadId, steer));
    if (unprepared.length) await Promise.all(unprepared.map((steer) => this.#prepareSteer(threadId, steer)));
    const run = this.#cliByThread.get(threadId);
    const pending = this.#steers.get(threadId);
    if (!run?.steer || !pending?.length) return;
    const taken = pending.filter(
      (steer) => (steer.ready !== undefined || !this.#bringsSkills(threadId, steer)) && run.steer!(steer.ready ? withAttachment(steer.ready) : steer.text),
    );
    if (taken.length === 0) return;
    const left = pending.filter((steer) => !taken.includes(steer));
    if (left.length) this.#steers.set(threadId, left);
    else this.#steers.delete(threadId);
    await this.#appendTo(threadId, [
      ...taken.flatMap((steer) => (steer.ready?.attachment ? [{ type: "context.injected" as const, threadId, source: "system_prompt" as const, content: steer.ready.attachment }] : [])),
      { type: "steer.delivered", threadId, messageIds: taken.map((steer) => steer.messageId), mode: "live" },
    ]);
  }

  /** The native loop taking the thread's pending steering messages, between its steps. */
  async #drainSteers(threadId: string): Promise<string[]> {
    if (this.#supervisorStops.has(threadId)) return [];
    const pending = this.#steers.get(threadId);
    if (!pending?.length) return [];
    this.#steers.delete(threadId);
    const prompts = await Promise.all(
      pending.map(async (steer) => {
        if (!this.#bringsSkills(threadId, steer)) return steer.text;
        return withAttachment(await this.#prepareSteer(threadId, steer));
      }),
    );
    void this.#appendTo(threadId, [{ type: "steer.delivered", threadId, messageIds: pending.map((steer) => steer.messageId), mode: "live" }]).catch(this.onError);
    return prompts;
  }

  /** Whether a steering message may ask for skills: a person's, in a turn that takes them. */
  #bringsSkills(threadId: string, steer: PendingSteer): boolean {
    return this.#skillTurns.has(threadId) && !steer.supervisor && personAuthored(steer.principal);
  }

  #prepareSteer(threadId: string, steer: PendingSteer): Promise<{ prompt: string; attachment: string }> {
    return (steer.prepared ??= (async () => {
      const turn = this.#skillTurns.get(threadId);
      const plain = { prompt: steer.text, attachment: "" };
      const matched = turn ? await this.#skillUse.match(turn.userId, steer.text).catch(() => null) : null;
      const made = matched
        ? { prompt: matched.text, attachment: await this.#attachSkills(threadId, turn!.turnId, turn!.userId, matched, turn!.dedupe) }
        : plain;
      return (steer.ready = made);
    })());
  }

  /** A message's skills as text for its prompt; "" when the session has them, or on any failure. */
  #attachSkills(threadId: string, turnId: string, userId: string, matched: MatchedSkills, dedupe: boolean): Promise<string> {
    return this.#skillUse.attach({ userId, threadId, turnId, matched, dedupe }).catch((error: unknown) => {
      this.onError(error);
      return "";
    });
  }

  /**
   * The turn is over and steering is left that it never read: Codex takes
   * no input mid-turn, or the message came as the turn ended. Sent on as the
   * next message, as the same turn was asked for. A stopped turn hands them
   * back instead (`dropped`; the composer puts them in the draft): stopping
   * means stopping. True when a turn was started with them.
   */
  async #afterSteers(threadId: string, options: TurnOptions, stopped: boolean): Promise<boolean> {
    const pending = this.#steers.get(threadId);
    this.#steers.delete(threadId);
    if (!pending?.length) return false;
    const messageIds = pending.map((steer) => steer.messageId);
    const dispatch = this.options.dispatch;
    const drop = async () => {
      await this.#appendTo(threadId, [{ type: "steer.delivered", threadId, messageIds, mode: "dropped" }]);
      setImmediate(() => void this.messaging?.deliver(threadId).catch(this.onError));
      return false;
    };
    if (stopped || !dispatch) return drop();
    const [thread] = await this.db.select({ projectId: threads.projectId, createdByUserId: threads.createdByUserId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    const by = pending.at(-1)?.principal ?? (thread ? await this.#internalPrincipal(thread) : null);
    if (!by) return drop();
    await this.#appendTo(threadId, [{ type: "steer.delivered", threadId, messageIds, mode: "queued" }]);
    const result = await dispatch(by, {
      type: "thread.send",
      threadId,
      text: pending.map((steer) => steer.text).join("\n\n"),
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      // A plan draft stays one; carrying `run` would carry the plan out again.
      ...(options.plan === "draft" ? { plan: "draft" as const } : options.mode ? { mode: options.mode } : {}),
    });
    if (!result.ok) {
      this.onError(new Error(`steering for ${threadId} could not be sent on: ${result.message}`));
      await this.#appendTo(threadId, [{ type: "steer.delivered", threadId, messageIds, mode: "dropped" }]);
      return false;
    }
    return true;
  }

  /**
   * `/btw`: a side question answered once from the thread's transcript, on
   * its own harness, with no tools and nothing kept. No turn slot: it must
   * not wait behind the very turn it is asked during, and it is one call.
   */
  async #aside(threadId: string, asideId: string, question: string, userId?: string): Promise<void> {
    const signal = AbortSignal.timeout(ASIDE_TIMEOUT_MS);
    const publish = (event: DomainEvent) => this.#appendTo(threadId, [event]);
    try {
      const answer = (await this.#answerAside(threadId, question, signal, userId)).trim();
      if (!answer) throw new Error("the model gave no answer");
      await publish({ type: "aside.answered", threadId, asideId, question, answer });
    } catch (error) {
      await publish({ type: "aside.failed", threadId, asideId, question, error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) });
    }
  }

  async #answerAside(threadId: string, question: string, signal: AbortSignal, userId?: string): Promise<string> {
    return this.#askBeside(threadId, (history) => asidePrompt(renderTranscript(history), question), signal, { ...(userId ? { userId } : {}) });
  }

  /**
   * One small question on a session's own harness and its cheapest model, as
   * `userId`: the composer's writing help (`writing-assist.ts`). No tools, no
   * turn slot, nothing kept. `prompt` is given the log since the last clear;
   * null from it asks nothing.
   */
  async askCheap(input: {
    threadId: string;
    userId: string;
    prompt: (history: readonly DomainEvent[]) => string | null;
    signal: AbortSignal;
  }): Promise<string | null> {
    return this.#askBeside(input.threadId, input.prompt, input.signal, { userId: input.userId, cheap: true });
  }

  /** Codex's small model by account, from its own list; null where it has none. */
  #codexSmall = new Map<string, { at: number; model: string | null }>();

  async #codexSmallModel(key: string, list: () => Promise<readonly { id: string }[]>): Promise<string | null> {
    const known = this.#codexSmall.get(key);
    if (known && Date.now() - known.at < CODEX_SMALL_TTL_MS) return known.model;
    const models = await list().catch(() => []);
    const model = models.find((m) => modelProfile(m.id).tier === 3)?.id ?? null;
    this.#codexSmall.set(key, { at: Date.now(), model });
    return model;
  }

  /** One call beside a thread's turns, on its harness: `prompt` made from its history. */
  async #askBeside<P extends string | null>(
    threadId: string,
    prompt: (history: readonly DomainEvent[]) => P,
    signal: AbortSignal,
    options: { userId?: string; cheap?: boolean },
  ): Promise<string | Extract<P, null>> {
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread) throw new Error("this session is gone");
    const owner = await this.#owner(thread.projectId, thread, options.userId);
    if (!owner) throw new Error("there is nobody to bill this thread to");
    const history = sinceCleared((await this.store.threadHistory(threadId)).map((row) => row.event));
    const asked = prompt(history);
    if (asked === null) return asked as Extract<P, null>;
    const provider = thread.provider;
    if ((provider === "claude" || provider === "codex") && this.options.providers && this.options.cliEnabled) {
      const account = await this.#profileFor(thread.projectId, owner, thread.profileId, provider);
      const resolved = await this.options.providers.resolve(owner.id, provider, account ? { profile: toRef(account) } : {});
      const asker = resolved.provider as {
        ask?: (input: import("@ucch/providers").ProviderAskInput) => Promise<string>;
        listModels?: (ctx: import("@ucch/providers").RunContext) => Promise<readonly { id: string }[]>;
      };
      if (!asker.ask) throw new Error(`this server's ${harnessLabel(provider)} provider cannot answer on the side`);
      const ctx = resolved.ctx(treeFor(this.options.workspaceRoot, thread.projectId, thread));
      // Claude Code's one-off questions already run on its cheapest.
      const model = options.cheap && provider === "codex" && asker.listModels
        ? await this.#codexSmallModel(account?.id ?? owner.id, () => asker.listModels!(ctx))
        : null;
      return asker.ask({ ctx, prompt: asked, ...(model ? { model } : {}), signal });
    }
    // The native loop and OMP: one call on OpenRouter, on the model the
    // thread last ran, or the small one.
    const started = history.findLast((event) => event.type === "turn.started");
    const lastModel = started?.type === "turn.started" && (provider === "native" || provider === null) ? started.model : undefined;
    const route = await this.#nativeRoute(
      owner,
      options.cheap ? this.options.searchModel : resolveModel(lastModel, owner.defaultModel, this.options.defaultModel),
    );
    const completion = await route.complete(
      { apiKey: route.apiKey, model: route.model, messages: [{ role: "user", content: asked }], maxTokens: ASIDE_MAX_TOKENS, tools: [], signal },
      () => {},
    );
    return completion.text;
  }

  /**
   * One prompt, one answer, no tools and nothing kept: the summary agent
   * (Settings → Preferences) writing a commit message. Claude Code or Codex
   * on the person's subscription, or the native loop on OpenRouter -- the
   * account's default model when none is named. Billed to `userId`.
   *
   * Without a project (the Skills page's scout) it runs on the person's
   * Default account, in the `cwd` given -- which must then be given -- and
   * `web` lets Claude Code or Codex search the web; the native loop has no
   * web tools and answers from what the model knows.
   */
  async askOnce(input: {
    userId: string;
    projectId: string | null;
    provider: "native" | "claude" | "codex" | null;
    model: string | null;
    prompt: string;
    signal: AbortSignal;
    cwd?: string;
    web?: boolean;
    timeoutMs?: number;
  }): Promise<string> {
    const owner = await this.#person(input.userId);
    if (!owner) throw new Error("account not found");
    const provider = input.provider ?? "native";
    if (provider === "claude" || provider === "codex") {
      if (!this.options.providers || !this.options.cliEnabled) throw new Error(`${harnessLabel(provider)} is disabled on this server`);
      const cwd = input.cwd ?? (input.projectId ? treeFor(this.options.workspaceRoot, input.projectId) : null);
      if (!cwd) throw new Error("a one-off prompt outside a project needs a working directory");
      const account = input.projectId
        ? await this.#profileFor(input.projectId, owner, null, provider)
        : ((await this.options.profiles?.defaultFor(owner.id, provider)) ?? null);
      const resolved = await this.options.providers.resolve(owner.id, provider, account ? { profile: toRef(account) } : {});
      const asker = resolved.provider as { ask?: (input: import("@ucch/providers").ProviderAskInput) => Promise<string> };
      if (!asker.ask) throw new Error(`this server's ${harnessLabel(provider)} provider cannot answer a one-off prompt`);
      return asker.ask({
        ctx: resolved.ctx(cwd),
        prompt: input.prompt,
        ...(input.model ? { model: input.model } : {}),
        signal: input.signal,
        ...(input.web ? { web: true } : {}),
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      });
    }
    const route = await this.#nativeRoute(owner, resolveModel(input.model ?? undefined, owner.defaultModel, this.options.defaultModel));
    const completion = await route.complete(
      { apiKey: route.apiKey, model: route.model, messages: [{ role: "user", content: input.prompt }], maxTokens: ASIDE_MAX_TOKENS, tools: [], signal: input.signal },
      () => {},
    );
    return completion.text;
  }

  async #dequeue(threadId: string, reason: "error" | "cancelled"): Promise<void> {
    await this.#untilSaved(() => this.#appendTo(threadId, [{ type: "turn.dequeued", threadId, reason }]));
  }

  /**
   * Stores how something ended, however long the database is away: the thread
   * would otherwise say it is still running until the next restart. Only
   * while this process lives -- the next one closes what it left open -- and
   * only for a lost connection: anything else is reported, as before.
   */
  async #untilSaved(save: () => Promise<unknown>): Promise<void> {
    for (;;) {
      try {
        await save();
        return;
      } catch (error) {
        this.onError(error);
        if (!isConnectionError(error)) return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.options.saveRetryMs ?? SAVE_RETRY_MS));
      if (this.#stopping) return;
    }
  }

  /**
   * A plan-mode turn's prompt (`plan-mode.ts`): a draft's rules ahead of the
   * message, or the thread's newest proposed plan ahead of a run's. A run
   * with no plan to find is sent as it is.
   */
  async #planPrompt(threadId: string, plan: PlanStage, text: string): Promise<string> {
    const history = (await this.store.threadHistory(threadId)).map((row) => row.event);
    if (plan === "draft") return planDraftPrompt(text, planRoundIn(history));
    const found = latestProposedPlan(history);
    return found ? planRunPrompt(found, text) : text;
  }

  /**
   * A session that ended its turn past the server's line
   * (`CONTEXT_FORCE_RATIO`) is compacted in its own session before the next
   * message (plan2 §3.2): `thread.handoff { auto }`, which `decide` turns
   * into a compaction for Claude Code, Codex and OMP -- the CLI's own
   * `/compact`, Codex's app server, OMP's command. Quiet (`auto`): a divider
   * in the chat and nothing else. A handover to a new session is only the
   * fallback, when the compaction fails (`#compact`).
   *
   * The reading is the thread's own (`threads.context_reading`), so a
   * restart between a turn and this check loses nothing; an unavailable one
   * triggers nothing.
   *
   * Each harness also keeps under its own line mid-turn, so long work runs
   * on: Claude Code and Codex by their auto-compaction at their defaults,
   * OMP by its overlay's threshold, the native loop by its compactor (which
   * is why native threads are left alone here).
   *
   * A thread sent another message meanwhile refuses it (busy): the turn
   * after that one tries again. True when a compaction was asked for.
   */
  async #handOverIfFull(threadId: string, principal: Principal | undefined): Promise<boolean> {
    const dispatch = this.options.dispatch;
    if (!dispatch) return false;
    const [thread] = await this.db
      .select({
        provider: threads.provider,
        parentThreadId: threads.parentThreadId,
        contextReading: threads.contextReading,
        projectId: threads.projectId,
        createdByUserId: threads.createdByUserId,
        credentialUserId: threads.credentialUserId,
      })
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!thread || thread.parentThreadId) return false;
    if (thread.provider !== "claude" && thread.provider !== "codex" && thread.provider !== "omp") return false;
    // The line is the thread owner's preference (Settings → Preferences →
    // Auto handoff), whoever sent the message that ended the turn.
    const owner = await this.#internalPrincipal(thread);
    const ratio = await this.#handoffRatio(owner?.userId ?? null);
    if (!readingNeedsCompaction(thread.contextReading, ratio)) return false;
    const by = principal ?? owner;
    if (!by) return false;
    const result = await dispatch(by, { type: "thread.handoff", threadId, auto: true });
    if (!result.ok) this.onError(new Error(`automatic compaction of ${threadId} refused: ${result.message}`));
    return result.ok;
  }

  /** A person's Auto handoff line (Settings → Preferences), as a share of the window. */
  async #handoffRatio(userId: string | null): Promise<number> {
    if (!userId) return handoffRatioOf(null);
    const [row] = await this.db
      .select({ percent: users.contextHandoffPercent })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return handoffRatioOf(row?.percent);
  }

  /**
   * The server acting on a thread by itself -- an idle compaction, the
   * handover after a failed one -- as the person it bills: the thread's
   * creator, or the project's owner. Marked internal, which is what lets
   * `decide` take the commands only the server may send.
   */
  async #internalPrincipal(thread: { projectId: string; createdByUserId: string | null; credentialUserId?: string | null }): Promise<Principal | null> {
    let userId = thread.credentialUserId ?? thread.createdByUserId;
    if (!userId) {
      const [project] = await this.db.select({ userId: projects.userId }).from(projects).where(eq(projects.id, thread.projectId)).limit(1);
      userId = project?.userId ?? null;
    }
    return userId ? { userId, sessionId: "agent-context", scopes: ["exec"], internal: true } : null;
  }

  /**
   * After a Claude Code turn: when its session is big enough to be worth
   * folding and its prompt cache's expiry is known, a `/compact` is armed
   * for just before the cache runs out (plan2 §3.3, after t3code's
   * `idleCompactionWindow`), so the compaction reads the history from the
   * cache rather than paying for it again -- and the person's next message
   * starts on the summary, not on a cold full history. The due time is kept
   * with the thread (`threads.idle_compact_at`); a new turn clears it.
   */
  async #scheduleIdleCompaction(threadId: string): Promise<void> {
    const [row] = await this.db
      .select({
        provider: threads.provider,
        parentThreadId: threads.parentThreadId,
        contextReading: threads.contextReading,
        agent: workspaces.agentSettings,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row || row.parentThreadId || row.provider !== "claude") return;
    if (!readAgentSettings(row.agent).idleCompaction.enabled) return;
    const at = idleCompactAt(row.contextReading, Date.now(), this.#idleLead());
    if (at === null) return;
    await this.db.update(threads).set({ idleCompactAt: new Date(at) }).where(eq(threads.id, threadId));
    this.#armIdle(threadId, at);
  }

  #idleLead(): number {
    return this.options.idleCompactLeadMs ?? IDLE_COMPACT_LEAD_MS;
  }

  #armIdle(threadId: string, at: number): void {
    this.#clearIdle(threadId);
    const timer = setTimeout(() => {
      this.#idleTimers.delete(threadId);
      void this.#idleCompactDue(threadId, at).catch(this.onError);
    }, Math.max(0, at - Date.now()));
    timer.unref?.();
    this.#idleTimers.set(threadId, timer);
  }

  #clearIdle(threadId: string): void {
    const timer = this.#idleTimers.get(threadId);
    if (timer) clearTimeout(timer);
    this.#idleTimers.delete(threadId);
  }

  /**
   * Arms again every idle compaction a restart dropped: the due times kept
   * with the threads. One whose cache has run out meanwhile is cleared --
   * it would read nothing from the cache any more.
   */
  async rearmIdleCompactions(): Promise<number> {
    const rows = await this.db
      .select({ id: threads.id, at: threads.idleCompactAt })
      .from(threads)
      .where(isNotNull(threads.idleCompactAt));
    let armed = 0;
    for (const row of rows) {
      const at = row.at?.getTime();
      if (at === undefined) continue;
      if (at + this.#idleLead() <= Date.now()) {
        await this.db.update(threads).set({ idleCompactAt: null }).where(eq(threads.id, row.id));
        continue;
      }
      this.#armIdle(row.id, at);
      armed++;
    }
    return armed;
  }

  /**
   * An idle compaction's moment: the skip rules (`idleCompactionSkip`),
   * then `thread.compact { idle }` as the server. Whatever happens the due
   * time is spent, unless a newer one replaced it.
   */
  async #idleCompactDue(threadId: string, at: number): Promise<void> {
    const [row] = await this.db
      .select({
        status: threads.status,
        archivedAt: threads.archivedAt,
        provider: threads.provider,
        providerSessionId: threads.providerSessionId,
        contextReading: threads.contextReading,
        idleCompactAt: threads.idleCompactAt,
        projectId: threads.projectId,
        createdByUserId: threads.createdByUserId,
        credentialUserId: threads.credentialUserId,
        agent: workspaces.agentSettings,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row) return;
    const newerTurn = row.idleCompactAt?.getTime() !== at;
    if (newerTurn) return;
    await this.db.update(threads).set({ idleCompactAt: null }).where(eq(threads.id, threadId));
    const history = (await this.store.threadHistory(threadId)).map((stored) => stored.event);
    const [running] = await this.db
      .select({ n: count() })
      .from(threads)
      .where(and(eq(threads.parentThreadId, threadId), inArray(threads.status, ["queued", "running", "paused", "cancelling"])));
    // Other work still under way for this session: a review or a council it
    // asked for (whose children may not have started yet), or a background
    // subagent run that has not reported back.
    const [deliberating] = await this.db
      .select({ n: count() })
      .from(agentDeliberations)
      .where(and(eq(agentDeliberations.threadId, threadId), eq(agentDeliberations.status, "running")));
    const [backgroundRuns] = await this.db
      .select({ n: count() })
      .from(agentRuns)
      .where(and(eq(agentRuns.parentThreadId, threadId), eq(agentRuns.status, "running")));
    // The model the session last ran on: a reading taken on another one
    // says nothing about this session's cache.
    const [lastTurn] = await this.db
      .select({ model: turns.model })
      .from(turns)
      .where(eq(turns.threadId, threadId))
      .orderBy(desc(turns.seq))
      .limit(1);
    const modelChanged = Boolean(lastTurn?.model && row.contextReading?.model && lastTurn.model !== row.contextReading.model);
    const skip = idleCompactionSkip({
      enabled: readAgentSettings(row.agent).idleCompaction.enabled,
      status: row.status,
      archived: row.archivedAt !== null,
      pendingRequests: openRequests(history),
      backgroundWork: (running?.n ?? 0) > 0 || (deliberating?.n ?? 0) > 0 || (backgroundRuns?.n ?? 0) > 0 || this.#running.has(threadId),
      lastWasCompaction: lastWasCompaction(history),
      harnessChanged: row.provider !== "claude" || row.contextReading?.harness !== row.provider || !row.providerSessionId || modelChanged,
      newerTurn,
    });
    if (skip) return;
    const dispatch = this.options.dispatch;
    const principal = row.credentialUserId ? await this.#internalPrincipal(row) : null;
    if (!dispatch || !principal) return;
    const result = await dispatch(principal, { type: "thread.compact", threadId, idle: true });
    if (!result.ok) this.onError(new Error(`idle compaction of ${threadId} refused: ${result.message}`));
  }
  /**
   * A turn stopped on a usage limit (solution §5.4, OM4.6): a Claude Code or
   * Codex plan's, or the OpenRouter key's. The session carries on, in the
   * same thread, on another harness (`thread.switch_harness`), which is
   * asked the message that failed:
   *
   * - on another of the person's accounts of the same provider, without
   *   asking, when one is signed in and has room: same harness, same model;
   * - else on the workspace's fallback, without asking, when it turns automatic
   *   handoff on (`agent_settings.autoHandoff`) -- once per chain, so a
   *   fallback limited too does not switch back on its own;
   * - otherwise on whichever the person picks from a card in the chat
   *   (`agent.choice_requested`, answered in `#answerLimitCard`) -- or on
   *   the same one, at a time they set (`thread.resume_scheduled`).
   *
   * A subagent's session that a tool call is running deals with its own
   * limits (`SubagentRunner`), and asks its parent. Any other subagent session
   * -- one a restart cut off and the runner adopted, or one messaged after its
   * run -- goes the same way as a main session's, minus the card: nobody is
   * watching it, so with no account left it waits for the reset by itself
   * and tells its parent (`#waitOutLimit`, plan15 L3b).
   */
  async #handOffOnLimit(
    threadId: string,
    { provider, resetsAt }: LimitHit,
    text: string,
    asked: TurnOptions,
    principal: Principal | undefined,
  ): Promise<void> {
    const dispatch = this.options.dispatch;
    if (!dispatch || !principal) return;
    const [row] = await this.db
      .select({
        agent: workspaces.agentSettings,
        projectId: threads.projectId,
        parentThreadId: threads.parentThreadId,
        createdByUserId: threads.createdByUserId,
        credentialUserId: threads.credentialUserId,
      })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row) return;
    if (row.parentThreadId && this.#subagents?.runs(threadId)?.adopted === false) return;
    const history = await this.store.threadHistory(threadId);
    // A turn started since (a message sent, the inbox delivered) overtakes
    // the limit: it is running, so there is nothing to hand off.
    if (!limitStillOpen(history.map(({ event }) => event))) return;
    // Each account that stops on its limit is marked limited, so a chain of
    // these ends once every account is spent.
    const owner = this.options.profiles && row.projectId ? await this.#owner(row.projectId, row, principal.userId) : null;
    const accounts = owner
      ? await this.#otherAccounts(row.projectId, owner, threadId, provider).catch((error: unknown) => {
          this.onError(error);
          return [];
        })
      : [];
    const free = accounts.find((account) => !account.blocker);
    if (free) {
      // The checks above can take seconds: a message sent meanwhile wins.
      if (!limitStillOpen((await this.store.threadHistory(threadId)).map(({ event }) => event))) return;
      const result = await dispatch(principal, {
        type: "thread.switch_harness",
        threadId,
        targetProvider: provider,
        targetProfileId: free.id,
        ...(asked.model ? { model: asked.model } : {}),
        ...(asked.effort ? { effort: asked.effort } : {}),
        message: text,
        reason: "limit",
        auto: true,
      });
      if (result.ok) return;
      this.onError(new Error(`automatic move of ${threadId} to another account refused: ${result.message}`));
    }
    const target = limitFallback(readAgentSettings(row.agent), provider);
    const bounced = history.some(
      ({ event }) =>
        (event.type === "thread.handed_off" && event.reason === "limit") ||
        (event.type === "thread.harness_switched" && event.reason === "limit" && event.toProvider === provider),
    );
    if (target && !bounced) {
      const result = await dispatch(principal, {
        type: "thread.switch_harness",
        threadId,
        targetProvider: target,
        message: text,
        reason: "limit",
        // The server's own pick: refused if it would stay on the provider.
        auto: true,
      });
      if (result.ok) return;
      // Refused -- the thread was sent another message meanwhile, or its
      // worktree is gone: the person is asked instead.
      this.onError(new Error(`automatic switch of ${threadId} refused: ${result.message}`));
    }
    if (!row.projectId) return;
    if (row.parentThreadId) {
      await this.#waitOutLimit(threadId, { ...row, parentThreadId: row.parentThreadId }, { provider, resetsAt }, text, asked, principal, owner);
      return;
    }
    // A run's own session (plan15 L1, L3b): nobody need be watching, so it
    // waits for the reset by itself as a subagent does. Only when the reset
    // is not known is the person asked.
    if ((await this.options.runs?.isRunThread(threadId).catch(() => false)) &&
      (await this.#waitOutLimit(threadId, { ...row, parentThreadId: null }, { provider, resetsAt }, text, asked, principal, owner))) {
      return;
    }
    const payer = owner ?? (await this.#owner(row.projectId, row, principal.userId));
    if (!payer) return;
    // The person is asked whatever else fails: waiting is always an answer.
    const options = limitOptions(
      await this.#harnesses(payer.id).catch((error: unknown) => {
        this.onError(error);
        return [];
      }),
      provider,
      accounts,
    );
    const reset = await this.#resetOf(row.projectId, payer, threadId, provider, resetsAt);
    const spent = accounts.filter((account) => account.blocker).map((account) => `${account.label}: ${account.blocker}.`);
    const { model, effort, mode, plan, images, subagentId, knowledge } = asked;
    const events: DomainEvent[] = [
      {
        type: "agent.choice_requested",
        threadId,
        requestId: randomUUID(),
        kind: "harness_limit",
        title: `${harnessLabel(provider)} hit its usage limit`,
        detail:
          "Set a time to continue here, or carry on with another harness: the work so far goes over as a brief, and your last message is sent again." +
          (spent.length ? ` No other ${harnessLabel(provider)} account can take over. ${spent.join(" ")}` : ""),
        options: [waitOption(provider), ...options].slice(0, 12),
        provider,
        message: text,
        ...(reset ? { resetsAt: reset } : {}),
        turn: {
          message: text,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(mode ? { mode } : {}),
          ...(plan ? { plan } : {}),
          ...(images?.length ? { images: [...images] } : {}),
          ...(subagentId ? { subagentId } : {}),
          ...(knowledge ? { knowledge } : {}),
        },
      },
    ];
    // The options and the usage reading above can take seconds: a card
    // landing on a turn that started meanwhile would sit over it.
    if (!limitStillOpen((await this.store.threadHistory(threadId)).map(({ event }) => event))) return;
    await this.store.append({ projectId: row.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
  }

  /**
   * A subagent's session at a usage limit with no account left to move to
   * (plan15 L3b). It shows no card of its own: its inbox is held
   * (`AgentMessaging.pause`, and `deliver` checks `limitStillOpen`), its turn
   * is resumed at the reset plus up to a minute (`limitResumeAt`), so runs
   * limited together do not all start at once, and its parent is told. With
   * no reset known there is nothing to wait for: it ends, and its parent is
   * told.
   */
  async #waitOutLimit(
    threadId: string,
    row: { projectId: string; parentThreadId: string | null; createdByUserId: string | null; credentialUserId: string | null },
    { provider, resetsAt }: LimitHit,
    text: string,
    asked: TurnOptions,
    principal: Principal,
    owner: TurnOwner | null,
  ): Promise<boolean> {
    const payer = owner ?? (await this.#owner(row.projectId, row, principal.userId));
    const said = resetsAt ? Date.parse(resetsAt) : NaN;
    const reset = payer
      ? await this.#resetOf(row.projectId, payer, threadId, provider, resetsAt)
      : said > Date.now() ? new Date(said).toISOString() : null;
    const history = await this.store.threadHistory(threadId);
    if (!limitStillOpen(history.map(({ event }) => event))) return true;
    if (!reset) {
      // A run's session with nothing to wait for: its card asks the person.
      if (!row.parentThreadId) return false;
      const why = `${harnessLabel(provider)} hit its usage limit, no other account could take over, and when it resets is not known.`;
      if (!this.#subagents?.fail(threadId, why)) await this.messaging?.notify(row.parentThreadId, threadId, `Agent ${threadId} stopped: ${why}`);
      return true;
    }
    const at = limitResumeAt(reset);
    this.messaging?.pause(threadId);
    // As a limit card's wait: a turn that had begun is resumed, one refused
    // before it did anything is sent again.
    const opened = history.findLastIndex(({ event }) => event.type === "turn.started");
    const worked = history.slice(opened + 1).some(({ event }) => event.type === "agent.tool_use");
    const events: DomainEvent[] = [
      {
        type: "thread.resume_scheduled",
        threadId,
        resumeId: randomUUID(),
        at,
        provider,
        turn: {
          message: worked ? RESUME_MESSAGE : text,
          ...(asked.model ? { model: asked.model } : {}),
          ...(asked.effort ? { effort: asked.effort } : {}),
        },
        scheduledBy: principal.userId,
        reason: "limit",
      },
    ];
    try {
      await this.store.append({ projectId: row.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
    } catch (error) {
      // Overtaken by a message: that turn runs instead.
      this.messaging?.resume(threadId);
      throw error;
    }
    const scheduled = events[0]!;
    if (scheduled.type === "thread.resume_scheduled") this.#armResume(threadId, scheduled.resumeId, Date.parse(at));
    // A run's own session: the run says it waits (`RunDriver.afterTurn`, from the scheduled resume).
    if (!row.parentThreadId) return true;
    await this.messaging?.notify(
      row.parentThreadId,
      threadId,
      `Agent ${threadId} hit ${harnessLabel(provider)}'s usage limit, and no other account could take over. It waits and carries on by itself at ${at.slice(0, 16).replace("T", " ")} UTC; its messages are held until then.`,
    );
    return true;
  }

  /** When the limit resets: the CLI's own word in the turn, else its usage meters'. */
  async #resetOf(projectId: string, owner: TurnOwner, threadId: string, provider: ProviderId, said: string | null): Promise<string | null> {
    const at = said ? Date.parse(said) : NaN;
    if (at > Date.now()) return new Date(at).toISOString();
    const quotas = this.options.providers?.quotas;
    if (!quotas || (provider !== "claude" && provider !== "codex")) return null;
    try {
      const [thread] = await this.db.select({ profileId: threads.profileId }).from(threads).where(eq(threads.id, threadId)).limit(1);
      const quota = await quotas.get(owner.id, provider, await this.#profileFor(projectId, owner, thread?.profileId, provider));
      return quota.status === "ok" ? limitReset(quota.windows) : null;
    } catch (error) {
      this.onError(error);
      return null;
    }
  }

  #armResume(threadId: string, resumeId: string, at: number): void {
    this.#clearResume(threadId);
    const timer = setTimeout(() => {
      this.#resumeTimers.delete(threadId);
      void this.#resumeDue(threadId, resumeId).catch(this.onError);
    }, Math.max(0, at - Date.now()));
    timer.unref?.();
    this.#resumeTimers.set(threadId, timer);
  }

  #clearResume(threadId: string): void {
    const timer = this.#resumeTimers.get(threadId);
    if (timer) clearTimeout(timer);
    this.#resumeTimers.delete(threadId);
  }

  /** Arms every resume a restart dropped. One due meanwhile is sent now: the limit has reset all the same. */
  async rearmResumes(): Promise<number> {
    const rows = await this.db
      .select({ id: threads.id, resume: threads.scheduledResume })
      .from(threads)
      .where(isNotNull(threads.scheduledResume));
    for (const row of rows) if (row.resume) this.#armResume(row.id, row.resume.resumeId, Date.parse(row.resume.at));
    return rows.length;
  }

  /**
   * At boot, after the inbox's own recovery is due: the subagent runs a
   * restart cut off (`AgentMessaging.recover`). Each background one goes on
   * on its own session -- same harness, same CLI session id -- through the
   * restart continue a main session gets, told to read its own progress
   * file, and is followed to its end (`SubagentRunner.adopt`) so its parent
   * still hears how it came out (plan15 L3a).
   */
  async recoverSubagents(): Promise<void> {
    if (!this.messaging) return;
    let spaced = 0;
    await this.messaging.recover({
      resume: async (run) => {
        const subagents = this.#subagents;
        if (!subagents) return false;
        const [child] = await this.db
          .select({ credentialUserId: threads.credentialUserId, resume: threads.scheduledResume })
          .from(threads)
          .where(eq(threads.id, run.childThreadId))
          .limit(1);
        if (!child?.credentialUserId) return false;
        // Already waiting to go on (a pause for resources, a limit's
        // reset): `rearmResumes` sends that one; a second would replace it.
        const scheduled = child.resume
          ? true
          : await this.scheduleContinue(run.childThreadId, "restart", {}, {
              delayMs: 5_000 + spaced++ * 5_000,
              attempts: run.attempts,
              firstAttemptAt: run.firstAttemptAt,
              progressFile: progressFileFor(run.childThreadId),
            });
        if (!scheduled) return false;
        subagents.adopt({ ...run, subject: child.credentialUserId });
        return true;
      },
    });
  }

  /**
   * A scheduled resume's moment: its turn, sent as whoever scheduled it --
   * who must still be allowed to. One overtaken by a turn, a switch or
   * another time is gone from the thread. One that cannot be sent says why.
   */
  async #resumeDue(threadId: string, resumeId: string, options: { force?: boolean } = {}): Promise<void> {
    const dispatch = this.options.dispatch;
    const [row] = await this.db
      .select({
        status: threads.status,
        projectId: threads.projectId,
        archivedAt: threads.archivedAt,
        settleState: threads.settleState,
        resume: threads.scheduledResume,
      })
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    const resume = row?.resume;
    if (!dispatch || !resume || resume.resumeId !== resumeId) return;
    const cancel = (error?: string) => {
      const events: DomainEvent[] = [
        { type: "thread.resume_cancelled", threadId, resumeId, ...(error ? { error: error.slice(0, 2_000) } : {}) },
      ];
      return this.store.append({ projectId: row.projectId, threadId }, events, (tx) => applyProjection(tx, events, null));
    };
    // Put away since: sending would bring it back.
    if (row.archivedAt || row.settleState) {
      await cancel("the session was archived or settled");
      return;
    }
    // A compaction, or a message about to open its turn (which overtakes this).
    if (row.status !== "idle" && row.status !== "error") {
      this.#armResume(threadId, resumeId, Date.now() + RESUME_RETRY_MS);
      return;
    }
    // Stopped for resources, or by a restart: only once there is room again.
    const governor = this.options.governor;
    if (!options.force && resume.reason && resume.reason !== "limit" && governor && !governor.roomToContinue()) {
      this.#armResume(threadId, resumeId, Date.now() + CONTINUE_RETRY_MS);
      return;
    }
    const { message, effort, ...turn } = resume.turn;
    // Its inbox was held for the limit (`#waitOutLimit`): the turn below is what it waited for.
    this.messaging?.resume(threadId);
    const result = await dispatch(
      { userId: resume.scheduledBy, sessionId: RESUME_SESSION, scopes: ["exec"], internal: true },
      {
        type: "thread.send",
        threadId,
        text: message,
        provider: resume.provider,
        ...turn,
        ...(effort && isEffort(effort) ? { effort } : {}),
      },
    );
    if (!result.ok) await cancel(result.message);
  }

  /**
   * The subject's other accounts of `provider`, for a limit card: every one
   * but the account the thread ran on, with why it cannot be picked when
   * it cannot. Whether it is signed in is the CLI's own status check.
   */
  async #otherAccounts(projectId: string, owner: TurnOwner, threadId: string, provider: ProviderId): Promise<LimitAccount[]> {
    const profiles = this.options.profiles;
    const providers = this.options.providers;
    if (!profiles || !providers || (provider !== "claude" && provider !== "codex")) return [];
    const [thread] = await this.db.select({ profileId: threads.profileId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    const current = await this.#profileFor(projectId, owner, thread?.profileId, provider).catch(() => null);
    const [project] = await this.db
      .select({ requiredContext: projects.requiredContext })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    const rows = (await profiles.list(owner.id, provider)).filter((row) => row.id !== current?.id);
    return Promise.all(
      rows.map(async (row) => {
        const card = await providers.profileHealth(owner.id, provider, toRef(row)).catch(() => null);
        // An API key is billed by use: never taken as a subscription with room.
        const view = toView({ ...row, authStatus: card?.authenticated && card.authMode !== "api-key" ? "signed_in" : "signed_out" });
        // Its own meter, asked of its own CLI: a reading that cannot be had
        // in time blocks nothing, the switch says so if it fails.
        const quotas = providers.quotas as ProviderService["quotas"] | undefined;
        const quota = view.authStatus === "signed_in" && quotas
          ? await withTimeout(quotas.get(owner.id, provider, toRef(row)), ACCOUNT_QUOTA_MS).catch(() => null)
          : null;
        const windows = quota?.status === "ok" ? quota.windows.filter((w) => w.id !== "spend" && !w.model) : null;
        const blocker = accountBlocker(view, project?.requiredContext, windows) ?? (quota && quotaSpent(quota) ? "Its usage limit is used up" : null);
        return { id: row.id, dirName: row.dirName, label: row.label, blocker };
      }),
    );
  }

  /**
   * The person's answer to a thread's own limit card: the switch it picks,
   * with the message the limit stopped. A card a later turn or switch has
   * overtaken, or one answered already, is left as it is.
   */
  async #answerLimitCard(
    threadId: string,
    requestId: string,
    answer: { optionId: string | null; model?: string; at?: string },
    principal: Principal | undefined,
  ): Promise<void> {
    const dispatch = this.options.dispatch;
    if (!dispatch || !principal) return;
    const history = await this.store.threadHistory(threadId);
    let request: Extract<DomainEvent, { type: "agent.choice_requested" }> | undefined;
    let projectId: string | undefined;
    for (const stored of history) {
      const { event } = stored;
      if (event.type === "agent.choice_requested" && event.requestId === requestId) {
        request = event;
        projectId = stored.projectId;
      } else if (
        request &&
        ((event.type === "agent.choice_resolved" && event.requestId === requestId) ||
          event.type === "turn.started" ||
          event.type === "thread.harness_switch_requested")
      ) {
        return;
      }
    }
    if (!request || !projectId || (request.kind !== "harness_limit" && request.kind !== "provider_down")) return;
    const down = request.kind === "provider_down";
    const option = answer.optionId ? request.options.find((candidate) => candidate.id === answer.optionId) : undefined;
    const at = down && option?.id === "again" ? new Date().toISOString() : option?.schedule ? (answer.at ?? request.resetsAt) : undefined;
    // The card stays open: without a time there is nothing to wait for.
    if (option?.schedule && !at) return;
    const resolved: DomainEvent[] = [
      { type: "agent.choice_resolved", threadId, requestId, optionId: answer.optionId, ...(answer.model ? { model: answer.model } : {}) },
    ];
    if (at && option?.provider) {
      const turn = request.turn ?? { message: request.message ?? RESUME_MESSAGE };
      // A turn that had begun is resumed, not asked over: its harness has
      // the conversation. One refused before it did anything is sent again.
      const opened = history.findLastIndex(({ event }) => event.type === "turn.started");
      const worked = history.slice(opened + 1).some(({ event }) => event.type === "agent.tool_use");
      const { images: _images, ...again } = turn;
      const scheduled: Extract<DomainEvent, { type: "thread.resume_scheduled" }> = {
        type: "thread.resume_scheduled",
        threadId,
        resumeId: randomUUID(),
        at,
        provider: option.provider,
        turn: worked ? { ...again, message: down ? continueMessage("provider") : RESUME_MESSAGE } : turn,
        scheduledBy: principal.userId,
        ...(down ? { reason: "provider" as const, attempts: 0 } : {}),
      };
      resolved.push(scheduled);
      await this.store.append({ projectId, threadId }, resolved, (tx) => applyProjection(tx, resolved, null));
      this.#armResume(threadId, scheduled.resumeId, Date.parse(at));
      return;
    }
    await this.store.append({ projectId, threadId }, resolved, (tx) => applyProjection(tx, resolved, null));
    if (!option?.provider) return;
    const result = await dispatch(principal, {
      type: "thread.switch_harness",
      threadId,
      targetProvider: option.provider,
      ...((answer.model ?? option.model) ? { model: answer.model ?? option.model } : {}),
      ...(request.message ? { message: request.message } : {}),
      reason: down ? "provider" : "limit",
      ...(option.profileId ? { targetProfileId: option.profileId } : {}),
    });
    if (!result.ok) {
      const failed: DomainEvent[] = [{ type: "thread.harness_switch_failed", threadId, error: result.message.slice(0, 2_000) }];
      await this.store.append({ projectId, threadId }, failed, (tx) => applyProjection(tx, failed, null));
    }
  }

  async #turn(
    threadId: string,
    text: string,
    asked: TurnOptions,
    controller: AbortController,
    report: TurnReport = {},
    userId?: string,
  ): Promise<LimitHit | undefined> {
    const { model, effort, provider: requestedProvider, mode, plan, subagentId, subagentHandle, images, knowledge, unattended, followup, turnId: namedTurnId, moderator, person, skillText } = asked;
    const turnBegan = performance.now();
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    // Nothing to release: the thread, and its status, went with it.
    if (!thread) return;
    // A message came first: an idle compaction armed for it is overtaken.
    this.#clearIdle(threadId);
    this.#clearResume(threadId);

    // Until `turn.started`, the thread is `queued` and refuses every other
    // message: each way out before it says so, or the thread stays stuck.
    const dequeue = (reason: "error" | "cancelled") => {
      const event: DomainEvent = { type: "turn.dequeued", threadId, reason };
      return this.#untilSaved(() => this.store.append({ projectId: thread.projectId, threadId }, [event], (tx) => applyProjection(tx, [event], null)));
    };

    let project:
      | { stack: string | null; agent?: unknown; ompTrusted?: boolean; doneGate?: boolean; workspaceId?: string; hash?: string; previewPort?: number | null; previewStaticDir?: string | null; location?: string; workspaceKind?: string }
      | undefined;
    let owner: TurnOwner | null;
    try {
      // With the workspace's agent settings, which an OMP turn's overlay
      // reads, and the project's trust, which decides its LSP and debugger.
      [project] = await this.db
        .select({
          stack: projects.stack,
          agent: workspaces.agentSettings,
          ompTrusted: projects.ompTrusted,
          doneGate: projects.doneGate,
          workspaceId: projects.workspaceId,
          hash: projects.hash,
          previewPort: projects.previewPort,
          previewStaticDir: projects.previewStaticDir,
          location: projects.location,
          workspaceKind: workspaces.kind,
        })
        .from(projects)
        .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
        .where(eq(projects.id, thread.projectId))
        .limit(1);
      if (project) this.#skillProjects.set(thread.projectId, project.workspaceKind === "skills");
      owner = project ? await this.#owner(thread.projectId, thread, userId) : null;
    } catch (error) {
      await dequeue("error");
      throw error;
    }
    if (!project || !owner) {
      await dequeue("error");
      return;
    }

    const sameCredentialUser = thread.credentialUserId === owner.id;
    if (subagentId && !sameCredentialUser) {
      await dequeue("error");
      return;
    }
    const turnId = namedTurnId ?? randomUUID();
    report.turnId = turnId;
    // A run's turn (plan15 L2) gets the `runs` tools; a run's evaluator (L5a) its own.
    const inRun = Boolean(await this.options.runs?.isRunThread(threadId).catch(() => false));
    const evaluator = thread.readOnly && thread.parentThreadId ? (this.options.runs?.evaluatorSession?.(threadId) ?? null) : null;
    // Sync mode (plan14 §3): a device holding the session runs its turns. The
    // message stays in the log, where the device takes it through
    // `sync.queue`; the chat says where it went. Other projects never ask.
    const sync = project.location === "sync" ? this.options.sync : undefined;
    if (sync) {
      let runner: { nodeId: string; name: string | null } | null;
      try {
        runner = await this.#syncTurnStart(sync, threadId, turnId);
      } catch (error) {
        await dequeue("error");
        throw error;
      }
      if (runner) {
        const routed: DomainEvent = {
          type: "turn.dequeued",
          threadId,
          reason: "device",
          nodeId: runner.nodeId,
          ...(runner.name ? { nodeName: runner.name.slice(0, 200) } : {}),
        };
        await this.store.append({ projectId: thread.projectId, threadId }, [routed], (tx) => applyProjection(tx, [routed], null));
        return;
      }
      report.syncTurn = true;
    }
    const target = { projectId: thread.projectId, threadId };
    // Where this turn's `ucch_agent` calls wait to be matched (`#claimCall`).
    const spawnCalls = { turnId, calls: [] as { toolUseId: string; task: string | null }[] };
    this.#spawnCalls.set(threadId, spawnCalls);

    // A project session works in its own worktree; every other thread in
    // the project's checkout.
    const workspace = treeFor(this.options.workspaceRoot, thread.projectId, thread);
    // Its writes name the worktree, so a view of another tree skips them.
    const worktreeId = worktreeIdOf(this.options.workspaceRoot, { projectId: thread.projectId, tree: workspace });

    // The turn failed on its plan's usage limit (OM4.6): `#run` may hand it off.
    let limited = false;
    // The subscription account a CLI turn runs on, once it is known, and
    // when the CLI last said its limit resets.
    let profile: ProfileRef | null = null;
    let limitResetsAt: string | null = null;
    // A native request the provider refused: its status, and how long it asked to wait.
    let refusal: ProviderRequestError | null = null;
    // Who runs it, once resolved below: the subagent count's label.
    let runsOn: ProviderId = "native";
    // The server its folder is on, where its processes run and wait for room.
    let server: string = LOCAL_NODE_ID;
    // The turn's latest context reading, kept with the thread when the turn
    // ends (plan2 §1.4): `context.usage` is never stored as an event, and
    // one write per model call would be one per streamed call.
    let reading: Extract<DomainEvent, { type: "context.usage" }> | null = null;
    // What has streamed since the last stored message, saved every few
    // seconds so a crash mid-reply keeps it (plan6 §4).
    let inflight = "";
    let inflightSaved = "";
    const saveInflight = (text: string) => {
      if (text === inflightSaved) return;
      inflightSaved = text;
      void this.db
        .update(threads)
        .set({ inflight: text ? { turnId, text: text.slice(-MAX_INFLIGHT_CHARS), at: new Date().toISOString() } : null })
        .where(eq(threads.id, threadId))
        .catch(this.onError);
    };
    const inflightTimer = setInterval(() => saveInflight(inflight), this.options.inflightEveryMs ?? 5_000);
    inflightTimer.unref?.();
    let ungovern: (() => void) | undefined;
    // Where the turn's time goes: the model, tools or the done gate (plan15 Phase 0).
    const clock = new TurnClock();
    const write = (batch: readonly DomainEvent[]) => {
      if (batch.length === 0) return Promise.resolve([]);
      if (batch.some((event) => event.type === "agent.turn_failed" && event.limit)) {
        limited = true;
        // Before anything asks what room is left: the kept reading missed this.
        if (owner && (runsOn === "claude" || runsOn === "codex")) this.options.providers?.quotas?.refused?.(owner.id, runsOn, profile);
        if (profile && this.options.profiles) {
          const at = limitResetsAt ? new Date(limitResetsAt) : null;
          void this.options.profiles.markLimited(profile.id, at && !Number.isNaN(at.getTime()) ? at : null).catch(this.onError);
        }
      }
      for (const event of batch) {
        if (event.type === "agent.tool_use" || event.type === "file.changed") checks?.invalidate();
        if (clock.observe(event)) clock.record(runsOn, !(event.type === "agent.turn_completed" && event.checksPending));
        this.#supervisor?.observe(event);
        if (event.type === "agent.text_delta") inflight += event.text;
        else if (event.type === "agent.message") {
          inflight = "";
          saveInflight("");
        }
        if (event.type === "context.usage") reading = event;
        if (event.type === "agent.turn_completed") report.end = event.stopReason === "cancelled" ? "cancelled" : "completed";
        if (event.type === "agent.turn_failed") report.end = "failed";
        if (event.type === "agent.subagent_finished") subagentsTotal.inc({ provider: runsOn, status: event.status });
        // The CLI's own usage reading, which moves the meters during a turn.
        if (event.type === "agent.rate_limit" && owner) {
          // An allowed reading's reset is only its window's (often the
          // weekly one, days off), not when a limit lifts.
          if (event.resetsAt && event.status === "rejected") limitResetsAt = event.resetsAt;
          if (event.provider === "claude" || event.provider === "codex") {
            this.options.providers?.quotas?.record(owner.id, event.provider, event.windows, profile, event.provider === "codex" && event.status === "rejected");
          }
        }
        if (event.type === "agent.tool_use" && isUcchAgentTool(event.name)) {
          const task = (event.input as { task?: unknown } | null)?.task;
          spawnCalls.calls.push({ toolUseId: event.toolUseId, task: typeof task === "string" ? task : null });
        }
      }
      const diff = batch.some((event) => event.type === "agent.turn_completed" || event.type === "agent.turn_failed")
        ? turnDiff()
        : null;
      const failed = batch.find((event) => event.type === "agent.turn_failed");
      // Killed because this server is going down: not a failure. Left open,
      // the next boot closes it as interrupted and carries it on.
      if (failed && this.#stopping) return Promise.resolve([]);
      if (failed) {
        return Promise.all([diff ?? [], this.#judgeFailure(threadId, failed, controller.signal, refusal, Boolean(thread.parentThreadId), text, asked)]).then(([found, failure]) => {
          // Once a turn, however often its end has to be stored.
          if (!report.failure) failuresTotal.inc({ category: failure.category });
          report.failure = { provider: runsOn, ...failure };
          // The next try in the same transaction: a server that dies here loses neither or both.
          return store([
            ...found,
            ...batch.map((event) => (event === failed ? { ...event, category: failure.category, ...(failure.resume ? { willRetry: true as const } : {}) } : event)),
            ...(failure.resume ? [failure.resume] : []),
          ]);
        });
      }
      const timing = batch.some((event) => event.type === "agent.turn_completed") ? clock.summary() : undefined;
      const timed = timing ? batch.map((event) => (event.type === "agent.turn_completed" ? { ...event, timing } : event)) : batch;
      return diff ? diff.then((found) => store([...found, ...timed])) : store(timed);
    };
    // The tree as the turn found it, until its end has been compared with it.
    let snapshot: string | null = null;
    const turnDiff = (): Promise<DomainEvent[]> | null => {
      const before = snapshot;
      snapshot = null;
      if (before === null) return null;
      return this.#snapshots.changes(thread.projectId, workspace, before).then(
        ({ files, omitted }) =>
          files.length > 0
            ? [{ type: "agent.turn_diff", threadId, turnId, files, shared: !worktreeId, omittedFiles: omitted }]
            : [],
        (error: unknown) => {
          // Never the turn's failure: there is only nothing to show.
          this.onError(error);
          return [];
        },
      );
    };
    const store = (batch: readonly DomainEvent[]) => {
      if (batch.some((event) => event.type === "agent.turn_completed" && finishedItself(event.stopReason))) report.finished = true;
      const pausedFor = this.#pausing.get(threadId);
      const events = batch.map((event) => {
        if (worktreeId && event.type === "file.changed") return { ...event, worktreeId };
        // Stopped by the governor rather than a person: the chat says paused, not stopped.
        if (pausedFor && event.type === "agent.turn_completed" && event.stopReason === "cancelled") return { ...event, stopReason: "paused" };
        // What the tool produced, for the turn's byte counts (plan12 Phase 0):
        // Claude Code and Codex hand over only what the CLI reported, so its
        // size is the best figure there is -- a lower bound, since the CLI may
        // already have cut it. Whatever set its own figure keeps it.
        if (event.type === "agent.tool_result" && event.rawBytes === undefined && (runsOn === "claude" || runsOn === "codex")) {
          // An excerpt the capture hook left says what it stands for.
          const captured = capturedExcerpt(event.content);
          return captured ? { ...event, ...captured } : { ...event, rawBytes: Buffer.byteLength(event.content, "utf8") };
        }
        return event;
      });
      // The prompt's file tree is cached between turns, and this is the half
      // of its invalidation that is exact: everything the agent itself
      // writes, deletes or attaches passes through here. The tree's own TTL
      // covers what does not -- a terminal, a pull, the browser file API.
      if (events.some((event) => event.type === "file.changed")) invalidateTree(workspace);
      // A batch of nothing but transient events skips the projection, and
      // with it the empty transaction that would otherwise be opened once
      // per streamed token.
      const durable = events.some((event) => !isTransient(event.type));
      for (const event of events) {
        if (event.type === "agent.tool_use") {
          let calls = this.#inFlight.get(threadId);
          if (!calls) this.#inFlight.set(threadId, (calls = new Map()));
          calls.set(event.toolUseId, { tool: event.name, input: event.input });
        } else if (event.type === "agent.tool_result") {
          this.#inFlight.get(threadId)?.delete(event.toolUseId);
        } else if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") {
          this.#inFlight.delete(threadId);
        }
      }
      // The turn's end carries its last reading into the projection, which
      // keeps it with the thread; the event itself went out when it came.
      const ends = events.some((event) => event.type === "agent.turn_completed" || event.type === "agent.turn_failed");
      const projected = ends && reading ? [reading, ...events] : events;
      if (ends) reading = null;
      return this.store.append(
        target,
        events,
        durable ? (tx) => applyProjection(tx, projected, null) : undefined,
      );
    };
    // Tokens go out in runs rather than one frame each. Native, CLI and
    // research turns all stream through here. Everything else flushes the
    // run first: a transient-only append publishes before it returns, with
    // no await on the way, so what was streamed before a tool call or the
    // turn's end reaches the wire before it.
    const coalescer = new DeltaCoalescer((delta) => void write([delta]).catch(this.onError), {
      flushMs: this.options.streamFlushMs ?? 40,
    });
    let checks: TurnChecks | undefined;
    /** Where the work the checks cover began: an earlier turn's start, on a follow-up. */
    let checkedFrom: FollowupTurn["start"] | undefined;
    /** What the last check found that was not the turn's to fix (plan15 L5d), kept with its result. */
    let gateInfo: string | undefined;
    /** The checks the last gate had no answer from, said with the turn's end. */
    let unfinished: string[] = [];
    /** The last gate's answer and the tree it was for: unless it failed, the same tree is not checked again. */
    let answered: { key: string; report: string | null } | undefined;
    let gateLeftMs = this.options.verification?.budgetMs ?? GATE_BUDGET_MS;
    // Whoever reads this turn's result as it ends needs it checked: a
    // subagent's parent, a run, the task pipeline, another machine. A
    // person's session is done when its answer is.
    const checksFirst = Boolean(thread.parentThreadId) || inRun || asked.checksFirst === true || Boolean(this.options.delegation?.modeOf(threadId));
    /** Runs the turn's checks past its end; null when there is nothing to check. */
    let checksAfter: (() => Promise<{ start: FollowupTurn["start"]; run: (signal: AbortSignal, observe: GateObserver) => Promise<string | null> } | null>) | undefined;
    const endThenCheck = async (events: readonly DomainEvent[], end: Extract<DomainEvent, { type: "agent.turn_completed" }>) => {
      checks?.close();
      const plan = await checksAfter?.().catch((error: unknown) => {
        this.onError(error);
        return null;
      });
      const verification = this.options.verification;
      if (!plan || !verification || controller.signal.aborted || this.#stopping) return write(events);
      const job: AfterChecks = { projectId: thread.projectId, workspace, controller: new AbortController(), start: plan.start, gone: false };
      this.#afterChecks.set(threadId, job);
      let answered!: (report: string | null) => void;
      const found = new Promise<string | null>((resolve) => (answered = resolve));
      if (!subagentId) {
        verification.followUp?.({
          threadId, turnId, userId: owner.id, report: found,
          followups: followup?.round ?? 0,
          start: plan.start,
          agent: { provider: runsOn, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
        });
      }
      let stored: Awaited<ReturnType<typeof write>>;
      try {
        stored = await write(events.map((event) => (event === end ? { ...end, checksPending: true as const } : event)));
      } catch (error) {
        answered(null);
        if (this.#afterChecks.get(threadId) === job) this.#afterChecks.delete(threadId);
        throw error;
      }
      void (async () => {
        let report: string | null = null;
        try {
          const timings: GateCheckTiming[] = [];
          let left: string[] = [];
          let info: string | undefined;
          const began = performance.now();
          const answer = await plan.run(job.controller.signal, {
            check: (timing) => { if (timings.length < 60) timings.push(timing); },
            unfinished: (labels) => (left = labels),
            info: (text) => (info = text),
          }).catch((error: unknown) => {
            if (!job.controller.signal.aborted) this.onError(error);
            return null;
          });
          const cancelled = job.controller.signal.aborted;
          const seconds = Math.round(performance.now() - began) / 1000;
          recordGate(runsOn, seconds);
          if (!cancelled) {
            this.#afterChecks.delete(threadId);
            this.#unchecked.delete(threadId);
          }
          if (job.gone || this.#stopping) return;
          await write([{
            type: "agent.checks_finished", threadId, turnId, seconds,
            ...(cancelled
              ? { cancelled: true as const }
              : {
                  ...(answer === null ? {} : { gate: { rounds: followup?.round ?? 0, passed: !answer, ...(answer ? { report: answer } : {}), ...(info ? { info } : {}) } }),
                  ...(left.length ? { checksUnfinished: left.slice(0, 20) } : {}),
                }),
            ...(timings.length ? { checks: timings } : {}),
          }]);
          if (!cancelled) report = answer;
        } finally {
          answered(report);
        }
      })().catch(this.onError);
      return stored;
    };
    const append = (events: readonly DomainEvent[]) => {
      if (events.length > 0 && events.every(isDelta)) {
        for (const event of events) coalescer.push(event);
        return Promise.resolve([]);
      }
      coalescer.flush();
      const end = events.find(event => event.type === "agent.turn_completed");
      if (checks && end && end.stopReason !== "cancelled" && !controller.signal.aborted) {
        if (!checksFirst) return endThenCheck(events, end);
        return checks.finish().then(gate => {
          // OMP and Antigravity have no stop hook: the report goes back as a
          // message. Asked for before the turn's end is published, which sends it.
          if (gate?.report && checkedFrom && !subagentId && (runsOn === "omp" || runsOn === "antigravity")) {
            this.options.verification?.followUp?.({
              threadId, turnId, userId: owner.id, report: gate.report,
              followups: followup?.round ?? 0,
              start: checkedFrom,
              agent: { provider: runsOn, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
            });
          }
          const kept = gate && gateInfo ? { ...gate, info: gateInfo } : gate;
          if (!kept && !unfinished.length) return write(events);
          const ended = { ...end, ...(kept ? { gate: kept } : {}), ...(unfinished.length ? { checksUnfinished: unfinished.slice(0, 20) } : {}) };
          return write(events.map(event => event === end ? ended : event));
        });
      }
      return write(events);
    };

    let release: (() => void) | undefined;
    try {
      // Stopped while it waited: the turn never opens.
      if (controller.signal.aborted) {
        await dequeue("cancelled");
        return;
      }

      // First, and before anything that can fail slowly: this is what
      // inserts the `turns` row and moves the thread to `running`, so until
      // it lands no turn is recorded. A cancel from here on aborts the
      // controller, and the turn stops as soon as it runs.
      // The model is resolved here rather than at the call to `runTurn`
      // below so the event that opens the turn records what it was actually
      // billed against -- the `turns` row is what the usage breakdown reads.
      //
      // Three steps, narrowest first: what this turn asked for, then the
      // account's default from Settings, then the server's. A message sent
      // from the composer always names one; the fallbacks are for everything
      // that does not -- another client, or a turn started by the harness.
      const provider = resolveProvider(requestedProvider, thread.provider, owner.defaultProvider, {
        ompEnabled: this.options.ompEnabled ?? false,
        // Asked only when it matters: a default of Antigravity.
        antigravityEnabled: owner.defaultProvider === "antigravity" && (this.options.providers?.antigravityEligible(owner.id) ?? false),
      });
      runsOn = provider;
      server = await this.#serverOf(thread);

      // A slot, before the turn opens: over the server's limits the turn
      // waits here, with no `turns` row and nothing billed, and the thread
      // hears how many are ahead of it. Stopped while it waits, it never
      // opens. Given back in `finally`, however the turn ends.
      try {
        release = await this.#scheduler.acquire({
          // A subagent's turn counts in a per-account allowance of its own:
          // its parent holds one of the account's CLI slots while it waits,
          // and two subagents asked for at once should run at once. The
          // server's totals still hold over both.
          ownerId: thread.parentThreadId ? `${owner.id}:subagents` : owner.id,
          kind: turnKindOf(provider),
          threadId,
          nodeId: server,
          signal: controller.signal,
          onAhead: (ahead, reason) => void write([{ type: "agent.queued", threadId, ahead, reason }]).catch(this.onError),
        });
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        await dequeue("cancelled");
        return;
      }
      observePhase(provider, "slot_wait", turnBegan);
      clock.admitted(cpuLoad("admit"));
      const preTurnBegan = performance.now();

      // Every attachment, and the text read out of it, into the tree this
      // turn works in, before any harness starts: the message names those
      // paths, and each harness reads them with its own tools.
      // The tree's "before" is taken after the attachments land, so they are
      // not counted as the turn's own changes; the lookups below touch no
      // tree and run alongside, so a send waits on the slowest, not the sum.
      const treeReady = (async () => {
        const placed = await this.#placeAttachments(thread.projectId, workspace, text, images).catch((error: unknown) => {
          this.onError(error);
          return [] as ProviderImage[];
        });
        const snapshotBegan = performance.now();
        const captured = await this.#snapshots.capture(thread.projectId, workspace).catch((error: unknown) => {
          this.onError(error);
          return null;
        });
        observePhase(provider, "snapshot", snapshotBegan);
        return { placed, captured };
      })();

      // The knowledge bases picked for this message: the folders their text
      // is kept in (read where they are, never copied into the tree), and the
      // passages and graph facts the message matches, into the prompt.
      // Only the thread's own workspace's bases count; a failure to search
      // is the operator's to hear about, and the turn runs without them.
      const knowledgeReady =
        knowledge && this.options.knowledge && project.workspaceId
          ? this.options.knowledge.forTurn(project.workspaceId, knowledge, text, workspace).catch((error: unknown) => {
              this.onError(error);
              return null;
            })
          : null;

      // `#123` in the message: the pull requests it means, read off the
      // project's host, so the agent starts from what the person sees.
      const pullRefs = pullRefsOf(text);
      const pullsReady =
        pullRefs.length > 0 && this.options.pullRequests
          ? this.options.pullRequests(thread.projectId, owner.id, pullRefs).catch((error: unknown) => {
              this.onError(error);
              return null;
            })
          : null;

      const envReady = this.#envNote(thread.projectId, threadId, text, provider !== "antigravity" && !thread.readOnly && plan !== "draft" && mode !== "research");

      // The skills this message asks for by `/word` or trigger word. Not in
      // the Skills project, where they are being written, nor for a sealed
      // session, which answers its brief and nothing else.
      const skillsAsked = (async () => {
        const skillChat = await this.#isSkillsProject(thread.projectId);
        const asked = person ? text : skillText;
        if (thread.readOnly || skillChat || !asked) return { skillChat, matched: null };
        const matched = await this.#skillUse.match(owner.id, asked).catch((error: unknown) => {
          this.onError(error);
          return null;
        });
        return { skillChat, matched };
      })();

      // Needed only once the CLI is set up, but asked with the rest. Never rejects.
      const previewReady = provider === "native" || (thread.readOnly && !evaluator?.browser) ? null : this.#livePreview(thread.projectId, project);

      const [tree, turnKnowledge, turnPulls, turnEnv, { skillChat, matched }] = await Promise.all([treeReady, knowledgeReady, pullsReady, envReady, skillsAsked]);
      const pictures = tree.placed;
      snapshot = tree.captured;
      const before = tree.captured;
      const verification = this.options.verification;
      if (before && verification && !thread.readOnly && thread.role !== "orchestrator" && plan !== "draft" && mode !== "research") {
        const executor = new RoutedExecutor(workspace, {
          heavyJobs: this.options.heavyJobs,
          wrapArgv: this.options.wrapArgv,
          pathPrefix: () => this.options.runtimePath?.(workspace) ?? null,
          extraEnv: () => this.options.runtimeEnv?.(workspace, threadId) ?? null,
        });
        const stack = project.stack;
        // The project's setting. Off, edits are still diagnosed.
        const gated = project.doneGate !== false;
        // Work whose checks were stopped is this turn's to check, with its own.
        const left = followup ? undefined : this.#unchecked.get(threadId);
        let carried = left?.workspace === workspace ? left.start : undefined;
        const shadow = { dir: this.#snapshots.shadowDir(thread.projectId, workspace), tree: followup?.start.tree ?? carried?.tree ?? before };
        /** What there is to check, or null. */
        const scopeOf = async () => {
          const { files, tree } = await this.#snapshots.changes(thread.projectId, workspace, shadow.tree).catch((error: unknown) => {
            if (!carried) throw error;
            // That snapshot is gone: this turn's own work, then.
            carried = undefined;
            shadow.tree = before;
            return this.#snapshots.changes(thread.projectId, workspace, before);
          });
          const own = files.map(file => file.path).filter(path => !path.startsWith(".agent/"));
          if (!own.length || controller.signal.aborted) {
            unfinished = [];
            return null;
          }
          // A subagent whose parent's turn is still running in the same tree
          // leaves its changes to the parent's gate (plan15 Phase 2): one gate
          // for the parent and all its subagents. On its own, it checks itself.
          const parent = thread.parentThreadId
            ? [...this.#checks.values()].find(other => other.threadId === thread.parentThreadId && other.tree === workspace && other.open)
            : undefined;
          if (parent?.adopt(threadId, thread.title.slice(0, 80) || threadId.slice(0, 8), own)) return null;
          const subagents = checks?.adopted ?? [];
          const paths = [...new Set([...own, ...subagents.flatMap(child => child.paths)])];
          if (!checkedFrom) {
            const [row] = await this.db.select({ base: turns.checkpointBefore }).from(turns)
              .where(and(eq(turns.id, turnId), eq(turns.threadId, threadId))).limit(1);
            checkedFrom = followup?.start ?? carried ?? { tree: before, base: row?.base ?? null };
          }
          return { paths, subagents, key: JSON.stringify([tree, paths]), start: checkedFrom };
        };
        checksAfter = async () => {
          const scope = gated ? await scopeOf() : null;
          if (!scope) return null;
          const { paths, subagents, start } = scope;
          return {
            start,
            run: (signal, observe) => verification.run({ executor, stack, threadId, paths, base: start.base, signal, shadow, subagents, budgetMs: gateLeftMs, observe }),
          };
        };
        checks = new TurnChecks(threadId, controller.signal, async () => {
          const scope = gated ? await scopeOf() : null;
          if (!scope) return null;
          const { paths, subagents, key, start } = scope;
          if (answered?.key === key && !answered.report) return answered.report;
          const progress = (stage: "queued" | "running" | "done", ahead?: number) =>
            void write([{ type: "agent.checks_progress", threadId, turnId, stage, ...(ahead !== undefined ? { ahead } : {}) }]).catch(this.onError);
          gateInfo = undefined;
          unfinished = [];
          const began = Date.now();
          const report = await clock.gate(() => verification.run({
            executor, stack, threadId, paths, base: start.base, signal: controller.signal,
            shadow, subagents, budgetMs: Math.max(0, gateLeftMs),
            observe: {
              queued: ahead => progress("queued", ahead),
              running: () => progress("running"),
              check: timing => clock.check(timing),
              unfinished: labels => (unfinished = labels),
              info: text => (gateInfo = text),
            },
          })).finally(() => {
            gateLeftMs -= Date.now() - began;
            progress("done");
          });
          answered = { key, report };
          return report;
        }, paths => verification.diagnose(workspace, paths, shadow), this.onError, followup?.round, workspace, !checksFirst);
        this.#checks.set(turnId, checks);
      }
      const noWeb = turnKnowledge?.scope === "knowledge";
      // One write for both, knowledge first, as before.
      const turnContext = [
        ...(turnKnowledge ? [{ type: "context.injected" as const, threadId, source: "knowledge" as const, content: turnKnowledge.prompt }] : []),
        ...(turnPulls ? [{ type: "context.injected" as const, threadId, source: "project_context" as const, content: turnPulls }] : []),
        ...(turnEnv ? [{ type: "context.injected" as const, threadId, source: "project_context" as const, content: turnEnv }] : []),
      ];
      if (turnContext.length > 0) await append(turnContext);
      observePhase(provider, "pre_turn", preTurnBegan);

      if (!thread.readOnly && !skillChat) this.#skillTurns.set(threadId, { turnId, userId: owner.id, dedupe: provider !== "native" });
      // The message as a CLI is given it; the chat keeps what was typed.
      const said = (person ? matched?.text : undefined) ?? text;

      if (provider !== "native") {
        // A CLI provider names its own models; the OpenRouter defaults are
        // not for it. What the composer sent, or nothing -- the CLI's own.
        // OMP is the exception: it bills the account's OpenRouter key, so it
        // runs on an OpenRouter model resolved as a native turn's is, and
        // the turn records which.
        const cliModel = provider === "omp" ? resolveModel(model, owner.defaultModel, this.options.defaultModel) : model;
        await append([
          { type: "turn.started", threadId, turnId, provider, credentialUserId: owner.id, ...(cliModel ? { model: cliModel } : {}) },
        ]);
        ungovern = this.#govern(threadId, turnId, turnKindOf(provider), server, controller, append);
        // After the turn opens, so an account the project refuses shows as
        // this turn's failure, in the conversation.
        const account = await this.#profileFor(thread.projectId, owner, thread.profileId, provider);
        profile = account ? toRef(account) : null;
        if (account) void this.options.profiles?.touch(account.id).catch(this.onError);
        if (provider === "antigravity") await this.#antigravityGate(thread, owner.id, workspace);

        // A research turn on a CLI is two phases under one turn id: the
        // pipeline runs first on OpenRouter -- the CLI has its own tools and
        // none of these -- and what it found is handed to the CLI with the
        // message. The phase's events land on the thread as they happen, so
        // the person watches the research before the CLI starts on it.
        //
        // OMP needs neither this nor the documentation prompt below: it is
        // given the pipeline's own tools as host tools, under the mode's
        // preset (solution §3.7), and does the research or the document
        // itself.
        let prompt = said;
        let researched: { usage: TokenUsage; costUsd: number } | undefined;
        if (mode === "research" && provider !== "omp") {
          const phase = await this.#researchPhase({
            threadId,
            turnId,
            projectId: thread.projectId,
            workspace,
            text: said,
            stack: project.stack,
            owner,
            signal: controller.signal,
            append,
          });
          prompt = phase.prompt;
          researched = phase;
          // Stopped during the research: the turn ends here, billed for the
          // phase, rather than starting a CLI nobody is waiting for.
          if (controller.signal.aborted) {
            await append([
              {
                type: "agent.turn_completed",
                threadId,
                turnId,
                stopReason: "cancelled",
                usage: phase.usage,
                costUsd: phase.costUsd,
              },
            ]);
            return;
          }
        }

        // A documentation turn on a CLI has no phase of its own: the CLI
        // has a shell, so it is handed the same scripts the native loop's
        // typed tools run, by path, with the rules that go with them.
        if (mode === "documentation" && provider !== "omp") {
          prompt = documentationPrompt(said, this.options.documents);
          await append([
            {
              type: "context.injected",
              threadId,
              source: "documentation",
              content: prompt.slice(said.trim().length).trim(),
            },
          ]);
        }

        // Designer mode on any CLI: the rules and the designs already in the
        // worktree ride with the message, as a documentation turn's do.
        if (mode === "design") {
          prompt = designPrompt(said, await listDesigns(workspace));
          await append([
            { type: "context.injected", threadId, source: "design", content: prompt.slice(said.trim().length).trim() },
          ]);
        }

        if (turnKnowledge) prompt = `${turnKnowledge.prompt}\n\n${prompt}`;
        if (turnPulls) prompt = `${turnPulls}\n\n${prompt}`;
        if (turnEnv) prompt = `${turnEnv}\n\n${prompt}`;

        // A message asking for a visual is told, right there, to answer with
        // a widget: the standing prompt alone loses to a history of building
        // files, pages or Claude Code mods instead.
        if (mode !== "design" && widgetsOn(readAgentSettings(project.agent)) && !thread.parentThreadId && asksForWidget(text)) {
          prompt = `${prompt}\n\n${WIDGET_TURN_NUDGE}`;
          await append([{ type: "context.injected", threadId, source: "system_prompt", content: WIDGET_TURN_NUDGE }]);
        }

        // What a council concluded, for the agent that answers for it.
        if (moderator) {
          prompt = `${moderator}\n\n${prompt}`;
          await append([{ type: "context.injected", threadId, source: "system_prompt", content: moderator }]);
        }

        // Plan mode: a draft is told to plan and ask, read-only; a run is
        // handed the plan it carries out, so it holds after a compaction.
        if (plan) {
          const planned = await this.#planPrompt(threadId, plan, prompt);
          if (planned !== prompt) {
            await append([{ type: "context.injected", threadId, source: "system_prompt", content: planned.slice(0, planned.length - prompt.length).trim() }]);
          }
          prompt = planned;
        }

        // The first turn on a harness the thread was switched to: its session
        // is new, and starts from the brief of the work so far. Only a bound
        // thread can have been switched; a new one has nothing to read.
        if (thread.provider && !thread.providerSessionId) {
          const brief = await this.#pendingBrief(threadId);
          if (brief) prompt = handoffMessage(brief, prompt);
        }

        // A session the CLI no longer has -- Claude Code deletes transcripts
        // after 30 days, and a settled session reopened weeks later asks for
        // one -- cannot be resumed: `--resume` would fail the turn at once.
        // A new session starts instead, with a recap of the conversation.
        // Looked for where the CLI will look: its folder for this tree.
        let resumeToken = thread.providerSessionId;
        // It came from another computer, whose CLI kept the transcript.
        const arrived = !resumeToken && !subagentId && (await this.#arrivedSince(threadId));
        if (resumeToken || arrived) {
          const providers = this.options.providers;
          const token = resumeToken ?? "";
          let gone = arrived || !sameCredentialUser;
          if (!gone && !subagentId && (provider === "claude" || provider === "codex") && providers) {
            gone = await Promise.resolve()
              .then(() => cliTranscriptExistsFor(providers.credsRoot, providers.credsDir(owner.id, provider, profile), provider, token, workspace))
              .then((exists) => !exists, () => false);
          }
          // Moved to another server without its transcript: the CLI there never heard of it.
          if (!gone && !subagentId && thread.placementGeneration > 1) gone = await this.#leftTranscript(threadId);
          if (gone) {
            resumeToken = null;
            // What the agent could still see: nothing from before a clear.
            const history = await this.store.threadHistory(threadId);
            const exchanges = exchangesOf(sinceCleared(history.map((stored) => stored.event)).map((event) => ({ event })));
            // The message being sent is the last exchange, not yet answered.
            if (exchanges.at(-1)?.reply === "") exchanges.pop();
            // Within what the new session can hold beside the message and its work (plan2 §3.5).
            const budget = handoffBudgetTokens({
              windowTokens: cliContextWindow(provider, cliModel ?? null),
              messageTokens: estimateTokens(prompt.length),
              images: pictures.length,
              files: Math.max(0, (images?.length ?? 0) - pictures.length),
            });
            const recap = conversationRecap(exchanges, handoffBudgetChars(budget));
            if (recap) {
              await append([{ type: "context.injected", threadId, source: "system_prompt", content: recap }]);
              prompt = `<earlier-conversation>\n${recap}\n</earlier-conversation>\n\n${prompt}`;
            }
          }
        }

        // A resumed session that will not fit this message, or one big and
        // idle past its cache's life, is compacted in place first
        // (plan2 §3.4, §3.7) -- under this turn, so the divider is its own.
        // What the thread keeps of the session, as the CLI turn reads it.
        const session = {
          sessionPrefix: sameCredentialUser ? thread.sessionPrefix : null,
          contextReading: sameCredentialUser ? thread.contextReading : null,
        };
        // Subagent and child turns are checked too: a child's session fills
        // up like any other. OMP is not: it compacts itself before a prompt
        // that would cross its own threshold (`contextThreshold`).
        if (resumeToken && (provider === "claude" || provider === "codex")) {
          const reading = thread.contextReading?.harness === provider ? thread.contextReading : null;
          let compactFirst = false;
          const topLevel = !subagentId && !thread.parentThreadId;
          if (topLevel && provider === "claude" && !unattended && !thread.resumeCompactPromptOff && offerCompactOnResume(reading, Date.now())) {
            compactFirst = (await this.#askCompactOnResume(threadId, reading!, controller.signal, append)) === "compact";
          }
          const files = Math.max(0, (images?.length ?? 0) - pictures.length);
          // The message would not fit: compacting is no longer optional.
          const mustFit = overWindow({ reading, messageTokens: estimateTokens(prompt.length), images: pictures.length, files });
          if (mustFit) compactFirst = true;
          // A session that starts a turn already past the owner's line is
          // folded first. The check after a turn (`#handOverIfFull`) does not
          // run when steering or a queued message starts the next turn at
          // once, and loses to it as "busy" when the inbox gets there first;
          // and Codex itself only compacts at nine tenths of its window. Without
          // this, a busy Codex session went on far past the line.
          else if (topLevel && !compactFirst && readingNeedsCompaction(reading, await this.#handoffRatio(thread.credentialUserId ?? thread.createdByUserId ?? owner.id))) {
            compactFirst = true;
          }
          if (compactFirst && !controller.signal.aborted) {
            const made = await this.#compactSession(
              { ...thread, providerSessionId: resumeToken },
              owner,
              provider,
              profile,
              controller.signal,
              { turnId },
            ).catch((error: unknown) => {
              // The CLI still folds its own context mid-turn: the turn goes on.
              this.onError(new Error(`compacting ${threadId} before its turn failed: ${error instanceof Error ? error.message : String(error)}`));
              return [] as DomainEvent[];
            });
            if (made.length > 0) {
              await append(made);
              const folded = made.find((event) => event.type === "context.usage");
              if (folded?.type === "context.usage") session.contextReading = readingOf(folded);
              // Codex's history lost its instructions with the rest (plan2 §2.5).
              if (provider === "codex" && session.sessionPrefix) session.sessionPrefix = { ...session.sessionPrefix, resend: true };
            } else if (mustFit && !controller.signal.aborted) {
              // The session could not be folded and the message will not fit
              // in it: the turn starts a new session on a brief of this one
              // (plan2 §3.4), rather than overflowing the old one. No brief
              // at all fails the turn, saying why.
              const handed = await this.#writeBrief(thread, undefined, controller.signal, {
                provider,
                model: cliModel,
                message: prompt,
                images: pictures.length,
                files,
              }, owner.id).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
              if (handed instanceof Error) {
                await append([
                  {
                    type: "agent.turn_failed",
                    threadId,
                    turnId,
                    error: `The session is too full for this message, and it could neither be compacted nor handed over: ${handed.message}`.slice(0, 2_000),
                  },
                ]);
                return;
              }
              await append([
                {
                  type: "context.injected",
                  threadId,
                  turnId,
                  source: "system_prompt",
                  content: [handed.note, handed.brief].filter(Boolean).join("\n\n"),
                },
              ]);
              resumeToken = null;
              session.contextReading = null;
              prompt = handoffMessage(handed.brief, prompt);
            }
          }
          if (controller.signal.aborted) {
            await append([
              { type: "agent.turn_completed", threadId, turnId, stopReason: "cancelled", usage: researched?.usage ?? ZERO_USAGE, costUsd: researched?.costUsd ?? 0 },
            ]);
            return;
          }
        }

        // The message's skills, after anything that may have replaced the
        // session: a new one holds none of them.
        if (matched) {
          const attachment = await this.#attachSkills(threadId, turnId, owner.id, matched, Boolean(resumeToken) && !subagentId);
          if (attachment) {
            await append([{ type: "context.injected", threadId, source: "system_prompt", content: attachment }]);
            prompt = `${attachment}\n\n${prompt}`;
          }
        }

        await this.#runCli(provider, {
          ownerId: owner.id,
          owner,
          profile,
          threadId,
          turnId,
          projectId: thread.projectId,
          workspace,
          text: prompt,
          ...(subagentId ? { subagentId } : {}),
          ...(subagentId && subagentHandle ? { subagentHandle } : {}),
          subagent: Boolean(thread.parentThreadId),
          resumeToken,
          model: cliModel,
          // Only lower a known default. Other providers choose their own
          // when omitted and may already be below the suggested level.
          effort: this.options.effortByIntent && !subagentId
            ? effortByIntent({
                explicit: effort, text, mode, planDraft: plan === "draft",
                supported: provider === "claude" ? ["low", "medium"] : [],
                modelDefault: effectiveEffort(provider, undefined),
              })?.effort ?? effort
            : effort,
          signal: controller.signal,
          append,
          agentSettings: readAgentSettings(project.agent),
          trusted: project.ompTrusted === true,
          ...(mode ? { mode } : {}),
          ...(plan === "draft" || thread.readOnly || thread.role === "orchestrator" ? { readOnly: true } : {}),
          role: roleOf(thread),
          ...(thread.readOnly && !evaluator ? { sealed: true } : {}),
          ...(evaluator ? { evaluator } : {}),
          ...(noWeb ? { noWeb: true } : {}),
          ...(turnKnowledge?.dirs.length ? { readDirs: turnKnowledge.dirs } : {}),
          ...(researched ? { researched } : {}),
          ...(pictures.length ? { images: pictures } : {}),
          ...(previewReady ? { preview: await previewReady } : {}),
          session,
          sentAt: turnBegan,
        });
        // A plan's usage limit (Claude Code, Codex) or the OpenRouter key's (OMP).
        return limited ? { provider, resetsAt: limitResetsAt } : undefined;
      }

      const resolvedModel = resolveModel(model, owner.defaultModel, this.options.defaultModel);
      await append([{ type: "turn.started", threadId, turnId, model: resolvedModel, provider, credentialUserId: owner.id }]);
      ungovern = this.#govern(threadId, turnId, "native", server, controller, append);

      // Checked after the turn is open, so a missing key surfaces as a failed
      // turn in the conversation rather than as a message that was never
      // answered by anything. A model picked under a named key bills that
      // key, at that key's provider.
      const route = await this.#nativeRoute(owner, resolvedModel);
      const apiKey = route.apiKey;

      // The clone reactor fills this in on `project.created`, but a turn
      // can start while that clone is still running, or after one that
      // failed. An empty directory makes the file tools behave sanely
      // rather than failing with an error about the harness's own layout.
      await this.#prepareWorkspace(workspace);

      const history = await this.store.threadHistory(threadId);
      // The dev server, when one is up: named last in the prompt, and reason
      // enough to offer every browser tool from the start.
      // An evaluator checking in a browser (plan15 L5a) has the preview and the browser tools.
      const live = thread.readOnly && !evaluator?.browser ? null : await this.#livePreview(thread.projectId, project);
      const offered = thread.readOnly && !evaluator?.browser ? false : await this.#browserToolset(readAgentSettings(project.agent), threadId, history);
      const nativeBrowser = offered === "entry" && live ? ("full" as const) : offered;

      // Looked up per turn rather than held: the model can change between
      // turns, and the catalogue behind this is cached anyway.
      const [contextLength, canSeeImages] = await Promise.all([route.contextLength(), route.supportsImages()]);
      const describeImage = canSeeImages ? undefined : await this.#imageDescriber(thread.projectId, owner);
      // The workspace's knowledge catalog, as this session first saw it (the
      // system prompt stays byte-identical), and what changed since.
      const catalog =
        this.#knowledge && this.options.knowledgeCatalog && project.workspaceId
          ? await this.options.knowledgeCatalog.forNativeTurn(threadId, project.workspaceId).catch((error: unknown) => {
              this.onError(error);
              return null;
            })
          : null;

      // The code index: not for a sealed (read-only) session.
      const code = thread.readOnly ? { on: false, map: null } : await this.#codeIndexFor(thread.projectId, "native");
      if (code.on) await this.#tagCodeIndexTurn(turnId);
      // The owner's enabled skills: the catalog every turn, the bodies only
      // through `use_skill`. Not for a sealed session, which answers its
      // brief and nothing else.
      const skills = thread.readOnly || skillChat ? null : await this.#skillsFor(owner.id, threadId, turnId);
      const role = roleOf(thread);
      const envTools = !thread.readOnly && role !== "orchestrator" && plan !== "draft" && mode !== "research" && (await this.#envOffered(thread.projectId, threadId));
      // The message's skills ride in the system prompt, as plan mode's rules
      // do: the history is the log, which does not hold them.
      const attachment = matched ? await this.#attachSkills(threadId, turnId, owner.id, matched, false) : "";
      if (attachment) await append([{ type: "context.injected", threadId, source: "system_prompt", content: attachment }]);

      await runTurn({
        projectId: thread.projectId,
        threadId,
        turnId,
        pauseGate: () => this.#gates.get(threadId)?.() ?? Promise.resolve(),
        drainSteers: () => this.#drainSteers(threadId),
        ...(checks ? { beforeDone: checks.beforeDone.bind(checks), diagnose: checks.diagnose } : {}),
        apiKey,
        model: route.model,
        // OpenRouter's scale stops at high; Claude Code's levels above it are
        // clamped here rather than sent on to be refused.
        ...(effort ? { effort: effort === "xhigh" || effort === "max" ? "high" : effort } : {}),
        history: history.map((row) => row.event),
        instructions: [
          ...(this.messaging && !thread.readOnly ? [COLLABORATION_GUIDE, !thread.parentThreadId && thread.role !== "orchestrator" ? UCCH_AGENT_GUIDE : ""] : []),
          ...(this.messaging && role ? [roleGuide(role)] : []),
          ...(this.#knowledge ? [KNOWLEDGE_TOOLS_GUIDE, catalog?.system ?? "", catalog?.note ?? ""] : []),
          ...(code.on ? [CODE_INDEX_RULES, code.map ?? ""] : []),
          ...(skills ? [skills.catalog] : []),
          ...(envTools ? [ENV_TOOLS_GUIDE] : []),
          ...(skillChat ? [SKILL_CHAT_RULES] : []),
          ...(attachment ? [attachment] : []),
          // A subagent's own session reports to its parent (plan1 §2.2).
          ...(thread.parentThreadId ? [UCCH_SUBAGENT_RULES] : []),
          // Plan mode rides in the system prompt here: the history is the log.
          ...(plan ? [(await this.#planPrompt(threadId, plan, "")).trim()] : []),
          ...(turnKnowledge ? [turnKnowledge.prompt] : []),
          ...(turnPulls ? [turnPulls] : []),
          ...(turnEnv ? [turnEnv] : []),
          ...(moderator ? [moderator] : []),
          // Designer mode: no tools of its own -- files, browser and images
          // are the standard set -- so only its rules.
          ...(mode === "design" ? [designInstructions(await listDesigns(workspace))] : []),
        ].filter(Boolean).join("\n\n") || undefined,
        stack: project.stack,
        ...(live ? { preview: previewNote(live, nativeBrowser !== false) } : {}),
        // The preset and the mode travel together: each mode's prompt
        // describes its own tools, and only its preset offers them. A plan
        // draft reads only.
        preset: plan === "draft" || thread.readOnly || role === "orchestrator" ? "readonly" : mode === "research" || mode === "documentation" ? mode : "standard",
        ...(mode === "research" ? { mode, research: this.options.research } : {}),
        ...(mode === "documentation" ? { mode, documents: this.options.documents } : {}),
        // The workspace's "Allow interactive widgets": the prompt section
        // and `show_widget` together.
        registry: {
          ...this.options.registry,
          browser: nativeBrowser,
          widgets: widgetsOn(readAgentSettings(project.agent)) && !thread.parentThreadId,
          ...(noWeb ? { web: false } : {}),
          ...(this.messaging && (!thread.readOnly || evaluator) ? { coordination: (name, args, ctx) => this.#coordinate(name, args, ctx), subagents: !thread.parentThreadId && role !== "orchestrator" && !this.options.delegation?.modeOf(threadId), role } : {}),
          ...(inRun && this.messaging && !thread.readOnly ? { runs: true } : {}),
          ...(evaluator && this.messaging ? { evaluator: true } : {}),
          ...(this.#knowledge ? { knowledge: this.#knowledge } : {}),
          ...(this.#database ? { database: this.#database } : {}),
          ...(code.on && this.#codeIndex ? { codeIndex: this.#codeIndex } : {}),
          ...(this.options.outputs ? { outputs: this.options.outputs } : {}),
          ...(this.#images && !thread.readOnly ? { images: this.#images } : {}),
          ...(skills ? { skills: skills.load } : {}),
          ...(envTools && this.#env ? { env: this.#env } : {}),
        },
        contextLength,
        supportsImages: canSeeImages,
        ...(describeImage ? { describeImage } : {}),
        searchModel: this.options.searchModel,
        maxIterations: this.options.maxIterations,
        executor: new RoutedExecutor(workspace, {
          heavyJobs: this.options.heavyJobs,
          wrapArgv: this.options.wrapArgv,
          pathPrefix: () => this.options.runtimePath?.(workspace) ?? null,
          extraEnv: () => this.options.runtimeEnv?.(workspace, threadId) ?? null,
          ...(turnKnowledge?.dirs.length ? { readOnlyRoots: turnKnowledge.dirs } : {}),
        }),
        ...(this.options.uploads ? { uploads: this.options.uploads } : {}),
        ...(this.#browserOn(readAgentSettings(project.agent)) ? { browser: this.#browserFor(thread.projectId, threadId, workspace) } : {}),
        complete: route.complete,
        signal: controller.signal,
        approve: (request) => thread.readOnly ? Promise.resolve<ApprovalDecision>({ behavior: "deny", message: READ_ONLY_DENIAL }) :
          // Its preset offers reads and messages alone; nothing else may be let through by a person's "Allow all".
          role === "orchestrator" ? Promise.resolve<ApprovalDecision>(request.toolName === "ucch_message" ? { behavior: "allow" } : { behavior: "deny", message: READ_ONLY_DENIAL }) :
          this.#approveNative({
            threadId,
            turnId,
            owner,
            request,
            signal: controller.signal,
            append,
          }),
        append: async (events) => {
          await append(events);
        },
        publish: (event) => {
          void append([event]).catch(this.onError);
        },
        // A missed prompt cache is not the person's problem and must not
        // reach the thread; it is an operator's signal that the prefix
        // layout has stopped working.
        onDiagnostic: (message) => this.onError(new Error(message)),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The native loop's OpenRouter key out of credits is a limit too.
      const limit = runsOn === "native" && isOpenRouterLimit(message);
      if (error instanceof ProviderRequestError) refusal = error;
      await this.#untilSaved(() => append([{ type: "agent.turn_failed", threadId, turnId, error: message, ...(limit ? { limit: true as const } : {}) }]));
    } finally {
      this.#skillTurns.delete(threadId);
      this.#skillUseMade?.endTurn(turnId);
      this.#checks.delete(turnId);
      if (this.#spawnCalls.get(threadId) === spawnCalls) this.#spawnCalls.delete(threadId);
      ungovern?.();
      clearInterval(inflightTimer);
      // The turn is over and its end is stored: nothing is in flight any more.
      saveInflight("");
      release?.();
      // The tail of the answer, should the turn have ended without anything
      // durable after its last token.
      coalescer.dispose();
      // After the turn, not during it: a slow disk must not hold the
      // conversation up, and a failure here is never the turn's.
      void this.#recheckStack(thread.projectId, workspace).catch(this.onError);
    }
    return limited ? { provider: runsOn, resetsAt: limitResetsAt } : undefined;
  }

  /**
   * The brief a harness switch left for the thread's next session: the
   * last `thread.harness_switched`, until a session has opened since it
   * (which was handed it). A first turn that failed before its CLI named a
   * session leaves it for the next one.
   */
  async #pendingBrief(threadId: string): Promise<string | null> {
    const history = await this.store.threadHistory(threadId);
    let brief: string | null = null;
    for (const { event } of history) {
      if (event.type === "thread.harness_switched") brief = event.brief;
      // A clear after a switch empties that brief with the rest.
      // What arrived from another computer is recapped whole, that brief's work with it.
      else if (event.type === "agent.session_started" || event.type === "thread.context_cleared" || event.type === "thread.arrived") brief = null;
    }
    return brief;
  }

  /** Whether subagents of a session are out, here or elsewhere. */
  subagentsRunning(threadId: string): boolean {
    return (this.#subagents?.running(threadId).size ?? 0) > 0;
  }

  /** Whether the session last moved without its CLI's transcript, and has not started a new one since. */
  async #leftTranscript(threadId: string): Promise<boolean> {
    let left = false;
    for (const { event } of await this.store.threadHistory(threadId)) {
      if (event.type === "thread.moved") left = left || !event.transcript;
      else if (event.type === "agent.session_started") left = false;
    }
    return left;
  }

  /** Whether the session came here from another computer, and has not started a CLI session or been cleared or handed over since. */
  async #arrivedSince(threadId: string): Promise<boolean> {
    let arrived = false;
    for (const { event } of await this.store.threadHistory(threadId)) {
      if (event.type === "thread.arrived") arrived = true;
      else if (event.type === "agent.session_started" || event.type === "thread.context_cleared" || event.type === "thread.harness_switched") arrived = false;
    }
    return arrived;
  }

  /** The CLI session a thread resumes and whose login keeps it, for a move to copy its transcript; null when there is none. */
  async cliSessionOf(threadId: string): Promise<{ subject: string; provider: CliProviderId; dirName: string; sessionId: string } | null> {
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    const providers = this.options.providers;
    if (!thread?.providerSessionId || !providers || thread.provider === "native" || !thread.provider) return null;
    const provider = thread.provider as CliProviderId;
    const owner = await this.#owner(thread.projectId, thread);
    if (!owner) return null;
    const profile = await this.#profileFor(thread.projectId, owner, thread.profileId, provider);
    return { subject: owner.id, provider, dirName: basename(providers.credsDir(owner.id, provider, profile ? toRef(profile) : null)), sessionId: thread.providerSessionId };
  }

  /**
   * A big Claude Code session whose cache ran out while it sat idle (plan2
   * §3.7): before its message goes, the person is asked once whether to
   * compact it first -- sent as it is, the whole history is paid for again
   * at full price. "Don't ask again" is the thread's
   * (`threads.resume_compact_prompt_off`). A stop answers it as "keep".
   */
  async #askCompactOnResume(
    threadId: string,
    reading: ContextReading,
    signal: AbortSignal,
    append: (events: readonly DomainEvent[]) => Promise<unknown>,
  ): Promise<string | null> {
    const requestId = randomUUID();
    const idleMs = Math.max(0, Date.now() - Date.parse(reading.at));
    const age = idleMs >= 3_600_000 ? `${Math.round(idleMs / 3_600_000)}h` : `${Math.max(1, Math.round(idleMs / 60_000))}m`;
    const tokens = `${Math.round((reading.usedTokens ?? 0) / 1000)}k`;
    await append([
      {
        type: "agent.choice_requested",
        threadId,
        requestId,
        kind: "resume_compact",
        title: `This session is ${age} old and uses ${tokens} tokens — compact before continuing?`,
        detail:
          "Its prompt cache has expired, so this message would send the whole conversation again at full price. Compacting folds it into a summary in the same session first.",
        options: [
          { id: "compact", label: "Compact first" },
          { id: "keep", label: "Keep as is" },
          { id: "never", label: "Don't ask again" },
        ],
      },
    ]);
    const answer = await this.#choices.wait(requestId, signal);
    await append([{ type: "agent.choice_resolved", threadId, requestId, optionId: answer.optionId }]);
    if (answer.optionId === "never") {
      await this.db.update(threads).set({ resumeCompactPromptOff: true }).where(eq(threads.id, threadId));
    }
    return answer.optionId;
  }

  /**
   * Compacts a Claude Code or Codex session in place (plan2 §3.2), and
   * returns what it made: the chat's "Context compacted" divider and the
   * reading after it.
   *
   * - Claude Code: `/compact` as a turn of the same session (`--resume`,
   *   the message on stream-json stdin, which 2.1.330 runs headless), with
   *   the session's own prefix and tools, so the summary's call reads the
   *   history from the cache. Its `compact_boundary` and the summary after
   *   it are the divider (`ClaudeNormaliser`).
   * - Codex: the app server's `thread/compact/start` (`compactCodexThread`):
   *   `exec` sends `/compact` to the model as a message. Its history lost
   *   the first turn's instructions with it, so the next turn hands them
   *   over again (`SessionPrefix.resend`).
   *
   * `turn`: under a turn (§3.4, §3.7), whose slot it runs in; otherwise the
   * caller holds one. Nothing is billed: the CLI reports the summary's call
   * as no usage, and between turns there is no turn to bill.
   */
  async #compactSession(
    thread: typeof threads.$inferSelect,
    owner: TurnOwner,
    provider: "claude" | "codex",
    profile: ProfileRef | null,
    signal: AbortSignal,
    turn?: { turnId: string },
  ): Promise<DomainEvent[]> {
    const providers = this.options.providers;
    if (!providers || !this.options.cliEnabled) throw new Error(`${harnessLabel(provider)} is disabled on this server`);
    const resumeToken = thread.providerSessionId;
    if (!resumeToken) throw new Error("there is no conversation to compact yet");
    const workspace = treeFor(this.options.workspaceRoot, thread.projectId, thread);
    const prefix = thread.sessionPrefix?.provider === provider && thread.sessionPrefix.sessionId === resumeToken ? thread.sessionPrefix : null;
    // What the session runs on: its prefix names it, else its last turn did.
    const [last] = await this.db
      .select({ model: turns.model })
      .from(turns)
      .where(eq(turns.threadId, thread.id))
      .orderBy(desc(turns.seq))
      .limit(1);
    const model = prefix?.model ?? last?.model ?? undefined;
    const ids = turn ? { turnId: turn.turnId } : {};

    if (provider === "codex") {
      const resolved = await providers.resolve(owner.id, "codex", profile ? { profile } : {});
      const codex = resolved.provider as { compact?: (input: import("@ucch/providers").ProviderCompactInput) => Promise<DomainEvent[]> };
      if (!codex.compact) throw new Error("this server's Codex provider cannot compact a session");
      const made = await codex.compact({
        ctx: resolved.ctx(workspace),
        threadId: thread.id,
        resumeToken,
        ...(model ? { model } : {}),
        signal,
      });
      if (prefix) {
        await this.db.update(threads).set({ sessionPrefix: { ...prefix, resend: true } }).where(eq(threads.id, thread.id));
      }
      return made.map((event) => ({ ...event, ...ids }));
    }

    const [project] = await this.db
      .select({ agent: workspaces.agentSettings, ompTrusted: projects.ompTrusted })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(projects.id, thread.projectId))
      .limit(1);
    const kept: DomainEvent[] = [];
    let failure: string | null = null;
    let compacted = false;
    await this.#runCli("claude", {
      ownerId: owner.id,
      owner,
      profile,
      threadId: thread.id,
      // The bridge and the config files are named by it; nothing is stored under it.
      turnId: turn?.turnId ?? randomUUID(),
      projectId: thread.projectId,
      workspace,
      text: "/compact",
      resumeToken,
      model,
      effort: prefix?.effort && isEffort(prefix.effort) ? prefix.effort : undefined,
      signal,
      agentSettings: readAgentSettings(project?.agent),
      trusted: project?.ompTrusted === true,
      subagent: Boolean(thread.parentThreadId),
      compaction: true,
      session: { sessionPrefix: thread.sessionPrefix ?? null, contextReading: thread.contextReading ?? null },
      // Only the compaction's own record: no turn opened, so nothing that
      // closes or belongs to one may land.
      append: async (events) => {
        for (const event of events) {
          if (event.type === "agent.turn_failed") failure = event.error;
          else if (event.type === "agent.turn_completed" && event.stopReason === "cancelled") failure = "Stopped.";
          else if (event.type === "context.injected" && event.source === "compaction") {
            compacted = true;
            kept.push(turn ? event : withoutTurn(event));
          } else if (event.type === "context.usage") {
            kept.push(turn ? event : withoutTurn(event));
          }
        }
      },
    });
    if (failure) throw new Error(failure);
    if (!compacted) throw new Error("Claude Code answered /compact without compacting the session");
    return kept;
  }

  /**
   * `thread.compact` / `thread.handoff` (solution §5.3, plan2 §3.2), between
   * turns: the session's own compaction -- Claude Code's `/compact`,
   * Codex's app server (`#compactSession`), or OMP's command in a short
   * process of its own. No turn opens -- nothing is asked of the model but
   * the summary -- so what it made lands as a `context.injected` with no
   * turn, which the chat draws under the last answer, and the reading the
   * meter shows after it. The exception is an idle compaction (plan2
   * §3.3), which nobody asked for: it opens a turn of its own, closed
   * `compacted` or failed, so the thread shows that it ran.
   *
   * It takes a slot like a turn, and a stop reaches it like a turn's
   * (`#running`). Every way out ends with `thread.compaction_finished`,
   * which is what frees the thread the request claimed. One the server
   * asked for (`auto`) that fails hands the session over instead, as a
   * brief on the same harness (`thread.handoff { fallback }`); an idle one
   * that fails is left: nothing is waiting on it.
   */
  async #compact(
    threadId: string,
    method: "compact" | "handoff",
    focus: string | undefined,
    flags: { auto: boolean; idle: boolean } = { auto: false, idle: false },
    userId?: string,
  ): Promise<void> {
    const controller = new AbortController();
    this.#running.set(threadId, controller);
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1).catch((error: unknown) => {
      this.#running.delete(threadId);
      throw error;
    });
    if (!thread) {
      this.#running.delete(threadId);
      return;
    }
    let made: DomainEvent[] = [];
    let error: string | undefined;
    let release: (() => void) | undefined;
    let overlay: { dispose(): Promise<void> } | undefined;
    // An idle compaction is a turn of its own in the thread (plan2 §3.3):
    // nobody asked for it, so the chat shows when it ran and how it ended.
    // One the person asked for is maintenance, drawn as its divider only.
    let idleTurn: { turnId: string } | undefined;
    if (flags.idle) {
      const [last] = await this.db
        .select({ model: turns.model })
        .from(turns)
        .where(eq(turns.threadId, threadId))
        .orderBy(desc(turns.seq))
        .limit(1)
        .catch(() => []);
      idleTurn = { turnId: randomUUID() };
      const opened: DomainEvent[] = [
        {
          type: "turn.started",
          threadId,
          turnId: idleTurn.turnId,
          ...(last?.model ? { model: last.model } : {}),
          ...(thread.provider ? { provider: thread.provider as "claude" } : {}),
        },
      ];
      await this.store.append({ projectId: thread.projectId, threadId }, opened, (tx) => applyProjection(tx, opened, null)).catch((caught: unknown) => {
        this.onError(caught);
        idleTurn = undefined;
      });
    }
    try {
      const owner = await this.#owner(thread.projectId, thread, userId);
      if (!owner) throw new Error("there is nobody to bill this thread to");
      if (thread.credentialUserId !== owner.id) {
        throw new Error("Send a message on your subscription before compacting this conversation.");
      }
      if (thread.provider === "claude" || thread.provider === "codex") {
        const provider = thread.provider;
        release = await this.#scheduler.acquire({ ownerId: owner.id, kind: turnKindOf(provider), threadId, nodeId: await this.#serverOf(thread), signal: controller.signal });
        const account = await this.#profileFor(thread.projectId, owner, thread.profileId, provider);
        made = await this.#compactSession(thread, owner, provider, account ? toRef(account) : null, controller.signal, idleTurn);
      } else {
        if (!thread.providerSessionId) throw new Error("this thread has no OMP session to compact yet");
        const providers = this.options.providers;
        if (!providers || !this.options.cliEnabled) throw new Error("OMP is disabled on this server");
        // The key first: a missing one says where to add it.
        const openrouterKey = this.#decryptKey(owner.openrouterKeyEncrypted);
        release = await this.#scheduler.acquire({ ownerId: owner.id, kind: "omp", threadId, nodeId: await this.#serverOf(thread), signal: controller.signal });
        // The model the session last ran on: the summary is written by it, as
        // one OMP made mid-turn would be.
        const [last] = await this.db
          .select({ model: turns.model })
          .from(turns)
          .where(eq(turns.threadId, threadId))
          .orderBy(desc(turns.seq))
          .limit(1);
        const model = last?.model ?? resolveModel(undefined, owner.defaultModel, this.options.defaultModel);
        const permissionMode = this.#modeFor(threadId, owner);
        const resolved = await providers.resolve(owner.id, "omp", { openrouterKey, ompPreset: "standard" });
        const provider = resolved.provider as { maintain?(input: OmpMaintenanceInput): Promise<DomainEvent[]> };
        if (!provider.maintain) throw new Error("this server's OMP provider cannot compact a session");
        const written = await writeOmpOverlay(providers.ompRunDir(owner.id), randomUUID(), {
          settings: { ...DEFAULT_OMP_SETTINGS, models: { default: model } },
          preset: "standard",
          permissionMode,
          // Untrusted whatever the project: compacting needs no language
          // server or debugger, so none of the repository's config runs.
          trusted: false,
          workersPerTurn: this.options.ompWorkersPerTurn ?? 4,
          webSearch: false,
          hostTools: [],
        });
        overlay = written;
        made = await provider.maintain({
          ctx: resolved.ctx(treeFor(this.options.workspaceRoot, thread.projectId, thread)),
          threadId,
          resumeToken: thread.providerSessionId,
          model,
          permissionMode,
          omp: {
            overlayPath: written.path,
            sessionDir: providers.ompSessionDir(owner.id, thread.projectId),
            guardHookPath: providers.ompGuardHook(owner.id),
            trusted: false,
            contextThreshold: written.contextThreshold,
          },
          method,
          ...(focus ? { focus } : {}),
          signal: controller.signal,
        });
      }
    } catch (caught) {
      error = controller.signal.aborted ? "Stopped." : caught instanceof Error ? caught.message : String(caught);
    } finally {
      release?.();
      await overlay?.dispose().catch(this.onError);
      if (this.#running.get(threadId) === controller) this.#running.delete(threadId);
      // The due time this was armed for is spent, however it went.
      if (flags.idle) await this.db.update(threads).set({ idleCompactAt: null }).where(eq(threads.id, threadId)).catch(this.onError);
      const closing: DomainEvent[] = !idleTurn
        ? []
        : error
          ? [{ type: "agent.turn_failed", threadId, turnId: idleTurn.turnId, error: error.slice(0, 2_000) }]
          : [{ type: "agent.turn_completed", threadId, turnId: idleTurn.turnId, stopReason: "compacted", usage: ZERO_USAGE, costUsd: 0 }];
      const events: DomainEvent[] = [
        ...made,
        { type: "thread.compaction_finished", threadId, method, ...(error ? { error: error.slice(0, 2_000) } : {}) },
        ...closing,
      ];
      await this.#untilSaved(() =>
        this.store.append({ projectId: thread.projectId, threadId }, events, (tx) => applyProjection(tx, events, null)));
    }
    // Neither method asks the model anything more: a handover replaces the
    // context with its brief and then waits, so the person's next message
    // is the first turn on it.
    if (error && flags.auto && !flags.idle && !controller.signal.aborted) {
      const dispatch = this.options.dispatch;
      const principal = await this.#internalPrincipal(thread);
      if (!dispatch || !principal) return;
      const result = await dispatch(principal, { type: "thread.handoff", threadId, auto: true, fallback: true });
      if (!result.ok) this.onError(new Error(`handover of ${threadId} after a failed compaction refused: ${result.message}`));
    }
  }

  /**
   * A thread's work carried on in a new thread on another provider
   * (solution §5.4).
   *
   * 1. The brief: the thread's log as a transcript, on stdin to a one-shot
   *    `omp -p --no-session --no-tools` on the overlay's `smol` role --
   *    the server's compaction model, never the coding one. OMP writes it
   *    whichever providers are on either side, so it bills as an OMP call
   *    does: the account's OpenRouter key, and an OMP slot.
   * 2. A new thread in the same folder (`thread.create` with `worktreeOf`),
   *    linked from both ends by `thread.handed_off`.
   * 3. The brief as its first message, on `targetProvider`.
   *
   * The files are not touched: the new thread finds them as the old one
   * left them. The old thread is busy from the request until the new
   * thread's message is sent, and a stop ends the brief there.
   */
  async #handoffTo(
    event: Extract<DomainEvent, { type: "thread.handoff_requested" }>,
    principal: Principal | undefined,
  ): Promise<void> {
    const { threadId } = event;
    const controller = new AbortController();
    this.#running.set(threadId, controller);
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1).catch((error: unknown) => {
      this.#running.delete(threadId);
      throw error;
    });
    if (!thread) {
      this.#running.delete(threadId);
      return;
    }
    let handed: Extract<DomainEvent, { type: "thread.handed_off" }> | undefined;
    let error: string | undefined;
    const stopped = () => {
      if (controller.signal.aborted) throw new Error("Stopped.");
    };
    try {
      const dispatch = this.options.dispatch;
      if (!dispatch || !principal) throw new Error("this server cannot start a thread for a handoff");
      const { brief, note } = await this.#writeBrief(thread, event.focus, controller.signal, {
        provider: event.targetProvider,
        message: event.message,
      }, principal?.userId);
      stopped();

      const created = await dispatch(principal, {
        type: "thread.create",
        projectId: thread.projectId,
        title: handoffTitle(thread.title),
        worktreeOf: threadId,
      });
      if (!created.ok) throw new Error(`could not start the new thread: ${created.message}`);
      const made = created.events.find((stored) => stored.event.type === "thread.created")?.event;
      if (made?.type !== "thread.created" || !made.hash) throw new Error("could not start the new thread");
      handed = {
        type: "thread.handed_off",
        threadId,
        fromThreadId: threadId,
        fromHash: thread.hash,
        toThreadId: made.threadId,
        toHash: made.hash,
        targetProvider: event.targetProvider,
        brief,
        ...(note ? { briefNote: note } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
      };
      // Linked before its first message, so the new thread's log opens
      // with where it came from.
      const linked: DomainEvent[] = [{ ...handed, threadId: made.threadId }];
      await this.store.append({ projectId: thread.projectId, threadId: made.threadId }, linked, (tx) =>
        applyProjection(tx, linked, null),
      );
      const sent = await dispatch(principal, {
        type: "thread.send",
        threadId: made.threadId,
        text: handoffMessage(brief, event.message),
        provider: event.targetProvider,
      });
      if (!sent.ok) {
        handed = undefined;
        throw new Error(`the new thread could not start: ${sent.message}`);
      }
    } catch (caught) {
      error = controller.signal.aborted ? "Stopped." : caught instanceof Error ? caught.message : String(caught);
    } finally {
      if (this.#running.get(threadId) === controller) this.#running.delete(threadId);
      const events: DomainEvent[] = [
        handed && !error ? handed : { type: "thread.handoff_failed", threadId, error: (error ?? "the handoff failed").slice(0, 2_000) },
      ];
      await this.#untilSaved(() =>
        this.store.append({ projectId: thread.projectId, threadId }, events, (tx) => applyProjection(tx, events, null)));
    }
  }

  /**
   * The brief of a thread's work so far (solution §5.4, plan2 §3.5), for the
   * session that carries it on, written by the first of these that can:
   *
   * 1. OMP: the log as a transcript, on stdin to a one-shot
   *    `omp -p --no-session --no-tools` on the overlay's `smol` role, billed
   *    as an OMP call is (the account's OpenRouter key, an OMP slot);
   * 2. the thread's own harness, one-shot (`claude -p`, `codex exec
   *    --ephemeral`), on its subscription, when OMP or the key is missing;
   * 3. the conversation itself, as it was said (`conversationRecap`), when
   *    neither could -- never a handover that fails for want of a writer.
   *
   * Every one is held to what the new session can take beside the message
   * and its work (`handoffBudgetTokens`, after t3code's `handoffBudget`).
   * `note` says why it is not OMP's, for the thread to show.
   */
  async #writeBrief(
    thread: typeof threads.$inferSelect,
    focus: string | undefined,
    signal: AbortSignal,
    target: {
      provider: ProviderId;
      model?: string | undefined;
      message?: string | undefined;
      images?: number;
      files?: number;
      /**
       * The account a same-provider switch moves to: the brief is written
       * on it, since the account being left has usually just hit its limit.
       */
      profileId?: string | undefined;
    },
    userId?: string,
  ): Promise<{ brief: string; note?: string }> {
    const history = await this.store.threadHistory(thread.id);
    // What the agent can still see: nothing from before a clear.
    const events = sinceCleared(history.map((stored) => stored.event));
    const tokens = handoffBudgetTokens({
      windowTokens: cliContextWindow(target.provider, target.model ?? null) ?? (target.provider === "native" || target.provider === "omp" ? 128_000 : null),
      // The new session's own system prompt, tools and UCCH's instructions.
      nativeTokens: FRESH_PREFIX_TOKENS[target.provider],
      messageTokens: estimateTokens(target.message?.length ?? 0),
      images: target.images ?? 0,
      files: target.files ?? 0,
    });
    const chars = handoffBudgetChars(tokens);
    // Held to the budget with the notice inside it, in UTF-8 bytes.
    const clip = (text: string) => clipToBytes(text, chars, "\n\n[… the brief ran past its budget and was cut]");
    const failures: string[] = [];
    const slot = this.#briefSlots(thread, signal);
    const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

    try {
      return { brief: clip(await this.#ompBrief(thread, events, focus, signal, slot, tokens, userId)) };
    } catch (error) {
      if (signal.aborted) throw new Error("Stopped.");
      failures.push(`OMP could not write it: ${reason(error)}`);
    }
    const own = thread.provider;
    if (own === "claude" || own === "codex") {
      const onTarget = target.provider === own && target.profileId ? target.profileId : undefined;
      try {
        const brief = await this.#harnessBrief(thread, own, events, focus, signal, slot, tokens, userId, onTarget);
        const by = onTarget ? `${harnessLabel(own)}, on the account taking over,` : harnessLabel(own);
        return { brief: clip(brief), note: `${by} wrote this brief: ${failures.join("; ")}.` };
      } catch (error) {
        if (signal.aborted) throw new Error("Stopped.");
        failures.push(`${harnessLabel(own)} could not either: ${reason(error)}`);
      }
    }
    const recap = conversationRecap(exchangesOf(events.map((event) => ({ event }))), chars);
    if (!recap) throw new Error(`this thread has nothing to hand off yet (${failures.join("; ")})`);
    return {
      brief: recap,
      note: `No brief could be written, so the conversation so far was handed over as it was said. ${failures.join("; ")}.`.slice(0, 2_000),
    };
  }

  /**
   * Slots for a brief's writers. The thread is told what it waits for, as for
   * a turn, but it waits `briefWaitMs` in all and no longer: a full server
   * would hold the whole handover up, and `#writeBrief` can do without a writer.
   */
  #briefSlots(thread: typeof threads.$inferSelect, signal: AbortSignal): BriefSlot {
    let left = this.options.briefWaitMs ?? BRIEF_WAIT_MS;
    return async (request) => {
      const began = Date.now();
      const timeout = AbortSignal.timeout(Math.max(0, left));
      let told = false;
      const tell = (event: DomainEvent) => void this.store.append({ projectId: thread.projectId, threadId: thread.id }, [event]).catch(this.onError);
      try {
        return await this.#scheduler.acquire({
          ...request,
          threadId: thread.id,
          signal: AbortSignal.any([signal, timeout]),
          onAhead: (ahead, reason) => {
            told = true;
            tell({ type: "agent.queued", threadId: thread.id, ahead, reason });
          },
        });
      } catch (error) {
        if (timeout.aborted && !signal.aborted) throw new Error("the server had no room for it in time");
        throw error;
      } finally {
        left -= Date.now() - began;
        if (told) tell({ type: "agent.admitted", threadId: thread.id });
      }
    };
  }

  /** The brief as OMP writes it: the first way `#writeBrief` tries. */
  async #ompBrief(
    thread: typeof threads.$inferSelect,
    events: readonly DomainEvent[],
    focus: string | undefined,
    signal: AbortSignal,
    slot: BriefSlot,
    tokens: number,
    userId?: string,
  ): Promise<string> {
    const owner = await this.#owner(thread.projectId, thread, userId);
    if (!owner) throw new Error("there is nobody to bill this thread to");
    const providers = this.options.providers;
    if (!providers || !this.options.cliEnabled) throw new Error("OMP is disabled on this server");
    // The key first: a missing one says where to add it.
    const openrouterKey = this.#decryptKey(owner.openrouterKeyEncrypted);
    const release = await slot({ ownerId: owner.id, kind: "omp" });
    let overlay: { dispose(): Promise<void> } | undefined;
    try {
      if (signal.aborted) throw new Error("Stopped.");
      const resolved = await providers.resolve(owner.id, "omp", { openrouterKey, ompPreset: "standard" });
      const omp = resolved.provider as Partial<BriefAsker>;
      if (!omp.ask) throw new Error("this server's OMP provider cannot write a brief");
      const written = await writeOmpOverlay(providers.ompRunDir(owner.id), randomUUID(), {
        settings: { ...DEFAULT_OMP_SETTINGS, models: { default: this.options.searchModel } },
        preset: "standard",
        permissionMode: this.#modeFor(thread.id, owner),
        // A brief runs `--no-tools`: nothing for a trusted project's config to add.
        trusted: false,
        workersPerTurn: this.options.ompWorkersPerTurn ?? 4,
        webSearch: false,
        hostTools: [],
      });
      overlay = written;
      return await buildHandoffBrief({
        omp: omp as BriefAsker,
        ctx: resolved.ctx(treeFor(this.options.workspaceRoot, thread.projectId, thread)),
        files: { overlayPath: written.path, guardHookPath: providers.ompGuardHook(owner.id) },
        events,
        ...(focus ? { focus } : {}),
        briefTokens: tokens,
        signal,
      });
    } finally {
      // The slot was for OMP; whatever turn follows takes its own.
      release();
      await overlay?.dispose().catch(this.onError);
    }
  }

  /**
   * The brief as the thread's own Claude Code or Codex writes it, one-shot
   * on its subscription: no tools, no session kept (`ask`). On a slot of
   * the harness's, like a turn. `profileId` names another account of the
   * subject's to write it on (a switch between two accounts); absent, the
   * thread's own.
   */
  async #harnessBrief(
    thread: typeof threads.$inferSelect,
    provider: "claude" | "codex",
    events: readonly DomainEvent[],
    focus: string | undefined,
    signal: AbortSignal,
    slot: BriefSlot,
    tokens: number,
    userId?: string,
    profileId?: string,
  ): Promise<string> {
    const owner = await this.#owner(thread.projectId, thread, userId);
    if (!owner) throw new Error("there is nobody to bill this thread to");
    const providers = this.options.providers;
    if (!providers || !this.options.cliEnabled) throw new Error(`${harnessLabel(provider)} is disabled on this server`);
    const transcript = renderTranscript(events);
    if (!transcript) throw new Error("this thread has nothing to hand off yet");
    const account = await this.#profileFor(thread.projectId, owner, profileId ?? thread.profileId, provider);
    if (profileId && account?.id !== profileId) throw new Error("the account taking over is not one of this subject's");
    const profile = account ? toRef(account) : null;
    const release = await slot({ ownerId: owner.id, kind: turnKindOf(provider), nodeId: await this.#serverOf(thread) });
    try {
      if (signal.aborted) throw new Error("Stopped.");
      const resolved = await providers.resolve(owner.id, provider, profile ? { profile } : {});
      const asker = resolved.provider as { ask?: (input: import("@ucch/providers").ProviderAskInput) => Promise<string> };
      if (!asker.ask) throw new Error(`this server's ${harnessLabel(provider)} provider cannot write a brief`);
      return await asker.ask({
        ctx: resolved.ctx(treeFor(this.options.workspaceRoot, thread.projectId, thread)),
        prompt: `${handoffPrompt(focus, tokens)}\n\n<transcript>\n${transcript}\n</transcript>\n`,
        signal,
      });
    } finally {
      release();
    }
  }

  /**
   * `thread.switch_harness`: the same thread, on another harness from its
   * next turn. The brief of its work so far is written (`#writeBrief`) and
   * recorded with the switch, which rebinds the thread and drops its old
   * session; the next turn's new session starts from the brief
   * (`#pendingBrief`), and the native loop folds the log into it as it
   * folds a compaction. With a message -- the one a limit stopped -- that
   * turn is started at once.
   *
   * The thread is busy from the request until the switch is recorded, and
   * a stop ends the brief there.
   */
  async #switchHarness(
    event: Extract<DomainEvent, { type: "thread.harness_switch_requested" }>,
    principal: Principal | undefined,
  ): Promise<void> {
    const { threadId } = event;
    const controller = new AbortController();
    this.#running.set(threadId, controller);
    const [thread] = await this.db.select().from(threads).where(eq(threads.id, threadId)).limit(1).catch((error: unknown) => {
      this.#running.delete(threadId);
      throw error;
    });
    if (!thread) {
      this.#running.delete(threadId);
      return;
    }
    // "Custom" is OMP where it is on, as a new thread's would be.
    const toProvider: ProviderId =
      event.targetProvider === "native" && this.#customProvider() === "omp" ? "omp" : event.targetProvider;
    let switched: Extract<DomainEvent, { type: "thread.harness_switched" }> | undefined;
    let error: string | undefined;
    try {
      // The work so far, committed on the session's branch before anyone
      // else picks it up: the new harness or account starts from a commit
      // that can be gone back to, whatever it does next.
      const checkpointSha = await this.#checkpoint(thread, event).catch((caught: unknown) => {
        this.onError(caught);
        return null;
      });
      const { brief, note } = await this.#writeBrief(thread, event.focus, controller.signal, {
        provider: toProvider,
        model: event.model,
        message: event.message,
        ...(event.toProfileId ? { profileId: event.toProfileId } : {}),
      }, principal?.userId);
      if (controller.signal.aborted) throw new Error("Stopped.");
      const subagents = event.reason === "limit" || event.reason === "provider" ? await this.#subagentsToRecreate(threadId, toProvider, principal?.userId) : null;
      switched = {
        type: "thread.harness_switched",
        threadId,
        fromProvider: event.fromProvider,
        toProvider,
        ...(event.model ? { model: event.model } : {}),
        brief: subagents ? `${brief}\n\n${subagents}` : brief,
        ...(note ? { briefNote: note } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.fromProfileId !== undefined ? { fromProfileId: event.fromProfileId } : {}),
        ...(event.toProfileId !== undefined ? { toProfileId: event.toProfileId } : {}),
        ...(checkpointSha ? { checkpointSha } : {}),
        ...(event.auto ? { auto: true } : {}),
      };
    } catch (caught) {
      error = controller.signal.aborted ? "Stopped." : caught instanceof Error ? caught.message : String(caught);
    } finally {
      if (this.#running.get(threadId) === controller) this.#running.delete(threadId);
      const events: DomainEvent[] = [
        switched && !error ? switched : { type: "thread.harness_switch_failed", threadId, error: (error ?? "the switch failed").slice(0, 2_000) },
      ];
      await this.#untilSaved(() =>
        this.store.append({ projectId: thread.projectId, threadId }, events, (tx) => applyProjection(tx, events, null)));
    }
    // A handover on the same harness carries no message: the person's next
    // one is the first turn on the brief.
    if (!switched || error || !event.message) return;
    const dispatch = this.options.dispatch;
    if (!dispatch || !principal) return;
    const sent = await dispatch(principal, {
      type: "thread.send",
      threadId,
      text: event.message,
      provider: toProvider,
      ...(event.model ? { model: event.model } : {}),
      ...(event.effort && isEffort(event.effort) ? { effort: event.effort } : {}),
    });
    if (!sent.ok) this.onError(new Error(`the message after switching ${threadId} could not be sent: ${sent.message}`));
  }

  /** The brief's note on the subagents a limit stopped (`subagentsToRecreate`); null, not a failed switch, when it cannot be made. */
  async #subagentsToRecreate(threadId: string, provider: ProviderId, userId: string | undefined): Promise<string | null> {
    try {
      const history = sinceCleared((await this.store.threadHistory(threadId)).map(({ event }) => event));
      if (!history.some((event) => event.type === "agent.subagent_started")) return null;
      const cards = userId && isSubscription(provider) ? await this.options.providers?.cards(userId).catch(() => undefined) : undefined;
      const card = cards?.[provider];
      return subagentsToRecreate(history, {
        provider,
        models: card?.modelsAuthoritative ? card.models : undefined,
        running: this.#subagents?.running(threadId) ?? new Set(),
      });
    } catch (error) {
      this.onError(error);
      return null;
    }
  }

  /**
   * Commits everything in a session's worktree before a switch, and returns
   * the commit. Null -- nothing to do -- for a thread with no worktree of
   * its own (it shares the project's checkout, whose history is the
   * person's), or a tree that is not ready. `--allow-empty`, so the switch
   * is marked on the branch even when nothing changed since the last one.
   */
  async #checkpoint(
    thread: { projectId: string; branch: string | null; worktreeState: string | null; hash: string; treeHash: string | null },
    event: Extract<DomainEvent, { type: "thread.harness_switch_requested" }>,
  ): Promise<string | null> {
    if (!thread.branch || thread.worktreeState !== "ready") return null;
    const tree = treeFor(this.options.workspaceRoot, thread.projectId, thread);
    const who = ["-c", "user.name=UltraChillCodingHarness", "-c", "user.email=harness@localhost"];
    const reason = event.reason === "limit" ? "usage limit" : event.reason === "provider" ? "provider down" : event.reason === "context" ? "context handover" : "switch";
    const message = `ucch: checkpoint before handoff (${reason}, ${harnessLabel(event.fromProvider)} -> ${harnessLabel(event.targetProvider)})`;
    await runGit(["add", "-A"], tree, 60_000);
    await runGit([...who, "commit", "--allow-empty", "--no-verify", "-m", message], tree, 60_000);
    return (await runGit(["rev-parse", "HEAD"], tree, 10_000, { read: true })).trim() || null;
  }

  /**
   * A code review by OMP's `reviewer` (solution §9, OM7.7): the changes
   * read from git in the reviewed tree -- the session's worktree, or the
   * project's checkout -- one unattended `omp --mode rpc` on the `review`
   * overlay, and its verdict as `review.completed`, or why not as
   * `review.failed`.
   *
   * Billed as an OMP run to the person who asked. It takes an OMP slot, and nothing of
   * the repository's tooling config runs whatever the project's trust: a
   * review reads code and needs no language server or debugger.
   */
  async #review(event: Extract<DomainEvent, { type: "review.requested" }>): Promise<void> {
    const ids = { projectId: event.projectId, reviewId: event.reviewId, threadId: event.threadId, scope: event.scope, ref: event.ref };
    let done: Extract<DomainEvent, { type: "review.completed" }> | undefined;
    let error: string | undefined;
    let release: (() => void) | undefined;
    let overlay: { dispose(): Promise<void> } | undefined;
    try {
      const [project] = await this.db
        .select({ defaultBranch: projects.defaultBranch })
        .from(projects)
        .where(eq(projects.id, event.projectId))
        .limit(1);
      if (!project) throw new Error("the project is gone");
      const [thread] = event.threadId ? await this.db.select().from(threads).where(eq(threads.id, event.threadId)).limit(1) : [];
      if (event.threadId && !thread) throw new Error("the session is gone");
      const owner = await this.#owner(event.projectId, thread, event.requestedBy);
      if (!owner) throw new Error("there is nobody to bill this review to");
      const providers = this.options.providers;
      if (!providers || !this.options.cliEnabled) throw new Error("reviews run on OMP, which is disabled on this server");
      // The key first: a missing one says where to add it.
      const openrouterKey = this.#decryptKey(owner.openrouterKeyEncrypted);
      release = await this.#scheduler.acquire({ ownerId: owner.id, kind: "omp", threadId: event.reviewId, nodeId: await this.#serverOf({ projectId: event.projectId, nodeId: thread?.nodeId ?? null }) });
      const model = resolveModel(undefined, owner.defaultModel, this.options.defaultModel);
      const resolved = await providers.resolve(owner.id, "omp", { openrouterKey, ompPreset: "standard" });
      const omp = resolved.provider as Partial<Pick<OmpProvider, "call">>;
      if (!omp.call) throw new Error("this server's OMP provider cannot run a review");
      const written = await writeOmpOverlay(providers.ompRunDir(owner.id), randomUUID(), {
        settings: { ...DEFAULT_OMP_SETTINGS, models: { default: model } },
        preset: "review",
        trusted: false,
        workersPerTurn: this.options.ompWorkersPerTurn ?? 4,
        webSearch: false,
        hostTools: [],
      });
      overlay = written;
      const tree = treeFor(this.options.workspaceRoot, event.projectId, thread ?? null);
      const ctx = resolved.ctx(tree);
      const outcome = await runReview({
        tree,
        git: async (argv, okExitCodes) => {
          try {
            return await runGit(argv, tree, 60_000, { read: true, ...(okExitCodes ? { okExitCodes } : {}) });
          } catch {
            return null;
          }
        },
        scope: event.scope,
        ref: event.ref,
        // A session's branch left its own base; the checkout's, the default branch.
        base: thread?.baseBranch ?? project.defaultBranch ?? null,
        ...(event.focus ? { focus: event.focus } : {}),
        call: (input) =>
          omp.call!({
            ctx,
            omp: { overlayPath: written.path, guardHookPath: providers.ompGuardHook(owner.id) },
            projectId: event.projectId,
            ...(event.threadId ? { threadId: event.threadId } : {}),
            callId: event.reviewId,
            model,
            ...input,
          }),
      });
      done = { type: "review.completed", ...ids, ...outcome, model };
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    } finally {
      release?.();
      await overlay?.dispose().catch(this.onError);
      const events: DomainEvent[] = [done && !error ? done : { type: "review.failed", ...ids, error: (error ?? "the review failed").slice(0, 2_000) }];
      await this.#untilSaved(() =>
        this.store.append({ projectId: event.projectId, threadId: event.threadId }, events, (tx) => applyProjection(tx, events, null)));
    }
  }

  /**
   * Looks at the project's stack again every `STACK_RECHECK_TURNS` turns,
   * so the sidebar's icon follows a project that has grown a framework or
   * changed language since it was cloned.
   *
   * The count is the project's turns in the database rather than one held
   * here, so a restart neither resets it nor checks twice. Read from the
   * turn's own tree -- a session's worktree is where its work is -- and
   * recorded only when the answer changed.
   */
  async #recheckStack(projectId: string, workspace: string): Promise<void> {
    const [row] = await this.db
      .select({ turns: count() })
      .from(turns)
      .innerJoin(threads, eq(turns.threadId, threads.id))
      .where(eq(threads.projectId, projectId));
    if (!shouldRecheckStack(Number(row?.turns ?? 0))) return;

    const stack = await detectStack(workspace);
    if (stack === "unknown") return;
    const [project] = await this.db
      .select({ stack: projects.stack })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project || project.stack === stack) return;

    const event: DomainEvent = { type: "project.stack_detected", projectId, stack };
    await this.store.append({ projectId, threadId: null }, [event], (tx) =>
      applyProjection(tx, [event], null),
    );
  }

  /**
   * Copies a message's attachments into the turn's workspace
   * (`UploadStore.materialize`) and returns the pictures among them for a
   * CLI that can be shown them.
   *
   * Only into a workspace that already has something in it: a project whose
   * clone is still queued must find its directory empty, and the message's
   * inlined text still carries what fits. Each picture is retained as it is
   * read, as the native loop does, so a thread replayed later still has it.
   */
  async #placeAttachments(
    projectId: string,
    workspace: string,
    text: string,
    images: readonly MessageImage[] | undefined,
  ): Promise<ProviderImage[]> {
    const staging = this.options.uploads;
    if (!staging?.materialize) return [];
    const ids = new Set(parseAttachmentManifest(text).attachments.map((a) => a.uploadId).filter((id): id is string => Boolean(id)));
    for (const image of images ?? []) ids.add(image.uploadId);
    if (ids.size === 0) return [];
    const entries = await readdir(workspace).catch(() => [] as string[]);
    if (entries.length === 0) return [];

    const placed = new Map<string, string>();
    for (const id of ids) {
      const where = await staging.materialize(projectId, id, workspace).catch((error: unknown) => {
        this.onError(error);
        return null;
      });
      if (where) placed.set(id, join(workspace, where.file));
    }

    const pictures: ProviderImage[] = [];
    for (const image of images ?? []) {
      const path = placed.get(image.uploadId);
      if (!path || !isModelImageType(image.type)) continue;
      await staging.retain(projectId, image.uploadId).catch(() => {});
      const file = await staging.readBytes(projectId, image.uploadId).catch(() => null);
      if (!file || !isModelImageType(file.contentType)) continue;
      pictures.push({ path, mediaType: file.contentType.split(";")[0]!.trim(), data: file.bytes.toString("base64") });
    }
    return pictures;
  }

  /**
   * For a model that cannot see: a describer that puts each attached picture
   * into words (`describe-image.ts`), by the search model -- cheap, fast, and
   * able to see by default -- on the owner's OpenRouter key. Undefined when
   * there is no key, no staging, or the search model cannot see either: the
   * turn then names the picture as attached and unseen, as before.
   */
  async #imageDescriber(
    projectId: string,
    owner: { openrouterKeyEncrypted: string | null },
  ): Promise<((uploadId: string, signal?: AbortSignal) => Promise<string | null>) | undefined> {
    const staging = this.options.uploads;
    const model = this.options.searchModel;
    if (!staging || !model || !owner.openrouterKeyEncrypted) return undefined;
    if (!(await supportsImages(model).catch(() => false))) return undefined;
    let apiKey: string;
    try {
      apiKey = this.#decryptKey(owner.openrouterKeyEncrypted);
    } catch {
      return undefined;
    }
    return stagedImageDescriber({ staging, projectId, complete: streamCompletion, apiKey, model, onError: this.onError });
  }

  /**
   * The workspace as every turn expects to find it: there, and with its
   * `.agent/index.md`. Run before every turn of every harness, which is what
   * gives a project made before `.agent` existed its folder.
   *
   * Only once the checkout exists: `git clone` refuses a directory that is
   * not empty, so a `.agent` written while the clone is still queued would
   * fail it -- and the clone writes the folder itself when it lands. A
   * `.agent` the harness cannot write -- a symlink, a file of that name -- is
   * the operator's to hear about, not a reason to fail the person's turn.
   */
  async #prepareWorkspace(workspace: string): Promise<void> {
    await mkdir(workspace, { recursive: true });
    const cloned = await stat(join(workspace, ".git")).then(
      () => true,
      () => false,
    );
    if (cloned) await ensureProjectInfo(workspace).catch(this.onError);
  }

  /**
   * A turn under a vendor CLI.
   *
   * The provider spawns the process and hands back events already in the
   * harness's own vocabulary, so what remains here is what the native path
   * does around `runTurn`: the gate, the cancel hook, and writing
   * each event through the same `append` -- which is what keeps the file
   * tree cache and the projection honest for both.
   *
   * An OMP turn takes the same path with three things more: the account's
   * OpenRouter key, decrypted for this one process; the turn's overlay
   * (`omp-overlay.ts`), written before the spawn and deleted after it,
   * however the turn ends; and the UCCH section of its system prompt.
   */
  async #runCli(
    provider: CliProviderId,
    input: {
      ownerId: string;
      owner: { agentPermissionMode: string | null; openrouterKeyEncrypted: string | null; defaultModel: string | null };
      /** The subscription account a Claude Code or Codex turn signs in as; null for its Default. */
      profile?: ProfileRef | null;
      threadId: string;
      turnId: string;
      projectId: string;
      workspace: string;
      text: string;
      subagentId?: string;
      subagentHandle?: string;
      resumeToken: string | null;
      model: string | undefined;
      effort: ReasoningEffort | undefined;
      signal: AbortSignal;
      append: (events: readonly DomainEvent[]) => Promise<unknown>;
      /** The workspace's choices; OMP's overlay reads them. Defaults when absent. */
      agentSettings?: WorkspaceAgentSettings;
      /**
       * The project is trusted (`projects.omp_trusted`, solution §0.3): an
       * OMP turn, and the bridge's calls, get its language servers and the
       * debugger. Untrusted when absent.
       */
      trusted?: boolean;
      /** The composer mode. Only OMP reads it: the CLIs' prompt already carries it. */
      mode?: MessageMode;
      /**
       * A plan-mode draft: nothing may change. Claude Code runs without its
       * edit tools (not in its own plan mode: `claudeArgv`), Codex in a
       * read-only sandbox, and OMP asks the
       * person before anything but a read.
       */
      readOnly?: boolean;
      /**
       * A reviewer's or council member's turn: read-only, with none of the
       * harness's own tools, and every question it asks refused.
       */
      sealed?: boolean;
      /**
       * A run's evaluator (plan15 L5a), with `readOnly`: no edit tools (Codex
       * in a read-only sandbox), but its commands run, it has the evaluator's
       * tools on the bridge, and the browser when its feature needs one.
       */
      evaluator?: { browser: boolean };
      /** A knowledge-only turn: the CLI's own web tools are switched off. */
      noWeb?: boolean;
      /** Folders outside the tree the CLI may read: this turn's knowledge bases. */
      readDirs?: string[];
      /**
       * What a research phase already spent on this turn. Folded into the
       * CLI's `agent.turn_completed`, which is the one event the usage
       * breakdown reads -- a phase that closed the turn itself would have
       * moved the thread to idle with the CLI still to run.
       */
      researched?: { usage: TokenUsage; costUsd: number };
      /** Pictures attached to the message, for a CLI that can be shown them. */
      images?: readonly ProviderImage[];
      /** A subagent's own session: it is not offered `ucch_agent`. */
      subagent?: boolean;
      /** An Orchestrator (with `readOnly`), or a staff session: their tools and rules (plan20). */
      role?: SessionRole | null;
      /** The project's dev server, when one is serving (`#livePreview`). Absent: the turn is told nothing of it. */
      preview?: PreviewContext | null;
      /**
       * A `/compact` of the session (`#compactSession`): the session's own
       * prefix and tools, and nothing of a turn's -- no knowledge update in
       * front of the command, no log of the instructions, no retention.
       */
      compaction?: boolean;
      /** When the message was taken up (`performance.now()`), for `turn_first_output_seconds`. */
      sentAt?: number;
      /**
       * Starts the CLI and hands it over, waiting, instead of running a turn
       * (`#prepareWarm`). `checks`: whether the turn will have a done gate,
       * whose hook is part of the launch.
       */
      prepare?: { checks: boolean; keep: (entry: WarmEntry<OpenedBridge | null>) => void };
      /**
       * What the thread keeps of its CLI session (`threads.session_prefix`,
       * `threads.context_reading`), from the row the caller read.
       */
      session?: { sessionPrefix: SessionPrefix | null; contextReading: ContextReading | null };
    },
  ): Promise<void> {
    if (!this.options.providers || !this.options.cliEnabled) {
      throw new Error(
        `The ${provider} provider is disabled on this server. It runs the CLI on the host, so it needs AGENT_ALLOW_HOST_SHELL like the terminal does.`,
      );
    }

    // What the turn really runs at: Claude Code's UCCH default when none
    // was picked, so the flag and the runtime info say the same thing.
    const effort = effectiveEffort(provider, input.effort);

    // Before anything else, so a missing key fails the turn at once with
    // the message that says where to add one.
    const openrouterKey = provider === "omp" ? this.#decryptKey(input.owner.openrouterKeyEncrypted) : undefined;

    let run: AgentRun | undefined;
    let overlay: { dispose(): Promise<void> } | undefined;
    let recall: OpenedMemory | undefined;
    let bridge: OpenedBridge | null = null;
    const setupBegan = performance.now();
    try {
      // Started now and awaited with the lookups below: none of them waits
      // on another, and each is a round trip the first token would wait on.
      const workspaceReady = (async () => {
        await this.#prepareWorkspace(input.workspace);
        return readProjectKnowledge(input.workspace).catch((error: unknown) => {
          this.onError(error);
          return null;
        });
      })();
      // A Claude Code or Codex session keeps what it started with (plan2
      // §2.3, §2.4): the thread's stored prefix and tools, and the reading
      // its last call left, whose cache lifetime this turn's carries on.
      const session = provider === "claude" || provider === "codex" ? provider : null;
      const kept = session && !input.subagentId ? input.session ?? null : null;
      const stored =
        kept?.sessionPrefix && kept.sessionPrefix.provider === session && input.resumeToken && kept.sessionPrefix.sessionId === input.resumeToken
          ? kept.sessionPrefix
          : null;
      const previous = kept?.contextReading?.harness === session ? kept?.contextReading ?? null : null;
      // Before the instructions: whether the turn has the bridge decides
      // whether they carry its guide.
      // Subagents on any harness, for every session but a subagent's own.
      // A resumed session's bridge carries the tools it started with, as far
      // as the server can still give them: a setting changed mid-session
      // takes effect in its next session, so the tool list -- the front of
      // the cached prefix -- holds.
      // Antigravity is offered no MCP bridge (plan11): its turns have its
      // own tools alone, so nothing of UCCH's -- no host callback -- runs
      // inside its process tree with the pilot's login beside it.
      const bridged = provider === "claude" || provider === "codex";
      const role = input.sealed || input.subagent || !this.messaging ? null : (input.role ?? null);
      const orchestrating = role === "orchestrator";
      if (orchestrating && provider === "antigravity") throw new Error("The Orchestrator does not run on Antigravity: pick another harness.");
      const offersSubagents = bridged || provider === "omp" ? this.#subagents !== null && !orchestrating && !input.subagent && !input.sealed && !this.options.delegation?.modeOf(input.threadId) && (stored ? stored.tools.subagents : true) : false;
      const ompTools = !bridged || input.sealed || orchestrating ? false : stored ? stored.tools.omp : input.agentSettings?.ompBridge.enabled === true;
      // Interactive widgets: taught in the instructions (the fence works on
      // every harness), and `show_widget` on the bridge. Not for a
      // subagent, whose answer goes to its parent rather than the reader.
      const widgets = !input.subagent && !input.sealed && (stored ? stored.tools.widgets : widgetsOn(input.agentSettings));
      const messaging = provider !== "antigravity" && Boolean(this.messaging) && !input.sealed && (stored ? stored.tools.messaging : true);
      // A run's tools (plan15 L2), on its own thread and its subagents', whatever the session started with.
      // Each a lookup of its own, asked together with the ones below.
      const runToolsReady = bridged && !input.sealed && !input.evaluator && this.options.runs
        ? this.options.runs.isRunThread(input.threadId).catch(() => false)
        : false;
      const envOfferedReady = provider !== "antigravity" && !input.sealed && !input.readOnly && input.mode !== "research"
        ? this.#envOffered(input.projectId, input.threadId)
        : false;
      // Hidden output (plan12): the tools on the bridge, with the hook that
      // fills the store. A session from before them stays without both.
      const outputTools = bridged && Boolean(this.options.outputs) && !input.sealed && (stored ? stored.tools.outputs === true : true);
      const hookCapturesReady = outputTools && !stored ? this.#hookCaptures(input.ownerId, provider, input.profile, input.workspace) : false;
      const evaluatorTools = bridged && Boolean(input.evaluator);
      // The workspace's knowledge: the tools on the bridge (OMP's host
      // tools), and the catalog beside their guide. A session keeps the
      // tool list it started with.
      const knowledgeTools = provider !== "antigravity" && Boolean(this.options.knowledgeTools) && !input.sealed && (stored ? stored.tools.knowledge === true : true);
      const workspaceKnowledgeReady =
        knowledgeTools && this.options.knowledgeCatalog
          ? this.options.knowledgeCatalog.forProject(input.projectId).catch((error: unknown) => {
              this.onError(error);
              return null;
            })
          : null;
      // The code index (plan7 §5): on the bridge, or OMP's host tools. A
      // resumed session keeps the tool list it started with; a new one gets
      // the tools when its project's index serves.
      const codeIndex = this.options.codeIndex;
      const codeReady: Promise<{ on: boolean; map: string | null }> = input.sealed || provider === "antigravity"
        ? Promise.resolve({ on: false, map: null })
        : stored
          ? stored.tools.codeIndex === true && codeIndex
            ? codeIndex.workspaceMap(input.projectId).catch(() => null).then((map) => ({ on: true, map }))
            : Promise.resolve({ on: false, map: null })
          : this.#codeIndexFor(input.projectId, provider);
      // The shared browser, on the bridge: a resumed session keeps the tool
      // list it started with, so one from before the browser stays without.
      const browserTools = bridged && !input.sealed && (input.evaluator ? input.evaluator.browser && this.#browserOn(input.agentSettings) : stored ? stored.tools.browser === true : this.#browserOn(input.agentSettings));
      // Codex lists every MCP tool it is given on every request, so a thread
      // that has not used the browser is handed `browser_open` alone; the
      // bridge lists the rest once it succeeds. Claude Code already keeps
      // bridge tools behind ToolSearch until asked for, so it gets them all.
      // A dev server to check is reason enough to have them all from the start.
      const browserOfferReady = !browserTools
        ? false as const
        : provider === "codex" && !input.preview
          ? this.#browserToolset(input.agentSettings, input.threadId)
          : "full" as const;
      // The owner's enabled skills: the catalog, and `use_skill` on the
      // bridge or among OMP's host tools. Not for a sealed turn, nor in the
      // Skills project.
      const skillChat = await this.#isSkillsProject(input.projectId);
      const skillsReady = input.sealed || skillChat || provider === "antigravity" ? null : this.#skillsFor(input.ownerId, input.threadId, input.turnId);
      const [knowledge, workspaceKnowledge, code, browserOffer, skills, runTools, envTools, hookCaptures] = await Promise.all([
        workspaceReady,
        workspaceKnowledgeReady,
        codeReady,
        browserOfferReady,
        skillsReady,
        runToolsReady,
        // The project's variables: offered whenever it has some, whatever the
        // session started with, since they may be added in the middle of one.
        envOfferedReady,
        hookCapturesReady,
      ]);
      // A resumed session keeps the tool list it started with: one that
      // started without skills gets them in its next session.
      const skillTools = !input.sealed && (stored ? stored.tools.skills === true : skills !== null);
      const codeIndexTools = code.on;
      if (codeIndexTools && !input.prepare) await this.#tagCodeIndexTurn(input.turnId);
      // Pictures through the bridge for Claude Code alone: Codex draws with
      // its subscription's own image generation (codex-images.ts).
      const imageTools = provider === "claude" && Boolean(this.#images) && !input.sealed && !input.readOnly;
      const checkHooks = bridged && (input.prepare ? input.prepare.checks : this.#checks.has(input.turnId));
      if (bridged && (checkHooks || outputTools || ompTools || offersSubagents || widgets || messaging || knowledgeTools || browserTools || codeIndexTools || imageTools || skillTools || runTools || evaluatorTools || envTools || role)) {
        bridge = await this.#openBridge(provider, input, { omp: ompTools, subagents: offersSubagents, widgets, messaging, knowledge: knowledgeTools, codeIndex: codeIndexTools, browser: browserOffer, images: imageTools, skills: skillTools, outputs: outputTools, runs: runTools, evaluator: evaluatorTools, env: envTools, role });
      }
      // Where no hook stores the CLI's large output, the model is told of the
      // wrapper that does. Kept with the session, as its instructions are.
      const captureWrapper =
        outputTools && Boolean(bridge) && (stored ? stored.tools.captureWrapper === true : !hookCaptures);
      // UCCH's rules, the guides for the tools this turn really has, and the
      // runtime info (`cli-instructions.ts`). Logged part by part, as the
      // native loop logs its prompt, so the thread says exactly what the
      // CLI was handed on top of the message. Claude Code and Codex are
      // handed their session's fixed text (`planSessionPrefix`); OMP its
      // every turn.
      const build = {
        workspace: input.workspace,
        model: input.model,
        effort,
        knowledge,
        mode: input.mode,
        planDraft: input.readOnly === true && !input.sealed && !input.evaluator,
        subagent: input.subagent === true,
        role,
        bridge: bridge ? { omp: bridge.omp } : null,
        offersSubagents,
        messaging,
        widgets,
        knowledgeTools,
        workspaceKnowledge,
        codeIndexTools,
        codeIndexMap: code.map,
        // OMP has it among its host tools; Claude Code on the bridge.
        imageTools: provider === "omp" ? Boolean(this.#images) && !input.sealed : imageTools && Boolean(bridge),
        // Whether it can look at what it built (`VISUAL_CHECK_RULES`).
        browserTools: !input.sealed && (provider === "omp" ? this.#browserOn(input.agentSettings) : Boolean(browserTools && bridge)),
        // OMP has `use_skill` among its host tools; Claude Code and Codex on the bridge.
        skillTools: provider === "omp" ? skills !== null : skillTools && Boolean(bridge),
        skills: skills?.catalog ?? null,
        envTools: envTools && (provider === "omp" || Boolean(bridge)),
        ...(skillChat ? { skillChat: true } : {}),
        outputTools: outputTools && Boolean(bridge),
        captureWrapper,
        threadId: input.threadId,
        // OMP has the browser as host tools; Claude Code and Codex on the bridge.
        preview: input.preview
          ? previewNote(input.preview, !input.sealed && (provider === "omp" ? this.#browserOn(input.agentSettings) : Boolean(browserTools && bridge)))
          : null,
      };
      let instructions: string | null;
      let injected: { source: "system_prompt" | "project_context" | "omp_bridge"; content: string }[];
      let prefix: SessionPrefix | null = null;
      let text = input.text;
      if (session) {
        const plan = planSessionPrefix({
          stored: kept?.sessionPrefix ?? null,
          resumeToken: input.resumeToken,
          build: { ...build, provider: session },
          tools: { omp: ompTools, subagents: offersSubagents, messaging, widgets, ...(browserTools ? { browser: true } : {}), ...(knowledgeTools ? { knowledge: true } : {}), ...(codeIndexTools ? { codeIndex: true } : {}), ...(skillTools ? { skills: true } : {}), ...(outputTools ? { outputs: true } : {}), ...(captureWrapper ? { captureWrapper: true } : {}) },
        });
        instructions = plan.instructions;
        injected = input.compaction ? [] : plan.injected;
        if (plan.messagePrefix && !input.compaction) text = `${plan.messagePrefix}\n\n${input.text}`;
        // A compaction tells the session nothing new: the notes it last saw stay the ones to diff from.
        prefix =
          input.compaction && stored
            ? { ...plan.prefix, knowledge: stored.knowledge, knowledgeSha256: stored.knowledgeSha256, workspaceKnowledge: stored.workspaceKnowledge ?? null, preview: stored.preview ?? null, ...(stored.skills !== undefined ? { skills: stored.skills } : {}) }
            : plan.prefix;
      } else if (provider === "antigravity" && input.resumeToken) {
        // A resumed Antigravity session already holds what it was first handed.
        instructions = null;
        injected = [];
      } else {
        ({ instructions, injected } = assembleCliInstructions({ ...build, provider, fresh: true }));
      }
      if (injected.length > 0) {
        await input.append(injected.map((part) => ({ type: "context.injected" as const, threadId: input.threadId, ...part })));
      }
      // The mode's tools and rules (solution §3.7); the guard hook reads it
      // too, to keep a documentation turn's writes under docs/.
      const preset: OmpPreset = input.mode === "research" || input.mode === "documentation" ? input.mode : "standard";
      const resolved = await this.options.providers.resolve(input.ownerId, provider, {
        launchCwd: input.workspace,
        ...(openrouterKey ? { openrouterKey, ompPreset: preset } : {}),
        ...(input.profile ? { profile: input.profile } : {}),
      });
      // An Orchestrator has no tool that changes anything: what it has left runs unasked.
      const permissionMode = orchestrating && provider !== "omp" ? "normal" : input.readOnly ? "strict" : this.#modeFor(input.threadId, input.owner);
      let omp: OmpRunFiles | undefined;
      let host: Pick<ProviderRunInput, "hostTools" | "onHostToolCall"> = {};
      if (provider === "omp") {
        const providers = this.options.providers;
        const browserOn = !input.sealed && this.#browserOn(input.agentSettings);
        const hostTools = input.sealed ? [] : [
          ...hostToolSchemas(orchestrating ? "readonly" : preset, { ...this.options.registry, role, widgets, browser: browserOn, ...(this.messaging ? { coordination: (name, args, ctx) => this.#coordinate(name, args, ctx) } : {}), ...(this.#knowledge ? { knowledge: this.#knowledge } : {}), ...(this.#database ? { database: this.#database } : {}), ...(codeIndexTools && this.#codeIndex ? { codeIndex: this.#codeIndex } : {}), ...(this.#images ? { images: this.#images } : {}), ...(skills ? { skills: skills.load } : {}), ...(envTools && this.#env ? { env: this.#env } : {}) }),
          ...(offersSubagents ? [UCCH_AGENT_HOST_TOOL] : []),
        ];
        // The session's bank and the ones it may recall, under the subject that pays.
        const memory = input.agentSettings?.memory ?? DEFAULT_OMP_SETTINGS.memory;
        if (memory.enabled && !input.sealed) recall = await this.#openMemory(input, input.turnId, input.text);
        const written = await writeOmpOverlay(providers.ompRunDir(input.ownerId), input.turnId, {
          // Every model role is the turn's model until the workspace picks
          // its own (OM8.1): a role left unnamed is the repository's to set.
          settings: {
            ...DEFAULT_OMP_SETTINGS,
            models: input.model ? { default: input.model } : {},
            isolatedFanOut: !input.sealed && (input.agentSettings?.isolatedFanOut.enabled ?? false),
            memory: input.sealed ? { ...memory, enabled: false } : memory,
          },
          ...(recall ? { memoryDbPath: recall.path } : {}),
          preset: input.sealed || orchestrating ? "review" : preset,
          permissionMode,
          // A trusted project keeps its debugger (§0.3); its LSP is the argv's.
          trusted: input.trusted === true,
          workersPerTurn: this.options.ompWorkersPerTurn ?? 4,
          // OMP's own search needs a search provider's key, and its
          // environment carries the OpenRouter key alone (solution §3.3).
          webSearch: false,
          hostTools: hostTools.map((tool) => tool.name),
        });
        overlay = written;
        omp = {
          overlayPath: written.path,
          sessionDir: providers.ompSessionDir(input.ownerId, input.projectId),
          guardHookPath: providers.ompGuardHook(input.ownerId),
          trusted: input.trusted === true,
          contextThreshold: written.contextThreshold,
        };
        host = {
          hostTools,
          onHostToolCall: (call, signal) =>
            [UCCH_AGENT_TOOL, "ucch_sessions", "ucch_session_read", "ucch_message", "ucch_inbox", "ucch_agent_status", "ucch_agent_cancel", ...ORCHESTRATOR_TOOLS, STAFF_REPORT_TOOL].includes(call.toolName) && hostTools.some((tool) => tool.name === call.toolName)
              ? this.#coordinate(call.toolName, call.arguments, { threadId: input.threadId, turnId: input.turnId, toolUseId: call.toolCallId, signal })
              : this.#runHostTool(call, signal, {
              ...input,
              preset,
              advertised: new Set(hostTools.map((tool) => tool.name)),
              apiKey: openrouterKey!,
              browser: browserOn,
              ...(skills ? { skills: skills.load } : {}),
            }),
        };
      }
      await resolved.provider.prepare?.(resolved.ctx(input.workspace)).catch(this.onError);
      observePhase(provider, "cli_setup", setupBegan);
      const spawnedAt = performance.now();
      let heard = false;
      let thought = false;
      let spoke = false;
      const launch: ProviderRunInput = {
        ctx: withCaptureEnv(resolved.ctx(input.workspace, { threadId: input.threadId }), bridge?.captureEnv),
        ...(input.subagentId ? { subagentId: input.subagentId } : {}),
        ...(input.subagentHandle ? { subagentHandle: input.subagentHandle } : {}),
        prompt: text,
        ...(input.images?.length ? { images: input.images } : {}),
        ...(previous?.cacheTtlMs ? { cacheTtlMs: previous.cacheTtlMs } : {}),
        projectId: input.projectId,
        threadId: input.threadId,
        turnId: input.turnId,
        ...(input.resumeToken ? { resumeToken: input.resumeToken } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(effort ? { effort } : {}),
        permissionMode,
        ...(input.readOnly ? { readOnly: true } : {}),
        ...(orchestrating ? { noShell: true } : {}),
        ...(input.noWeb ? { noWeb: true } : {}),
        ...(input.readDirs?.length ? { readDirs: input.readDirs } : {}),
        ...(instructions ? { instructions } : {}),
        ...(omp ? { omp } : {}),
        ...(bridge?.mcpConfigPath ? { mcpConfigPath: bridge.mcpConfigPath } : {}),
        ...(bridge?.codexMcp ? { codexMcp: bridge.codexMcp } : {}),
        ...(bridge?.captureHook ? { captureHook: bridge.captureHook } : {}),
        ...(bridge?.doneHook ? { doneHook: bridge.doneHook } : {}),
        ...host,
      };
      // OMP's tools on the bridge open files of their own for each turn: never shared.
      const key = !bridge?.omp && resolved.provider.warm && resolved.provider.launchKey
        ? createHash("sha256").update(`${resolved.provider.launchKey(launch)}\n${bridge?.config ?? ""}`).digest("hex")
        : null;
      if (input.prepare) {
        if (!key) return;
        const waiting = resolved.provider.warm!(launch);
        const held = bridge;
        // Its files and token are the entry's now, not this call's to free.
        bridge = null;
        input.prepare.keep({
          key,
          run: waiting,
          extra: held,
          dispose: async () => {
            await waiting.dispose();
            await held?.dispose();
          },
        });
        return;
      }
      const ready = (await this.#warm?.claim(input.threadId, key ?? "")) ?? null;
      if (ready) {
        ready.extra?.activate(input.turnId);
        const started = ready.run.start(launch);
        // What the turn set up for itself goes, or the entry's does when its process had just ended.
        const unused = started ? bridge : ready.extra;
        if (started) {
          run = started;
          bridge = ready.extra;
        }
        await unused?.dispose().catch(this.onError);
      }
      const start = run ? "warm" : "cold";
      run ??= resolved.provider.run(launch);
      this.#cliRuns.add(run);
      this.#cliRunOwners.set(run, { ownerId: input.ownerId, provider });
      this.#cliByThread.set(input.threadId, run);
      // Steered while the turn was queued: the run takes them now.
      void this.#steerLive(input.threadId).catch(this.onError);

      // The stop button is SIGINT: the CLI ends the turn and records what
      // it managed. SIGTERM would strand the turn unfinished (see `killAll`).
      const current = run;
      const onAbort = () => void current.interrupt().catch(this.onError);
      input.signal.addEventListener("abort", onAbort, { once: true });
      if (input.signal.aborted) onAbort();

      // Prompts the harness answered itself never reach the log: the CLI
      // asked because its own mode is coarser than the account's, not
      // because a person needs to see anything.
      const autoAnswered = new Set<string>();
      const open = new Set<string>();
      this.#cliPrompts.set(input.threadId, open);
      // The turn's final answer, for end-of-turn retention (OM7.2).
      let answer: string | null = null;
      let completed = false;
      // The session the CLI named, for the prefix kept with it; and whether
      // Codex compacted it mid-turn, which drops its instructions.
      let sessionId: string | null = null;
      let codexCompacted = false;
      let firstReading = true;
      const startedAt = Date.now();
      try {
        for await (const event of run.events) {
          if (!heard) {
            heard = true;
            observePhase(provider, "first_event", spawnedAt);
            if (input.sentAt !== undefined) startSeconds.observe({ provider, start }, (performance.now() - input.sentAt) / 1000);
          }
          if (!spoke && (event.type === "agent.text_delta" || event.type === "agent.message")) {
            spoke = true;
            observePhase(provider, "first_text", spawnedAt);
            if (input.sentAt !== undefined) firstOutputSeconds.observe({ provider, start, first: "text" }, (performance.now() - input.sentAt) / 1000);
          }
          if (!thought && !spoke && event.type === "agent.thinking_delta") {
            thought = true;
            if (input.sentAt !== undefined) firstOutputSeconds.observe({ provider, start, first: "thinking" }, (performance.now() - input.sentAt) / 1000);
          }
          if (event.type === "agent.message") answer = messageText(event.content) ?? answer;
          else if (event.type === "agent.turn_completed") completed = true;
          else if (event.type === "agent.session_started") {
            sessionId = event.sessionId;
            // Kept as soon as the session is named, before the turn's end
            // goes out: a message sent the moment it does reads it.
            if (prefix) await this.#keepPrefix(input.threadId, { ...prefix, sessionId });
          }
          else if (event.type === "context.injected" && event.source === "compaction" && provider === "codex") codexCompacted = true;
          else if (event.type === "context.usage" && firstReading) {
            firstReading = false;
            // A resumed session's first call that read nothing from a cache
            // that should have been warm: the prefix moved (plan2 §2.2). The
            // operator's signal, as the native loop's canary is.
            const warmUntil = previous?.cacheExpiresAt ? Date.parse(previous.cacheExpiresAt) : NaN;
            if (input.resumeToken && event.cacheHitRatio === 0 && warmUntil > startedAt) {
              this.onError(
                new Error(
                  `prompt cache missed on the first call of resumed ${provider} turn ${input.turnId} ` +
                    `(thread ${input.threadId}, prefix sha256 ${prefix?.sha256 ?? "none"}): it should have been warm until ` +
                    `${new Date(warmUntil).toISOString()} -- the session's prefix or tools changed`,
                ),
              );
            }
          }
          if (
            event.type === "agent.permission_requested" &&
            input.sealed &&
            current.answerPermission?.(event.requestId, { behavior: "deny", message: READ_ONLY_DENIAL })
          ) {
            autoAnswered.add(event.requestId);
            continue;
          }
          if (event.type === "agent.permission_requested") {
            const mode = this.#modeFor(input.threadId, input.owner);
            const needsPerson =
              provider === "omp"
                ? ompPromptNeedsPerson(mode, event.toolName, event.input)
                : provider === "antigravity"
                  ? antigravityPromptNeedsPerson(mode, event.input)
                  : claudePromptNeedsPerson(mode, event.toolName, event.input);
            if (
              !needsPerson &&
              current.answerPermission?.(event.requestId, { behavior: "allow" })
            ) {
              autoAnswered.add(event.requestId);
              continue;
            }
            open.add(event.requestId);
          } else if (event.type === "agent.permission_resolved") {
            open.delete(event.requestId);
            if (autoAnswered.delete(event.requestId)) continue;
          }
          if (isTransient(event.type)) {
            // Not awaited, like the loop's `publish`: a token is not worth
            // holding the stream for.
            void input.append([event]).catch(this.onError);
          } else if (event.type === "agent.turn_completed" && input.researched) {
            await input.append([withResearchUsage(event, input.researched)]);
          } else {
            await input.append([event]);
          }
        }
      } finally {
        input.signal.removeEventListener("abort", onAbort);
        if (this.#cliPrompts.get(input.threadId) === open) this.#cliPrompts.delete(input.threadId);
      }
      // The prefix, kept with the session it was handed to: the next turn
      // that resumes it hands it the same bytes.
      // Again only when it changed after that: no session named, or Codex
      // compacted mid-turn and dropped the instructions with its history.
      const keptSession = sessionId ?? input.resumeToken;
      if (prefix && keptSession && (sessionId === null || codexCompacted)) {
        await this.#keepPrefix(input.threadId, { ...prefix, sessionId: keptSession, resend: prefix.resend === true || codexCompacted });
      }
      const memory = input.agentSettings?.memory;
      if (provider !== "omp" && !input.compaction && !input.sealed && completed && answer && memory?.enabled && memory.retainCliTurns) {
        // After the turn, on a slot of its own: the thread never waits on it.
        void this.#retainAnswer({ ...input, answer }).catch(this.onError);
      }
    } finally {
      if (run) {
        this.#cliRuns.delete(run);
        this.#cliRunOwners.delete(run);
        if (this.#cliByThread.get(input.threadId) === run) this.#cliByThread.delete(input.threadId);
      }
      // The events end when the process has exited, so nothing reads the
      // overlay any more. A failure to delete it is the operator's to hear.
      await overlay?.dispose().catch(this.onError);
      await bridge?.dispose().catch(this.onError);
      await recall?.close();
    }
  }

  /** A session's prefix, kept with its thread (`threads.session_prefix`). */
  async #keepPrefix(threadId: string, prefix: SessionPrefix): Promise<void> {
    // Never the turn's failure: a prefix not kept is only a cache missed.
    try {
      await this.db.update(threads).set({ sessionPrefix: prefix }).where(eq(threads.id, threadId));
    } catch (error) {
      this.onError(error);
    }
  }

  /**
   * The bank file a run names in its overlay: the session's working bank
   * (`SessionMemory`), or without one the project's single bank. Closed
   * once the run's process has exited.
   */
  async #openMemory(input: { ownerId: string; projectId: string; threadId: string }, key: string, text: string): Promise<OpenedMemory> {
    const providers = this.options.providers!;
    if (!this.options.memory) return { path: providers.ompMemoryDb(input.ownerId, input.projectId), close: async () => {} };
    return this.options.memory.open({
      subject: input.ownerId,
      bank: { projectId: input.projectId, threadId: input.threadId },
      runDir: providers.ompRunDir(input.ownerId),
      key,
      text,
    });
  }

  /**
   * End-of-turn retention (solution §7.3, OM7.2): a Claude Code or Codex
   * turn's final answer read by OMP's `smol` role with only the `retain`
   * tool, under an overlay naming the project's bank, so a decision made in
   * one provider's thread is recalled in another's. Billed to the
   * OpenRouter key, on an OMP slot; nothing without a key.
   */
  async #retainAnswer(input: {
    ownerId: string;
    owner: { openrouterKeyEncrypted: string | null; defaultModel: string | null };
    projectId: string;
    threadId: string;
    workspace: string;
    agentSettings?: WorkspaceAgentSettings;
    answer: string;
  }): Promise<void> {
    const providers = this.options.providers;
    if (!providers) return;
    let openrouterKey: string;
    try {
      openrouterKey = this.#decryptKey(input.owner.openrouterKeyEncrypted);
    } catch {
      return;
    }
    const release = await this.#scheduler.acquire({ ownerId: input.ownerId, kind: "omp", threadId: input.threadId });
    let overlay: { dispose(): Promise<void> } | undefined;
    let recall: OpenedMemory | undefined;
    try {
      const resolved = await providers.resolve(input.ownerId, "omp", { openrouterKey, ompPreset: "standard" });
      const omp = resolved.provider as Partial<BriefAsker>;
      if (!omp.ask) return;
      recall = await this.#openMemory(input, `retain-${randomUUID()}`, input.answer);
      const written = await writeOmpOverlay(providers.ompRunDir(input.ownerId), randomUUID(), {
        settings: {
          ...DEFAULT_OMP_SETTINGS,
          models: { default: resolveModel(undefined, input.owner.defaultModel, this.options.defaultModel) },
          memory: input.agentSettings?.memory ?? DEFAULT_OMP_SETTINGS.memory,
        },
        memoryDbPath: recall.path,
        memoryToolsOnly: true,
        preset: "standard",
        // Nobody to ask, and `retain` is its only tool, so untrusted always.
        permissionMode: "allow_all",
        trusted: false,
        workersPerTurn: 1,
        webSearch: false,
        hostTools: [],
      });
      overlay = written;
      await omp.ask({
        ctx: resolved.ctx(input.workspace),
        omp: { overlayPath: written.path, guardHookPath: providers.ompGuardHook(input.ownerId) },
        prompt: RETAIN_PROMPT,
        stdin: retainStdin(input.answer),
        model: "@smol",
        tools: ["retain"],
      });
    } finally {
      release();
      await overlay?.dispose().catch(this.onError);
      await recall?.close();
    }
  }

  /**
   * Whether this CLI's own hook stores large output (plan12 Phase 3). The
   * first answer takes a short run of the CLI, which no message waits for:
   * until it is in, the turn is told of the wrapper, which does no harm
   * beside a hook.
   */
  async #hookCaptures(ownerId: string, provider: Exclude<ProviderId, "native">, profile: ProfileRef | null | undefined, workspace: string): Promise<boolean> {
    try {
      const resolved = await this.options.providers?.resolve(ownerId, provider, profile ? { profile } : {});
      const asked = resolved?.provider.capturesOutput?.(resolved.ctx(workspace));
      if (!asked) return false;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), HOOK_PROBE_WAIT_MS); });
      return await Promise.race([asked.catch(() => false), late]).finally(() => clearTimeout(timer));
    } catch (error) {
      this.onError(error);
      return false;
    }
  }

  /**
   * The OMP bridge for one Claude Code or Codex turn (solution §10.3): its
   * overlay, a scheduler token, and the MCP config that hands both to the
   * bridge, with the OpenRouter key its calls are billed to -- Claude
   * Code's `--mcp-config` file, or for Codex the `-c` flags and the 0600
   * file they name. Disposing deletes the files and revokes the token; a
   * bridge still running then gets no slot.
   *
   * Null -- the turn runs without the bridge -- when the server has no
   * bridge, or there is no key to bill it to: the tools are an extra, and
   * the CLI is on its subscription whether they are there or not.
   */
  async #openBridge(
    provider: "claude" | "codex",
    input: {
      ownerId: string;
      owner: { openrouterKeyEncrypted: string | null; defaultModel: string | null };
      profile?: ProfileRef | null;
      projectId: string;
      threadId: string;
      turnId: string;
      workspace: string;
      agentSettings?: WorkspaceAgentSettings;
      trusted?: boolean;
      prepare?: { checks: boolean };
    },
    /** What the bridge carries: OMP's tools (the workspace's bridge), `ucch_agent`, `show_widget`, in any mix. */
    offer: { omp: boolean; subagents: boolean; widgets?: boolean; messaging?: boolean; knowledge?: boolean; codeIndex?: boolean; browser?: boolean | "entry" | "full"; images?: boolean; skills?: boolean; outputs?: boolean; runs?: boolean; evaluator?: boolean; env?: boolean; role?: SessionRole | null },
  ): Promise<OpenedBridge | null> {
    const options = this.options.ompBridge;
    const providers = this.options.providers;
    if (!options || !providers) return null;
    // OMP's tools need the key their calls bill; without one the bridge
    // can still carry `ucch_agent`.
    let openrouterKey: string | null = null;
    if (offer.omp) {
      try {
        openrouterKey = this.#decryptKey(input.owner.openrouterKeyEncrypted);
      } catch {
        openrouterKey = null;
      }
    }
    const checkHooks = input.prepare ? input.prepare.checks : this.#checks.has(input.turnId);
    if (!checkHooks && !openrouterKey && !offer.subagents && !offer.widgets && !offer.messaging && !offer.knowledge && !offer.browser && !offer.codeIndex && !offer.images && !offer.skills && !offer.outputs && !offer.runs && !offer.role) return null;
    // A bridge for `ucch_agent` alone is offered to every Claude Code and
    // Codex turn, so a server without the bundle must not hand the CLI an
    // MCP server it cannot start.
    if (!openrouterKey && !(await stat(options.bin).then((file) => file.isFile(), () => false))) return null;
    const memory = input.agentSettings?.memory ?? DEFAULT_OMP_SETTINGS.memory;
    const disposers: (() => Promise<void> | void)[] = [];
    const dispose = async () => {
      for (const step of disposers.splice(0).reverse()) await step();
    };
    try {
      const recall = openrouterKey && memory.enabled ? await this.#openMemory(input, `bridge-${input.turnId}`, "") : null;
      if (recall) disposers.push(() => recall.close());
      const overlay = !openrouterKey ? null : await writeOmpOverlay(providers.ompRunDir(input.ownerId), `bridge-${input.turnId}`, {
        // Each call names a role (`@smol`, `@slow`); every role is the
        // account's OpenRouter model until the workspace picks its own.
        settings: {
          ...DEFAULT_OMP_SETTINGS,
          models: { default: resolveModel(undefined, input.owner.defaultModel, this.options.defaultModel) },
          memory,
        },
        // The project's bank, as its OMP turns have it (OM7.2).
        ...(recall ? { memoryDbPath: recall.path, memoryToolsOnly: true } : {}),
        preset: "standard",
        // A bridge call has no one to ask: its `omp` runs headless, under
        // `--approval-mode yolo`. The person is asked by Claude Code, about
        // the bridge tool itself (`claudePromptNeedsPerson`), before the
        // call starts.
        permissionMode: "allow_all",
        // As the project is: a trusted one's calls get `lsp` and `debug`.
        trusted: input.trusted === true,
        // A call is one tool call of a turn, not a turn: two subagents.
        workersPerTurn: 2,
        webSearch: false,
      });
      if (overlay) disposers.push(() => overlay.dispose());
      const reserved = input.prepare ? options.leases.reserve?.({ ownerId: input.ownerId, threadId: input.threadId }) : undefined;
      if (input.prepare && !reserved) throw new Error("a waiting agent needs a token that is not live yet");
      const lease = reserved ?? options.leases.register({ ownerId: input.ownerId, threadId: input.threadId, turnId: input.turnId });
      const activate = (turnId: string) => reserved?.activate(turnId);
      disposers.push(() => lease.revoke());
      const server = bridgeServer({
        node: process.execPath,
        bridgeBin: options.bin,
        ompBin: options.ompBin,
        omp:
          overlay && openrouterKey
            ? { agentDir: providers.ompAgentDir(input.ownerId), overlay: overlay.path, openrouterKey }
            : null,
        subagents: offer.subagents,
        messaging: offer.messaging === true,
        knowledge: offer.knowledge === true,
        codeIndex: offer.codeIndex === true,
        images: offer.images === true,
        skills: offer.skills === true,
        env: offer.env === true,
        outputs: offer.outputs === true,
        runs: offer.runs === true,
        evaluator: offer.evaluator === true,
        role: offer.role ?? null,
        widgets: offer.widgets === true,
        browser: offer.browser === true ? "full" : (offer.browser ?? false),
        worktree: input.workspace,
        schedulerSock: options.socket,
        token: lease.token,
        maxSeconds: options.maxSeconds,
        trusted: input.trusted === true,
        memory: Boolean(overlay) && memory.enabled,
      });
      const config = JSON.stringify({ ...server, env: { ...server.env, UCCH_BRIDGE_TOKEN: "" } });
      const runDir = providers.cliRunDir(input.ownerId, provider, input.profile);
      // The capture hook and wrapper (plan12 Phase 3), bundled beside the
      // bridge. Only with the tools that read an output back.
      let capture: Pick<ProviderRunInput, "captureHook"> & { captureEnv?: Record<string, string> } = {};
      if (offer.outputs || checkHooks) {
        const dist = dirname(options.bin);
        const env = await writeCaptureEnv(runDir, input.turnId, server);
        disposers.push(() => env.dispose());
        capture = {
          ...(offer.outputs ? { captureHook: { command: hookCommand(join(dist, "ucch-capture-hook.mjs")) } } : {}),
          ...(checkHooks ? { doneHook: { command: hookCommand(join(dist, "done-hook.mjs")) } } : {}),
          captureEnv: { UCCH_BRIDGE_ENV_FILE: env.path, PATH: join(dist, "bin") },
        };
      }
      if (provider === "codex") {
        const codex = await writeCodexBridge(runDir, input.turnId, server, options.maxSeconds, offer.subagents);
        disposers.push(() => codex.dispose());
        return { codexMcp: codex.mcp, ...capture, omp: Boolean(overlay), config, activate, dispose };
      }
      const file = await writeClaudeMcpConfig(runDir, input.turnId, server);
      disposers.push(() => file.dispose());
      return { mcpConfigPath: file.path, ...capture, omp: Boolean(overlay), config, activate, dispose };
    } catch (error) {
      await dispose().catch(this.onError);
      throw error;
    }
  }

  /**
   * An OMP turn's `ucch_agent` call: a subagent on whichever harness its
   * model routes to (`SubagentRunner`), its answer the tool's result. OMP
   * names the call, so its card goes under it with no matching.
   */
  async #hostSubagent(
    call: HostToolCall,
    signal: AbortSignal,
    input: { ownerId: string; threadId: string; turnId: string },
  ): Promise<HostToolResult> {
    const args = call.arguments;
    const task = typeof args.task === "string" ? args.task : "";
    if (!this.#subagents || !task.trim()) {
      return { content: this.#subagents ? "ucch_agent needs a task" : "this server does not run subagents", isError: true };
    }
    const outcome = await this.#subagents.spawn(
      input.threadId,
      input.ownerId,
      {
        description: typeof args.description === "string" && args.description.trim() ? args.description.trim().slice(0, 200) : "Subagent",
        task,
        background: args.background === true,
        ...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
        ...(typeof args.server === "string" && args.server.trim() ? { server: args.server.trim().slice(0, 100) } : {}),
      },
      signal,
      { turnId: input.turnId, toolUseId: call.toolCallId },
    );
    return "text" in outcome
      ? { content: outcome.text || "(the subagent finished without a reply)", isError: false }
      : { content: `ucch_agent: ${outcome.error}`, isError: true };
  }

  /**
   * One call an OMP turn made to a host tool (solution §3.7), run by
   * `runTool` exactly as a native turn runs it: the preset's tool, its
   * arguments repaired and checked, the thread's approval gate, a deadline,
   * and the executor's confinement to the worktree. What the tool emits --
   * a changed file, an upload, a document -- lands on the thread as a native
   * turn's would. The call's own `agent.tool_use` / `agent.tool_result` come
   * from OMP's frames, not from here.
   *
   * `signal` is OMP's cancel; the turn's stop button reaches the tool too.
   */
  async #runHostTool(
    call: HostToolCall,
    signal: AbortSignal,
    input: {
      threadId: string;
      turnId: string;
      projectId: string;
      workspace: string;
      model: string | undefined;
      owner: { agentPermissionMode: string | null };
      signal: AbortSignal;
      append: (events: readonly DomainEvent[]) => Promise<unknown>;
      preset: OmpPreset;
      advertised: ReadonlySet<string>;
      apiKey: string;
      /** The browser tools were advertised: the registry must offer them too, or `runTool` cannot find them. */
      browser?: boolean;
      /** `use_skill` was advertised: the owner's skills, bound the same way. */
      skills?: RegistryOptions["skills"];
    },
  ): Promise<HostToolResult> {
    // OMP only calls what it was offered; this keeps it so if it ever does not.
    if (!input.advertised.has(call.toolName)) {
      return { content: `There is no host tool called ${JSON.stringify(call.toolName)}.`, isError: true };
    }
    const turnSignal = AbortSignal.any([input.signal, signal]);
    const model = input.model ?? this.options.defaultModel;
    const outcome = await runTool(
      { id: call.toolCallId, type: "function", function: { name: call.toolName, arguments: JSON.stringify(call.arguments) } },
      {
        projectId: input.projectId,
        threadId: input.threadId,
        turnId: input.turnId,
        apiKey: input.apiKey,
        model,
        searchModel: this.options.searchModel,
        preset: input.preset,
        registry: {
          ...this.options.registry,
          browser: input.browser === true,
          ...(this.#knowledge ? { knowledge: this.#knowledge } : {}),
          ...(this.#database ? { database: this.#database } : {}),
          // Only what was advertised runs (checked above), so binding it here offers nothing new.
          ...(this.#codeIndex ? { codeIndex: this.#codeIndex } : {}),
          ...(this.#images ? { images: this.#images } : {}),
          ...(input.skills ? { skills: input.skills } : {}),
          ...(this.#env ? { env: this.#env } : {}),
        },
        ...(input.browser ? { browser: this.#browserFor(input.projectId, input.threadId, input.workspace) } : {}),
        executor: new RoutedExecutor(input.workspace, {
          heavyJobs: this.options.heavyJobs,
          wrapArgv: this.options.wrapArgv,
          pathPrefix: () => this.options.runtimePath?.(input.workspace) ?? null,
          extraEnv: () => this.options.runtimeEnv?.(input.workspace, input.threadId) ?? null,
        }),
        complete: streamCompletion,
        signal: turnSignal,
        ...(this.options.uploads ? { uploads: this.options.uploads } : {}),
        // The pipelines' backends, bound to this turn's key inside runTool.
        ...(input.preset === "research" ? { mode: "research" as const, research: this.options.research } : {}),
        ...(input.preset === "documentation" ? { mode: "documentation" as const, documents: this.options.documents } : {}),
        approve: (request) =>
          this.#approveNative({
            threadId: input.threadId,
            turnId: input.turnId,
            owner: input.owner,
            request,
            signal: turnSignal,
            append: input.append,
          }),
        append: async (events) => {
          await input.append(events);
        },
      },
    );
    return { content: outcome.content, isError: outcome.isError, ...(outcome.images?.length ? { images: outcome.images } : {}) };
  }

  /**
   * The research pipeline as the first phase of a CLI provider's turn.
   *
   * Runs the native loop with the research preset, on the account's default
   * model from Settings (or the server's) -- the model the composer named
   * is the CLI's and means nothing to OpenRouter. The turn is left open:
   * the CLI closes it. The brief is recorded as `context.injected` so the
   * log says what the CLI was handed, and the phase's spend is returned to
   * be folded into the CLI's completion event.
   *
   * A phase that cannot run -- no key, a failed loop -- fails the turn,
   * which is the right outcome: the person asked for research, and a CLI
   * answering without any would look like it had been done.
   */
  async #researchPhase(input: {
    threadId: string;
    turnId: string;
    projectId: string;
    workspace: string;
    text: string;
    stack: string | null;
    owner: { openrouterKeyEncrypted: string | null; defaultModel: string | null };
    signal: AbortSignal;
    append: (events: readonly DomainEvent[]) => Promise<unknown>;
  }): Promise<{ prompt: string; usage: TokenUsage; costUsd: number }> {
    const apiKey = this.#decryptKey(input.owner.openrouterKeyEncrypted);
    const model = resolveModel(undefined, input.owner.defaultModel, this.options.defaultModel);
    await this.#prepareWorkspace(input.workspace);

    // The thread's earlier asks, for a follow-up to follow on from. Only
    // what the person typed: the CLI's own events are not replayable here.
    const history = await this.store.threadHistory(input.threadId);
    const asks = sinceCleared(history.map((row) => row.event))
      .filter((event) => event.type === "user.message")
      .map((event) => event.text);
    // The last one is the message this turn answers.
    const earlier = asks.slice(0, -1);

    const [contextLength, canSeeImages] = await Promise.all([
      contextLengthFor(model),
      supportsImages(model),
    ]);

    const outcome = await runTurn({
      projectId: input.projectId,
      threadId: input.threadId,
      turnId: input.turnId,
      apiKey,
      model,
      history: [
        {
          type: "user.message",
          threadId: input.threadId,
          text: researchAsk(input.text, earlier),
        },
      ],
      stack: input.stack,
      preset: "research",
      mode: "research",
      research: this.options.research,
      // A hidden phase: its answer is read by the next agent, not the reader.
      registry: { ...this.options.registry, widgets: false },
      contextLength,
      supportsImages: canSeeImages,
      searchModel: this.options.searchModel,
      maxIterations: this.options.maxIterations,
      executor: new RoutedExecutor(input.workspace, {
          heavyJobs: this.options.heavyJobs,
          wrapArgv: this.options.wrapArgv,
          pathPrefix: () => this.options.runtimePath?.(input.workspace) ?? null,
          extraEnv: () => this.options.runtimeEnv?.(input.workspace, input.threadId) ?? null,
        }),
      complete: streamCompletion,
      signal: input.signal,
      conclude: false,
      append: async (events) => {
        await input.append(events);
      },
      publish: (event) => {
        void input.append([event]).catch(this.onError);
      },
      onDiagnostic: (message) => this.onError(new Error(message)),
    });

    const brief = outcome.text.trim() || EMPTY_BRIEF;
    const prompt = briefedPrompt(input.text, brief, model);
    await input.append([
      {
        type: "context.injected",
        threadId: input.threadId,
        source: "research",
        content: brief,
      },
    ]);

    return { prompt, usage: outcome.usage, costUsd: outcome.costUsd };
  }

  /**
   * A one-off read-only run over a project's checkout, outside any thread:
   * the documentation page's "Update with AI".
   *
   * On the account's default model from Settings (or the server's), with the
   * native loop and the `readonly` preset, so it can look at every file and
   * change none. The thread and turn ids are made up for the loop's own
   * bookkeeping, and its events are dropped rather than appended: nothing of
   * this belongs in a conversation. The caller parses the reply.
   */
  async generateFromCodebase(input: {
    projectId: string;
    userId: string;
    stack: string | null;
    ask: string;
    signal: AbortSignal;
  }): Promise<{ text: string; model: string; usage: TokenUsage; costUsd: number }> {
    const owner = await this.#owner(input.projectId, undefined, input.userId);
    if (!owner) throw new Error("project not found");
    const apiKey = this.#decryptKey(owner.openrouterKeyEncrypted);
    const model = resolveModel(undefined, owner.defaultModel, this.options.defaultModel);
    const workspace = projectRoot(this.options.workspaceRoot, input.projectId);
    await this.#prepareWorkspace(workspace);

    const threadId = randomUUID();
    const [contextLength, canSeeImages] = await Promise.all([
      contextLengthFor(model),
      supportsImages(model),
    ]);

    // A loop like a native turn's, so it takes a native turn's slot.
    const release = await this.#scheduler.acquire({
      ownerId: owner.id,
      kind: "native",
      threadId,
      signal: input.signal,
    });
    let outcome: Awaited<ReturnType<typeof runTurn>>;
    try {
      outcome = await runTurn({
        projectId: input.projectId,
        threadId,
        turnId: randomUUID(),
        apiKey,
        model,
        history: [{ type: "user.message", threadId, text: input.ask }],
        stack: input.stack,
        preset: "readonly",
        // A subagent reports to its parent, not to the reader: no widgets.
        registry: { ...this.options.registry, widgets: false },
        contextLength,
        supportsImages: canSeeImages,
        searchModel: this.options.searchModel,
        maxIterations: this.options.maxIterations,
        executor: new RoutedExecutor(workspace, {
          heavyJobs: this.options.heavyJobs,
          wrapArgv: this.options.wrapArgv,
          pathPrefix: () => this.options.runtimePath?.(workspace) ?? null,
          extraEnv: () => this.options.runtimeEnv?.(workspace) ?? null,
        }),
        complete: streamCompletion,
        signal: input.signal,
        conclude: false,
        append: async () => {},
        publish: () => {},
        onDiagnostic: (message) => this.onError(new Error(message)),
      });
    } finally {
      release();
    }

    return { text: outcome.text, model, usage: outcome.usage, costUsd: outcome.costUsd };
  }

  /**
   * A turn of the Terminal section's agent, which works on an SSH host
   * rather than in a project: the caller brings the executor, the tools,
   * the prompt, the gate and where the events go.
   *
   * Uses the sender’s key and selected model, and takes a native turn slot.
   */
  async runRemoteTurn(input: {
    userId: string;
    workspaceId: string;
    chatId: string;
    turnId: string;
    model?: string;
    effort?: ReasoningEffort;
    history: readonly DomainEvent[];
    executor: Executor;
    systemPrompt: string;
    toolset: readonly string[];
    /** The person's staged files, for pictures the history's user messages name. */
    uploads?: UploadStaging;
    approve: (request: ApprovalRequest) => Promise<ApprovalDecision>;
    append: (events: readonly DomainEvent[]) => Promise<void>;
    publish: (event: DomainEvent) => void;
    signal: AbortSignal;
  }): Promise<{ text: string; model: string; usage: TokenUsage; costUsd: number }> {
    const owner = await this.#person(input.userId);
    if (!owner) throw new Error("account not found");
    const requested = resolveModel(input.model, owner.defaultModel, this.options.defaultModel);
    const route = await this.#nativeRoute(owner, requested);
    const [contextLength, canSeeImages] = await Promise.all([route.contextLength(), route.supportsImages()]);

    const release = await this.#scheduler.acquire({
      ownerId: owner.id,
      kind: "native",
      threadId: input.chatId,
      signal: input.signal,
    });
    try {
      const outcome = await runTurn({
        projectId: REMOTE_CHAT_PROJECT_ID,
        threadId: input.chatId,
        turnId: input.turnId,
        apiKey: route.apiKey,
        model: route.model,
        // The loop's scale stops at high, as for a project's native turns.
        ...(input.effort ? { effort: input.effort === "xhigh" || input.effort === "max" ? "high" : input.effort } : {}),
        history: input.history,
        stack: null,
        preset: "minimal",
        registry: { ...this.options.registry, widgets: false },
        toolset: input.toolset,
        systemPrompt: input.systemPrompt,
        contextLength,
        supportsImages: canSeeImages,
        ...(input.uploads ? { uploads: input.uploads } : {}),
        searchModel: this.options.searchModel,
        maxIterations: this.options.maxIterations,
        executor: input.executor,
        complete: route.complete,
        signal: input.signal,
        approve: input.approve,
        append: input.append,
        publish: input.publish,
        onDiagnostic: (message) => this.onError(new Error(message)),
      });
      return { text: outcome.text, model: requested, usage: outcome.usage, costUsd: outcome.costUsd };
    } finally {
      release();
    }
  }

  /**
   * A turn of the Terminal section's agent on a CLI harness (Claude Code,
   * Codex, OMP, Antigravity). The harness runs on this server, in an empty
   * scratch folder of the conversation's (`remoteScratchDir`), signed in
   * with the person's Default account, and reaches the SSH host only
   * through the `ssh_*` tools (`remote-cli-turn.ts`): the bridge in SSH
   * mode for Claude Code, Codex and Antigravity, host tools for OMP. Its
   * own tools are switched off where the harness allows -- Claude Code
   * runs `--tools ""`, OMP's are all denied, Codex is held to a read-only
   * sandbox in the empty folder -- and refused when one asks. Antigravity's
   * cannot be switched off: the folder and the prompt are what hold it.
   *
   * Takes a CLI slot for the person, as a project's turn does. Stopping
   * interrupts the CLI.
   */
  async runRemoteCliTurn(input: Parameters<RemoteCliTurnRunner>[0]): ReturnType<RemoteCliTurnRunner> {
    const providers = this.options.providers;
    const provider = input.provider;
    if (!providers || !this.options.cliEnabled) {
      throw new Error(`${harnessLabel(provider)} is disabled on this server. It runs the CLI on the host, so it needs AGENT_ALLOW_HOST_SHELL like the terminal does.`);
    }
    const owner = await this.#person(input.userId);
    if (!owner) throw new Error("account not found");
    const effort = effectiveEffort(provider, input.effort);
    // The key first, for OMP: a missing one says where to add it.
    const openrouterKey = provider === "omp" ? this.#decryptKey(owner.openrouterKeyEncrypted) : undefined;
    const model = provider === "omp" ? resolveModel(input.model, owner.defaultModel, this.options.defaultModel) : input.model;
    const account = await this.#profileFor(null, owner, null, provider);
    const profile = account ? toRef(account) : null;
    if (account) void this.options.profiles?.touch(account.id).catch(this.onError);
    const scratch = remoteScratchDir(providers.credsRoot, owner.id, input.chatId);
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    if (provider === "antigravity") await this.#antigravityGate({ providerSessionId: input.resumeToken, credentialUserId: owner.id }, owner.id, scratch);

    const release = await this.#scheduler.acquire({ ownerId: owner.id, kind: turnKindOf(provider), threadId: input.chatId, signal: input.signal });
    let run: AgentRun | undefined;
    let overlay: { dispose(): Promise<void> } | undefined;
    let bridge: { dispose(): Promise<void> } | undefined;
    const pictures: string[] = [];
    try {
      if (input.signal.aborted) throw new Error("Stopped.");
      // Pictures as files in the scratch folder: Codex takes paths, the others the bytes.
      const images: ProviderImage[] = [];
      for (const [index, image] of input.images.entries()) {
        const path = join(scratch, remoteImageName(input.turnId, index, image.mediaType));
        await writeFile(path, Buffer.from(image.data, "base64"), { mode: 0o600 });
        pictures.push(path);
        images.push({ path, mediaType: image.mediaType, data: image.data });
      }
      let tools: Pick<ProviderRunInput, "mcpConfigPath" | "codexMcp" | "acpMcpServers" | "hostTools" | "onHostToolCall" | "omp"> = {};
      if (provider === "omp") {
        const hostTools = remoteSshHostTools();
        const written = await writeOmpOverlay(providers.ompRunDir(owner.id), input.turnId, {
          settings: { ...DEFAULT_OMP_SETTINGS, models: model ? { default: model } : {} },
          // Every tool of OMP's own denied: only the ssh host tools run.
          preset: "remote",
          permissionMode: "strict",
          trusted: false,
          workersPerTurn: 1,
          webSearch: false,
          hostTools: hostTools.map((tool) => tool.name),
        });
        overlay = written;
        tools = {
          omp: {
            overlayPath: written.path,
            sessionDir: providers.ompSessionDir(owner.id, REMOTE_CHAT_PROJECT_ID),
            guardHookPath: providers.ompGuardHook(owner.id),
            trusted: false,
            contextThreshold: written.contextThreshold,
          },
          hostTools,
          onHostToolCall: async (call, signal) => {
            const outcome = await this.#remoteTool(input, call.toolName, call.arguments, AbortSignal.any([input.signal, signal]));
            return "text" in outcome ? { content: outcome.text, isError: false } : { content: outcome.error, isError: true };
          },
        };
      } else {
        const opened = await this.#openRemoteBridge(provider, { ownerId: owner.id, chatId: input.chatId, turnId: input.turnId, profile, scratch });
        bridge = opened;
        tools = opened.tools;
      }
      const resolved = await providers.resolve(owner.id, provider, {
        launchCwd: scratch,
        ...(openrouterKey ? { openrouterKey, ompPreset: "standard" } : {}),
        ...(profile ? { profile } : {}),
      });
      await resolved.provider.prepare?.(resolved.ctx(scratch)).catch(this.onError);
      if (input.signal.aborted) throw new Error("Stopped.");
      run = resolved.provider.run({
        ctx: resolved.ctx(scratch, { threadId: input.chatId }),
        prompt: input.text,
        ...(images.length ? { images } : {}),
        projectId: REMOTE_CHAT_PROJECT_ID,
        threadId: input.chatId,
        turnId: input.turnId,
        ...(input.resumeToken ? { resumeToken: input.resumeToken } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        // Everything asks, and only an ssh tool is allowed (`remoteCliPermission`).
        permissionMode: "strict",
        instructions: remoteCliInstructions(input.systemPrompt),
        // Codex's shell cannot be taken away: read-only, in the empty folder.
        ...(provider === "codex" ? { readOnly: true } : {}),
        ...(provider === "claude" ? { noBuiltinTools: true, allowedTools: claudeSshToolNames() } : {}),
        ...tools,
      });
      this.#cliRuns.add(run);
      this.#cliRunOwners.set(run, { ownerId: owner.id, provider });
      const current = run;
      const onAbort = () => void current.interrupt().catch(this.onError);
      input.signal.addEventListener("abort", onAbort, { once: true });
      if (input.signal.aborted) onAbort();
      const answered = new Set<string>();
      const tally = remoteCliTally();
      try {
        for await (const event of run.events) {
          if (event.type === "agent.permission_requested") {
            const allow = remoteCliPermission(provider, event.toolName, event.input) === "allow";
            if (current.answerPermission?.(event.requestId, allow ? { behavior: "allow" } : { behavior: "deny", message: REMOTE_CLI_DENIAL })) {
              answered.add(event.requestId);
              continue;
            }
          } else if (event.type === "agent.permission_resolved" && answered.delete(event.requestId)) {
            continue;
          }
          foldRemoteCliEvent(tally, event);
          if (isTransient(event.type)) input.publish(event);
          else await input.append([event]);
        }
      } finally {
        input.signal.removeEventListener("abort", onAbort);
      }
      return remoteCliResult(tally, { provider, model, resumeToken: input.resumeToken });
    } finally {
      if (run) {
        this.#cliRuns.delete(run);
        this.#cliRunOwners.delete(run);
      }
      await overlay?.dispose().catch(this.onError);
      await bridge?.dispose().catch(this.onError);
      for (const path of pictures) await rm(path, { force: true }).catch(this.onError);
      release();
    }
  }

  /** One `ssh_*` call of a Terminal agent's turn, through `options.remoteTools`. */
  #remoteTool(turn: { chatId: string; turnId: string }, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string } | { error: string }> {
    if (!isRemoteSshTool(name)) return Promise.resolve({ error: `There is no host tool called ${JSON.stringify(name)}.` });
    if (!this.options.remoteTools) return Promise.resolve({ error: "the ssh tools are unavailable on this server" });
    return this.options.remoteTools.call({ chatId: turn.chatId, turnId: turn.turnId }, name, args, signal);
  }

  /**
   * The bridge in SSH mode for a Terminal agent's turn: the `ssh_*` tools
   * and nothing else, on a token whose holder is the conversation
   * (`remote: true`), which `collaboration` checks. Claude Code gets it in
   * its `--mcp-config`, Codex as `-c mcp_servers.omp.*`, Antigravity
   * through ACP's `session/new`. Without the bundle the turn fails: the
   * harness would have no way to reach the host.
   */
  async #openRemoteBridge(
    provider: "claude" | "codex" | "antigravity",
    input: { ownerId: string; chatId: string; turnId: string; profile: ProfileRef | null; scratch: string },
  ): Promise<{ tools: Pick<ProviderRunInput, "mcpConfigPath" | "codexMcp" | "acpMcpServers">; dispose(): Promise<void> }> {
    const options = this.options.ompBridge;
    const providers = this.options.providers;
    if (!options || !providers || !(await stat(options.bin).then((file) => file.isFile(), () => false))) {
      throw new Error(`${harnessLabel(provider)} reaches the server through UCCH's bridge, which this server does not have (OMP_BRIDGE_BIN).`);
    }
    const disposers: (() => Promise<void> | void)[] = [];
    const dispose = async () => {
      for (const step of disposers.splice(0).reverse()) await step();
    };
    try {
      const lease = options.leases.register({ ownerId: input.ownerId, threadId: input.chatId, turnId: input.turnId, remote: true });
      disposers.push(() => lease.revoke());
      const server = bridgeServer({
        node: process.execPath,
        bridgeBin: options.bin,
        ompBin: options.ompBin,
        omp: null,
        subagents: false,
        ssh: true,
        worktree: input.scratch,
        schedulerSock: options.socket,
        token: lease.token,
        maxSeconds: options.maxSeconds,
        trusted: false,
        memory: false,
      });
      if (provider === "antigravity") {
        // ACP hands the environment to the server it starts over stdin, never argv.
        const env = Object.entries(server.env).map(([name, value]) => ({ name, value }));
        return { tools: { acpMcpServers: [{ name: "omp", command: server.command, args: server.args, env }] }, dispose };
      }
      const runDir = providers.cliRunDir(input.ownerId, provider, input.profile);
      if (provider === "codex") {
        const codex = await writeCodexBridge(runDir, input.turnId, server, options.maxSeconds);
        disposers.push(() => codex.dispose());
        return { tools: { codexMcp: codex.mcp }, dispose };
      }
      const config = await writeClaudeMcpConfig(runDir, input.turnId, server);
      disposers.push(() => config.dispose());
      return { tools: { mcpConfigPath: config.path }, dispose };
    } catch (error) {
      await dispose().catch(this.onError);
      throw error;
    }
  }

  /** Automatic work follows the last turn's payer. A person's command always supplies their user ID. */
  async #owner(
    projectId: string,
    thread?: { createdByUserId: string | null; credentialUserId?: string | null },
    userId?: string,
  ): Promise<TurnOwner | null> {
    const [project] = await this.db.select({ creator: projects.userId })
      .from(projects).where(eq(projects.id, projectId)).limit(1);
    return project ? this.#person(userId ?? thread?.credentialUserId ?? thread?.createdByUserId ?? project.creator) : null;
  }

  async #person(userId: string): Promise<TurnOwner | null> {
    const [person] = await this.db.select({
      id: users.id,
      openrouterKeyEncrypted: accountOpenRouterKey,
      defaultModel: users.defaultModel,
      defaultProvider: users.defaultProvider,
      agentPermissionMode: users.agentPermissionMode,
    }).from(users).where(and(eq(users.id, userId), isNull(users.suspendedAt))).limit(1);
    return person ? { ...person, personId: person.id } : null;
  }

  /**
   * The subscription account a Claude Code or Codex turn signs in as.
   * Narrowest first: the one the session was bound to, then the person's
   * default for the project, then the subject's Default account -- each
   * only if it is the subject's own and the provider's. Null for OMP and
   * when the server keeps no accounts.
   *
   * A project that asks for `work` (or `personal`) accounts refuses any
   * other: the turn fails saying so, rather than quietly billing the
   * wrong subscription.
   */
  /**
   * Before an Antigravity turn, whether it may run here at all (plan11):
   * the account is the pilot's, the workspace is on the node holding the
   * executable and its login, and a session to resume was started by this
   * same account. Throws why not; the turn fails saying so.
   */
  async #antigravityGate(
    thread: { providerSessionId: string | null; credentialUserId: string | null },
    ownerId: string,
    workspace: string,
  ): Promise<void> {
    const providers = this.options.providers;
    if (!providers?.antigravityEligible(ownerId)) throw new Error(ANTIGRAVITY_UNAVAILABLE);
    if ((await providers.antigravityNode(workspace)) !== "local") {
      throw new Error("This session's workspace is on another execution node. Antigravity runs only on the node its pilot is installed on.");
    }
    if (thread.providerSessionId && thread.credentialUserId !== ownerId) {
      throw new Error("Only the account that started this Antigravity session can continue it.");
    }
  }

  async #profileFor(
    /** Null for work in no project (the Terminal section's agent): the subject's Default account. */
    projectId: string | null,
    owner: TurnOwner,
    boundProfileId: string | null | undefined,
    provider: CliProviderId,
  ): Promise<AgentProfile | null> {
    const profiles = this.options.profiles;
    if (!profiles || (provider !== "claude" && provider !== "codex" && provider !== "antigravity")) return null;
    let row: AgentProfile | null;
    if (provider === "antigravity") {
      // The pilot has one profile: its user's own (plan11). A session bound
      // to any other is not resumed under this one.
      if (!this.options.providers?.antigravityEligible(owner.id)) throw new Error(ANTIGRAVITY_UNAVAILABLE);
      row = await profiles.defaultFor(owner.id, "antigravity");
      if (boundProfileId && boundProfileId !== row.id) {
        throw new Error("This session is bound to another Antigravity profile, and is not continued under this one. Start a new session.");
      }
    } else {
      const usable = (found: AgentProfile | null) => (found && found.provider === provider ? found : null);
      row = boundProfileId ? usable(await profiles.owned(boundProfileId, owner.id)) : null;
      if (!row && projectId) {
        const chosen = await profiles.projectDefault(projectId, owner.personId, provider);
        row = chosen ? usable(await profiles.owned(chosen, owner.id)) : null;
      }
      row ??= await profiles.defaultFor(owner.id, provider);
    }
    if (!projectId) return row;
    const [project] = await this.db
      .select({ requiredContext: projects.requiredContext })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    const required = project?.requiredContext ?? null;
    if (!contextAllowed(required, row.context)) {
      throw new Error(
        `This project runs only on ${required} accounts, and the ${harnessLabel(provider)} account "${row.label}" is tagged ${row.context}. ` +
          `Pick a ${required} account from the session header, or change the account's tag in Settings -> Harness.`,
      );
    }
    return row;
  }

  /**
   * Where a native turn's calls go, and on what key.
   *
   * A plain model id is the default OpenRouter key's, as it always was. One
   * of the form `@<keyId>/<model>` names one of the person's own named keys:
   * that key, its provider's base URL, and the bare model id. The turn's
   * side calls on other models -- the search model, compaction -- are
   * OpenRouter models; on an AnonRouter key they go to OpenRouter on the
   * default key when there is one.
   */
  async #nativeRoute(
    owner: TurnOwner,
    model: string,
  ): Promise<{
    apiKey: string;
    model: string;
    complete: Complete;
    contextLength: () => Promise<number | null>;
    supportsImages: () => Promise<boolean>;
  }> {
    const keyed = parseKeyedModel(model);
    const relay = nativeRouter;
    if (relay) {
      const inner = keyed?.model ?? model;
      return {
        model: inner,
        apiKey: "native-cloud-session",
        complete: (request, onDelta) => streamCompletion(request, onDelta, {
          relay: body => relay(request.model === inner ? keyed?.keyId : undefined, body, request.signal),
        }),
        contextLength: () => contextLengthFor(inner),
        supportsImages: () => supportsImages(inner),
      };
    }
    if (!keyed) {
      return {
        apiKey: this.#decryptKey(owner.openrouterKeyEncrypted),
        model,
        complete: streamCompletion,
        contextLength: () => contextLengthFor(model),
        supportsImages: () => supportsImages(model),
      };
    }
    if (!this.options.secretKey) {
      throw new Error("SECRET_KEY is not configured, so no stored key can be decrypted");
    }
    const stored = await this.options.modelKeys?.use(owner.personId, keyed.keyId);
    if (!stored) {
      throw new Error("The API key this model was picked under no longer exists. Pick a model under another key in the composer.");
    }
    const inner = keyed.model;
    if (stored.kind === "openrouter") {
      return {
        apiKey: stored.key,
        model: inner,
        complete: streamCompletion,
        contextLength: () => contextLengthFor(inner),
        supportsImages: () => supportsImages(inner),
      };
    }
    const baseUrl = baseUrlFor(stored.kind);
    let fallbackKey: string | null = null;
    try {
      fallbackKey = owner.openrouterKeyEncrypted ? this.#decryptKey(owner.openrouterKeyEncrypted) : null;
    } catch {
      fallbackKey = null;
    }
    const complete: Complete = (request, onDelta) =>
      request.model === inner || !fallbackKey
        ? streamCompletion({ ...request, apiKey: stored.key }, onDelta, { baseUrl }).catch((error: unknown) => {
            if (error instanceof Error) error.message = error.message.replace(/^openrouter:/, `${stored.kind}:`);
            throw error;
          })
        : streamCompletion({ ...request, apiKey: fallbackKey }, onDelta);
    const entry = async () => (await anonCatalogue().catch(() => [])).find((m) => m.id === inner);
    return {
      apiKey: stored.key,
      model: inner,
      complete,
      contextLength: async () => (await entry())?.contextLength ?? null,
      supportsImages: async () => (await entry())?.images ?? false,
    };
  }

  /** The stored key in the clear, for exactly this turn. */
  #decryptKey(encrypted: string | null): string {
    if (!this.options.secretKey) {
      throw new Error("SECRET_KEY is not configured, so no stored key can be decrypted");
    }
    if (!encrypted) {
      throw new Error("No OpenRouter API key is set. Add one in Settings -- or, when this workspace uses its own subscription, in Workspace settings -> Harness -- to talk to the agent.");
    }
    const key = decryptSecret(encrypted, this.options.secretKey);
    this.options.onKeyUsed?.(encrypted);
    return key;
  }
}

/** The CLI's completion, with what the research phase spent added on. */
export function withResearchUsage(
  event: Extract<DomainEvent, { type: "agent.turn_completed" }>,
  researched: { usage: TokenUsage; costUsd: number },
): Extract<DomainEvent, { type: "agent.turn_completed" }> {
  return {
    ...event,
    usage: {
      inputTokens: event.usage.inputTokens + researched.usage.inputTokens,
      outputTokens: event.usage.outputTokens + researched.usage.outputTokens,
      cacheReadInputTokens: event.usage.cacheReadInputTokens + researched.usage.cacheReadInputTokens,
      cacheCreationInputTokens:
        event.usage.cacheCreationInputTokens + researched.usage.cacheCreationInputTokens,
    },
    costUsd: event.costUsd + researched.costUsd,
  };
}

/** Claude Code's tools that change files; `acceptEdits` covers them inside the workspace. */
const CLAUDE_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** The OMP bridge's read-only tools, as Claude Code names them. */
const OMP_BRIDGE_READS: ReadonlySet<string> = new Set(OMP_BRIDGE_READ_TOOLS.map(ompBridgeToolName));

/**
 * Whether a Claude Code prompt goes to a person under `mode`.
 *
 * In Normal the CLI runs in `acceptEdits`, so an edit it still asks about
 * is one outside the workspace -- risky by definition, and asked.
 *
 * An OMP bridge tool runs a model and tools of its own, billed to the
 * OpenRouter key, so it is not "other" and allowed: under Normal only the
 * read-only ones run unasked (Claude Code is started with them allowed,
 * so it does not ask about those at all); under Strict every one asks.
 */
/** The workspace's "Allow interactive widgets"; on when it has no say. */
export function widgetsOn(settings: WorkspaceAgentSettings | undefined | null): boolean {
  return settings?.widgets?.enabled !== false;
}

/**
 * Whether an Antigravity approval goes to a person under `mode` (plan11).
 *
 * `agy acp` runs in its asking mode and UCCH answers: by the ACP tool kind
 * it reports, as Claude Code's are answered. Edits ask unless All is
 * allowed; commands are judged by what they run; anything that only reads
 * is allowed. A kind UCCH does not know is asked about.
 */
export function antigravityPromptNeedsPerson(mode: AgentPermissionMode, input: unknown): boolean {
  if (mode === "allow_all") return false;
  const request = (input ?? {}) as { kind?: unknown; input?: unknown };
  const kind = typeof request.kind === "string" ? request.kind : "other";
  if (kind === "read" || kind === "search" || kind === "think") return false;
  if (kind === "edit" || kind === "delete" || kind === "move") return true;
  if (kind === "execute") {
    const raw = (request.input ?? {}) as Record<string, unknown>;
    const command = [raw.CommandLine, raw.command_line, raw.commandLine, raw.command].find((value) => typeof value === "string") as string | undefined;
    return needsApproval(mode, { kind: "exec", ...(command ? { command } : {}) });
  }
  return needsApproval(mode, { kind: "other" });
}

export function claudePromptNeedsPerson(mode: AgentPermissionMode, toolName: string, input: unknown): boolean {
  // Draws a widget in the chat and does nothing else: never worth asking about.
  if (toolName === ompBridgeToolName(SHOW_WIDGET_TOOL)) return false;
  // Reads the person's own instructions, nothing of the workspace: never asked either.
  if (toolName === ompBridgeToolName(USE_SKILL_TOOL)) return false;
  // The shared browser asks as a native turn's browser tools do: by what each one is.
  const browserOp = toolName.startsWith(ompBridgeToolName("")) ? toolName.slice(ompBridgeToolName("").length) : null;
  if (browserOp && isBrowserOp(browserOp)) return needsApproval(mode, { kind: browserSpec(browserOp).permission });
  // A picture is one new file under .ucch/, as a native turn's image_generate writes it.
  if (toolName === ompBridgeToolName(IMAGE_GENERATE_TOOL)) return needsApproval(mode, { kind: "write" });
  if (toolName.startsWith(ompBridgeToolName(""))) {
    return mode === "allow_all" ? false : !(mode === "normal" && OMP_BRIDGE_READS.has(toolName));
  }
  if (CLAUDE_EDIT_TOOLS.has(toolName)) return mode !== "allow_all";
  const kind = toolName === "Bash" ? "exec" : "other";
  return needsApproval(mode, { kind, command: shellCommandOf(input) });
}

/**
 * Whether an OMP approval goes to a person under `mode`.
 *
 * OMP runs under the approval mode `mode` maps to (`approvalFor`), so it
 * only asks about what that mode holds back: under Strict, every write and
 * command, all of which a person answers. Under Normal it asks about every
 * `bash` call, where UCCH's Normal asks only about risky ones -- so the rest
 * are allowed here, as Claude Code's are. Its other commands (`eval`,
 * `task`, a host tool's device call) run code the harness cannot read the
 * risk of, and go to the person. After "Allow All", nothing does.
 */
function ompPromptNeedsPerson(mode: AgentPermissionMode, toolName: string, input: unknown): boolean {
  if (mode === "allow_all") return false;
  if (mode === "normal" && toolName === "bash") {
    const command = shellCommandOf(input);
    return command === null || isRiskyCommand(command);
  }
  return true;
}

/** The shell line a call runs, when it is one: `bash`'s and `Bash`'s `command`. */
/** How long a turn's start waits to hear whether the capture hook works. */
const HOOK_PROBE_WAIT_MS = 250;

/** The CLI's environment with the capture store's: the file naming this turn's token, and `ucch-capture` on the PATH. */
function withCaptureEnv(ctx: RunContext, extra: Record<string, string> | undefined): RunContext {
  if (!extra) return ctx;
  const path = ctx.env.PATH;
  return { ...ctx, env: { ...ctx.env, ...extra, PATH: path ? `${path}${delimiter}${extra.PATH}` : extra.PATH! } };
}

function shellCommandOf(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" ? command : null;
}

/** An event as one made between turns: the turn it was streamed under never opened. */
function withoutTurn(event: DomainEvent): DomainEvent {
  if (!("turnId" in event)) return event;
  const { turnId: _turnId, ...rest } = event as DomainEvent & { turnId?: string };
  return rest as DomainEvent;
}

/**
 * Whether a thread's log has a question still open: a permission prompt
 * or a choice card nobody answered. A new turn overtakes both; a finished
 * one leaves no permission prompt open.
 */
export function openRequests(events: readonly DomainEvent[]): boolean {
  const open = new Set<string>();
  for (const event of events) {
    if (event.type === "agent.permission_requested" || event.type === "agent.choice_requested") open.add(event.requestId);
    else if (event.type === "agent.permission_resolved" || event.type === "agent.choice_resolved") open.delete(event.requestId);
    else if (event.type === "turn.started") open.clear();
    else if (event.type === "agent.turn_completed" || event.type === "agent.turn_failed") {
      for (const prior of events) if (prior.type === "agent.permission_requested") open.delete(prior.requestId);
    }
  }
  return open.size > 0;
}

export { limitStillOpen };

/** Whether nothing was said since the session was last compacted: another compaction would fold nothing. */
export function lastWasCompaction(events: readonly DomainEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type === "user.message" || event.type === "turn.started") return false;
    if (event.type === "thread.compaction_finished") return !event.error;
  }
  return false;
}

/**
 * The events after the thread's last `thread.context_cleared`: what its
 * agent can still see. Everything, when it was never cleared.
 */
export function sinceCleared<E extends { type: string }>(events: readonly E[]): E[] {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.type === "thread.context_cleared") return events.slice(i + 1);
  }
  return [...events];
}

/**
 * The round of the plan draft just sent (`planRoundOf`), from the thread's
 * own messages since its context was last cleared: a subagent's follow-up
 * is not part of the conversation, and a cleared one is not seen.
 */
export function planRoundIn(events: readonly DomainEvent[]): PlanRound {
  return planRoundOf(sinceCleared(events).flatMap((event) => (event.type === "user.message" && !event.subagentId ? [event] : [])));
}

/**
 * The newest plan an agent proposed on a thread (`<proposed_plan>`), from
 * the text its turns streamed, newest turn first.
 */
export function latestProposedPlan(events: readonly DomainEvent[]): string | null {
  const texts = new Map<string, string>();
  for (const event of events) {
    if (event.type === "agent.text_delta") texts.set(event.turnId, (texts.get(event.turnId) ?? "") + event.text);
  }
  for (const text of [...texts.values()].reverse()) {
    const plan = proposedPlanIn(text);
    if (plan) return plan;
  }
  return null;
}

/** The log still ends on the failed turn: no message, switch or card came after it. */
function failureStillLast(events: readonly DomainEvent[]): boolean {
  const last = events.findLast((event) =>
    event.type === "agent.turn_failed" || event.type === "turn.started" || event.type === "user.message" ||
    event.type === "thread.harness_switch_requested" || event.type === "agent.choice_requested");
  return last?.type === "agent.turn_failed";
}

/** What the supervisor tells an agent it follows up, by what it saw. */
function supervisorNudgeText(finding: Finding): string {
  switch (finding.problem) {
    case "loop":
      return (
        `[UCCH supervisor] You look stuck in a loop. ${finding.detail} ` +
        "Stop repeating it. Say in one line what you were trying to do and why it is not working, then take a different approach. " +
        "If you are blocked on something only the person can resolve, stop and ask them."
      );
    case "quiet":
      return (
        `[UCCH supervisor] ${finding.detail} ` +
        "If you are waiting on something that will not finish, stop it and carry on another way; otherwise say briefly what you are doing."
      );
    case "long":
      return (
        `[UCCH supervisor] Check-in: ${finding.detail} ` +
        "In two or three lines, say what is done, what is left, and whether you are still making progress. " +
        "If you are going round in circles, change approach or stop and ask the person."
      );
  }
}

/** The message that carries a turn the supervisor stopped on. */
function supervisorFollowUpText(finding: Finding): string {
  return (
    `[UCCH supervisor] Your last turn was stopped because it looked stuck: ${finding.detail} ` +
    "Do not repeat what you were doing. Look at where the task stands, say in a few lines what went wrong, " +
    "then continue with a different approach -- or stop and ask the person if you are blocked."
  );
}
