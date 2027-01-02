import { deviceModels, nativeRouter } from "./native-router.js";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { statfs } from "node:fs/promises";
import { hostname } from "node:os";
import { mkdir } from "@ucch/workspace-fs/fs";
import { readFile } from "@ucch/workspace-fs/fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import compress from "@fastify/compress";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { and, desc, eq, inArray, isNotNull, isNull, like, lt, ne, not, notInArray, notLike, or, sql } from "drizzle-orm";
import { accountKeys, databaseDriver, delegations, openDatabase, events as dbEvents, notes, placementCleanups, projectDevices, projects, runMigrations, setQueryObserver, threads, turns, users, workspaceMembers, workspaceReplicas, workspaces } from "@ucch/db";
import { HeavyJobGate } from "@ucch/agent";
import {
  GITHUB_LOGIN_ACCOUNT,
  AgentPermissionMode,
  can,
  progressFileFor,
  progressOf,
  frameworkForStack,
  type FrameworksResponse,
  type ProjectFrameworkResponse,
  DEFAULT_AGENT_PERMISSION_MODE,
  MAX_AVATAR_BYTES,
  MAX_INLINE_ATTACHMENT_CHARS,
  mediaTypeFor,
  previewKindFor,
  projectUrl,
  ProviderId,
  readAgentSettings,
  isSessionBranch,
  ResourceCopy,
  ThreadHash,
  UsageBilling,
  UsageRange,
  WorkspaceHash,
  CONTEXT_HANDOFF_PERCENT_MAX,
  CONTEXT_HANDOFF_PERCENT_MIN,
  CONTEXT_HANDOFF_STEP,
  handoffRatioOf,
  isContextHandoffPercent,
  REMOTE_CHAT_MAX_UPLOAD_BYTES,
  type ChangeOrigin,
  type Command,
  type DomainEvent,
  type ProjectTask,
} from "@ucch/protocol";
import { HostProcessHost, createProviders } from "@ucch/providers";
import { AgentTurnReactor, type SyncTurnGate } from "./agent.js";
import { FleetScheduler } from "./fleet-scheduler.js";
import { ProjectMover } from "./nodes/project-move.js";
import { SessionMover, size as sizeOf } from "./nodes/session-move.js";
import { registerSessionMoveRoutes } from "./nodes/session-move-routes.js";
import { copyTranscript } from "./nodes/transcripts.js";
import { PROJECT_CAPABILITIES } from "./nodes/placement.js";
import { TurnScheduler } from "./turn-scheduler.js";
import { BridgeLeases } from "./bridge-leases.js";
import { documentsBackends } from "./documents.js";
import { DeliberationSettings, recoverDeliberations } from "./deliberations.js";
import { researchBackends } from "./research.js";
import { DIAGRAM_FILES, diagramAsk, drawnKinds, extractMermaid, isDiagramKind, type DiagramKind } from "./diagrams.js";
import { CloneReactor, ensureSyncTarget, ensureWorkspaceRoot, listRemoteBranches } from "./clone.js";
import { WorktreeReactor } from "./worktrees.js";
import { RoutedExecutor } from "./nodes/remote-executor.js";
import { nodeCapabilities, RunDriver } from "./runs/driver.js";
import { HarnessEvaluator } from "./runs/evaluator.js";
import { AgentEvaluator } from "./runs/agent-evaluator.js";
import { linesOf } from "./runtimes/version.js";
import { FrameworkService, frameworkProcessEnv, readFrameworkFile } from "./framework-profile.js";
import { SharedAgentFiles, sharedAgentFileOf } from "./agent-shared-files.js";
import { ProjectGit, SettleRefusedError } from "./project-git.js";
import { emptyTrash, removeProjectFolders, stopProjectProcesses } from "./project-files.js";
import { projectDeletionCheck } from "./project-deletion.js";
import { sessionFilesBeyondAgent, sessionProjectHasWork } from "./session-settle.js";
import { projectIdOfPath, projectOf, projectRoot, sessionTree, treeFor, treeHashOf, worktreeIdOf, type TreeTarget } from "./trees.js";
import { removeSessionArtifacts, sessionArtifactPaths } from "./session-artifacts.js";
import {
  ConflictError,
  PathError,
  StaleWriteError,
  WorkspaceFiles,
  contentVersion,
} from "./files.js";
import { ProjectAccess } from "./access.js";
import { AuditLog, textDelta, type AuditInput } from "./audit.js";
import { ComposerStore } from "./composer.js";
import { PresenceStore } from "./presence.js";
import { describeRoute } from "./route-audit.js";
import { MAX_QUERY_LENGTH, MAX_SEARCH_MATCHES, SearchError, searchWorkspace } from "./search.js";
import { applyReplacements, compilePattern } from "./replace.js";
import {
  UPLOAD_TEXT_PREVIEW_BYTES,
  UploadConflictError,
  UploadStore,
  UnknownUploadError,
  contentDisposition,
  type StagedUpload,
} from "./uploads.js";
import { zipStream } from "./zip.js";
import { fetchLink, LinkError } from "./link-fetch.js";
import { TerminalReactor } from "./terminals.js";
import { TerminalBridge, terminalBridgeFacts } from "./terminal-bridge.js";
import { serverReadings, Watchdog } from "./watchdog.js";
import { probePriorityTools, terminalPriority, unwrapped, wrapperFor } from "./child-priority.js";
import { AuthService, DEV_USER_ID } from "./auth.js";
import { EventBus } from "./bus.js";
import { antigravityPilot, cliProvidersEnabled, dockerEnabled, hasSignInMethod, loadConfig, logLevel, NO_SIGN_IN_METHOD, shellPluginEnabled, webOrigin } from "./config.js";
import { dockerEnvFor } from "./docker/env.js";
import { DockerMonitor } from "./docker/monitor.js";
import { describeContainers } from "./docker/describe.js";
import { registerDockerRoutes } from "./docker-routes.js";
import { BASELINE_HEADERS, originAllowed } from "./http-guards.js";
import { admitGithubUser } from "./github-admission.js";
import { ProviderService } from "./providers.js";
import { OrchestrationEngine, applyProjection, type PlacedCommand, type Reactors } from "./engine.js";
import { closePendingChecks, recoverInterruptedTurns } from "./restart-recovery.js";
import { isMirror } from "./delegation/store.js";
import { endedByCrash, keepBoot, recordBoot } from "./boot-record.js";
import { alertOnNeed, registerReliabilityRoutes, Reliability, sessionLink } from "./reliability.js";
import { ProcessGuard, runSteps } from "./process-guard.js";
import { idleMemoryLine, ResourceGovernor } from "./resource-governor.js";
import { isServerAdmin, registerServerSettingsRoutes, ServerSettingsStore } from "./server-settings-routes.js";
import { AddressProbes, ServerAddressStore } from "./server-address.js";
import { FirstSetup, registerSetupRoutes } from "./setup-routes.js";
import { registerWopiRoutes, WopiTokens } from "./wopi.js";
import { AccountAccessService, areaOfRoute, areaRefusal } from "./account-access.js";
import { usageReport } from "./usage-report.js";
import { UsageHistoryJob } from "./usage-history.js";
import { nativeUsageForwarder } from "./native-usage.js";
import { registerUsageHistoryRoutes } from "./usage-history-routes.js";
import { ResourceHistory } from "./resource-history.js";
import { findBackgroundLaunches, stopBackgroundLaunch } from "./background-processes.js";
import { listConsumers } from "./resource-consumers.js";
import { EventStore } from "./eventstore.js";
import { WebSocketGateway } from "./ws.js";
import { PreviewBindings } from "./preview-bindings.js";
import { PreviewGateway } from "./preview.js";
import { PortWatcher } from "./port-watcher.js";
import { WorkspaceService, type ProjectSummary } from "./workspaces.js";
import { StorageService } from "./storage.js";
import { StorageQuota } from "./storage-quota.js";
import { registerAdminUserRoutes } from "./admin-users-routes.js";
import { NodeRegistry } from "./nodes/registry.js";
import { placementCandidates, registerNodeRoutes, stepUpCheck } from "./nodes/routes.js";
import { registerComputerRoutes, registerDelegationRoutes } from "./delegation/routes.js";
import { registerDeviceRoutes } from "./nodes/device-routes.js";
import { DrizzleNativeStore, nativeHandlers } from "./nodes/native-store.js";
import { ensureCli, nativeLaunch, prepareGit } from "./native-tools.js";
import { nativeFolders } from "./native-folders.js";
import { nativeAccount } from "./native-account.js";
import { DelegationService } from "./delegation/service.js";
import { computerOf, readPlace, registerPlaceGate } from "./delegation/place-read.js";
import { registerMoveRoutes } from "./delegation/move-routes.js";
import type { LeaveDeps } from "./delegation/leave.js";
import { ShellLink } from "./delegation/shell-link.js";
import { computerAbilities, notifyShell, onShell } from "./delegation/computer.js";
import { hasLocalSecret, LOCAL_SECRET_HEADER } from "./native-shell.js";
import type { FoundServer } from "./subagents.js";
import { chooseServer, diskThreshold, isFull, rank } from "./nodes/placement.js";
import { RunGate } from "./nodes/run-gate.js";
import { FsChunkStore, type FolderFs } from "@ucch/sync";
import * as routedFs from "@ucch/workspace-fs/fs";
import { DrizzleSyncStore } from "./sync/store.js";
import { SyncService } from "./sync/service.js";
import { eventStoreAppender, registerSyncRoutes, syncHandlers } from "./sync/routes.js";
import { localJournals, ReplicationRelay } from "./nodes/replication.js";
import { PlacementControl, type PlacementProgress } from "./nodes/placement-control.js";
import { registerProjectServerRoutes } from "./nodes/project-server-routes.js";
import { registerPlacementRoutes } from "./nodes/placement-routes.js";
import { applyRange, unsatisfiable } from "./http-range.js";
import { exists as routedExists } from "@ucch/workspace-fs/fs";
import { accountDefaults, deviceAccountHandlers } from "./nodes/device-account.js";
import { CredentialVault, DrizzleVaultStore } from "./nodes/credential-vault.js";
import { BridgeConnections } from "./nodes/bridge.js";
import { RemoteRuns, setRemoteRuns } from "./nodes/remote-runs.js";
import { databaseUrlOn, devDatabaseHandlers } from "./nodes/dev-db.js";
import { PreviewTunnels } from "./nodes/preview-tunnel.js";
import { AUTO_SERVER, LOCAL_NODE_ID, NODE_FEATURES, NODE_FENCE_MS, NODE_RELEASE, SETTLED_SESSION_RETENTION_DAYS, type NodeCapacity, type WorkspaceHostLoad } from "@ucch/protocol";
import { loadFromCapacity } from "./nodes/host-load.js";
import { DrizzleNodeStore } from "./nodes/store.js";
import { keptRepo, keptRepoRoot, keptRepoScope, StorageResolver } from "./nodes/storage.js";
import { RoutedProcessHost } from "./nodes/remote-process-host.js";
import { routedSubscribe } from "./nodes/watch.js";
import { nodeTerminal } from "./nodes/remote-terminal.js";
import { NodeConsoles } from "./nodes/console.js";
import { NotesService } from "./notes.js";
import { registerNoteRoutes } from "./notes-routes.js";
import { registerWorkspaceNoteRoutes } from "./workspace-notes-routes.js";
import { registerEnvRoutes } from "./env-routes.js";
import { registerAccountKeyRoutes } from "./account-keys-routes.js";
import { ApiKeyLimiter, ApiKeyStore, apiKeyRefusal, bearerApiKey } from "./api-keys.js";
import { EventStreams } from "./public-api/event-stream.js";
import { rewritePublicApi } from "./public-api/rewrite.js";
import { registerPublicApiRoutes } from "./public-api/routes.js";
import { PublicSessions } from "./public-api/sessions.js";
import { registerApiKeyRoutes } from "./api-keys-routes.js";
import { WebhookService } from "./webhooks.js";
import { registerWebhookRoutes } from "./webhooks-routes.js";
import { registerSkillRoutes } from "./skills-routes.js";
import { SkillAuditor, inScratchDir } from "./skill-audit.js";
import { SkillLibrary } from "./skill-folders.js";
import { skillHome } from "./skill-home.js";
import { dbSkillStore } from "./skills.js";
import { gitAuthFor, type GitAuthFor, type GitAuthSource } from "./git-auth.js";
import { DbGitAccounts, GITHUB_URL, checkTokenLive } from "./git-accounts.js";
import { registerProjectImports } from "./project-import-routes.js";
import { registerNativeImport } from "./native-import.js";
import { registerGitAccountRoutes } from "./git-accounts-routes.js";
import { hostFetch } from "./git-base-url.js";
import { registerModelKeyRoutes } from "./model-keys-routes.js";
import {
  DbModelKeys,
  accountOpenRouterKey,
  anonBalance,
  anonCatalogue,
  checkBalanceKeyLive,
  checkModelKeyLive,
  setModelKeyBase, baseUrlFor,
} from "./model-keys.js";
import { anonRouterCredits, openRouterCredits, type KeyCredits } from "./key-credits.js";
import { accountQuotasFor } from "./account-quotas.js";
import { AgentProfiles, toRef } from "./agent-profiles.js";
import { SessionWarmups, WARMUP_PROMPT, isWarmupProvider } from "./session-warmup.js";
import { registerAgentProfileRoutes } from "./agent-profiles-routes.js";
import { AntigravityAuth } from "./antigravity-auth.js";
import { backfillSessionTitles } from "./session-titles.js";
import { registerSessionRoutes } from "./session-routes.js";
import { EnquiryService, registerEnquiryRoutes } from "./enquiries.js";
import { registerOrchestratorRoutes } from "./orchestrator/routes.js";
import { OrchestratorService } from "./orchestrator/service.js";
import { registerProjectBoardRoutes } from "./project-board-routes.js";
import { exportFileName, loadSessionExport, renderSessionExport } from "./chat-export.js";
import { DbAccountKeys, KeyUsage, backfillAccountKeyMetadata, checkKeyLive } from "./account-keys.js";
import { DbStepUpStore } from "./step-up.js";
import { LoginThrottle } from "./login-throttle.js";
import { LOG_REDACT, LOG_SCRUB } from "./log-redact.js";
import { EnvVarService } from "./env-vars.js";
import { ENV_GRANT_MS, EnvUseService } from "./env-use.js";
import { SettledTasks } from "./settled-tasks.js";
import { TasksService } from "./tasks.js";
import { TodoMirror } from "./agent-todo.js";
import { NotesMirror, type MirroredNote } from "./agent-notes.js";
import { TaskArchiver } from "./task-archive.js";
import { registerTaskRoutes } from "./tasks-routes.js";
import { SessionQueue } from "./session-queue.js";
import { sessionQueueStore } from "./session-queue-store.js";
import { createGateQueue, runDoneGate } from "./done-gate.js";
import { diagnose } from "./edit-diagnostics.js";
import { registerSessionQueueRoutes } from "./session-queue-routes.js";
import { registerCommandRoutes } from "./commands-routes.js";
import { registerTranscribeRoutes, TIMED_INSTRUCTIONS, transcribeAudio } from "./transcribe-routes.js";
import { registerWritingAssistRoutes } from "./writing-assist-routes.js";
import { registerRuntimeRoutes } from "./runtimes-routes.js";
import { HarnessUpdater, prependPath } from "./harness-updates.js";
import { RuntimeManager } from "./runtimes/manager.js";
import { createRuntimeProviders } from "./runtimes/registry.js";
import { TaskPipeline } from "./task-pipeline.js";
import { TaskScheduler } from "./task-scheduler.js";
import { registerDatabaseRoutes } from "./database-routes.js";
import { registerSshRoutes } from "./ssh-routes.js";
import { SshHostService, SshPool } from "./ssh-hosts.js";
import { RemoteChatReactor } from "./remote-chat.js";
import { runRemoteSshTool } from "./remote-cli-turn.js";
import { DbRemoteChatStore } from "./remote-chat-store.js";
import { RemoteChatUploads } from "./remote-chat-uploads.js";
import { registerResourceRoutes, resourceFailure } from "./resource-routes.js";
import { KnowledgeService } from "./knowledge.js";
import { registerKnowledgeRoutes } from "./knowledge-routes.js";
import { ResourceStoreService, S3Backend, keyOf, readAll, resourceName } from "./resource-stores.js";
import { ResourceIndexer } from "./resource-index.js";
import { KnowledgeSummaries } from "./knowledge-summaries.js";
import { AgentKnowledge } from "./agent-knowledge.js";
import { AgentOutputs } from "./agent-outputs.js";
import { AgentDatabase } from "./agent-database.js";
import { KnowledgeCatalog } from "./knowledge-catalog.js";
import { WorkspaceMemberService } from "./workspace-members.js";
import { BackupService } from "./backup/service.js";
import { DrizzleBackupRecords } from "./backup/records.js";
import { DrizzleBackupSource } from "./backup/source.js";
import { DrizzleImportSink } from "./backup/sink.js";
import { registerBackupRoutes } from "./backup/routes.js";
import { registerCliRoutes } from "./backup/cli.js";
import { registerWorkspaceMemberRoutes } from "./workspace-members-routes.js";
import { FileShareService } from "./file-shares.js";
import { registerFileShareRoutes } from "./file-shares-routes.js";
import { NEW_PASSWORD_MIN, type EmailSignIn } from "./email-sign-in.js";
import { isPlaceholderTitle, memoriesDirsUnder, SESSION_RETENTION, SessionMemory, sessionKeywords, sharesKeyword, type MemoryBankRef } from "./session-memory.js";
import { WebProxy } from "./web-proxy.js";
import { FileWatcher } from "./file-watcher.js";
import { registerDbManagerRoutes } from "./db-manager-routes.js";
import { registerDbObjectRoutes } from "./db-object-routes.js";
import { registerDbRowRoutes } from "./db-row-routes.js";
import { registerDbServerRoutes } from "./db-server-routes.js";
import { adapterFor } from "./db-manager/index.js";
import { DatabaseConnectionService } from "./database-connections.js";
import { devServersFromConfig, writeDatabaseUrl, ensureProjectInfo, refreshIndexFiles, renderDefaultInfo } from "./dev-database.js";
import { probe } from "./database-probe.js";
import type { GitAuth } from "./git-auth.js";
import { GitService, type GitAuthor } from "./git.js";
import { registerGitRoutes } from "./git-routes.js";
import { SessionLanding } from "./session-landing.js";
import { registerSessionLandingRoutes } from "./session-landing-routes.js";
import { pullContextOf } from "./git-hosts/pull-context.js";
import { pullHost } from "./git-hosts/pulls.js";
import { describePull, pullRequestsBlock } from "./pull-mentions.js";
import { registerReviewRoutes } from "./review-routes.js";
import { FILE_READS, GitCache } from "./git-cache.js";
import { registerPublicRoutes } from "./public-routes.js";
import { CollabLink } from "./collab-link.js";
import { COLLAB_SECRET_HEADER, collabSecret } from "./collab/secret.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import {
  SessionBusyError,
  SessionLifecycle,
  SessionUnsavedError,
  type ProjectSettleSettings,
  type SessionRecord,
  type TreeSharers,
} from "./session-lifecycle.js";
import { cachedCatalogue, catalogue, keyQuota, setOpenRouterBase, streamCompletion, type KeyQuota } from "./openrouter.js";
import { isLoopback, LATENCY_BUCKETS, metricsAccess, recordVitals, registry, startRuntimeMetrics, StatementLabels } from "./metrics.js";
import { DbSnapshotStore, MetricsHistory } from "./metrics-history.js";
import { cleanValue } from "./metrics-data.js";
import { ServiceLogs } from "./metrics-logs.js";
import { systemReport } from "./metrics-system.js";
import { MetricsUrlStore, registerMetricsUrlRoutes } from "./metrics-url-routes.js";
import { recomputeProjectStats } from "./project-stats.js";
import { removeCliSessionFiles, removeOrphanCliFiles } from "./cli-session-files.js";
import { reviveSession } from "./session-revive.js";
import { ProjectActivityPublisher } from "./project-activity.js";
import { ResourceSampler } from "./resource-sampler.js";
import { CbmClient, cbmEnv, cbmPaths, prepareCbmRoot, probeCodeIndex } from "./code-index/cbm-client.js";
import { CodeIndexService } from "./code-index/service.js";
import { CodeIndexTools } from "./code-index/tools.js";
import { registerCodeIndexRoutes } from "./code-index/routes.js";
import { ensureConfig, memoryChanged } from "./code-index/setup.js";
import { runGit } from "./git-exec.js";
import { BrowserManager, describeVideo, findChromium, VideoError, videoLink, VideoReader } from "@ucch/browser";
import { BrowserLive, browserNotifier, browserRefusal, registerBrowserRoutes } from "./browser.js";
import { openRouterWindows, type SessionQuota, type SessionQuotas } from "./quotas.js";
import { TunnelRuntime, findCloudflared } from "./connect/tunnel-runtime.js";
import { ConnectService, adminCanSignIn } from "./connect/connect-service.js";
import { PairingService } from "./connect/pairing.js";
import { needsApproval, registerConnectRoutes } from "./connect/connect-routes.js";
import { allowedOriginsWith, clientIp, isConnectRequest, requestIsHttps, type RequestLike } from "./connect/request-origin.js";

const config = { ...loadConfig() };
const localPrincipal = config.DEV_AUTH_BYPASS || config.UCCH_NATIVE === "1";
const launchSecret = process.env.UCCH_LOCAL_SECRET;
delete process.env.UCCH_LOCAL_SECRET;
setOpenRouterBase(config.OPENROUTER_BASE_URL);
setModelKeyBase("openrouter", config.OPENROUTER_BASE_URL);

// Before anything else touches the database. Idempotent, so it runs on every
// boot and a fresh deployment needs no separate migration step.
await runMigrations(config.DATABASE_URL);

// Postgres by default; the embedded PGlite with DATABASE_DRIVER=pglite.
const db = await openDatabase(config.DATABASE_URL, { max: config.DB_POOL_MAX });

// What the kernel gives up first when memory runs short: everything started
// on someone's behalf, behind a raised OOM score and a lower CPU and I/O
// priority, never the server or Postgres. Not git, whose runs are brief.
const childPriority = { oomScoreAdj: config.CHILD_OOM_ADJ, nice: config.CHILD_NICE };
const priorityProbe = probePriorityTools(childPriority);
const wrapChild = priorityProbe.tools ? wrapperFor(priorityProbe.tools, childPriority) : unwrapped;
const nativeWrapper: typeof unwrapped = (argv, env, cwd) => nativeLaunch(config.WORKSPACE_ROOT, argv, env, cwd);
if (config.UCCH_NATIVE) void prepareGit(config.WORKSPACE_ROOT);
const wrapTerminal = config.UCCH_NATIVE ? nativeWrapper : priorityProbe.tools ? wrapperFor(priorityProbe.tools, terminalPriority(childPriority)) : unwrapped;


// Before any reactor can want it: a missing or read-only workspace root
// makes every clone and every file tool fail, and that is worth learning at
// boot rather than from a project that mysteriously has no files.
await ensureWorkspaceRoot(config.WORKSPACE_ROOT);
// Where each account's CLI logins live. Private to the server user: nothing
// the web service or a project process can read.
await mkdir(config.CREDS_ROOT, { recursive: true, mode: 0o700 });

/**
 * The vendor CLIs' updates (harness-updates.ts): `{HARNESS_ROOT}/bin` first
 * on PATH, so an update made from Settings wins over the image's copy, and
 * every child -- provider turns, terminals -- inherits it. Reconciled in the
 * background: it only drops updates a rebuilt image has caught up with and
 * links `bin/agy`, and until it finishes the previous links still serve.
 */
const harnessUpdater = new HarnessUpdater({
  root: config.HARNESS_ROOT ?? join(dirname(config.CREDS_ROOT), "harness"),
  antigravityBin: config.ANTIGRAVITY_BIN,
});
process.env.PATH = prependPath(harnessUpdater.binDir, process.env.PATH);
void harnessUpdater.reconcile().catch((error: unknown) => console.warn(JSON.stringify({ msg: "harness reconcile failed", error: String(error) })));

const bus = new EventBus();

// -- Headless nodes (plan10): where each workspace's bytes and processes are --

const nodeStore = new DrizzleNodeStore(db);
const nativeStore = new DrizzleNativeStore(db);
/** One login on main, used on every node (plan10 E). */
const credentialVault = new CredentialVault({
  credsRoot: config.CREDS_ROOT,
  store: new DrizzleVaultStore(db),
  boxKeyOf: (nodeId) => nodeRegistry.state(nodeId)?.boxKey ?? null,
  log: (message) => console.log(`[nodes] ${message}`),
});
/** Tool calls of agents on servers, kept through a lost link. */
const bridgeConnections = new BridgeConnections(join(config.CREDS_ROOT, "omp-scheduler.sock"));
const fencesOn = async (nodeId: string) => (await nodeStore.fencedOn(nodeId)).map((workspaceId) => ({ workspaceId, ms: NODE_FENCE_MS }));
const nodeRegistry: NodeRegistry = new NodeRegistry({
  prepare: async (nodeId, channel, features) => remoteRunsHere.reconcile(nodeId, channel, features, await fencesOn(nodeId)),
  store: nodeStore,
  mainVersion: NODE_RELEASE,
  boxKey: credentialVault.box.publicKey,
  handlers: (nodeId) => ({
    ...deviceAccountHandlers(nodeId, nodeStore, credentialVault, (owner) => accountDefaults(db, owner, config.DEFAULT_MODEL), () => nodeRegistry.state(nodeId)?.boxKey ?? null),
    ...bridgeConnections.handlers(nodeId),
    ...nativeHandlers(nodeId, { nodes: nodeStore, native: nativeStore }),
    ...syncHandlers(nodeId, syncService),
    ...delegation.handlers(nodeId),
    ...devDatabaseHandlers(devServersFromConfig(config), (engine) => usesDevDatabase(nodeId, engine)),
  }),
  features: () => Object.values(NODE_FEATURES).filter((name) => (name !== NODE_FEATURES.delegate && name !== NODE_FEATURES.delegatePlace) || config.DELEGATION),
  log: (message) => console.log(`[nodes] ${message}`),
});
/** What agents and terminals run on servers, kept through a lost link (plan17 D3). */
const remoteRunsHere = new RemoteRuns({
  registry: nodeRegistry,
  enabled: config.NODE_DETACH,
  fenced: async (id) => Boolean((await nodeStore.placementOf(id).catch(() => null))?.secondaryNodeId),
});
setRemoteRuns(remoteRunsHere);
/** Every `fs` call on `WORKSPACE_ROOT` and every git command goes to the workspace's node (plan10 C6). */
const storageResolver = new StorageResolver({ store: nodeStore, registry: nodeRegistry, workspaceRoot: config.WORKSPACE_ROOT });
/** Agent runs per workspace, held while it moves (plan10 D3). */
const runGate = new RunGate();
storageResolver.install();

/** Main's own disk, memory and load: the `local` node in the server picker (plan10 D1). */
async function localCapacity(): Promise<NodeCapacity | null> {
  const fs = await statfs(config.WORKSPACE_ROOT).catch(() => null);
  if (!fs) return null;
  const { totalmem, freemem, cpus, loadavg } = await import("node:os");
  // What this container may use, which on a shared host is less than what the host has.
  const cpu = resourceReadings?.cpu() ?? null;
  const memory = resourceReadings?.memory() ?? null;
  const limited = memory && memory.limitBytes > 0 ? memory : null;
  const cores = cpu ? Math.max(1, Math.round(cpu.cores)) : cpus().length;
  const cpuPercent = cpu ? Math.min(100, Math.max(0, cpu.rawPercent)) : undefined;
  return {
    diskTotal: fs.blocks * fs.bsize,
    diskFree: fs.bavail * fs.bsize,
    memTotal: limited ? limited.limitBytes : totalmem(),
    memFree: limited ? Math.max(0, limited.limitBytes - limited.usedBytes) : freemem(),
    cpus: cores,
    // The host's queue says nothing about a container held to a part of it.
    load1: cpuPercent !== undefined && cores < cpus().length ? (cores * cpuPercent) / 100 : (loadavg()[0] ?? 0),
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
    runs: fleet.busyOn(LOCAL_NODE_ID),
    maxRuns: config.AGENT_MAX_CONCURRENT_TOTAL,
  };
}

const placementChoices = registry.counter("ucch_placement_choices_total", "Servers chosen by UCCH itself, by whether the work stayed where it was and why.", ["choice", "reason"]);

/** The server with the most room, for work whose own is `home` (plan17 D7). Its place there is kept until the turn starts. */
async function pickServer(home: string): Promise<Required<FoundServer>> {
  const candidates = (await placementCandidates(nodeStore, nodeRegistry, localCapacity)).map((c) => ({ ...c, busy: fleet.busyOn(c.id) }));
  const chosen = chooseServer(candidates, { home, now: Date.now() });
  placementChoices.inc({ choice: chosen.nodeId === home ? "home" : "other", reason: chosen.skipped.some((s) => s.nodeId === home) ? (chosen.nodeId === home ? "all_busy" : "home_busy") : "most_room" });
  return { nodeId: chosen.nodeId, name: candidates.find((c) => c.id === chosen.nodeId)?.name ?? "the main server", reason: chosen.reason, kept: fleet.promise(chosen.nodeId) };
}

/**
 * Where a new workspace may go (plan10 D2): the server checks the picker's
 * choice again, as D1 ranks it now. Null when it may; the reason otherwise.
 */
async function placementRefusal(primaryNodeId: string, secondaryNodeId: string | null): Promise<string | null> {
  const candidates = await placementCandidates(nodeStore, nodeRegistry, localCapacity);
  const primary = rank(candidates, { role: "primary" }).find((r) => r.nodeId === primaryNodeId);
  if (!primary) return "that server does not exist";
  if (primary.blocked) return `that server cannot take a workspace: ${primary.blocked}`;
  if (secondaryNodeId) {
    const secondary = rank(candidates, { role: "secondary", exclude: primaryNodeId }).find((r) => r.nodeId === secondaryNodeId);
    if (!secondary) return "the backup server does not exist";
    if (secondary.blocked) return `the backup server cannot hold the copy: ${secondary.blocked}`;
  }
  return null;
}

/** The same for one project or session: D1 weighed for CPU and memory, on servers new enough to hold one. */
async function workRefusal(nodeId: string): Promise<string | null> {
  const candidates = await placementCandidates(nodeStore, nodeRegistry, localCapacity);
  const found = rank(candidates, { role: "primary", weigh: "work", capabilities: PROJECT_CAPABILITIES }).find((r) => r.nodeId === nodeId);
  if (!found) return "that server does not exist";
  return found.blocked ? `that server cannot take it: ${found.blocked}` : null;
}

/** The server `project.create` or `thread.create` names, checked; null when the work would be there anyway. */
async function resolveCommandServer(command: PlacedCommand): Promise<{ nodeId: string | null } | { refusal: string }> {
  if (command.serverNodeId === AUTO_SERVER) {
    const home = command.type === "project.create" ? (await storageResolver.placementOf(command.workspaceId))?.primaryNodeId ?? LOCAL_NODE_ID : await storageResolver.nodeOfProject(command.projectId);
    const picked = await pickServer(home);
    // Its first message follows by itself, or the person takes their time over it.
    setTimeout(picked.kept.release, 60_000).unref();
    const resolved = await resolveCommandServer({ ...command, serverNodeId: picked.nodeId });
    // A session of a project that is not in the cloud, or is moving, stays where it is.
    return "refusal" in resolved && picked.nodeId !== home ? { nodeId: null } : resolved;
  }
  const nodeId = command.serverNodeId;
  if (command.type === "project.create") {
    if (((await storageResolver.placementOf(command.workspaceId))?.primaryNodeId ?? LOCAL_NODE_ID) === nodeId) return { nodeId: null };
  } else {
    const project = await storageResolver.projectPlacementOf(command.projectId);
    if (project?.placementState === "moving") return { refusal: "this project is being moved to another server; try again when that is done" };
    const home = await storageResolver.nodeOfProject(command.projectId);
    if (command.parentThreadId) {
      if ((await serverOfThreadId(command.parentThreadId)) === nodeId) return { nodeId: null };
    } else if (home === nodeId) return { nodeId: null };
    const [row] = await db.select({ location: projects.location }).from(projects).where(eq(projects.id, command.projectId)).limit(1);
    if (row && row.location !== "cloud") return { refusal: "only a cloud project's sessions can run on another server" };
  }
  const refusal = await workRefusal(nodeId);
  return refusal ? { refusal } : { nodeId };
}

/** The server the person named for a subagent. Anything but a match that can take it now is an error that lists them. */
async function findSubagentServer(parentThreadId: string, name: string): Promise<FoundServer | { error: string }> {
  if (name.trim().toLowerCase() === AUTO_SERVER) return pickServer(await serverOfThreadId(parentThreadId));
  const ranked = rank(await placementCandidates(nodeStore, nodeRegistry, localCapacity), { role: "primary", weigh: "work", capabilities: PROJECT_CAPABILITIES });
  const wanted = name.trim().toLowerCase();
  const names = new Map((await nodeStore.listNodes()).map((n) => [n.id, n.name]));
  const found = ranked.filter((r) => names.get(r.nodeId)?.toLowerCase() === wanted || (r.nodeId === LOCAL_NODE_ID && ["main", "local"].includes(wanted)));
  const listed = ranked.map((r) => {
    const label = r.nodeId === LOCAL_NODE_ID ? `main (${names.get(r.nodeId) ?? "this server"})` : names.get(r.nodeId);
    return `${label}: ${r.blocked ?? (r.reasons.join(", ") || "available")}`;
  });
  if (found.length !== 1) {
    const [parent] = await db.select({ owner: threads.credentialUserId }).from(threads).where(eq(threads.id, parentThreadId)).limit(1);
    const owner = parent?.owner;
    if (owner) listed.push(...(await delegation.names(owner)));
  }
  if (found.length !== 1) return { error: `${found.length ? "more than one server is" : "no server is"} named "${name}". Servers: ${listed.join("; ")}` };
  const label = names.get(found[0]!.nodeId) ?? name;
  // Where the parent already is, it needs no room of its own.
  if (found[0]!.blocked && (await serverOfThreadId(parentThreadId)) !== found[0]!.nodeId) return { error: `${label} cannot take it: ${found[0]!.blocked}. Ask the person how to go on. Servers: ${listed.join("; ")}` };
  return { nodeId: found[0]!.nodeId, name: label };
}

/** Files a subagent's folder on another server goes without, by name: it says what is missing rather than guessing. */
async function leftOutOfClone(parentThreadId: string, nodeId: string): Promise<string> {
  if ((await serverOfThreadId(parentThreadId)) === nodeId) return "";
  const [parent] = await db.select().from(threads).where(eq(threads.id, parentThreadId)).limit(1);
  if (!parent) return "";
  const { names, more } = await projectGit.ignoredIn(treeFor(config.WORKSPACE_ROOT, parent.projectId, parent));
  if (!names.length) return "";
  return `This folder is a copy on another server. Files git ignores were not copied: ${names.join(", ")}${more ? ` and ${more} more` : ""}. Install dependencies again if you need them. If the task needs a file that is missing, such as a .env, say which one instead of making it up.`;
}

/** What a subagent on another server changed, as a branch in its parent's repository, told for its answer. */
async function bringSubagentBack(childThreadId: string): Promise<string> {
  const [child] = await db.select().from(threads).where(eq(threads.id, childThreadId)).limit(1);
  if (!child?.nodeId || child.treeHash || !child.branch || !child.parentThreadId || child.worktreeState !== "ready") return "";
  try {
    const [parent] = await db.select().from(threads).where(eq(threads.id, child.parentThreadId)).limit(1);
    const { base, files } = await projectGit.importClone(child.projectId, child.hash, child.branch, parent ? treeFor(config.WORKSPACE_ROOT, child.projectId, parent) : projectRoot(config.WORKSPACE_ROOT, child.projectId), child.title);
    if (!files.length) return "It changed no files.";
    const shown = files.slice(0, 50).map((f) => `- ${f}`);
    if (files.length > shown.length) shown.push(`- and ${files.length - shown.length} more`);
    return [
      `Its changes are on the branch ${child.branch} in this repository. They are not in your files yet. It started from ${base.slice(0, 12)} and changed:`,
      ...shown,
      `To apply them, commit your own work, then run: git cherry-pick ${base}..${child.branch}`,
    ].join("\n");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `Its changes could NOT be brought back: ${reason}\nThey are kept on ${await nodeName(child.nodeId)}, in its session ${child.hash}.`;
  }
}

/** A message into a session whose folder is being copied to another server would write behind the copy. */
async function refuseWhileMoving(threadId: string): Promise<void> {
  const held = runGate.pausedReason(threadId);
  if (held) throw new Error(held);
  const [row] = await db.select({ state: projects.placementState, nodeId: threads.nodeId }).from(threads).innerJoin(projects, eq(projects.id, threads.projectId)).where(eq(threads.id, threadId)).limit(1);
  if (row?.state === "moving" && !row.nodeId && runGate.pausedReason((await access.projectOfThread(threadId)) ?? "")) throw new Error("its project is being moved to another server; try again in a minute");
}

/** Whether anything on a worker was made with a development database of that engine. A personal device never gets one. */
async function usesDevDatabase(nodeId: string, engine: string): Promise<boolean> {
  if ((await nodeStore.getNode(nodeId))?.kind !== "server") return false;
  const [row] = await db.select({ id: dbEvents.id }).from(dbEvents)
    .innerJoin(projects, eq(projects.id, dbEvents.projectId))
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(and(eq(dbEvents.type, "project.created"), sql`${dbEvents.payload}->'database'->>'engine' = ${engine}`,
      or(sql`coalesce(${projects.nodeId}, ${workspaces.primaryNodeId}) = ${nodeId}`,
        sql`exists (select 1 from ${threads} where ${threads.projectId} = ${projects.id} and ${threads.nodeId} = ${nodeId})`)))
    .limit(1);
  return Boolean(row);
}

/** After a move: `DATABASE_URL` in `.env` changes only when it is exactly what UCCH wrote for the old server. */
async function rewriteDatabaseUrl(projectId: string, from: string, to: string): Promise<void> {
  const [row] = await db.select({ payload: dbEvents.payload }).from(dbEvents).where(and(eq(dbEvents.projectId, projectId), eq(dbEvents.type, "project.created"))).limit(1);
  const database = (row?.payload as { database?: { engine: "postgresql" | "mysql"; name: string } } | undefined)?.database;
  const server = database && devServersFromConfig(config)[database.engine];
  if (!database || !server) return;
  const dir = projectRoot(config.WORKSPACE_ROOT, projectId);
  const written = databaseUrlOn(server, database.name, from !== LOCAL_NODE_ID);
  const text = await readFile(join(dir, ".env"), "utf8").catch(() => "");
  if (text.split("\n").includes(`DATABASE_URL=${written}`)) await writeDatabaseUrl(dir, databaseUrlOn(server, database.name, to !== LOCAL_NODE_ID));
}

/** A project's sessions whose folder is a clone on a server of its own. */
async function sessionsElsewhere(projectId: string): Promise<{ id: string; projectId: string; hash: string; nodeId: string }[]> {
  const rows = await db.select({ id: threads.id, projectId: threads.projectId, hash: threads.hash, nodeId: threads.nodeId }).from(threads)
    .where(and(eq(threads.projectId, projectId), isNotNull(threads.nodeId), isNull(threads.treeHash), eq(threads.worktreeState, "ready")));
  return rows.map((r) => ({ ...r, nodeId: r.nodeId! }));
}

/** Files on a server that nothing will route to once their row is gone. */
type LeftBehind = { scope: string; nodeId: string; roots: string[] };

function cloneOf(session: { id: string; projectId: string; hash: string; nodeId: string }): LeftBehind {
  return { scope: session.id, nodeId: session.nodeId, roots: [`.worktrees/${session.projectId}/${session.hash}`, `.snapshots/${session.projectId}/${session.hash}`] };
}

/** Everything of a project that is not on main, read before its rows go. */
async function filesElsewhere(projectId: string): Promise<LeftBehind[]> {
  const home = await storageResolver.nodeOfProject(projectId);
  const clones = (await sessionsElsewhere(projectId)).map(cloneOf);
  // Any server may have run a session of it once: dropping what is not there does nothing.
  const kept = (await nodeStore.listNodes()).filter((n) => n.kind === "server" && n.status !== "revoked")
    .map((n) => ({ scope: keptRepoScope(projectId), nodeId: n.id, roots: [keptRepoRoot(projectId, n.id)] }));
  return [...clones, ...kept, ...(home === LOCAL_NODE_ID ? [] : [{ scope: projectId, nodeId: home, roots: await nodeStore.projectRootsOf(projectId) }])];
}

/** Deleted by the next sweep, or once the server is back. */
async function queueCleanups(left: readonly LeftBehind[]): Promise<void> {
  for (const row of left) await nodeStore.addCleanup({ ...row, deleteAfter: new Date() });
}
const store = new EventStore(db, bus, {
  historyCacheEvents: config.HISTORY_CACHE_EVENTS,
  historyCacheBytes: config.HISTORY_CACHE_MB * 1024 * 1024,
});

// A turn lives in this process, so nothing that was running before the
// restart is running now: each one cut off keeps what it had streamed, is
// closed as interrupted, and continues on its own session once the server
// is up (`recoverInterruptedTurns`, plan2 §4.1, plan6 §4).
const recovered = await recoverInterruptedTurns(db, store, (error) => console.error(error));
await closePendingChecks(db, store, (error) => console.error(error));

// Why the previous process ended (plan15 L3d): its exit marker beside the
// credential directories, and the cgroup's OOM kills since the last boot.
const boot = recordBoot(join(dirname(config.CREDS_ROOT), "server-exit.json"));
const bootHistory = keepBoot(join(dirname(config.CREDS_ROOT), "server-boots.json"), boot.record);
console.warn(JSON.stringify({ msg: "server.booted", ...boot.record, interruptedTurns: recovered.reset.length }));
process.on("exit", (code) => boot.exited({ code }));

// An error nothing caught (process-guard.ts): one failed background task is
// logged and survived; anything worse shuts down in order and starts again.
const uncaughtErrors = registry.counter("server_uncaught_errors_total", "Errors nothing caught, by kind", ["kind"]);
const guard = new ProcessGuard({
  log: ({ kind, error }) => console.error(JSON.stringify({ msg: "uncaught error", kind, error: error instanceof Error ? (error.stack ?? error.message) : String(error) })),
  onError: (kind) => uncaughtErrors.inc({ kind }),
  restart: (reason) => void shutdown("crash", reason),
}).install();

// The server-wide CPU and memory limits (plan6 §1), and what keeps the
// server under them by pausing running agents (plan6 §3). The readings are
// bound once the sampler exists, further down; until then there are none,
// and nothing is paused.
const serverSettings = new ServerSettingsStore(db);
await serverSettings.load();
// Before anything that builds a URL: a saved address goes onto `config`,
// unless the environment names one. `config` is read when a URL is built,
// never copied, so a change made later is followed too.
const serverAddress = new ServerAddressStore(db, config);
await serverAddress.load();
const addressProbes = new AddressProbes();
const firstSetup = new FirstSetup(db, config, serverAddress);
await firstSetup.load();
if (!hasSignInMethod(config) && !firstSetup.required) {
  const [passwordUser] = await db.select({ id: users.id }).from(users).where(isNotNull(users.passwordHash)).limit(1);
  if (!passwordUser) throw new Error(NO_SIGN_IN_METHOD);
}
// The live-metrics URL (metrics-url-routes.ts): loaded before the HTTP
// server exists, since its request handler asks it which paths are its own.
const metricsUrl = new MetricsUrlStore(db, config.SECRET_KEY);
await metricsUrl.load();
let resourceReadings: {
  cpu(): { percent: number; rawPercent: number; cores: number; at: number } | null;
  memory(): { usedBytes: number; limitBytes: number; at: number } | null;
} | null = null;
const governor = new ResourceGovernor({
  readings: { cpu: () => resourceReadings?.cpu() ?? null, memory: () => resourceReadings?.memory() ?? null },
  settings: () => serverSettings.resources,
  // Idle browser sessions go first when memory is at its limit. `browser` is
  // declared further down; the governor only ticks once the sampler runs.
  // So do agents waiting for a message still being typed.
  reclaim: async () => (await agentTurns.reclaimWarm()) + ((await browser?.reclaim()) ?? 0),
  log: (message, details) => console.warn(JSON.stringify({ msg: message, ...details })),
});

/**
 * Per-project runtime versions (PHP today): installed once under
 * RUNTIMES_ROOT, picked per project in `.agent/runtimes.json`, and put first
 * on the PATH of every terminal, command button and agent the project runs.
 */
const runtimesRoot = config.RUNTIMES_ROOT ?? join(dirname(config.CREDS_ROOT), "runtimes");
await mkdir(runtimesRoot, { recursive: true });
const previewBindings = new PreviewBindings(join(runtimesRoot, "preview-hosts"), config.WORKSPACE_ROOT);
/** A project's dev server wherever it runs: on main, on the project's server, or on one a session of it works on. */
const previewTunnels = new PreviewTunnels({
  registry: nodeRegistry,
  host: (projectId) => previewBindings.host(projectId),
  local: (projectId, port) => previewBindings.target(projectId, port),
  serversOf: async (projectId) => [...new Set([await storageResolver.nodeOfProject(projectId), ...(await sessionsElsewhere(projectId)).map((s) => s.nodeId)])],
});
/**
 * Each project's workspace, for its package caches (plan3 §2.6): read once
 * at boot, and filled in as projects are created. Unknown, a project gets
 * caches of its own, never another workspace's.
 */
const projectWorkspaces = new Map<string, string>(
  (await db.select({ id: projects.id, workspaceId: projects.workspaceId }).from(projects)).map((row) => [row.id, row.workspaceId]),
);
const runtimes = new RuntimeManager({
  root: runtimesRoot,
  workspaceRoot: config.WORKSPACE_ROOT,
  workspaceOf: (projectId) => projectWorkspaces.get(projectId) ?? null,
  providers: createRuntimeProviders(runtimesRoot),
  autoInstall: config.RUNTIMES_AUTO_INSTALL,
  changed: (projectId) =>
    bus.publish({
      seq: null,
      projectId,
      threadId: null,
      event: { type: "resource.changed", projectId, resource: "runtimes" },
    }),
  log: (error, context) => app.log.warn({ err: error }, context),
});

/** Framework profiles applied at creation and changed later (plan3). */
const frameworks = new FrameworkService({
  runtimes,
  scaffold: config.FRAMEWORK_SCAFFOLD,
  wrapArgv: (argv) => wrapChild(argv),
  log: (error, context) => app.log.warn({ err: error }, context),
});

/**
 * Everything a project's process gets besides PATH: the runtimes' caches
 * and homes, and the framework's own variables (`framework.json`).
 */
const projectEnv = (cwd: string, threadId?: string): Record<string, string> | null => {
  const projectId = projectIdOfPath(config.WORKSPACE_ROOT, cwd);
  if (!projectId) return null;
  const host = previewBindings.host(projectId);
  const framework = frameworkProcessEnv(projectRoot(config.WORKSPACE_ROOT, projectId));
  if (framework.ASPNETCORE_URLS === "http://0.0.0.0:5000") framework.ASPNETCORE_URLS = `http://${host}:5000`;
  return { ...runtimes.envFor(cwd), ...framework, ...dockerEnv(projectId, threadId), UCCH_PREVIEW_HOST: host, SERVER_HOST: host };
};

/**
 * Docker through the UCCH gateway (documentation/architecture.md, "Docker
 * gateway"): every agent turn and terminal in a project gets `DOCKER_HOST`
 * and a token naming the project -- and the session, for a turn -- which the
 * gateway labels its containers with and caps them by.
 */
const dockerOn = dockerEnabled(config);
function dockerEnv(projectId: string, threadId?: string): Record<string, string> {
  if (!dockerOn) return {};
  try {
    const { dockerMemoryMb, dockerCpus } = serverSettings.resources;
    return dockerEnvFor({
      gatewayUrl: config.DOCKER_GATEWAY_URL!,
      secret: config.DOCKER_GATEWAY_SECRET!,
      root: join(config.CREDS_ROOT, "docker"),
      caller: { role: "agent", projectId, ...(threadId ? { threadId } : {}), memoryMb: dockerMemoryMb, cpus: dockerCpus },
    });
  } catch (error) {
    app.log.warn({ err: error, projectId }, "could not write the Docker client config");
    return {};
  }
}
const dockerMonitor = dockerOn
  ? new DockerMonitor({
      gatewayUrl: config.DOCKER_GATEWAY_URL!,
      secret: config.DOCKER_GATEWAY_SECRET!,
      workspaceRoot: config.WORKSPACE_ROOT,
      log: (line) => app.log.warn(line),
    })
  : null;
/** A session archived or deleted: what it started is stopped, and kept for an admin to start again. */
function stopSessionContainers(threadId: string): void {
  if (!dockerMonitor) return;
  void dockerMonitor
    .stopThread(threadId)
    .then((n) => n > 0 && app.log.info({ threadId, stopped: n }, "stopped the session's containers"))
    .catch((error: unknown) => app.log.warn({ err: error, threadId }, "could not stop the session's containers"));
}

// A message whose turn never opened before the restart left its thread
// `queued`, refusing every new message. Released through the log, not a
// bare update like the one above, so the chat says why nothing answered.
const dequeued = await db
  .select({ id: threads.id, projectId: threads.projectId })
  .from(threads)
  .where(and(eq(threads.status, "queued"), not(isMirror)));
for (const thread of dequeued) {
  const event: DomainEvent = { type: "turn.dequeued", threadId: thread.id, reason: "restart" };
  await store.append({ projectId: thread.projectId, threadId: thread.id }, [event], (tx) =>
    applyProjection(tx, [event], null),
  );
}
const apiKeyStore = new ApiKeyStore(db);
const auth = new AuthService(db, config, apiKeyStore);

// UCCH Connect (plan9): the tunnel, its settings, and pairing links. Made
// here, before the routes, because the origin check and every sign-in ask
// whether a request came through the tunnel.
const tunnel = new TunnelRuntime({
  // The server's own listener, which serves the web app too when
  // WEB_UPSTREAM is set (the container; see documentation/connect.md).
  originUrl: `http://127.0.0.1:${config.PORT}`,
  findBinary: () => findCloudflared(config.CLOUDFLARED_PATH),
  onForceHttp2: () => connect.rememberHttp2(),
});
const connect = new ConnectService({
  db,
  runtime: tunnel,
  env: config,
  adminCanSignIn: () => adminCanSignIn(db, config.SERVER_ADMIN_EMAILS),
  remoteSessionCount: () => auth.remoteSessionCount(),
  // Hidden and off for now: the tunnel refuses to start, and Settings does
  // not list Remote access. Remove this to bring it back.
  disabled: true,
});
await connect.load();
const pairings = new PairingService(db);

/** The visitor's address: Cloudflare's word for it through the tunnel, `TRUSTED_PROXIES`' otherwise. */
const clientIpOf = (request: RequestLike): string => clientIp(request, connect.tunnelHost);
const viaTunnel = (request: RequestLike): boolean => isConnectRequest(request, connect.tunnelHost);
const workspaceService = new WorkspaceService(db);
const access = new ProjectAccess(db);
/** An admin of the whole server (see `isServerAdmin`): sees Settings -> Admin and is never capped. */
const serverAdminCheck = (userId: string): Promise<boolean> => isServerAdmin(db, config.SERVER_ADMIN_EMAILS, userId);
/** What each account may reach, as a server admin set it on Settings -> Admin -> Users. */
const accountAccess = new AccountAccessService(db, serverAdminCheck);

/**
 * The code index (plan7): codebase-memory-mcp over one MCP session, every
 * project's main checkout indexed under the server's own cache root, and
 * the `code_*` tools every harness is offered. The binary is probed in
 * the background at boot; until it answers, and if it never does, the
 * feature is unavailable and nothing else changes.
 */
const codeIndexPaths = cbmPaths(config.CODE_INDEX_ROOT);
let codeIndexProbe: { ok: true; version: string } | { ok: false; reason: string } = { ok: false, reason: "the code index is starting" };
const cbm = new CbmClient({
  bin: config.CODE_INDEX_BIN,
  paths: codeIndexPaths,
  allowedRoot: config.WORKSPACE_ROOT,
  workers: config.CODE_INDEX_MAX_WORKERS,
  memBudgetMb: () => serverSettings.codeIndex.maxRssMb,
  wrapArgv: wrapChild,
  log: (message, details) => console.warn(JSON.stringify({ msg: message, ...details })),
});
const codeIndex = new CodeIndexService({
  db,
  client: cbm,
  workspaceRoot: config.WORKSPACE_ROOT,
  cacheDir: codeIndexPaths.cache,
  root: codeIndexPaths.root,
  settings: () => serverSettings.codeIndex,
  probe: () => codeIndexProbe,
  // Under memory or CPU pressure no new index job starts (plan7 §4).
  held: () => governor.holding,
  head: (cwd) => runGit(["rev-parse", "--verify", "-q", "HEAD"], cwd, 10_000, { read: true }).then((out) => out.trim() || null, () => null),
  log: (message, details) => console.warn(JSON.stringify({ msg: message, ...details })),
});
const agentOutputs = config.TOOL_OUTPUT_CAPTURE ? new AgentOutputs({ db }) : undefined;
const codeIndexTools = new CodeIndexTools({
  ...(agentOutputs ? { outputs: agentOutputs } : {}),
  db,
  call: (name, args, options) => cbm.call(name, args, options),
  workspaceRoot: config.WORKSPACE_ROOT,
  workspaceAllows: (workspaceId, userId, permission) => workspaceService.allows(workspaceId, userId, permission),
  unavailable: () => codeIndex.unavailable(),
  rows: (projectIds) => codeIndex.rows(projectIds),
  links: (workspaceId, serving) => codeIndex.links(workspaceId, serving),
});
void (async () => {
  try {
    await prepareCbmRoot(codeIndexPaths);
  } catch (error) {
    codeIndexProbe = { ok: false, reason: `cannot prepare ${config.CODE_INDEX_ROOT}: ${error instanceof Error ? error.message : String(error)}` };
    console.warn(JSON.stringify({ msg: "code index unavailable", reason: codeIndexProbe.reason }));
    return;
  }
  codeIndexProbe = await probeCodeIndex(config.CODE_INDEX_BIN, cbmEnv({ paths: codeIndexPaths, allowedRoot: config.WORKSPACE_ROOT }));
  if (!codeIndexProbe.ok) {
    console.warn(JSON.stringify({ msg: "code index unavailable", reason: codeIndexProbe.reason }));
    return;
  }
  await ensureConfig(cbm, serverSettings.codeIndex, (message, details) => console.warn(JSON.stringify({ msg: message, ...details })));
  await codeIndex.start();
})().catch((error: unknown) => console.error("code index failed to start", error));
serverSettings.onCodeIndexChange((next, before) => {
  if (!codeIndexProbe.ok) return;
  void (async () => {
    await ensureConfig(cbm, next);
    // The daemon reads its memory budget once, when it starts.
    if (memoryChanged(next, before)) await cbm.restart();
    if (next.enabled && !before.enabled) await codeIndex.start();
  })().catch((error: unknown) => console.error("could not apply the code index settings", error));
});
const composer = new ComposerStore();
const presence = new PresenceStore();

/**
 * The activity log. A project's lines go to the project's topic, so its
 * Activity page grows as things happen; an account's go to the account's.
 */
const audit = new AuditLog(
  db,
  (projectId, userId, event) => {
    if (projectId) bus.publish({ seq: null, projectId, threadId: null, event });
    else if (userId) bus.publishToUser(userId, event);
  },
  (error) => app.log.error({ err: error }, "could not write to the activity log"),
);
/** "Last used" on the API keys page: touched when a stored key is decrypted for a call. */
const modelKeyStore = new DbModelKeys(db, config.SECRET_KEY ?? "");
const gitAccountStore = new DbGitAccounts(db, config.SECRET_KEY ?? "");
const keyUsage = new KeyUsage(db, (error) => app.log.warn({ err: error }, "could not record key use"));
const workspaceFiles = new WorkspaceFiles(config.WORKSPACE_ROOT);
const storageService = new StorageService(db, workspaceService, config.WORKSPACE_ROOT);
const storageQuota = new StorageQuota(db, storageService);

/**
 * Attachment staging: `WORKSPACE_ROOT/.uploads`, beside the project
 * directories rather than inside any of them, so nothing the agent or the
 * file panel can reach sees a file until it is placed deliberately.
 */
const uploads = new UploadStore(
  config.WORKSPACE_ROOT,
  workspaceFiles,
  { maxBytes: config.UPLOAD_MAX_BYTES, ttlMs: config.UPLOAD_TTL_HOURS * 3600_000 },
  ({ projectId, uploadId, change, path }) =>
    bus.publish({
      seq: null,
      projectId,
      threadId: null,
      event: { type: "upload.changed", projectId, uploadId, change, ...(path ? { path } : {}) },
    }),
);

/**
 * The Antigravity pilot (plan11): on for one configured user, or off with
 * the reason logged. Unsetting either variable and restarting is the
 * rollback: the provider is gone, its turns refused, its history kept.
 */
// With ANTIGRAVITY_BIN unset, the `agy` the image installed, through the link updates replace.
if (config.UCCH_NATIVE) {
  config.ANTIGRAVITY_PILOT_USER_ID = DEV_USER_ID;
  config.ANTIGRAVITY_BIN ||= process.env.PATH?.split(delimiter)
    .filter(dir => isAbsolute(dir)).map(dir => join(dir, process.platform === "win32" ? "agy.exe" : "agy"))
    .find(file => existsSync(file)) ?? harnessUpdater.managedAgy;
}
const antigravityAtBoot = antigravityPilot({ ...config, ANTIGRAVITY_BIN: config.ANTIGRAVITY_BIN || harnessUpdater.managedAgy });
if (antigravityAtBoot.enabled) console.log(JSON.stringify({ msg: "Antigravity pilot enabled for one user", sandbox: antigravityAtBoot.sandbox }));
else if (config.ANTIGRAVITY_BIN || config.ANTIGRAVITY_PILOT_USER_ID) console.warn(JSON.stringify({ msg: `Antigravity pilot disabled: ${antigravityAtBoot.reason}` }));

/**
 * The vendor CLIs as providers. They run on the host until the container
 * runtime lands -- `HostProcessHost` is the seam a `docker exec` host later
 * replaces -- and are gated exactly like the host shell they amount to.
 */
const providerService = new ProviderService(
  db,
  config,
  new RoutedProcessHost({
    local: new HostProcessHost({ wrapArgv: config.UCCH_NATIVE ? nativeWrapper : wrapChild }),
    credsRoot: config.CREDS_ROOT,
    bridgeSocket: join(config.CREDS_ROOT, "omp-scheduler.sock"),
    credentials: (nodeId, ref, channel) => credentialVault.ensure(nodeId, ref, channel),
    credentialsDone: (nodeId, ref) => credentialVault.runEnded(nodeId, ref),
    gate: runGate,
    workspaceOf: (path) => storageResolver.holdsOf(path),
  }),
  createProviders({
    claudeBin: config.CLAUDE_BIN,
    codexBin: config.CODEX_BIN,
    codexSandbox: config.CODEX_SANDBOX,
    codexTransport: config.CODEX_TRANSPORT,
    ompBin: config.OMP_BIN,
    ...(antigravityAtBoot.enabled ? { antigravity: { bin: antigravityAtBoot.bin, sandbox: antigravityAtBoot.sandbox } } : {}),
    isRepo: (cwd) => existsSync(join(cwd, ".git")),
  }),
  (cwd) => runtimes.pathFor(cwd),
  projectEnv,
);

/**
 * The banks one session may recall besides its own (`session-memory.ts`):
 * its project's shared bank always; then in a project workspace every
 * other session of the project that is active (not archived) or settled,
 * and in a session workspace the other active sessions sharing a keyword
 * with it -- their titles, or its prompt while it has none.
 */
async function recallableBanks(session: MemoryBankRef, text: string): Promise<MemoryBankRef[]> {
  const [project] = await db
    .select({ workspaceId: projects.workspaceId, name: projects.name, kind: workspaces.kind })
    .from(projects)
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(eq(projects.id, session.projectId))
    .limit(1);
  if (!project) return [];
  const banks: MemoryBankRef[] = [{ projectId: session.projectId, threadId: null }];
  const others = (rows: { projectId: string; threadId: string }[]) =>
    rows.filter((row) => row.threadId !== session.threadId).map((row) => ({ projectId: row.projectId, threadId: row.threadId }));

  if (project.kind !== "session") {
    const rows = await db
      .select({ projectId: threads.projectId, threadId: threads.id })
      .from(threads)
      .where(
        and(
          eq(threads.projectId, session.projectId),
          or(eq(threads.settleState, "settled"), sql`${threads.archivedAt} is null`),
        ),
      );
    return [...banks, ...others(rows)];
  }

  // A session workspace: each session is a project, and only the active ones count.
  const rows = await db
    .select({ projectId: threads.projectId, threadId: threads.id, title: threads.title, name: projects.name })
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .where(
      and(
        eq(projects.workspaceId, project.workspaceId),
        sql`${threads.settleState} is distinct from 'settled'`,
        sql`${threads.archivedAt} is null`,
      ),
    );
  const mine = rows.filter((row) => row.projectId === session.projectId);
  const title = mine.find((row) => row.threadId === session.threadId)?.title;
  const own = sessionKeywords(
    [project.name, isPlaceholderTitle(title) ? text.slice(0, 2000) : title].filter(Boolean).join(" "),
  );
  const matching = rows.filter(
    (row) => row.projectId !== session.projectId && sharesKeyword(own, sessionKeywords(`${row.name} ${row.title}`)),
  );
  // The same session's other threads (a handoff's, a subagent's) are itself.
  return [
    ...banks,
    ...others(mine),
    ...[...new Set(matching.map((row) => row.projectId))].map((projectId) => ({ projectId, threadId: null })),
    ...others(matching),
  ];
}

/** Every OMP run's memory: one bank per session, recalled by the workspace's rules. */
const sessionMemory = new SessionMemory(
  {
    memoriesDir: (subject) => join(providerService.ensureCredsDir(subject, "omp"), "memories"),
    allMemoriesDirs: () => memoriesDirsUnder(config.CREDS_ROOT),
    recallable: recallableBanks,
    exists: async (bank) => {
      const [row] = bank.threadId
        ? await db.select({ id: threads.id }).from(threads).where(eq(threads.id, bank.threadId)).limit(1)
        : await db.select({ id: projects.id }).from(projects).where(eq(projects.id, bank.projectId)).limit(1);
      return Boolean(row);
    },
  },
  (error) => app.log.error({ err: error }, "could not gather or keep a session's memory"),
);

/** Named Claude Code and Codex subscription accounts, each its own login folder. */
const agentProfiles = new AgentProfiles(
  db,
  (subject, provider, profile) => void providerService.ensureCredsDir(subject, provider, profile),
  (subject, provider, profile) => providerService.removeProfileDir(subject, provider, profile),
  // The Antigravity pilot's one profile, for its user alone (plan11).
  (subject) => (providerService.antigravityEligible(subject) ? ["antigravity"] : []),
);

providerService.onRoom = (subject, provider, profile) => {
  void agentProfiles.clearLimited(subject, provider, profile).catch((error: unknown) => app.log.warn({ err: error, provider }, "clearing an account's limit failed"));
};

/**
 * Each account's session timer: at the minutes its schedule names, one small
 * prompt on that account, so the plan's session window starts then.
 */
const sessionWarmups = new SessionWarmups({
  scheduled: () => agentProfiles.withSessionTimer(),
  fire: async (row, signal) => {
    if (!isWarmupProvider(row.provider)) throw new Error("This account has no session timer.");
    if (!cliProvidersEnabled(config)) throw new Error("Claude Code and Codex are disabled on this server.");
    const resolved = await providerService.resolve(row.subject, row.provider, { profile: toRef(row) });
    const asker = resolved.provider as { ask?: (input: import("@ucch/providers").ProviderAskInput) => Promise<string> };
    if (!asker.ask) throw new Error("This server's provider cannot send a one-off prompt.");
    // An empty folder of its own: the prompt has no tools, and no project to read.
    const cwd = join(providerService.credsRoot, row.subject, ".session-timer");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    await asker.ask({ ctx: resolved.ctx(cwd), prompt: WARMUP_PROMPT, signal });
    await agentProfiles.touch(row.id);
  },
  record: (id, result) => agentProfiles.recordSessionTimer(id, result),
  onError: (error) => app.log.error({ err: error }, "session timer failed"),
});
sessionWarmups.start();

/** Done-gate checks running at once, across every turn (`GATE_MAX_PARALLEL`). */
const gateQueue = createGateQueue(config.GATE_MAX_PARALLEL);

const memoryAdmission = Boolean(config.AGENT_MEMORY_BUDGET_MB || config.AGENT_MEMORY_PAUSE_PERCENT);
/** Where agent turns wait when the server runs as many as it allows. */
const turnScheduler = new TurnScheduler({
  cliPerUser: config.AGENT_MAX_CONCURRENT_PER_USER,
  cliTotal: config.AGENT_MAX_CONCURRENT_TOTAL,
  nativeTotal: config.AGENT_MAX_NATIVE_TOTAL,
  ompTotal: config.OMP_TURN_TOTAL,
  ...(config.AGENT_MEMORY_BUDGET_MB ? { memory: {
    budgetMb: config.AGENT_MEMORY_BUDGET_MB,
    estimatesMb: { cli: config.AGENT_CLI_MEMORY_MB, omp: config.AGENT_OMP_MEMORY_MB, native: config.AGENT_NATIVE_MEMORY_MB },
  } } : {}),
  // Memory-based admission can hold turns back indefinitely under sustained
  // pressure, so either kind bounds the queue and the wait by default.
  maxWaiting: config.AGENT_MAX_WAITING ?? (memoryAdmission ? 256 : undefined),
  waitTimeoutMs: config.AGENT_WAIT_TIMEOUT_MS ?? (memoryAdmission ? 300_000 : undefined),
});

/** Every server's turns: main's scheduler above, and one for each worker. */
const fleet = new FleetScheduler({
  local: turnScheduler,
  read: (nodeId) => {
    const live = nodeRegistry.state(nodeId);
    const metrics = live?.metrics;
    return {
      // Not while main still sorts out what runs there from before.
      online: nodeRegistry.isOnline(nodeId),
      maxRuns: metrics?.maxRuns ?? metrics?.cpus ?? null,
      memFree: metrics?.memFree ?? 0,
      memTotal: metrics?.memTotal ?? 0,
    };
  },
  cliPerUser: config.AGENT_MAX_CONCURRENT_PER_USER,
  maxWaiting: config.AGENT_MAX_WAITING,
});
nodeRegistry.on((e) => {
  if (e.type !== "event") fleet.recheck(e.nodeId);
});
async function serverOfThreadId(threadId: string): Promise<string> {
  const [thread] = await db.select({ projectId: threads.projectId, nodeId: threads.nodeId }).from(threads).where(eq(threads.id, threadId)).limit(1);
  return thread ? storageResolver.nodeOfThread(thread) : LOCAL_NODE_ID;
}

/**
 * Where a Claude Code or Codex turn's `omp-bridge` takes an OMP slot for
 * each tool call (solution §10.5), so bridge calls count against
 * OMP_TURN_TOTAL with OMP turns. Listening starts with the HTTP server.
 */
const bridgeLeases = new BridgeLeases(fleet, { serverOf: serverOfThreadId });
const BRIDGE_SOCKET = join(config.CREDS_ROOT, "omp-scheduler.sock");

/**
 * The agents' shared browser: one headless Chromium for every agent of
 * every project, launched on first use (`@ucch/browser`). Sessions' cookies
 * are kept under the credentials root, beside the other secrets.
 */
const browserExecutable = config.BROWSER_ENABLED ? await findChromium(config.BROWSER_EXECUTABLE ?? null) : null;
const browserUnavailable = !config.BROWSER_ENABLED
  ? "The browser is turned off on this server (BROWSER_ENABLED=false)."
  : browserExecutable
    ? null
    : "No Chromium was found on this server; set BROWSER_EXECUTABLE.";
const videoReader = new VideoReader({
  ytdlp: config.VIDEO_YTDLP ?? null,
  cookiesFile: config.VIDEO_COOKIES_FILE ?? null,
  // Billed to whoever the session's turns run for, as a picture it makes is.
  transcribe: async ({ agentId }, mp3, signal) => {
    const [row] = await db
      .select({ userId: users.id, openrouter: accountOpenRouterKey })
      .from(threads)
      .innerJoin(users, eq(users.id, sql`coalesce(${threads.credentialUserId}, ${threads.createdByUserId})`))
      .where(eq(threads.id, agentId))
      .limit(1);
    const apiKey = decryptOrNull(row?.openrouter ?? null);
    if (!row || !apiKey) return null;
    keyUsage.touch(row.userId, "openrouter");
    return transcribeAudio({ baseUrl: config.OPENROUTER_BASE_URL, model: config.TRANSCRIBE_MODEL, apiKey, data: mp3, format: "mp3", instructions: TIMED_INSTRUCTIONS, signal });
  },
});
const browser = browserExecutable
  ? new BrowserManager({
      video: videoReader,
      isExternal: (url) => !url.hostname.endsWith("localhost") && !/^(?:127\.|\[::1\])/.test(url.hostname) && url.hostname !== config.ROOT_DOMAIN && !url.hostname.endsWith(`.${config.ROOT_DOMAIN}`),
      executablePath: browserExecutable,
      stateDir: join(config.CREDS_ROOT, "browser"),
      maxContexts: config.BROWSER_MAX_CONTEXTS,
      maxTabsPerAgent: config.BROWSER_MAX_TABS_PER_AGENT,
      // Read as each tab opens, as the terminals' limit is (`terminalLimits`).
      tabLimit: async (projectId) => {
        const [row] = await db
          .select({ agent: workspaces.agentSettings })
          .from(projects)
          .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
          .where(eq(projects.id, projectId))
          .limit(1);
        return readAgentSettings(row?.agent).browser.maxTabsPerSession;
      },
      idleMs: config.BROWSER_IDLE_MS,
      refuse: (url) => browserRefusal(url, { allowPrivate: config.BROWSER_ALLOW_PRIVATE, deniedLocalPorts: [config.PORT] }),
      onChange: browserNotifier((projectId, event) => bus.publish({ seq: null, projectId, threadId: null, event })),
      // `app` is built further down; this runs only once it is.
      log: { warn: (obj, msg) => app.log.warn(obj, msg) },
    })
  : undefined;

/**
 * The container, checkpoint and preview reactors still arrive in later
 * phases; the agent one is here, so a user message is answered.
 */
const documents = documentsBackends(config);
// Knowledge bases: a document's graph is built by the search model on the
// uploader's own OpenRouter key, or by the local fallback without one.
const knowledge = new KnowledgeService({
  db,
  workspaceRoot: config.WORKSPACE_ROOT,
  nodeOfWorkspace: async (workspaceId) => (await storageResolver.placementOf(workspaceId))?.primaryNodeId ?? LOCAL_NODE_ID,
  graphModel: {
    complete: streamCompletion,
    model: config.SEARCH_MODEL,
    apiKeyFor: async (userId) => {
      const [row] = await db
        .select({ openrouter: accountOpenRouterKey })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      const key = decryptOrNull(row?.openrouter ?? null);
      if (key) keyUsage.touch(userId, "openrouter");
      return key;
    },
  },
  onError: (error) => app.log.error({ err: error }, "knowledge base processing failed"),
});
/**
 * The agents' workspace knowledge: the tools' server side and the catalog
 * every prompt carries. Built further down, once the notes, Resources and
 * collab services exist; the agent reads them through getters when a turn
 * runs.
 */
let agentKnowledge: AgentKnowledge | undefined;
let knowledgeCatalog: KnowledgeCatalog | undefined;
/** The agents' `db_*` tools over the workspace's saved connections; built with the knowledge tools. */
let agentDatabase: AgentDatabase | undefined;
/** The agents' use of environment variables; built below, once the files and the project's variables exist. */
let envUse: EnvUseService | undefined;
/** Large tool output kept out of the context (plan12), searched by its own thread alone. */
/** Sync mode's lease for the agent's turns; set once `syncService` exists below. */
let syncTurnGate: SyncTurnGate | undefined;
/**
 * Runs (plan15 L1, L2): the outer loop above turns. It works on a thread's
 * tree through the same executor a turn does, runs a feature's acceptance
 * commands in the done gate's queue, and starts sessions through the agent
 * reactor's scheduled continues (bound below, once that exists).
 */
/**
 * Who passes a run's features (plan15 L5): the harness's acceptance commands
 * first, then a separate read-only evaluator session where the run's
 * `evaluate` setting asks for one. Its command outputs are kept with their
 * exit codes, whether or not turns' large outputs are captured.
 */
const runEvaluator = new AgentEvaluator({
  store,
  harness: new HarnessEvaluator({ queue: gateQueue }),
  outputs: agentOutputs ?? new AgentOutputs({ db }),
  queue: gateQueue,
  onError: (error) => app.log.error({ err: error }, "run evaluator failed"),
});
const runDriver = new RunDriver({
  db,
  store,
  workspace: async (threadId) => {
    const [thread] = await db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread) return null;
    const root = treeFor(config.WORKSPACE_ROOT, thread.projectId, thread);
    return new RoutedExecutor(root, {
      wrapArgv: wrapChild,
      pathPrefix: () => runtimes.pathFor(root),
      extraEnv: () => projectEnv(root, threadId),
    });
  },
  dispatch: (principal, command) => engine.dispatch(principal, command),
  evaluator: runEvaluator,
  capabilities: (run) => nodeCapabilities(db, run),
  envWaits: async (threadId) => (await envUse?.waits(threadId)) ?? false,
  onError: (error) => app.log.error({ err: error }, "run driver failed"),
});
const agentTurns: AgentTurnReactor = new AgentTurnReactor(
  db,
  store,
  {
    get sync() {
      return syncTurnGate;
    },
    get knowledgeTools() {
      return agentKnowledge;
    },
    get knowledgeCatalog() {
      return knowledgeCatalog;
    },
    effortByIntent: config.EFFORT_BY_INTENT,
    ...(config.AGENT_WARM_START ? { warm: { max: config.AGENT_WARM_MAX, idleMs: config.AGENT_WARM_IDLE_MS, room: () => !governor.holding } } : {}),
    runs: runDriver,
    // Bound late: it merges through the landing, which is built further down.
    orchestrator: {
      call: (...args) => orchestrators.call(...args),
      choice: (...args) => orchestrators.choice(...args),
    },
    verification: {
      // One queue for every turn's checks on this server (plan15 Phase 1).
      // In a run's thread, its open features stand in for the progress file's items (plan15 L2).
      run: async (input) => runDoneGate({ ...input, queue: gateQueue, run: (await runDriver.gateItems(input.threadId).catch(() => null)) ?? undefined }),
      budgetMs: config.GATE_MAX_SECONDS * 1000,
      diagnose,
      followUp: (request) => sessionQueue.followUp(request),
    },
    ...(agentOutputs ? { outputs: agentOutputs } : {}),
    get databaseTools(): AgentDatabase | undefined {
      return agentDatabase;
    },
    get envUse(): EnvUseService | undefined {
      return envUse;
    },
    codeIndex: {
      call: (threadId, name, args, signal) => codeIndexTools.call(threadId, name, args, signal),
      offersTools: (projectId, provider) => codeIndex.offersTools(projectId, provider),
      workspaceMap: (projectId) => codeIndex.workspaceMap(projectId),
    },
    secretKey: config.SECRET_KEY,
    onKeyUsed: (encrypted) => keyUsage.touchCiphertext("openrouter", encrypted),
    modelKeys: modelKeyStore,
    defaultModel: config.DEFAULT_MODEL,
    searchModel: config.SEARCH_MODEL,
    ...(config.IMAGE_MODEL !== "none" ? { imageModel: config.IMAGE_MODEL } : {}),
    workspaceRoot: config.WORKSPACE_ROOT,
    maxIterations: config.AGENT_MAX_ITERATIONS,
    ...(config.IDLE_COMPACT_LEAD_MS ? { idleCompactLeadMs: config.IDLE_COMPACT_LEAD_MS } : {}),
    uploads,
    research: researchBackends(config),
    documents,
    previewProbe: async (port, projectId) => {
      const target = await previewTunnels.target(projectId, port);
      return PreviewGateway.reachable(target.hosts, target.port);
    },
    previewUrl: (hash, port) => projectUrl(hash, port, config.ROOT_DOMAIN, config.PUBLIC_SCHEME, config.PUBLIC_PREVIEW_PORT),
    knowledge,
    pullRequests: (projectId, userId, numbers) => pullRequestsFor(projectId, userId, numbers),
    heavyJobs: new HeavyJobGate(config.DOC_JOBS_MAX, documents.kitDir),
    wrapArgv: wrapChild,
    runtimePath: (cwd) => runtimes.pathFor(cwd),
    runtimeEnv: projectEnv,
    // Decided once, at boot: in production the shell plugin loads only when
    // it has been asked for explicitly.
    registry: { allowHostShell: shellPluginEnabled(config) },
    providers: providerService,
    memory: sessionMemory,
    profiles: agentProfiles,
    cliEnabled: cliProvidersEnabled(config),
    scheduler: fleet,
    serverOf: (thread) => storageResolver.nodeOfThread(thread),
    subagentServers: { find: findSubagentServer, leftOut: leftOutOfClone, bringBack: bringSubagentBack },
    // Bound late: it needs the engine, which is built from these turns.
    delegation: {
      machines: {
        find: (...args) => delegation.machines.find(...args),
        folder: (...args) => delegation.machines.folder(...args),
        start: (...args) => delegation.machines.start(...args),
        wait: (...args) => delegation.machines.wait(...args),
        over: (...args) => delegation.machines.over(...args),
        cancel: (...args) => delegation.machines.cancel(...args),
        cancelFor: (...args) => delegation.machines.cancelFor(...args),
        running: (...args) => delegation.machines.running(...args),
      },
      modeOf: (threadId) => delegation.host.modeOf(threadId),
      question: (...args) => delegation.host.question(...args),
    },
    governor,
    streamFlushMs: config.STREAM_FLUSH_MS,
    ompWorkersPerTurn: config.OMP_WORKERS_PER_TURN,
    ompEnabled: config.OMP_ENABLED,
    // Offered to a Claude Code turn when its workspace turns it on.
    ompBridge: {
      bin: config.OMP_BRIDGE_BIN,
      ompBin: config.OMP_BIN,
      socket: BRIDGE_SOCKET,
      maxSeconds: config.OMP_BRIDGE_MAX_SECONDS,
      leases: bridgeLeases,
    },
    // Bound late: the engine is built from these reactors.
    dispatch: (principal, command) => engine.dispatch(principal, command),
    // For following a `ucch_agent` subagent's session to its end.
    bus,
    ...(browser ? { browser } : {}),
    peerReviewMaxCostUsd: config.PEER_REVIEW_MAX_COST_USD,
    councilMaxCostUsd: config.COUNCIL_MAX_COST_USD,
    // The Terminal agent's `ssh_*` tools on a CLI harness: approved in the
    // conversation's card, run on its live SSH connection. Bound late: the
    // conversations are built from these turns.
    remoteTools: {
      call: (turn, name, args, signal) =>
        runRemoteSshTool({
          chatId: turn.chatId,
          turnId: turn.turnId,
          name,
          args,
          executor: () => remoteChats.executorFor(turn.chatId),
          approve: (request) => remoteChats.approveTool(turn.chatId, request),
          signal,
        }),
    },
  },
  (error) => app.log.error({ err: error }, "agent turn failed"),
);
// A bridge's `ucch_agent` call arrives on the scheduler socket.
bridgeLeases.setSpawner((holder, frame, signal) => agentTurns.spawnSubagent(holder, frame, signal));
bridgeLeases.setCollaborator((holder, name, args, signal) => agentTurns.collaboration(holder, name, args, signal));
// A started turn whose tool call waits for room reads as queued until it has some.
bridgeLeases.setHeldListener((holder, wait) => agentTurns.announceHeld(holder.threadId, wait));
// A bridge's browser call (Claude Code, Codex) arrives on the same socket.
if (browser) bridgeLeases.setBrowser((holder, op, args, signal) => agentTurns.browserCall(holder, op, args, signal));
bus.tap(({ event }) => {
  if (event.type === "agent.session_message") agentTurns.messaging?.requestDelivery(event.threadId);
});

/**
 * What a project's owner brings to git: who to commit as, and what to
 * authenticate with.
 *
 * Resolved per operation rather than held: a private repository needs the
 * account's token for the one clone or push that is about to run, and a
 * commit needs a name to be made under. `authFor` answers only for a URL one
 * of the owner's git accounts covers, and decrypts only that one.
 */
async function ownerCredentials(
  projectId: string,
): Promise<{ authFor: GitAuthFor; author: { name: string; email: string } }> {
  const [owner] = await db
    .select({
      id: users.id,
      login: users.login,
      name: users.name,
      email: users.email,
      gitAccountId: projects.gitAccountId,
    })
    .from(projects)
    .innerJoin(users, eq(users.id, projects.userId))
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!owner) return { authFor: () => null, author: { name: "UltraChillCodingHarness", email: "harness@localhost" } };

  const sources = await gitAuthSources(owner.id);
  return {
    authFor: (url) => gitAuthFor(url, sources, owner.gitAccountId),
    author: {
      name: owner.name || owner.login,
      // A commit needs an address and an account may have none. The
      // `users.noreply.github.com` form is GitHub's own answer to that,
      // and it attributes the commit to the right person once pushed.
      email: owner.email || `${owner.login}@users.noreply.github.com`,
    },
  };
}

/**
 * Puts the repository on disk when a project is created, so the file tools
 * have something real to read. Its events carry no thread, so they are
 * appended against the project alone.
 */
// A connection added, changed or removed changes the agents' catalog, which lists them.
const databaseConnections = new DatabaseConnectionService(db, (workspaceId: string): void => knowledgeCatalogChanged(workspaceId));
/** The Terminal section's SSH hosts, and one shared connection per host for files and the agent. */
const sshHosts = new SshHostService(db);
const sshPool = new SshPool();
/** The workspace's shared Resources: its own disk storage plus any S3 buckets it adds. */
const resourceStores = new ResourceStoreService(db, config.WORKSPACE_ROOT, config.SECRET_KEY);

/**
 * What agents know of each workspace's Resources (their text, read out once)
 * and the one-line descriptions of those files and of the workspace notes,
 * which make up the agents' catalog (`knowledge-catalog.ts`).
 */
const knowledgeSummaries = new KnowledgeSummaries({
  db,
  model: {
    complete: streamCompletion,
    model: config.SEARCH_MODEL,
    // A workspace's descriptions are written on its owner's key, else an admin's, else a member's.
    apiKeyFor: async (workspaceId) => {
      const rows = await db
        .select({ userId: users.id, openrouter: accountOpenRouterKey, role: workspaceMembers.role })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), sql`${accountOpenRouterKey} is not null`));
      const rank = (role: string) => (role === "owner" ? 0 : role === "admin" ? 1 : 2);
      const row = rows.sort((a, b) => rank(a.role) - rank(b.role))[0];
      const key = decryptOrNull(row?.openrouter ?? null);
      if (key && row) keyUsage.touch(row.userId, "openrouter");
      return key;
    },
  },
  resourceText: async (workspaceId, storeId, key) => (await resourceIndexer.text(workspaceId, storeId, key))?.text ?? null,
  onChanged: (workspaceId) => knowledgeCatalogChanged(workspaceId),
  onError: (error) => app.log.warn({ err: error }, "could not write a knowledge description"),
});
const resourceIndexer = new ResourceIndexer({
  db,
  stores: resourceStores,
  cacheDir: join(config.WORKSPACE_ROOT, ".resources-index"),
  onIndexed: (workspaceId, id) => {
    knowledgeCatalogChanged(workspaceId);
    if (id) knowledgeSummaries.schedule({ kind: "resource", id, workspaceId });
  },
  onError: (error, context) => app.log.warn({ err: error, ...context }, "could not index a resource"),
});

/** Every workspace's Resources, walked for what changed outside the app: at boot, then every 15 minutes. */
async function reconcileResources(): Promise<void> {
  for (const { id } of await db.select({ id: workspaces.id }).from(workspaces)) {
    await resourceIndexer.reconcile(id).catch((error) => app.log.warn({ err: error, workspaceId: id }, "could not reconcile resources"));
  }
}
setTimeout(() => void reconcileResources(), 20_000).unref();
setInterval(() => void reconcileResources(), 15 * 60_000).unref();

/**
 * Listeners for "this workspace's knowledge changed": its notes, Resources or
 * descriptions. The agents' catalog drops its cached copy.
 */
const knowledgeCatalogListeners: ((workspaceId: string) => void)[] = [];
function knowledgeCatalogChanged(workspaceId: string): void {
  for (const listener of knowledgeCatalogListeners) listener(workspaceId);
}

const clones = new CloneReactor(
  async (event) => {
    await store.append({ projectId: event.projectId, threadId: null }, [event], (tx) =>
      applyProjection(tx, [event], null),
    );
  },
  {
    workspaceRoot: config.WORKSPACE_ROOT,
    // Resolved through the project's owner, and only for the clone that is
    // about to run: a private repository needs the account's token, and an
    // empty one needs a name to make its first commit under.
    credentials: (event) => ownerCredentials(event.projectId),
    devDatabases: devServersFromConfig(config),
    // The new database shows up in the Database view with nothing to type.
    // Named after the project, and skipped when the name is already saved, so
    // a redelivered event does not list it twice.
    registerConnection: async (event, server, name) => {
      if (!config.SECRET_KEY) throw new Error("SECRET_KEY is not configured, so no password can be stored");
      const label = `${event.name} (dev)`.slice(0, 80);
      const existing = await databaseConnections.list(event.workspaceId);
      if (existing.some((c) => c.name === label)) return;
      await databaseConnections.create(
        event.workspaceId,
        {
          name: label,
          engine: server.engine,
          host: server.host,
          port: server.port,
          username: server.username,
          password: server.password,
          database: name,
        },
        config.SECRET_KEY,
      );
    },
    frameworks,
    setPreviewDefault: (projectId, port, staticDir) => workspaceService.setPreviewDefault(projectId, port, staticDir),
  },
  (error, event) => app.log.error({ err: error, projectId: event.projectId }, "clone failed"),
);

/**
 * Git against project repositories -- worktrees, base branches, settling --
 * with one lock per project, shared by everything that changes a repository's
 * refs or worktree list.
 */
const projectGit = new ProjectGit(
  config.WORKSPACE_ROOT,
  undefined,
  (projectId, hash) => storageResolver.sessionElsewhere(projectId, hash),
  async (projectId, hash) => {
    const nodeId = await storageResolver.nodeOfSession(projectId, hash);
    return nodeId ? keptRepo(config.WORKSPACE_ROOT, projectId, nodeId) : null;
  },
);

/**
 * A git worktree for each project session, so sessions on the same project
 * run side by side on branches of their own.
 */
const worktrees = new WorktreeReactor(
  async (event, projectId) => {
    await store.append({ projectId, threadId: event.threadId }, [event], (tx) =>
      applyProjection(tx, [event], null),
    );
  },
  {
    workspaceRoot: config.WORKSPACE_ROOT,
    projectGit,
    received: (id, hash) => delegation.host.received(id, hash),
    treeOf: async (threadId) => {
      const [thread] = await db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
      return thread ? treeFor(config.WORKSPACE_ROOT, thread.projectId, thread) : null;
    },
  },
  (error, event) => app.log.error({ err: error, threadId: event.threadId }, "worktree failed"),
);

/**
 * A shell per terminal tab, in the project's workspace.
 *
 * Held to the same gate as the agent's `bash` tool -- this is the same host
 * shell reached by a different route, and one of them being opt-in in
 * production while the other was not would be a distinction without a
 * difference.
 */
/**
 * A project's terminal limit as its workspace sets it (Workspace Settings >
 * General). Read as each terminal opens -- rare, and one indexed lookup --
 * so a change applies to the next one with nothing to invalidate.
 */
const terminalLimits = {
  async get(projectId: string): Promise<number> {
    const [row] = await db
      .select({ agent: workspaces.agentSettings })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(projects.id, projectId))
      .limit(1);
    return readAgentSettings(row?.agent).terminals.maxPerProject;
  },
};

const terminals = new TerminalReactor(
  {
    workspaceRoot: config.WORKSPACE_ROOT,
    nodeTerminal,
    isRemote: (path) => storageResolver.isRemoteCached(path),
    allowHostShell: shellPluginEnabled(config),
    maxPerProject: config.TERMINAL_MAX_PER_PROJECT,
    maxPerUser: config.TERMINAL_MAX_PER_USER,
    maxTotal: config.TERMINAL_MAX_TOTAL,
    idleMs: config.TERMINAL_IDLE_MINUTES * 60_000,
    // The workspace's own limit (Workspace Settings > General), under the
    // ceiling above; never idle-closed while a page shows it.
    projectLimit: (projectId) => terminalLimits.get(projectId),
    watched: (terminalId) => bus.watching({ name: "terminal", terminalId }),
    // The owner's pages list their terminals (the header's run buttons): a
    // nudge to their own topic, since nobody else's list moved.
    changed: (userId, projectId) =>
      bus.publishToUser(userId, { type: "resource.changed", projectId, resource: "terminals" }),
    wrapArgv: wrapTerminal,
    runtimePath: (cwd) => runtimes.pathFor(cwd),
    runtimeEnv: projectEnv,
    // `claude` and `codex` started by hand get the OMP bridge when the
    // workspace has it on (solution §10.3).
    ompBridge: new TerminalBridge({
      bin: config.OMP_BRIDGE_BIN,
      ompBin: config.OMP_BIN,
      socket: BRIDGE_SOCKET,
      maxSeconds: config.OMP_BRIDGE_MAX_SECONDS,
      leases: bridgeLeases,
      secretKey: config.SECRET_KEY,
      onKeyUsed: (encrypted) => keyUsage.touchCiphertext("openrouter", encrypted),
      defaultModel: config.DEFAULT_MODEL,
      runDir: (subject) => providerService.ompRunDir(subject),
      agentDir: (subject) => providerService.ompAgentDir(subject),
      openMemory: (subject, projectId, key) =>
        sessionMemory.open({ subject, bank: { projectId, threadId: null }, runDir: providerService.ompRunDir(subject), key, text: "" }),
      facts: terminalBridgeFacts(db),
    }),
    // A sign-in terminal: the CLI's own login flow, in the user's credential
    // directory, so what it writes is what every later turn reads.
    profile: async (subject, profileId, provider) => {
      const row = await agentProfiles.owned(profileId, subject);
      return row && row.provider === provider ? toRef(row) : null;
    },
    ...(config.UCCH_NATIVE ? {
      prepareLogin: async (name: "claude" | "codex") => {
        if ((name === "claude" ? config.CLAUDE_BIN : config.CODEX_BIN) === name) {
          await ensureCli(name, config.WORKSPACE_ROOT, config.CREDS_ROOT);
        }
      },
    } : {}),
    login: (userId, program, profile) => {
      const env = providerService.loginEnv(userId, program, profile);
      // The login lands in the credential directory; probes are cached, so
      // forget this user's until the next look.
      providerService.invalidate(userId, program === "claude-login" ? "claude" : "codex", profile);
      return program === "claude-login"
        ? { argv: [config.CLAUDE_BIN, "auth", "login"], cwd: env.CLAUDE_CONFIG_DIR!, env }
        : { argv: [config.CODEX_BIN, "login", "--device-auth"], cwd: env.CODEX_HOME!, env };
    },
  },
  (projectId, event) => {
    // A shell on an SSH host belongs to no project, so there is no stream to
    // append to: straight to the terminal's own topic.
    if (projectId === null) {
      bus.publish({ seq: null, projectId: "", threadId: null, event });
      return;
    }
    // `terminal.output` is transient: this publishes to whoever is watching
    // the tab and writes nothing to the log.
    void store.append({ projectId, threadId: null }, [event]).catch((error) => {
      app.log.error({ err: error }, "could not publish terminal output");
    });
  },
  (error) => app.log.error({ err: error }, "terminal failed"),
);

runDriver.bind(agentTurns);
{
  const host = agentTurns.evaluatorHost();
  if (host) runEvaluator.bind(host);
}
const reactors: Reactors = {
  react(command: Command, events, principal) {
    agentTurns.react(command, events, principal);
    runDriver.react(command, events, principal);
    clones.react(command, events);
    for (const event of events) {
      if (event.type === "project.created") projectWorkspaces.set(event.projectId, event.workspaceId);
      if (event.type === "thread.updated" && event.archived === true) stopSessionContainers(event.threadId);
      // A framework chosen or changed later (plan3 §3.6): applied to the
      // checkout's `.agent/` files, which every page then reads again.
      if (event.type === "project.framework_changed") {
        const { projectId, framework } = event;
        void frameworks
          .change(projectRoot(config.WORKSPACE_ROOT, projectId), framework)
          .catch((error: unknown) => app.log.warn({ err: error, projectId }, "could not apply the framework profile"))
          .finally(() => {
            for (const resource of ["runtimes", "commands"] as const) {
              bus.publish({ seq: null, projectId, threadId: null, event: { type: "resource.changed", projectId, resource } });
            }
          });
      }
    }
    worktrees.react(command, events);
    terminals.react(command, principal.userId);
  },
};

/** Commands that work on a project's folder on this server. */
const FOLDER_COMMANDS: ReadonlySet<string> = new Set(["project.framework_set", "project.start", "project.stop", "terminal.create", "file.write", "git.commit", "git.push", "preview.publish", "review.run"]);
const engine = new OrchestrationEngine(
  db,
  store,
  reactors,
  (error, command) => {
    app.log.error({ err: error, command: command.type }, "command failed");
  },
  {
    // Under the pool, with room left for the routes and reactors (loadConfig
    // holds it there): every command in flight can hold a connection.
    maxParallel: config.ENGINE_MAX_PARALLEL,
    // Antigravity's one pilot user, when the pilot is on (plan11).
    antigravityUserId: antigravityAtBoot.enabled && cliProvidersEnabled(config) ? antigravityAtBoot.userId : null,
    projectOfThread: (threadId) => access.projectOfThread(threadId),
    // A message into an archived or settled session makes it active again.
    checkModels: (principal, command) => agentTurns.checkModels(principal, command),
    beforeSend: async (principal, threadId) => {
      await refuseWhileMoving(threadId);
      await reviveSession({ db, store, projectGit }, principal, threadId);
    },
    resolveServer: resolveCommandServer,
    redirect: (principal, command, mayWrite) => delegation.client.redirect(principal, command, mayWrite),
    /** A folder on a person's computer has no shell, preview or commit here. */
    checkFolder: async (command) =>
      !config.UCCH_NATIVE && "projectId" in command && command.projectId && FOLDER_COMMANDS.has(command.type) && (await computerOf(db, { id: command.projectId }))
        ? "This project's folder is on a computer. That can only be done there."
        : null,
    checkChat: (principal) => accountAccess.chatRefusal(principal.userId),
    checkCredentials: (principal, threadId) => agentTurns.credentialRefusal(principal, threadId),
    checkQuota: async (command) => {
      if (command.type === "project.create") return storageQuota.refusalForWorkspace(command.workspaceId);
      const projectId = "projectId" in command ? command.projectId : await access.projectOfThread(command.threadId);
      return projectId ? storageQuota.refusalForProject(projectId) : null;
    },
  },
);

/** A session that moves between a computer and the cloud, on the side it leaves (plan17 D8). */
const leaving: LeaveDeps = {
  session: async (threadId) => {
    const [row] = await db.select({ thread: threads, defaultBranch: projects.defaultBranch, kind: workspaces.kind }).from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(threads.id, threadId)).limit(1);
    if (!row) return null;
    const t = row.thread;
    const tree = treeFor(config.WORKSPACE_ROOT, t.projectId, t);
    // Without a branch of its own it works in the project's folder, whatever is checked out there.
    const shared = !t.branch;
    let branch = t.branch ?? "";
    const refusal = async (): Promise<string | null> => {
      if (row.kind !== "project") return "Only a session of a project can move.";
      if (t.parentThreadId) return "A subagent's session cannot be moved.";
      if (delegation.host.hosts(threadId) || (await delegation.client.isMirror(threadId))) return "This session works for another computer, and stays there.";
      if (t.treeHash) return "This session works in another session's folder. Move that one, or start a new session.";
      if (t.worktreeState === "settled") return "This session is settled: its folder is gone.";
      if (t.branch && t.worktreeState !== "ready") return "This session's folder is not ready.";
      if (sessionMover.moving(threadId)) return "This session is being moved to another server. Wait for it, or stop the move.";
      if (shared) {
        branch = (await projectGit.git(t.projectId, ["symbolic-ref", "--quiet", "--short", "HEAD"], { okExitCodes: [0, 1, 128], read: true })).trim();
        if (!branch) return "The project's folder is on no branch. Switch to one first.";
        if (!(await projectGit.git(t.projectId, ["rev-parse", "--verify", "--quiet", "HEAD"], { okExitCodes: [0, 1, 128], read: true })).trim()) return "This project has no commit yet. Make one first.";
      } else {
        const others = await db.select({ id: threads.id }).from(threads).where(and(eq(threads.projectId, t.projectId), ne(threads.id, threadId), inTree(t.hash))).limit(1);
        if (others.length) return "Other sessions work in its folder.";
      }
      const children = await db.select({ id: threads.id }).from(threads).where(and(eq(threads.parentThreadId, threadId), inArray(threads.status, WORKING))).limit(1);
      if (children.length || agentTurns.subagentsRunning(threadId)) return "Its subagents are still running. Wait for them, or stop them.";
      return null;
    };
    const refused = await refusal();
    return { threadId, projectId: t.projectId, tree, branch, baseBranch: t.baseBranch ?? row.defaultBranch ?? "main", shared, refusal: refused };
  },
  busy: async (threadId) => {
    const [row] = await db.select({ status: threads.status }).from(threads).where(eq(threads.id, threadId)).limit(1);
    return Boolean(row && WORKING.includes(row.status)) || runGate.count(threadId) > 0;
  },
  quiesce: async ({ threadId, projectId, tree }) => {
    const [row] = await db.select({ hash: threads.hash, nodeId: threads.nodeId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!row) return;
    agentTurns.stopChecks(threadId);
    terminals.closeSession(projectId, row.hash);
    if ((await storageResolver.nodeOfThread({ projectId, nodeId: row.nodeId })) !== LOCAL_NODE_ID) return;
    stopSessionContainers(threadId);
    await stopProjectProcesses(config.WORKSPACE_ROOT, projectId, "", 2_000, tree);
  },
};
/** Why there is no room here for so many bytes twice over: what is sent, and what is unpacked from it. */
async function noRoomFor(bytes: number): Promise<boolean> {
  const capacity = await localCapacity();
  return Boolean(capacity && capacity.diskFree - bytes * 2 < diskThreshold(capacity));
}

/** Work between this server and its people's computers, or between this computer and the cloud (plan17 D4). */
let deviceOwner: string | null = null;
const delegationSeconds = registry.histogram("ucch_delegation_seconds", "How long each part of delegated work took.", [1, 5, 15, 60, 300, 1_800, 7_200, 86_400], ["phase"]);
const delegation: DelegationService = new DelegationService({
  db,
  store,
  bus,
  dispatch: (principal, command) => engine.dispatch(principal, command),
  projectGit,
  workspaceRoot: config.WORKSPACE_ROOT,
  spoolDir: join(config.CREDS_ROOT, "delegation"),
  enabled: config.DELEGATION,
  self: () => (config.UCCH_NATIVE ? hostname() : new URL(webOrigin(config)).hostname).slice(0, 200),
  ...(config.UCCH_NATIVE
    ? { desktop: {
        abilities: computerAbilities,
        harnesses: () => agentTurns.harnessesOf(DEV_USER_ID),
        read: (input) => readPlace({ app, db, service: delegation, userId: DEV_USER_ID, owner: () => deviceOwner, headers: launchSecret ? { [LOCAL_SECRET_HEADER]: launchSecret } : {} }, input),
        link: new ShellLink(), owner: () => deviceOwner, userId: DEV_USER_ID, syncLinks: config.UCCH_SYNC_LINKS } }
    : {
        nodes: { store: nodeStore, registry: nodeRegistry },
        server: async (_userId: string, projectId: string, name: string) => {
          const home = await storageResolver.nodeOfProject(projectId);
          if (name.trim().toLowerCase() === AUTO_SERVER) {
            const picked = await pickServer(home);
            setTimeout(picked.kept.release, 60_000).unref();
            return { nodeId: picked.nodeId === home ? null : picked.nodeId, name: picked.name };
          }
          const wanted = name.trim().toLowerCase();
          const names = new Map((await nodeStore.listNodes()).map((n) => [n.id, n.name]));
          const ranked = rank(await placementCandidates(nodeStore, nodeRegistry, localCapacity), { role: "primary", weigh: "work", capabilities: PROJECT_CAPABILITIES });
          const choices = ranked.map((r) => `${names.get(r.nodeId) ?? "main"}: ${r.blocked ?? "available"}`);
          const found = ranked.filter((r) => names.get(r.nodeId)?.toLowerCase() === wanted);
          if (found.length !== 1) return { error: `${found.length ? "more than one server is" : "no server is"} named "${name}"`, choices };
          if (found[0]!.nodeId === home) return { nodeId: null, name: names.get(home) ?? name };
          if (found[0]!.blocked) return { error: `${names.get(found[0]!.nodeId)} cannot take it: ${found[0]!.blocked}`, choices };
          return { nodeId: found[0]!.nodeId, name: names.get(found[0]!.nodeId) ?? name };
        },
      }),
  // Twice its size: the bundle, and what is unpacked from it.
  room: async (bytes) => ((await noRoomFor(bytes)) ? "there is not enough free disk space for it there" : null),
  leave: leaving,
  page: async (threadId) => {
    const [row] = await db.select({ hash: threads.hash, project: projects.hash, workspace: workspaces.hash, kind: workspaces.kind }).from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(threads.id, threadId)).limit(1);
    return row && row.kind !== "session" ? `/${row.workspace}/p/${row.project}/${row.hash}` : null;
  },
  removeThread: async (threadId) => {
    const [row] = await db.select({ projectId: threads.projectId, hash: threads.hash }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!row || !(await deleteThreadsCompletely(threadId))) return;
    await store.append({ projectId: row.projectId, threadId: null }, [{ type: "thread.removed", projectId: row.projectId, threadId, hash: row.hash, pushedBranch: null }]);
  },
  route: (userId, input) => agentTurns.routeDelegated(userId, input),
  ask: (row) => {
    notifyShell({ type: "delegate-consent", title: "Work from the cloud", body: `${row.title}\nProject: ${row.data.project?.name ?? ""}. Open UCCH to allow or refuse it.` });
    hostedChanged();
  },
  onChange: () => hostedChanged(),
  onSession: (row) => {
    if (row.projectId && row.threadId) bus.publish({ seq: null, projectId: row.projectId, threadId: null, event: { type: "resource.changed", projectId: row.projectId, resource: "delegation" } });
  },
  audit: (action, row, details) =>
    void audit.record({ projectId: row.projectId, userId: row.ownerUserId, clientId: null, action, targetType: "delegation", targetId: row.id, summary: `Work from ${row.peerName ?? "another computer"}: ${action.split(".")[1]}`, details: { peer: row.peerNodeId, ...details } }),
  notify: async (parent, child, text) => { await agentTurns.messaging?.notify(parent, child, text); },
  deliver: (threadId) => agentTurns.messaging?.requestDelivery(threadId),
  onPhase: (phase, seconds) => delegationSeconds.observe({ phase }, seconds),
  onError: (error) => app.log.warn({ err: error }, "delegated work"),
});
registry.gauge("ucch_delegations", "Delegated work by the side this server is on and its state", ["role", "state"], async (gauge) => {
  const counts = await Promise.all((["origin", "host"] as const).map(async (role) => ({ role, rows: await delegation.records[role].states() })));
  gauge.reset();
  for (const { role, rows } of counts) for (const { state, count } of rows) gauge.set({ role, state }, count);
});
/** The desktop's tray says how much of the cloud's work runs here. */
function hostedChanged(): void {
  if (!config.UCCH_NATIVE) return;
  void delegation.hosted().then(({ waiting, running }) => {
    notifyShell({ type: "delegate-activity", waiting: waiting.length, running: running.length });
    bus.publishToUser(DEV_USER_ID, { type: "resource.changed", projectId: null, resource: "delegation" });
  }).catch((error: unknown) => app.log.warn({ err: error }, "delegated work: telling the shell"));
}
await delegation.load();

/**
 * Changes on disk nobody announced -- a terminal, a dev server, git -- for
 * every project someone has open (see file-watcher.ts). What the server and
 * the agent write is announced already and not reported twice.
 */
const watcherEvents = new WeakSet<object>();
/**
 * The project's commands and variables, copied live into every session
 * worktree and back: see `agent-shared-files.ts`.
 */
const sharedAgentFiles = new SharedAgentFiles({
  workspaceRoot: config.WORKSPACE_ROOT,
  treesElsewhere: (projectId) => sessionsElsewhere(projectId).then((rows) => rows.map((r) => r.hash)),
  onProjectChanged: async (projectId, file) => {
    await refreshIndexFiles(projectRoot(config.WORKSPACE_ROOT, projectId)).catch(() => {});
    if (file === "commands.json") {
      bus.publish({ seq: null, projectId, threadId: null, event: { type: "resource.changed", projectId, resource: "commands" } });
    }
  },
  onError: (error) => app.log.warn({ err: error }, "could not copy the project's .agent files"),
});
bus.tap(({ projectId, event }) => {
  if (!projectId) return;
  if (event.type === "file.changed") {
    const file = sharedAgentFileOf(event.path);
    if (!file) return;
    if (!event.worktreeId) void sharedAgentFiles.fromProject(projectId);
    // A worktree's copy going is the worktree going, not the project's file.
    else if (event.change !== "deleted") void sharedAgentFiles.fromTree(projectId, event.worktreeId, file);
  } else if (event.type === "thread.worktree_ready") {
    // A copy for another machine's work: what is put there would come back as a change.
    if (delegation.host.hosts(event.threadId)) return;
    void db
      .select({ hash: threads.hash, treeHash: threads.treeHash })
      .from(threads)
      .where(eq(threads.id, event.threadId))
      .limit(1)
      .then(([thread]) => thread && sharedAgentFiles.seed(projectId, thread.treeHash ?? thread.hash))
      .catch((error) => app.log.warn({ err: error }, "could not seed a worktree's .agent files"));
  }
});

const fileWatcher = new FileWatcher({
  rootOf: (projectId, tree) =>
    tree ? sessionTree(config.WORKSPACE_ROOT, projectId, tree) : projectRoot(config.WORKSPACE_ROOT, projectId),
  publish: (projectId, path, change, tree) => {
    const event: DomainEvent = { type: "file.changed", projectId, path, change, ...(tree ? { worktreeId: tree } : {}) };
    watcherEvents.add(event);
    bus.publish({ seq: null, projectId, threadId: null, event });
  },
  // An install or a build: one notice for the tree, which its viewers reread.
  publishMany: (projectId, tree) => {
    gitCache.invalidate(projectId, FILE_READS);
    bus.publish({
      seq: null,
      projectId,
      threadId: null,
      event: { type: "resource.changed", projectId, resource: "files", ...(tree ? { id: tree } : {}) },
    });
  },
  // A commit, a checkout, a fetch from a terminal: only `.git` changed.
  onGitChange: (projectId) => gitCache.invalidate(projectId),
  onError: (error) => app.log.debug({ err: error }, "file watcher"),
  // A workspace on a headless node is watched there (plan10 C6.3).
  subscribe: routedSubscribe(nodeRegistry),
});
bus.tap(({ projectId, event }) => {
  if (event.type === "file.changed" && !watcherEvents.has(event)) {
    fileWatcher.noteOwnWrite(projectId, event.path, event.worktreeId ?? null);
  }
  // A viewer may have opened the project, or the session, before its folder existed.
  if (event.type === "project.cloned" || event.type === "thread.worktree_ready") fileWatcher.rearm(projectId);
  // Its files, read before the first message waits on it.
  const reading =
    event.type === "project.cloned" ? agentTurns.projectSnapshotAhead(projectId)
    : event.type === "thread.worktree_ready" && !delegation.host.hosts(event.threadId) ? agentTurns.snapshotAhead(event.threadId)
    : null;
  void reading?.catch((error: unknown) => app.log.warn({ err: error }, "could not read a new folder ahead of its first message"));
  // A new checkout to index; a session merged into the base branch moves its HEAD (plan7 §4).
  if (event.type === "project.cloned") void codeIndex.index(projectId, "cloned").catch((error: unknown) => app.log.warn({ err: error }, "could not queue a code index"));
  if (event.type === "thread.settled") void codeIndex.settled(projectId).catch((error: unknown) => app.log.warn({ err: error }, "code index HEAD check failed"));
});
// Turn edges and new stacks, to the workspace topic every sidebar holds.
new ProjectActivityPublisher(
  bus,
  (projectId) => access.workspaceOfProject(projectId),
  (error) => app.log.warn({ err: error }, "could not find a project's workspace"),
).start();

const gateway = new WebSocketGateway(auth, engine, store, bus, {
  onProjectWatch: (projectId, delta, tree) => {
    if (delta !== 1) return fileWatcher.release(projectId, tree);
    fileWatcher.retain(projectId, tree);
    // Edits made while nobody watched this tree, so no watcher heard them.
    void sharedAgentFiles.reconcile(projectId, tree);
  },
  access,
  composer,
  presence,
  mayWatchTerminal: (userId, terminalId) => terminals.mayWatch(terminalId, userId),
  terminalScrollback: (userId, terminalId) => terminals.scrollback(terminalId, userId),
  terminals,
  queuedAhead: (threadId) => {
    const wait = fleet.waitOf(threadId);
    return wait && bridgeLeases.isHeld(threadId) ? { ...wait, held: true } : wait;
  },
  contextReading: async (threadId) =>
    (await db.select({ reading: threads.contextReading }).from(threads).where(eq(threads.id, threadId)).limit(1))[0]?.reading ?? null,
  // Unset unless the image was given one: with nothing to compare, a tab
  // is never told it is out of date.
  ...(process.env.BUILD_ID ? { buildId: process.env.BUILD_ID } : {}),
  profileOf: async (userId) => {
    const profile = await auth.getProfile(userId);
    return profile ? { name: profile.name ?? profile.login ?? "Someone", avatarUrl: profile.avatarUrl ?? null } : null;
  },
  onComposerActivity: async (threadId) => {
    const [thread] = await db.update(threads).set({ usedAt: new Date() })
      .where(and(eq(threads.id, threadId), isNull(threads.usedAt)))
      .returning({ projectId: threads.projectId });
    if (thread) {
      await db.update(projects).set({ sessionUsedAt: new Date() })
        .where(and(eq(projects.id, thread.projectId), isNull(projects.sessionUsedAt)));
    }
  },
  onDraft: (principal, threadId, draft) => {
    if (principal.internal) return;
    if (!draft.text.trim()) return agentTurns.composed(threadId);
    agentTurns.composing(threadId, draft, principal.userId, async () => {
      const projectId = await access.projectOfThread(threadId);
      return projectId !== null && (await canRunTasks(principal.userId, projectId));
    });
  },
  // The provider probe a send checks, run before the first one rather than on it.
  onConnected: (principal) => {
    if (!principal.internal) providerService.warm(principal.userId);
  },
  onDispatched: async (principal, clientId, command, result) => {
    if (!result.ok) return;
    if (command.type === "terminal.create") {
      // A sign-in terminal belongs to no project, so it uses no session.
      if (command.projectId) await markSessionUsed(command.projectId, command.sessionHash);
    } else if (command.type === "file.write") {
      await markSessionUsed(command.projectId);
    }
    // A new project lands on its own topic, which nobody watches yet: tell
    // the workspace, whose members' sidebars list it.
    if (command.type === "project.create") {
      bus.publishToWorkspace(command.workspaceId, {
        type: "resource.changed",
        projectId: null,
        resource: "projects",
        origin: { userId: principal.userId, clientId },
      });
    }
    void auditCommand(principal.userId, clientId, command, result.events).catch((error) =>
      app.log.error({ err: error }, "could not log a command"),
    );
  },
});

/**
 * The activity line for a command sent over the socket: the chat, the
 * terminal, the project's lifecycle. Keystrokes into a terminal are not
 * lines of their own -- opening one is.
 */
async function auditCommand(
  userId: string,
  clientId: string,
  command: Command,
  events: readonly { projectId: string; event: DomainEvent }[],
): Promise<void> {
  const projectId =
    ("projectId" in command ? command.projectId : null) ??
    ("threadId" in command && command.threadId ? await access.projectOfThread(command.threadId) : null) ??
    events[0]?.projectId ??
    null;
  const base = { projectId, userId, clientId };
  const thread = (action: string, summary: string, details?: Record<string, unknown>): AuditInput => ({
    ...base,
    action,
    targetType: "thread",
    targetId: "threadId" in command ? command.threadId : null,
    summary,
    ...(details ? { details } : {}),
  });

  let entry: AuditInput | null = null;
  switch (command.type) {
    case "thread.send": {
      const line = command.text.trim().split("\n")[0] ?? "";
      entry = thread("chat.send", `Asked: “${line.length > 120 ? `${line.slice(0, 117)}…` : line}”`, {
        chars: command.text.length,
        ...(command.model ? { model: command.model } : {}),
        ...(command.provider ? { provider: command.provider } : {}),
        ...(command.mode ? { mode: command.mode } : {}),
      });
      break;
    }
    case "thread.create": {
      const created = events.find((e) => e.event.type === "thread.created")?.event;
      entry = thread("chat.new", "Started a new conversation");
      entry.targetId = created && "threadId" in created ? created.threadId : null;
      break;
    }
    case "thread.update": {
      const what = [
        command.title !== undefined ? `renamed it to "${command.title}"` : null,
        command.pinned !== undefined ? (command.pinned ? "pinned it" : "unpinned it") : null,
        command.archived !== undefined ? (command.archived ? "archived it" : "restored it") : null,
        command.design !== undefined ? (command.design ? "turned Designer mode on" : "turned Designer mode off") : null,
      ].filter(Boolean);
      entry = thread("session.update", `Changed a session: ${what.join(", ")}`);
      break;
    }
    case "thread.cancel":
      entry = thread("chat.cancel", "Stopped the agent");
      break;
    case "thread.permission_reply":
      entry = thread(
        "chat.permission",
        command.behavior === "allow" ? "Allowed a tool request" : "Denied a tool request",
        { requestId: command.requestId },
      );
      break;
    case "thread.revert":
      entry = thread("chat.revert", "Reverted the conversation to an earlier turn", { turnId: command.turnId });
      break;
    case "thread.fork":
      entry = thread("chat.fork", "Forked the conversation");
      break;
    case "thread.clear_context":
      entry = thread("chat.clear_context", "Started the conversation's context afresh");
      break;
    case "thread.compact":
      entry = thread("chat.compact", "Compacted the conversation", command.focus ? { focus: command.focus } : undefined);
      break;
    case "thread.handoff":
      entry = thread("chat.handoff", "Handed the conversation off to a brief", command.focus ? { focus: command.focus } : undefined);
      break;
    case "thread.handoff_to":
      entry = thread("chat.handoff_to", `Handed the conversation on to ${command.targetProvider}`, {
        targetProvider: command.targetProvider,
        ...(command.focus ? { focus: command.focus } : {}),
      });
      break;
    case "thread.switch_harness":
      entry = thread("chat.switch_harness", `Switched the session to ${command.targetProvider}`, {
        targetProvider: command.targetProvider,
        ...(command.model ? { model: command.model } : {}),
        ...(command.reason ? { reason: command.reason } : {}),
      });
      break;
    case "thread.choice_reply":
      entry = thread("chat.choice", "Answered a question from the agent", {
        requestId: command.requestId,
        optionId: command.optionId,
      });
      break;
    case "thread.resume_update":
      entry = thread("chat.resume", command.at === null ? "Cancelled the scheduled continue" : "Changed when the session continues", {
        ...(command.at ? { at: command.at } : {}),
      });
      break;
    case "terminal.create":
      entry = { ...base, action: "terminal.open", targetType: "terminal", targetId: command.terminalId, summary: "Opened a terminal" };
      break;
    case "terminal.close":
      entry = { ...base, action: "terminal.close", targetType: "terminal", targetId: command.terminalId, summary: "Closed a terminal" };
      break;
    case "project.create":
      entry = { ...base, action: "project.create", targetType: "project", targetId: projectId, summary: "Created the project" };
      break;
    case "project.start":
      entry = { ...base, action: "project.start", targetType: "project", targetId: projectId, summary: "Started the project" };
      break;
    case "project.stop":
      entry = { ...base, action: "project.stop", targetType: "project", targetId: projectId, summary: "Stopped the project" };
      break;
    case "file.write":
      entry = { ...base, action: "file.write", targetType: "file", targetId: command.path, summary: `Saved ${command.path}`, coalesce: true };
      break;
    case "git.commit":
      entry = { ...base, action: "git.commit", targetType: "git", summary: "Committed changes" };
      break;
    case "git.push":
      entry = { ...base, action: "git.push", targetType: "git", summary: "Pushed" };
      break;
    case "preview.publish":
      entry = { ...base, action: "preview.publish", targetType: "preview", summary: "Published a preview" };
      break;
    case "preview.delete":
      entry = { ...base, action: "preview.delete", targetType: "preview", summary: "Deleted a preview" };
      break;
    case "review.run": {
      const what = command.scope === "uncommitted" ? "the uncommitted changes" : command.scope === "branch" ? "the branch" : `commit ${command.ref ?? "HEAD"}`;
      entry = {
        ...base,
        action: "review.run",
        targetType: "git",
        summary: `Asked OMP to review ${what}`,
        details: { scope: command.scope, ...(command.ref ? { ref: command.ref } : {}), ...(command.threadId ? { threadId: command.threadId } : {}) },
      };
      break;
    }
    // Deleting the project deletes its log; input and resizes are not changes.
    case "project.delete":
    case "terminal.input":
    case "terminal.resize":
      break;
  }
  if (entry) await audit.record(entry);
}

/**
 * Live previews are served from in front of the router (see preview.ts):
 * the server factory hands a project-host request to the gateway and only
 * the rest to Fastify. The dev server is a host process today, so the target
 * is loopback; the container runtime swaps in the project's container here.
 */
const preview = new PreviewGateway({
  get rootDomain() {
    return config.ROOT_DOMAIN;
  },
  get scheme() {
    return config.PUBLIC_SCHEME;
  },
  get webOrigin() {
    return webOrigin(config);
  },
  secret: config.SECRET_KEY,
  resolve: (hash) => workspaceService.previewTarget(hash),
  target: (project, port) => previewTunnels.target(project.id, port),
  // Through the same path rules as the editor, so a static site reaches no
  // file the owner could not open -- and not the ones a share must not show.
  readStatic: async (project, path) => {
    try {
      const file = await workspaceFiles.readBytesPublic(project.id, path);
      return file.kind === "too_large" || file.kind === "unsatisfiable" ? { kind: "missing" } : file;
    } catch (error) {
      if (error instanceof PathError) return { kind: "missing" };
      throw error;
    }
  },
  authorize: async ({ projectId, userId, sessionId }) =>
    (await auth.sessionActive(sessionId)) && (await access.canAccessProject(userId, projectId)),
  devBypass: config.DEV_AUTH_BYPASS,
  log: { error: (obj, msg) => app.log.error(obj, msg) },
});

/**
 * Whether open projects' dev servers are up, for the preview dialog: one
 * probe per project here instead of a poll from every tab (port-watcher.ts).
 */
const portWatcher = new PortWatcher({
  watched: () => bus.subscribedProjects(),
  portOf: (projectId) => workspaceService.previewPortOf(projectId),
  probe: (projectId, port) => preview.listening({ id: projectId, userId: "", previewPort: port }, port),
  publish: (projectId, event) => bus.publish({ seq: null, projectId, threadId: null, event }),
  log: { warn: (obj, msg) => app.log.warn(obj, msg) },
});
portWatcher.start();

/** The web app behind this server's port, in the single container; see web-proxy.ts. */
const web = config.WEB_UPSTREAM
  ? new WebProxy({
      upstream: config.WEB_UPSTREAM,
      staticDir: config.WEB_STATIC_DIR,
      log: { error: (obj, msg) => app.log.error(obj, msg) },
    })
  : null;

const app = Fastify({
  logger: {
    level: logLevel(config),
    // Secrets by field name, wherever they appear, and by their look in
    // messages and errors (log-redact.ts).
    redact: LOG_REDACT,
    ...LOG_SCRUB,
  },
  // One line per request drowned the log; the slow ones and the failures
  // are logged below, and /metrics counts every one.
  disableRequestLogging: true,
  rewriteUrl: (request) => rewritePublicApi(request.method, request.url ?? "/"),
  trustProxy: config.TRUSTED_PROXIES,
  // Fastify does not apply its own timeouts to a server it did not create, so
  // Node's default 5-minute request timeout would cut off a large upload on a
  // slow link. Uploads have no size limit, so they have no time limit either.
  serverFactory: (handler) =>
    createServer({ requestTimeout: 0 }, (req, res) => {
      // Preview and Next can answer before Fastify. Authenticate here and
      // keep the launch credential out of both upstreams.
      if (launchSecret) {
        if (req.url === "/health") return handler(req, res);
        if (!hasLocalSecret(launchSecret, req.headers[LOCAL_SECRET_HEADER])) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "this UCCH runtime answers only its desktop window" }));
          return;
        }
        delete req.headers[LOCAL_SECRET_HEADER];
        // The window is the local user and never signs in, but the web app
        // sends a visitor with no session cookie to /login.
        const cookies = req.headers.cookie;
        if (!cookies?.split(";").some((part) => part.trim().startsWith(`${SESSION_COOKIE}=`))) {
          req.headers.cookie = `${cookies ? `${cookies}; ` : ""}${SESSION_COOKIE}=native`;
        }
      }
      if (addressProbes.handleRequest(req, res)) return;
      if (preview.handleRequest(req, res)) return;
      const redirect = launchSecret ? null : firstSetup.redirectFor(req.method, (req.url ?? "/").split("?")[0]!);
      if (redirect) {
        res.writeHead(302, { location: redirect, "cache-control": "no-store" }).end();
        return;
      }
      // Ahead of the web app, which would take `/{hash}/metric` for a workspace page.
      if (web && metricsUrl.matches((req.url ?? "/").split("?")[0]!)) return handler(req, res);
      if (web?.handleRequest(req, res)) return;
      if (launchSecret) req.headers[LOCAL_SECRET_HEADER] = launchSecret;
      handler(req, res);
    }),
});

await app.register(cookie);

// Behind Traefik the API's JSON -- file trees, diffs, thread history -- went
// out uncompressed. Below a kilobyte the headers cost more than they save.
await app.register(compress, { threshold: 1024 });

// Every public page and the login form are reachable without a session, so
// both are throttled per address: one guesses passwords, the other guesses
// share slugs. Opt-in per route, so nothing signed-in is ever slowed down.
app.addHook("onRoute", (route) => {
  if (route.url.startsWith("/api/public/")) {
    route.config = { ...(route.config as object), rateLimit: { max: 120, timeWindow: "1 minute" } };
  }
});
// Keyed by the visitor's own address, so everyone the tunnel carries is not one 127.0.0.1.
await app.register(rateLimit, { global: false, keyGenerator: (request) => clientIpOf(request) });

/**
 * A personal API key (`Authorization: Bearer ucch_pat_...`) stands in for the
 * session cookie, so every route that resolves the cookie accepts it with no
 * change of its own. A key carries no cookie a browser could send for it, so
 * the cross-origin check below does not apply to it.
 */
const API_KEY_REQUEST = Symbol("apiKeyRequest");
const apiKeyLimiter = new ApiKeyLimiter();
app.addHook("onRequest", async (request, reply) => {
  const token = bearerApiKey(request.headers.authorization);
  if (!token) return;
  const principal = await auth.resolveSession(token);
  if (!principal?.apiKey) return reply.code(401).send({ error: "invalid, expired or revoked API key", code: "unauthorized" });
  const wait = apiKeyLimiter.take(principal.apiKey.id);
  if (wait !== null) {
    return reply.code(429).header("retry-after", String(wait)).send({ error: "too many requests with this API key", code: "rate_limited" });
  }
  // The matched route, not the address as sent: see `apiKeyRefusal`. No match is a 404 below.
  const route = request.routeOptions.url;
  const refusal = route ? apiKeyRefusal(request.method, route, principal.apiKey.access) : null;
  if (refusal) return reply.code(403).send({ error: refusal, code: "forbidden" });
  request.cookies[SESSION_COOKIE] = token;
  (request as unknown as Record<symbol, boolean>)[API_KEY_REQUEST] = true;
});

app.addHook("onRequest", async (request, reply) => {
  if ((request as unknown as Record<symbol, boolean>)[API_KEY_REQUEST]) return;
  // The tunnel's origin is allowed only while the tunnel is up.
  const allowedOrigins = allowedOriginsWith(serverAddress.allowedOrigins(), connect.tunnelUrl);
  if (firstSetup.originAllowed(request.url, request.headers.origin, request.headers.host)) return;
  if (!originAllowed(request.method, request.headers.origin, allowedOrigins, config.NODE_ENV !== "production")) {
    return reply.code(403).send({ error: "cross-origin request refused" });
  }
});

/**
 * A viewer may read a project but change nothing in it. Every write under
 * `/api/projects/:hash` -- files, notes, keys, tasks, git, preview -- passes
 * here, so a route added later is covered without remembering to ask. A
 * non-member is left to the route itself, which answers 404 as before.
 */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
app.addHook("preHandler", async (request, reply) => {
  if (READ_METHODS.has(request.method)) return;
  if (!request.routeOptions.url?.startsWith("/api/projects/:hash")) return;
  const hash = (request.params as { hash?: string }).hash;
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal || !hash) return;
  const project = await workspaceService.findByHash(hash, principal.userId);
  if (project && !can(project.membership, "project.write")) {
    return reply.code(403).send({ error: "your role in this workspace is read-only" });
  }
});

if (!config.UCCH_NATIVE) {
  registerPlaceGate(app, {
    db,
    service: { get client() { return delegation.client; } },
    nodes: { store: nodeStore, registry: nodeRegistry },
    principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
    project: (hash, userId) => workspaceService.findByHash(hash, userId),
  });
}

/** The hidden skills workspace is one person's own: never renamed, archived, deleted or shared. */
app.addHook("preHandler", async (request, reply) => {
  if (READ_METHODS.has(request.method)) return;
  if (!/^\/api\/workspaces\/:id(\/(members|invites)(\/|$)|$)/.test(request.routeOptions.url ?? "")) return;
  const id = z.string().uuid().safeParse((request.params as { id?: string }).id);
  if (!id.success) return;
  const [workspace] = await db.select({ kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, id.data)).limit(1);
  if (workspace?.kind === "skills") return reply.code(409).send({ error: "The skills workspace cannot be changed or shared." });
});

/**
 * What a server admin closed off for an account (Settings -> Admin -> Users):
 * the Terminal section's servers, database connections, the knowledge base
 * and resource files, gated by route pattern (`areaOfRoute`) so every route
 * of an area -- and any added to it later -- is covered here. The agent
 * beside a server's shell is a chat as well, so it also needs chat access.
 */
app.addHook("preHandler", async (request, reply) => {
  const url = request.routeOptions.url;
  const gate = areaOfRoute(request.method, url);
  if (!gate) return;
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return;
  if (!(await accountAccess.allows(principal.userId, gate.area, gate.need))) {
    return reply.code(403).send({ error: areaRefusal(gate.area, gate.need) });
  }
  if (request.method === "POST" && url === "/api/ssh-hosts/:id/chat") {
    const refusal = await accountAccess.chatRefusal(principal.userId);
    if (refusal) return reply.code(403).send({ error: refusal });
  }
});

/**
 * A new device waiting for approval (plan9 §E3) may only ask whether it has
 * been let in, sign in again or out, and read public pages. Everything else
 * answers `device_pending`, so no route has to remember to ask.
 */
const PENDING_ALLOWED = ["/api/auth/", "/api/pair/", "/api/public/"];
app.addHook("preHandler", async (request, reply) => {
  if (!request.url.startsWith("/api/")) return;
  if (PENDING_ALLOWED.some((prefix) => request.url.startsWith(prefix))) return;
  const token = request.cookies[SESSION_COOKIE];
  if (!token) return;
  const principal = await auth.resolveSession(token);
  if (principal?.pending) return reply.code(403).send({ error: "device_pending" });
});

app.addHook("onSend", async (_request, reply) => {
  for (const [name, value] of Object.entries(BASELINE_HEADERS)) {
    if (!reply.hasHeader(name)) reply.header(name, value);
  }
});

// Labelled with the route's pattern, never the URL: `/api/projects/:hash`
// is one series, not one per project. The web app's pages and assets never
// reach Fastify (web-proxy.ts counts those).
const httpSeconds = registry.histogram(
  "http_request_seconds",
  "API requests by route pattern, method and status",
  LATENCY_BUCKETS,
  ["route", "method", "status"],
);
app.addHook("onResponse", async (request, reply) => {
  // An event stream is open for hours by design: not a slow request.
  if (request.routeOptions.url === "/api/v1/events" && reply.raw.statusCode === 200) return;
  httpSeconds.observe(
    { route: request.routeOptions.url ?? "unmatched", method: request.method, status: String(reply.statusCode) },
    reply.elapsedTime / 1000,
  );
  if (reply.statusCode >= 500 || reply.elapsedTime >= config.LOG_SLOW_MS) {
    // The route's pattern, not the URL: a URL can carry a share slug or a token.
    const fields = {
      method: request.method,
      route: request.routeOptions.url ?? "unmatched",
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
    };
    if (reply.statusCode >= 500) request.log.warn(fields, "request answered with a server error");
    else request.log.info(fields, "slow request");
  }
});

// Fastify's default answer to a thrown error includes its message, which for
// a 500 is whatever a driver or the filesystem said -- a path, a host, a SQL
// fragment. Those belong in the log; the caller gets the status.
app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, request, reply) => {
  // Files on a worker that is away: nothing is wrong here, and it says which one.
  if (error.code === "ENODE_DOWN") return reply.code(503).send({ error: `${error.message}. Try again when it is back.`, code: "server_offline" });
  const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
  if (status >= 500) {
    request.log.error({ err: error }, "request failed");
    return reply.code(status).send({ error: "internal server error" });
  }
  return reply.code(status).send({ error: error.message });
});

const SESSION_COOKIE = "ucch_session";
const OAUTH_STATE_COOKIE = "ucch_oauth_state";
/**
 * Whether a cookie set on this answer must be `Secure`: over https, which
 * every request through the tunnel is, even to a server that is plain http
 * on its own address.
 */
const secureFor = (request: RequestLike): boolean => requestIsHttps(request, config.PUBLIC_SCHEME);

/** The session cookie, as this request's browser needs it. */
function setSessionCookie(request: RequestLike, reply: { setCookie: FastifyReplyLike["setCookie"] }, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: secureFor(request),
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
  });
}
type FastifyReplyLike = { setCookie(name: string, value: string, options: Record<string, unknown>): unknown };

/**
 * A full session after a sign-in. With the approval gate on and covering
 * this request, it is a pending one: the device shows a code and waits
 * until one of the account's approved devices lets it in.
 */
async function startSession(
  request: RequestLike,
  reply: { setCookie: FastifyReplyLike["setCookie"] },
  userId: string,
): Promise<{ pending: boolean }> {
  const tunneled = viaTunnel(request);
  const pending = needsApproval(connect.settings, tunneled) && (await auth.hasApprovedSession(userId));
  const token = await auth.createSession(userId, ["read", "write", "exec", "admin"], deviceOf(request), {
    via: tunneled ? "connect" : "local",
    pending,
  });
  setSessionCookie(request, reply, token);
  if (pending) bus.publishToUser(userId, { type: "resource.changed", projectId: null, resource: "devices" });
  return { pending };
}

// Without the bundle Claude Code and Codex turns get no `ucch_agent`: their
// built-in subagents can run only their own vendor's models.
if (!existsSync(config.OMP_BRIDGE_BIN)) {
  app.log.error(
    { path: config.OMP_BRIDGE_BIN },
    "omp-bridge bundle not found: Claude Code and Codex turns get no ucch_agent, browser, widget, knowledge or image tools; run `pnpm --filter @ucch/omp-bridge build` or set OMP_BRIDGE_BIN",
  );
}
if (recovered.reset.length > 0) {
  app.log.warn({ threads: recovered.reset.length }, "reset threads left running by a previous process");
}
if (recovered.gaveUp.length > 0) {
  app.log.warn({ threads: recovered.gaveUp }, "not continuing threads a restart cut off too often in a row");
}
// Spaced apart, and through the scheduler and the governor like any turn,
// so the server that just came back is not stampeded by its own backlog.
const continuing = recovered.continues.map((thread, i) =>
  agentTurns
    .scheduleContinue(thread.id, "restart", {}, { delayMs: 5_000 + i * 5_000, attempts: thread.attempts, firstAttemptAt: thread.firstAttemptAt })
    .catch((error: unknown) => app.log.error({ err: error, threadId: thread.id }, "could not continue a thread the restart cut off")),
);
// Runs (plan15 L1), once the continues above are scheduled: a session cut
// off before its turn began is sent again under the same index; the rest
// decide what is next. Then the driver looks at idle runs on a timer, and
// prunes hidden checkpoint refs once a day.
void Promise.allSettled(continuing)
  .then(() => runDriver.recover())
  .then(() => runDriver.start())
  .catch((error: unknown) => app.log.error({ err: error }, "could not recover runs"));
setInterval(() => void runDriver.prune().catch((error: unknown) => app.log.warn({ err: error }, "could not prune run checkpoints")), 24 * 60 * 60_000).unref();
if (recovered.continues.length > 0) {
  app.log.info({ threads: recovered.continues.length }, "continuing threads the restart cut off");
}
// Idle compactions armed before the restart (plan2 §3.3): their due times are kept with the threads.
void agentTurns
  .rearmIdleCompactions()
  .then((armed) => {
    if (armed > 0) app.log.info({ threads: armed }, "re-armed idle compactions");
  })
  .catch((error: unknown) => app.log.error({ err: error }, "re-arming idle compactions failed"));
// Sessions waiting for a usage limit to reset: one due meanwhile goes now.
void agentTurns
  .rearmResumes()
  .then((armed) => {
    if (armed > 0) app.log.info({ threads: armed }, "re-armed scheduled resumes");
  })
  .catch((error: unknown) => app.log.error({ err: error }, "re-arming scheduled resumes failed"));
if (dequeued.length > 0) {
  app.log.warn({ threads: dequeued.length }, "released threads left queued by a previous process");
}
if (!priorityProbe.tools) {
  app.log.warn({ reason: priorityProbe.reason }, "children run at the server's own priority and OOM score");
}

// Started here rather than beside the store, because it logs through `app`.
uploads.startSweeper(15 * 60_000, (error) =>
  app.log.error({ err: error }, "could not sweep staged uploads"),
);

// Expired sessions were only removed when someone presented one; a session
// nobody uses again would otherwise sit in the table forever. Every minute,
// because this is also what closes an expired session's open sockets.
setInterval(() => {
  auth.sweepExpiredSessions().catch((error) =>
    app.log.error({ err: error }, "could not sweep expired sessions"),
  );
  pairings.sweep().catch((error) => app.log.error({ err: error }, "could not sweep pairing links"));
}, 60_000).unref();

// The activity log grows with use. It is kept whole unless the operator set
// how long to keep it.
if (config.AUDIT_RETENTION_DAYS > 0) {
  const sweepAudit = () =>
    audit.sweep(config.AUDIT_RETENTION_DAYS).then(
      (removed) => removed > 0 && app.log.info({ removed }, "removed old activity-log lines"),
      (error) => app.log.error({ err: error }, "could not sweep the activity log"),
    );
  void sweepAudit();
  setInterval(sweepAudit, 60 * 60_000).unref();
}

/**
 * Raw bytes for an upload.
 *
 * The composer posts the file as `application/octet-stream` with its name and
 * real type in the query string, rather than as multipart. One fewer
 * dependency and one fewer parser: multipart exists to carry several fields
 * in one body, and this body is one file.
 */
app.addContentTypeParser(
  "application/octet-stream",
  { parseAs: "buffer", bodyLimit: config.UPLOAD_MAX_BYTES },
  (_request, body, done) => done(null, body),
);

/** Resolves to the check's outcome within `ms`, so a hung dependency reads as down rather than hanging the probe. */
async function within(ms: number, check: () => Promise<unknown>): Promise<"ok" | "error"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), ms))),
    ]);
    return "ok";
  } catch {
    return "error";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What `/metrics` reports from here (the registry is metrics.ts): the
 * runtime's own figures, gauges read from the reactors when scraped, every
 * bus publication by type, and Postgres's connections as it sees them.
 */
startRuntimeMetrics();
// Every Drizzle query, by its SQL text (never its parameters), for the
// live-metrics URL's slowest statements.
const dbQuerySeconds = registry.histogram("db_query_seconds", "Drizzle queries by statement and outcome", LATENCY_BUCKETS, ["statement", "ok"]);
const statementLabels = new StatementLabels();
setQueryObserver((text, seconds, ok) => {
  dbQuerySeconds.observe({ statement: statementLabels.label(text), ok: ok ? "true" : "false" }, seconds);
});
const metricsBootId = randomBytes(6).toString("hex");
const metricsStartedAt = Math.round(performance.timeOrigin);
const metricsHistory = new MetricsHistory({
  store: new DbSnapshotStore(db),
  registry,
  bootId: metricsBootId,
  startedAt: metricsStartedAt,
  log: { warn: (obj, msg) => app.log.warn(obj, msg) },
});
metricsHistory.start();
registry.gauge("ucch_node_link_up", "1 for each server connected now", ["node"], (gauge) => {
  gauge.reset();
  for (const node of nodeRegistry.online()) gauge.set({ node }, 1);
});
registry.gauge("ucch_node_runs_detached", "Runs and terminals waiting for their server to come back", [], (gauge) => {
  gauge.set(undefined, remoteRunsHere.detached);
});
registry.gauge("ws_connections", "Open WebSocket connections", [], (gauge) => {
  gauge.set(undefined, gateway.connectionCount);
});
registry.gauge("ws_subscriptions", "Open WebSocket subscriptions, by topic kind", ["topic"], (gauge) => {
  gauge.reset();
  for (const [topic, count] of gateway.subscriptionCounts()) gauge.set({ topic }, count);
});
registry.gauge("engine_queue_depth", "Commands queued or running in the engine", [], (gauge) => {
  gauge.set(undefined, engine.worker.outstanding);
});
registry.gauge("agent_turns_active", "Agent turns in flight", [], (gauge) => {
  gauge.set(undefined, agentTurns.activeTurns);
});
registry.gauge("agent_turns_scheduled", "Agent turns running and waiting for a slot, by kind", ["state", "kind"], (gauge) => {
  const { running, waiting } = fleet.stats();
  for (const kind of ["cli", "native", "omp"] as const) {
    gauge.set({ state: "running", kind }, running[kind]);
    gauge.set({ state: "waiting", kind }, waiting[kind]);
  }
});
registry.gauge("agent_admission_memory_paused", "1 while new agent turns are held back by measured memory pressure", [], (gauge) => {
  gauge.set(undefined, turnScheduler.pressurePaused ? 1 : 0);
});
registry.gauge("history_cache_events", "Thread events held in memory for agent context", [], (gauge) => {
  gauge.set(undefined, store.cachedHistoryEvents);
});
registry.gauge("history_cache_bytes", "Approximate JSON bytes of thread events held in memory for agent context", [], (gauge) => {
  gauge.set(undefined, store.cachedHistoryBytes);
});
registry.gauge("terminals_open", "Open terminal sessions", [], (gauge) => {
  gauge.set(undefined, terminals.openTerminals);
});
registry.gauge("watched_projects", "Projects whose files are being watched", [], (gauge) => {
  gauge.set(undefined, fileWatcher.watchedProjects);
});
registry.gauge("clone_queue_depth", "Clones queued or running", [], (gauge) => {
  gauge.set(undefined, clones.worker.outstanding);
});
registry.gauge("worktree_queue_depth", "Session worktrees queued or being made", [], (gauge) => {
  gauge.set(undefined, worktrees.worker.outstanding);
});
const busPublishes = registry.counter("bus_publish_total", "Project-scoped bus publications, by event type", [
  "event",
]);
bus.tap(({ event }) => busPublishes.inc({ event: event.type }));
if (databaseDriver() !== "pglite") registry.gauge("pg_connections", "This database's server connections, by state", ["state"], async (gauge) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const rows = await Promise.race([
      db.execute<{ state: string; n: number }>(sql`
        select coalesce(state, 'unknown') as state, count(*)::int as n
        from pg_stat_activity
        where datname = current_database()
        group by 1
      `),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), 1000))),
    ]);
    gauge.reset();
    for (const row of rows) gauge.set({ state: row.state }, Number(row.n));
  } finally {
    clearTimeout(timer);
  }
});

// Memory and CPU by service and kind of child, from /proc and the cgroup.
// Not there (macOS in development) is no figures rather than an error.
// The last hour of readings, for the sparklines on Settings → Admin → Usage.
const resourceHistory = new ResourceHistory();
const projectOfPath = (path: string) => projectIdOfPath(config.WORKSPACE_ROOT, path);
const resources = new ResourceSampler({
  findBackground: config.UCCH_NATIVE ? undefined : (samples) => findBackgroundLaunches(samples, process.pid, projectOfPath),
  log: config.LOG_RESOURCE_SAMPLES ? (sample) => app.log.info(sample, "resource sample") : undefined,
  onSample: () => {
    const cpu = resources.cpuReading;
    const memory = resources.memoryReading;
    if (memory || cpu) {
      resourceHistory.record({
        t: memory?.at ?? cpu!.at,
        cpuPercent: cpu ? Math.round(cpu.rawPercent * 10) / 10 : null,
        memoryPercent: memory && memory.limitBytes > 0 ? Math.round((memory.usedBytes / memory.limitBytes) * 1000) / 10 : null,
      });
    }
    governor.tick();
    turnScheduler.recheck();
  },
});
resourceReadings = { cpu: () => resources.cpuReading, memory: () => resources.memoryReading };
// The turn supervisor's look over running turns for one gone quiet or
// running long (loops it sees as the events come): every half minute.
setInterval(() => agentTurns.superviseTick(), 30_000).unref();
// New turns wait while agents are paused for the limits, rather than overtake them.
turnScheduler.setAdmissionGate((idle) => !governor.holdsStart(idle), () => governor.holdReason);
resources
  .start()
  .then((started) => {
    // Admission by measured memory: the env's line, or the Settings limit
    // when it is on and lower (plan6 §1). Re-applied whenever they change.
    const applyLimits = () => {
      const settings = serverSettings.resources;
      resources.setInterval(settings.enabled ? 5_000 : null);
      const envPause = config.AGENT_MEMORY_PAUSE_PERCENT;
      const settingPause = settings.enabled ? settings.memoryLimitPercent : undefined;
      const pause = envPause === undefined ? settingPause : settingPause === undefined ? envPause : Math.min(envPause, settingPause);
      if (pause === undefined) {
        turnScheduler.setMemoryPressure(null);
        return;
      }
      // Without figures the gate would hold every turn back forever; stay
      // count-only and say so instead.
      if (!started || !resources.memoryReading) {
        app.log.warn("a memory limit is set but no memory figures are readable; admission stays count-only");
        return;
      }
      const resume =
        pause === settingPause ? pause - settings.resumeMarginPercent : (config.AGENT_MEMORY_RESUME_PERCENT ?? pause - 5);
      turnScheduler.setMemoryPressure({
        read: () => resources.memoryReading,
        pauseRatio: pause / 100,
        resumeRatio: Math.max(1, Math.min(resume, pause)) / 100,
        idleRatio: Math.max(pause, idleMemoryLine(settings)) / 100,
        staleMs: config.AGENT_MEMORY_STALE_MS,
        estimatesMb: { cli: config.AGENT_CLI_MEMORY_MB, omp: config.AGENT_OMP_MEMORY_MB, native: config.AGENT_NATIVE_MEMORY_MB },
      });
    };
    applyLimits();
    serverSettings.onChange(() => {
      applyLimits();
      governor.tick();
      turnScheduler.recheck();
    });
  })
  .catch((error) => app.log.warn({ err: error }, "could not start the resource sampler"));

// Somebody hears about memory near the limit, a lagging event loop, an OOM
// kill or a backed-up engine, without a monitoring stack (watchdog.ts).
const watchdog = new Watchdog({
  read: serverReadings(
    () => resources.cgroup,
    registry.histogram("engine_wait_seconds", "Time a command waited in the engine queue before it started", LATENCY_BUCKETS, ["command"]),
  ),
  log: { error: (obj, msg) => app.log.error(obj, msg), warn: (obj, msg) => app.log.warn(obj, msg) },
  webhookUrl: config.ALERT_WEBHOOK_URL,
});
watchdog.start();
// And about work that stopped until somebody looks (reliability.ts).
alertOnNeed({
  bus,
  link: (threadId) => sessionLink(db, webOrigin(config), threadId),
  notify: (notice) => watchdog.notify(notice),
  onError: (error) => app.log.warn({ err: error }, "could not send an alert"),
});
if (endedByCrash(boot.record)) {
  void watchdog.notify({ key: "server_crashed", alert: "server_crashed", text: "The server restarted after a crash. Agents it cut off continue by themselves." });
}
if (recovered.gaveUp.length > 0) {
  void watchdog.notify({
    key: "agents_not_continued",
    alert: "agents_not_continued",
    text: `${recovered.gaveUp.length} ${recovered.gaveUp.length === 1 ? "session was" : "sessions were"} cut off by restarts too often and will not continue without you.`,
  });
}

/**
 * The numbers, for a scraper. Who may read them is `metricsAccess`'s call:
 * the bearer token when one is configured, otherwise loopback only.
 */
app.get("/metrics", async (request, reply) => {
  const allowed = metricsAccess({
    authorization: request.headers.authorization,
    remoteAddress: request.socket.remoteAddress,
    token: config.METRICS_TOKEN,
  });
  if (!allowed) return reply.code(403).send({ error: "forbidden" });
  return reply
    .type("text/plain; version=0.0.4; charset=utf-8")
    .header("cache-control", "no-store")
    .send(await registry.render());
});

/**
 * Timings from people's browsers (apps/web/src/lib/vitals.ts), folded into
 * the `web_vital_*` histograms (metrics.ts) and nothing else: no table, no
 * log line, nothing about who sent them, so there is nothing to keep or
 * grow. Open to the login page too, hence per-address throttling rather
 * than a session; a tab sends a batch every ten seconds at most while busy.
 */
app.post("/api/metrics/vitals", {
  bodyLimit: 32 * 1024,
  config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
}, async (request, reply) => {
  const kept = recordVitals(request.body);
  if (kept === null) return reply.code(400).send({ error: "expected { vitals: [...] }" });
  return reply.code(204).send();
});

/**
 * The container's health: this process, its database, and -- in the single
 * container -- the web app behind it. Any of them down is a 503, which is
 * what Docker's HEALTHCHECK and the platform in front of it act on.
 */
app.get("/health", async (_request, reply) => {
  const [database, webApp] = await Promise.all([
    within(1000, () => db.execute(sql`select 1`)),
    config.WEB_UPSTREAM
      ? within(1000, async () => {
          const response = await fetch(new URL("/healthz", config.WEB_UPSTREAM), { method: "HEAD" });
          if (!response.ok) throw new Error(String(response.status));
        })
      : Promise.resolve(undefined),
  ]);
  const healthy = database === "ok" && webApp !== "error";
  return reply.code(healthy ? 200 : 503).send({
    status: healthy ? "ok" : "degraded",
    version: "0.1.0",
    // Which build is live, so a deploy can be checked from outside.
    build: process.env.BUILD_ID || null,
    connections: gateway.connectionCount,
    db: database,
    ...(webApp ? { web: webApp } : {}),
  });
});

/**
 * Everything the app shell needs, in one round trip: who is signed in, their
 * workspaces, which one is open, and that workspace's projects and database
 * connections. It replaces the four requests the shell used to wait on.
 *
 * `?ws=` is the workspace hash in the address bar, `?hint=` the id the
 * workspace cookie remembers; the open workspace is chosen as the web app's
 * `pickActiveWorkspace` does. Answers 304 to a matching If-None-Match, so a
 * client revalidating its cached copy pays for headers only.
 */
// Empty counts as unset: the image sets BUILD_ID="" when none was given.
const BUILD_ID = process.env.BUILD_ID || "dev";
// Who asks: the web app rendering a page on the server (loopback, and not
// forwarded by anything) or a browser revalidating its cached copy.
const bootstrapCalls = registry.counter("bootstrap_requests_total", "GET /api/bootstrap, by caller", ["caller"]);
app.get<{ Querystring: { ws?: string; hint?: string } }>("/api/bootstrap", async (request, reply) => {
  const ssr = isLoopback(request.socket.remoteAddress) && !request.headers["x-forwarded-for"];
  bootstrapCalls.inc({ caller: ssr ? "ssr" : "browser" });
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const [profile, listed, serverAdmin, accountAccessOf] = await Promise.all([
    auth.getProfile(principal.userId),
    workspaceService.list(principal.userId),
    serverAdminCheck(principal.userId),
    accountAccess.of(principal.userId),
  ]);
  // Read again only when there was nothing to land in and one was made. Only
  // an operator of the server is given a Personal workspace: anyone else
  // lands in what was shared with them, or is asked to make their first one
  // (or, invited in by a link, sees an empty page).
  const landing = auth.isOperator(principal.userId, profile?.email)
    ? await workspaceService.ensureDefault(principal.userId, undefined, listed)
    : null;
  const workspaces = !landing || listed.some((w) => w.id === landing.id) ? listed : await workspaceService.list(principal.userId);
  // Never landed in: the hidden skills workspace is opened from Settings.
  const live = workspaces.filter((w) => !w.archived && w.kind !== "skills");
  const active =
    (request.query.ws ? workspaces.find((w) => w.hash === request.query.ws) : undefined) ??
    live.find((w) => w.id === request.query.hint) ??
    live[0] ??
    workspaces.find((w) => w.kind !== "skills");
  const [projects, connections] = active
    ? await Promise.all([
        // Listed for this user, so a member: no need to ask again.
        workspaceService.listProjects(active.id, principal.userId, true),
        active.permissions.includes("workspace.view") && accountAccessOf.database !== "none" ? databaseConnections.list(active.id) : [],
      ])
    : [[], []];

  const body = {
    buildId: BUILD_ID,
    me: {
      userId: principal.userId,
      scopes: principal.scopes,
      login: profile?.login ?? null,
      name: profile?.name ?? null,
      email: profile?.email ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
      hasPassword: profile?.hasPassword ?? false,
      isServerAdmin: serverAdmin,
      canCreateWorkspaces: profile?.canCreateWorkspaces ?? false,
      // What a server admin let this account reach: the app hides what it may not.
      access: accountAccessOf,
    },
    workspaces,
    activeWorkspaceId: active?.id ?? null,
    projects: (projects ?? []).map(withPreviewUrls),
    connections,
  };
  const json = JSON.stringify(body);
  const etag = `"${createHash("sha1").update(json).digest("base64url")}"`;
  reply.header("etag", etag).header("cache-control", "private, no-cache");
  if (request.headers["if-none-match"] === etag) return reply.code(304).send();
  return reply.type("application/json").send(json);
});

/**
 * The composer and `thread.send` both check the sender's provider setup.
 */
app.get<{ Params: { id: string } }>("/api/threads/:id/run-check", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  if (!z.string().uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "session not found" });
  if (!(await access.threadProject(principal.userId, request.params.id))) return reply.code(404).send({ error: "session not found" });
  return { refusal: await agentTurns.credentialRefusal(principal, request.params.id) };
});

/**
 * The plan usage of the account a session runs on: the session card's
 * limit meter. `/api/account/quotas` is the Default account's, which is
 * the wrong reading once a session is switched to another account.
 */
app.get<{ Params: { id: string }; Querystring: { provider?: string; profile?: string } }>("/api/threads/:id/quota", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  if (!z.string().uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "session not found" });
  const provider = request.query.provider;
  if (provider !== "claude" && provider !== "codex") return reply.code(400).send({ error: "provider must be claude or codex" });
  const profile = request.query.profile;
  if (profile !== undefined && !z.string().uuid().safeParse(profile).success) return reply.code(400).send({ error: "profile must be an account id" });
  if (!(await access.threadProject(principal.userId, request.params.id))) return reply.code(404).send({ error: "session not found" });
  // The account the chat shows picked; checked as the person's own in `threadQuota`.
  const result = await agentTurns.threadQuota(principal, request.params.id, provider, profile ?? null);
  if (!result) return reply.code(404).send({ error: "session not found" });
  return result;
});

app.get("/api/me", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const [profile, serverAdmin, accountAccessOf] = await Promise.all([
    auth.getProfile(principal.userId),
    serverAdminCheck(principal.userId),
    accountAccess.of(principal.userId),
  ]);
  return {
    userId: principal.userId,
    scopes: principal.scopes,
    login: profile?.login ?? null,
    name: profile?.name ?? null,
    email: profile?.email ?? null,
    avatarUrl: profile?.avatarUrl ?? null,
    // Whether the account signs in with a password, which decides both
    // whether the settings form asks for the current one and whether it
    // offers "change" or "set".
    hasPassword: profile?.hasPassword ?? false,
    // An admin of the application: sees Settings → Admin.
    isServerAdmin: serverAdmin,
    access: accountAccessOf,
  };
});

// -- Account -----------------------------------------------------------------

/**
 * The signed-in account's own details.
 *
 * Every route here resolves the session and edits only that user's row: the
 * id is never taken from the request, so there is no id to tamper with.
 * Changing the email or the password additionally requires the current
 * password when the account has one -- a session alone is not proof enough
 * to hand over the credentials that outlive it.
 */
/**
 * The display name. Bounded to something a sidebar row can hold; an empty
 * value is accepted and clears it, falling the display back to the login.
 */
const NameUpdate = z.object({ name: z.string().max(80) });

app.put("/api/account/name", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = NameUpdate.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "that name is too long" });

  const result = await auth.updateName(principal.userId, parsed.data.name);
  if ("error" in result) return reply.code(404).send({ error: "account not found" });
  return result;
});

const EmailUpdate = z.object({
  email: z.string().email().max(320),
  currentPassword: z.string().max(1024).optional(),
});

app.put("/api/account/email", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = EmailUpdate.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "that is not a valid email address" });

  const result = await auth.updateEmail(
    principal.userId,
    parsed.data.email,
    parsed.data.currentPassword ?? null,
  );

  if ("error" in result) {
    if (result.error === "wrong_password") {
      return reply.code(403).send({ error: "that password is not right" });
    }
    if (result.error === "taken") {
      return reply.code(409).send({ error: "another account already uses that address" });
    }
    return reply.code(404).send({ error: "account not found" });
  }
  return result;
});

const PasswordUpdate = z.object({
  currentPassword: z.string().max(1024).optional(),
  // The floor, not a policy: length is the only requirement that reliably
  // helps, and a composition rule would push people towards worse passwords
  // they can remember.
  newPassword: z.string().min(8).max(1024),
});

app.put("/api/account/password", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = PasswordUpdate.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "the new password must be at least 8 characters" });
  }

  const result = await auth.changePassword(
    principal.userId,
    parsed.data.currentPassword ?? null,
    parsed.data.newPassword,
    principal.sessionId,
  );

  if ("error" in result) {
    if (result.error === "wrong_password") {
      return reply.code(403).send({ error: "that password is not right" });
    }
    return reply.code(404).send({ error: "account not found" });
  }
  // Said back so the page can report it: every other device was signed out.
  return { ok: true, hadPassword: result.hadPassword };
});

const AvatarUpdate = z.object({
  /** A `data:` URL from the browser, or null to remove the picture. */
  image: z.string().max(MAX_AVATAR_BYTES * 2).nullable(),
});

app.put("/api/account/avatar", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = AvatarUpdate.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "an image is required" });

  const stored = await auth.updateAvatar(principal.userId, parsed.data.image);
  if (!stored) {
    return reply
      .code(400)
      .send({ error: "that image could not be stored -- it must be a PNG, JPEG or WebP" });
  }
  return { avatarUrl: parsed.data.image };
});

// -- Devices -----------------------------------------------------------------

/** The browser and address a sign-in came from, for the Devices list. */
function deviceOf(request: RequestLike) {
  const agent = request.headers["user-agent"];
  return { userAgent: typeof agent === "string" ? agent : null, ip: clientIpOf(request) || null };
}

app.get("/api/account/devices", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  return { devices: await auth.listDevices(principal.userId, principal.sessionId) };
});

/** Signs out every other device; this one stays signed in. */
app.post("/api/account/devices/sign-out-others", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  return { signedOut: await auth.revokeOtherDevices(principal.userId, principal.sessionId) };
});

app.delete<{ Params: { id: string } }>("/api/account/devices/:id", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const ended = await auth.revokeDevice(principal.userId, request.params.id);
  if (!ended) return reply.code(404).send({ error: "that device is already signed out" });
  // Signing out the device in hand is a plain sign-out: drop its cookie too.
  if (!(await auth.sessionActive(principal.sessionId))) {
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true, signedOutHere: true };
  }
  return { ok: true, signedOutHere: false };
});

/**
 * Exchanges the session cookie for a short-lived single-use ticket. A browser
 * cannot set headers on a WebSocket handshake, and a long-lived token in the
 * query string would leak into proxy logs -- so the socket is opened with a
 * ticket that is worthless once spent.
 */
app.post("/api/ws-ticket", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const { ticket, expiresInMs } = auth.issueTicket(principal);
  return { ticket, expiresInMs };
});

// -- Workspaces --------------------------------------------------------------

app.get("/api/workspaces", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  // Only an operator of the server is given a Personal workspace; anyone
  // else sees what was shared with them and what they made.
  if (await auth.getsPersonalWorkspace(principal.userId)) await workspaceService.ensureDefault(principal.userId);
  return { workspaces: await workspaceService.list(principal.userId) };
});

app.post("/api/workspaces", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = z
    .object({
      name: z.string().trim().min(1).max(60),
      kind: z.enum(["project", "session"]).default("project"),
      primaryNodeId: z.string().min(1).max(64).optional(),
      secondaryNodeId: z.string().min(1).max(64).nullable().optional(),
    })
    .safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "a workspace name of 1-60 characters is required" });
  }
  if (!(await auth.canCreateWorkspaces(principal.userId))) {
    return reply.code(403).send({ error: "your account was invited in, so it cannot create workspaces" });
  }

  const primaryNodeId = parsed.data.primaryNodeId ?? LOCAL_NODE_ID;
  const secondaryNodeId = parsed.data.secondaryNodeId ?? null;
  if (primaryNodeId !== LOCAL_NODE_ID || secondaryNodeId) {
    const refused = await placementRefusal(primaryNodeId, secondaryNodeId);
    if (refused) return reply.code(409).send({ error: refused });
  }
  const created = await workspaceService.create(principal.userId, parsed.data.name, parsed.data.kind, {
    primaryNodeId,
    secondaryNodeId,
  });
  if ("conflict" in created) {
    return reply.code(409).send({ error: "too many workspaces with a similar name" });
  }
  return reply.code(201).send(created);
});

/**
 * Raster only: an SVG data URL is harmless in an <img>, but nothing stops a
 * later change from rendering it some other way. The browser rasterises
 * uploads before sending, so this only turns away hand-made requests.
 */
const WorkspaceLogo = z
  .string()
  .max(64 * 1024)
  .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/);

/** One workspace by its web address, for `/{hash}`. Not a member reads as not found. */
app.get<{ Params: { hash: string } }>("/api/workspaces/by-hash/:hash", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  if (!WorkspaceHash.safeParse(request.params.hash).success) {
    return reply.code(404).send({ error: "workspace not found" });
  }
  const workspace = await workspaceService.findWorkspaceByHash(request.params.hash, principal.userId);
  if (!workspace) return reply.code(404).send({ error: "workspace not found" });
  // Loading a workspace is when its expired sessions go.
  await purgeExpiredSessions(workspace.id);
  return workspace;
});

app.patch<{ Params: { id: string } }>("/api/workspaces/:id", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = z
    .object({
      name: z.string().trim().min(1).max(60).optional(),
      archived: z.boolean().optional(),
      logo: WorkspaceLogo.nullable().optional(),
      logoBackground: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .transform((colour) => colour.toLowerCase())
        .nullable()
        .optional(),
    })
    .safeParse(request.body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return reply.code(400).send({
      error:
        field === "logo"
          ? "the logo must be a PNG, JPEG or WebP image under 64 KB"
          : field === "logoBackground"
            ? "the logo background must be a colour like #1f2937"
            : "a workspace name of 1-60 characters is required",
    });
  }

  const updated = await workspaceService.update(request.params.id, principal.userId, parsed.data);
  if (!updated) return reply.code(404).send({ error: "workspace not found" });
  return updated;
});

/**
 * Only an empty workspace can be deleted; one with projects is archived.
 * The menu offers whichever applies, and this refuses the other.
 */
app.delete<{ Params: { id: string } }>("/api/workspaces/:id", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const result = await workspaceService.deleteWorkspace(request.params.id, principal.userId);
  if ("error" in result) {
    if (result.error === "not_empty") {
      return reply.code(409).send({ error: "workspace is not empty -- archive it instead" });
    }
    if (result.error === "forbidden") {
      return reply.code(403).send({ error: "only the owner can delete a workspace" });
    }
    return reply.code(404).send({ error: "workspace not found" });
  }
  return reply.code(204).send();
});

app.get<{ Params: { id: string } }>("/api/workspaces/:id/projects", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  // The sidebar's list never shows a session that is about to expire.
  if (z.string().uuid().safeParse(request.params.id).success && (await workspaceService.canView(request.params.id, principal.userId))) {
    await purgeExpiredSessions(request.params.id);
  }
  const projects = await workspaceService.listProjects(request.params.id, principal.userId);
  // null means "not yours or not there" -- reported the same way, because
  // whether a workspace exists is itself privileged.
  if (!projects) return reply.code(404).send({ error: "workspace not found" });
  return { projects: projects.map(withPreviewUrls) };
});

/**
 * The Dashboard's headline numbers for one workspace.
 *
 * Separate from the projects list rather than folded into it: the list is
 * read on every page that has a sidebar, and these aggregates scan the turn
 * log.
 */
app.get<{ Params: { id: string } }>("/api/workspaces/:id/stats", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const stats = await workspaceService.stats(request.params.id, principal.userId);
  if (!stats) return reply.code(404).send({ error: "workspace not found" });
  return stats;
});

/**
 * How loaded the server holding a workspace is: the CPU, memory and disk
 * gauge above the quota one in the icon rail. Any member may read it -- it
 * says how busy their own workspace's machine is, not what else runs there.
 * Main measures itself; a joined node's numbers are its last heartbeat's.
 */
app.get<{ Params: { id: string }; Querystring: { threadId?: string } }>("/api/workspaces/:id/host", async (request, reply) => {
  reply.header("cache-control", "private, no-store");
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  if (!(await workspaceService.canView(request.params.id, principal.userId))) {
    return reply.code(404).send({ error: "workspace not found" });
  }

  // A session's own server when one is named, else the workspace's.
  let nodeId = (await storageResolver.placementOf(request.params.id))?.primaryNodeId ?? LOCAL_NODE_ID;
  if (request.query.threadId) {
    if (!z.string().uuid().safeParse(request.query.threadId).success) return reply.code(404).send({ error: "session not found" });
    const [thread] = await db.select({ projectId: threads.projectId, nodeId: threads.nodeId }).from(threads).innerJoin(projects, eq(projects.id, threads.projectId))
      .where(and(eq(threads.id, request.query.threadId), eq(projects.workspaceId, request.params.id))).limit(1);
    if (!thread) return reply.code(404).send({ error: "session not found" });
    nodeId = await storageResolver.nodeOfThread(thread);
  }
  const node = await nodeStore.getNode(nodeId);
  const server = {
    id: nodeId,
    name: node?.name ?? (nodeId === LOCAL_NODE_ID ? "Main server" : nodeId),
    local: nodeId === LOCAL_NODE_ID,
    online: nodeRegistry.isOnline(nodeId),
  };

  if (server.local) {
    const cpu = resources.cpuReading;
    const memory = resources.memoryReading;
    const fs = await statfs(config.WORKSPACE_ROOT).catch(() => null);
    const diskTotal = fs ? fs.blocks * fs.bsize : 0;
    const load: WorkspaceHostLoad = {
      server,
      cpuPercent: cpu ? Math.min(100, cpu.rawPercent) : null,
      cpuCores: cpu?.cores ?? null,
      cpuEstimated: false,
      memory: memory && memory.limitBytes > 0 ? { usedBytes: memory.usedBytes, totalBytes: memory.limitBytes } : null,
      disk: fs && diskTotal > 0 ? { usedBytes: diskTotal - fs.bavail * fs.bsize, totalBytes: diskTotal } : null,
      sampledAt: cpu || memory ? new Date(Math.max(cpu?.at ?? 0, memory?.at ?? 0)).toISOString() : null,
      // The governor runs on this server only: a joined node's reading has no limits.
      limits: serverSettings.resources.enabled
        ? { cpuPercent: serverSettings.resources.cpuLimitPercent, memoryPercent: serverSettings.resources.memoryLimitPercent }
        : null,
    };
    return load;
  }

  const live = nodeRegistry.state(nodeId);
  const load: WorkspaceHostLoad = {
    server,
    ...loadFromCapacity(live?.metrics ?? node?.capacity ?? null),
    sampledAt: live?.metrics ? new Date(live.lastBeat).toISOString() : (node?.capacity ? node.lastSeenAt?.toISOString() ?? null : null),
  };
  return load;
});

/**
 * The same bill, per model, for the Usage tab in Settings.
 *
 * Its own route rather than a field on `stats`: the Dashboard reads `stats`
 * on every visit and has no use for the breakdown, and this one groups over
 * the turn log a second time.
 */
app.get<{ Params: { id: string } }>("/api/workspaces/:id/usage", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const usage = await workspaceService.usage(request.params.id, principal.userId);
  if (!usage) return reply.code(404).send({ error: "workspace not found" });
  return usage;
});

/**
 * Settings → Admin → Usage: the bill over a range, with unit costs, a
 * series per day or hour, the projects it went to and how the turns went.
 * For an admin of the application who can see the workspace.
 */
app.get<{ Params: { id: string }; Querystring: { range?: string; tz?: string; billing?: string } }>(
  "/api/workspaces/:id/usage-report",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const range = UsageRange.safeParse(request.query.range ?? "month");
    if (!range.success) return reply.code(400).send({ error: "unknown range" });
    const billing = UsageBilling.safeParse(request.query.billing ?? "all");
    if (!billing.success) return reply.code(400).send({ error: "unknown billing" });
    if (!(await serverAdminCheck(principal.userId))) {
      return reply.code(403).send({ error: "only an admin of the server can see this" });
    }
    if (!(await workspaceService.canView(request.params.id, principal.userId))) {
      return reply.code(404).send({ error: "workspace not found" });
    }
    return usageReport(db, request.params.id, range.data, request.query.tz ?? "UTC", billing.data);
  },
);

/**
 * Admin → Usage: the same report over every workspace on the server, or
 * over one person's turns (`?userId=`). For an admin of the application.
 */
app.get<{ Querystring: { range?: string; tz?: string; billing?: string; userId?: string } }>(
  "/api/usage-report",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const range = UsageRange.safeParse(request.query.range ?? "month");
    if (!range.success) return reply.code(400).send({ error: "unknown range" });
    const billing = UsageBilling.safeParse(request.query.billing ?? "all");
    if (!billing.success) return reply.code(400).send({ error: "unknown billing" });
    const userId = request.query.userId || undefined;
    if (userId && !/^[0-9a-f-]{36}$/i.test(userId)) return reply.code(400).send({ error: "bad user id" });
    if (!(await serverAdminCheck(principal.userId))) {
      return reply.code(403).send({ error: "only an admin of the server can see this" });
    }
    return usageReport(db, { userId }, range.data, request.query.tz ?? "UTC", billing.data);
  },
);

/** Settings → Usage: the signed-in person's own AI usage, across every workspace. */
app.get<{ Querystring: { range?: string; tz?: string; billing?: string } }>(
  "/api/me/usage-report",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const range = UsageRange.safeParse(request.query.range ?? "month");
    if (!range.success) return reply.code(400).send({ error: "unknown range" });
    const billing = UsageBilling.safeParse(request.query.billing ?? "all");
    if (!billing.success) return reply.code(400).send({ error: "unknown billing" });
    return usageReport(db, { userId: principal.userId }, range.data, request.query.tz ?? "UTC", billing.data);
  },
);

// Usage history: each person's AI usage, one record per UTC day, kept after
// the sessions it counts are deleted. Written hourly; yesterday is closed
// once it is over, and missed days of the last month on start.
const forwardNativeUsage = config.UCCH_NATIVE ? nativeUsageForwarder(db, (error) => app.log.error({ err: error }, "native usage: forwarding")) : undefined;
const usageHistory = new UsageHistoryJob({
  db,
  onError: (error, context) => app.log.error({ err: error }, context),
  ...(forwardNativeUsage ? { onWritten: (day: string) => forwardNativeUsage(day) } : {}),
});
usageHistory.start();

registerUsageHistoryRoutes(app, {
  db,
  job: usageHistory,
  userFor: async (request) => (await auth.resolveSession(request.cookies[SESSION_COOKIE]))?.userId ?? null,
  isServerAdmin: serverAdminCheck,
});

/**
 * Disk and database footprint, for the same tab.
 *
 * Separate from `usage` because it walks every project directory, which is
 * a different order of cost from a grouped query and should not slow the
 * bill down when the reader only wanted the bill.
 */
app.get<{ Params: { id: string } }>("/api/workspaces/:id/storage", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const storage = await storageService.forWorkspace(request.params.id, principal.userId);
  if (!storage) return reply.code(404).send({ error: "workspace not found" });
  return storage;
});

/**
 * The manage page's figures for one project: what its turns were billed and
 * what its directory occupies. Together because the page shows them side by
 * side; the walk is one directory, not a workspace's worth.
 */
app.get<{ Params: { hash: string } }>("/api/projects/:hash/stats", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const [usage, storageBytes] = await Promise.all([
    workspaceService.projectUsage(project.id),
    storageService.projectBytes(project.id),
  ]);
  return { ...usage, storageBytes };
});

app.get<{ Params: { hash: string } }>("/api/projects/:hash", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  return withPreviewUrls(project);
});

/**
 * The two addresses a preview has, computed here because only the server
 * knows the public domain and scheme: the subdomain the proxy serves, and
 * the shareable alias on the web app that redirects to it.
 */
function withPreviewUrls<T extends ProjectSummary>(
  project: T,
): T & { previewUrl: string | null; previewAliasUrl: string } {
  return {
    ...project,
    previewUrl: project.previewPort
      ? projectUrl(
          project.hash,
          project.previewPort,
          config.ROOT_DOMAIN,
          config.PUBLIC_SCHEME,
          config.PUBLIC_PREVIEW_PORT,
        )
      : null,
    previewAliasUrl: `${webOrigin(config)}/${project.hash}/preview`,
  };
}

const PreviewPortBody = z.object({
  port: z.number().int().min(1024).max(65535).nullable(),
  /** Present for a static site: the folder it is served from, "" for the root. */
  staticDir: z.string().max(512).nullable().optional(),
});

/** The subdomain a static site gets when the project has no port of its own yet. */
const STATIC_PREVIEW_PORT = 8080;

/** A static site's folder as stored: relative, normalized, without slashes at either end. */
function staticPreviewDir(projectId: string, input: string): string {
  const trimmed = input.trim().replace(/^[\\/]+|[\\/]+$/g, "");
  if (trimmed === "" || trimmed === ".") return "";
  // Throws a PathError for anything outside the tree or inside `.git`.
  workspaceFiles.resolve(projectId, trimmed);
  return trimmed.split(/[\\/]+/).filter((part) => part && part !== ".").join("/");
}

app.put<{ Params: { hash: string } }>("/api/projects/:hash/preview", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = PreviewPortBody.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "a port between 1024 and 65535, or null, is required" });
  }

  const existing = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!existing) return reply.code(404).send({ error: "project not found" });

  let staticDir: string | null = null;
  let port = parsed.data.port;
  if (parsed.data.staticDir != null) {
    try {
      staticDir = staticPreviewDir(existing.id, parsed.data.staticDir);
    } catch (error) {
      if (error instanceof PathError) return reply.code(400).send({ error: error.message });
      throw error;
    }
    const folder = await workspaceFiles.read(existing.id, staticDir || ".").catch(() => null);
    if (staticDir !== "" && folder?.kind !== "directory") {
      return reply.code(400).send({ error: `there is no folder ${staticDir} in the project` });
    }
    // The subdomain still names a port, so the address and the preview
    // cookie work as they do for a dev server; nothing has to listen on it.
    port ??= existing.previewPort ?? STATIC_PREVIEW_PORT;
  }

  const project = await workspaceService.setPreview(request.params.hash, principal.userId, {
    port,
    staticDir,
  });
  if (!project) return reply.code(404).send({ error: "project not found" });
  preview.invalidate(request.params.hash);
  portWatcher.invalidate(project.id);
  return withPreviewUrls(project);
});

/** Whether the dev server is up, for the dialog's indicator. */
app.get<{ Params: { hash: string } }>("/api/projects/:hash/preview/status", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (!project.previewPort) return reply.code(404).send({ error: "no preview port set" });
  const target = {
    id: project.id,
    userId: "",
    previewPort: project.previewPort,
    previewStaticDir: project.previewStaticDir,
  };
  // For a static site "listening" means there is a page at its root.
  const listening =
    project.previewStaticDir != null
      ? await preview.hasStaticIndex(target)
      : await preview.listening(target, project.previewPort);
  return { port: project.previewPort, staticDir: project.previewStaticDir, listening };
});

/** Where a project opens in the web app: `/{ws}/s/{hash}` or `/{ws}/p/{hash}`. */
function webPathOf(project: ProjectSummary): string {
  if (!project.workspaceHash) return `/${project.hash}`;
  return `/${project.workspaceHash}/${project.workspaceKind === "session" ? "s" : "p"}/${project.hash}`;
}

/**
 * The shareable entry point, `/{hash}/preview[/rest]` on the web app, which
 * rewrites here. This is the only place with both the session cookie and
 * the project, so it is where ownership is checked; the visitor then leaves
 * with a single-use ticket that the preview host turns into its own cookie.
 */
async function openPreview(
  request: FastifyRequest<{ Params: { hash: string; "*"?: string } }>,
  reply: FastifyReply,
) {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.redirect(`${webOrigin(config)}/login`);

  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (!project.previewPort) {
    return reply.redirect(`${webOrigin(config)}${webPathOf(project)}?preview=setup`);
  }

  const ticket = preview.issueTicket({
    projectId: project.id,
    userId: principal.userId,
    sessionId: principal.sessionId,
    port: project.previewPort,
  });
  const raw = request.raw.url ?? "";
  const query = raw.includes("?") ? raw.slice(raw.indexOf("?")) : "";
  const next = `/${request.params["*"] ?? ""}${query}`;
  const base = withPreviewUrls(project).previewUrl!;
  reply.header("cache-control", "no-store");
  return reply.redirect(`${base}/__ucch/auth?t=${ticket}&next=${encodeURIComponent(next)}`);
}

app.get("/api/projects/:hash/preview/open", openPreview);
app.get("/api/projects/:hash/preview/open/*", openPreview);

/**
 * The caller's terminals in a project -- opened from any of its sessions --
 * and how many more the project has room for. Every session's terminal view
 * lists these, so a shell opened in one session is a tab in all of them and
 * a page coming back (another session, a reload) reattaches to it.
 */
app.get<{ Params: { projectId: string } }>("/api/projects/:projectId/terminals", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const { projectId } = request.params;
  if (!z.string().uuid().safeParse(projectId).success) return reply.code(400).send({ error: "invalid_project" });
  if (!(await access.canAccessProject(principal.userId, projectId))) return reply.code(404).send({ error: "not_found" });
  return {
    terminals: terminals.list(projectId, principal.userId),
    limit: await terminals.projectLimit(projectId),
    open: terminals.countProject(projectId),
  };
});

/**
 * Removes a project: the row, everything that cascades from it, and the
 * working tree on disk.
 *
 * The client confirms by typing the project's name -- this is unrecoverable,
 * and the log it deletes is the only record of the work.
 */
/**
 * Changes a project: its name (a session's title, set from its first
 * message), its git settings -- the base branch sessions fork from and
 * settle into, whether the base is pushed after a settle, and whether a
 * settled session's branch is deleted -- or whether runs are checked before
 * they finish. A base branch must exist in the
 * project's repository, locally or on origin.
 */
const ProjectPatch = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    baseBranch: z.string().trim().min(1).max(250).optional(),
    autoPushBase: z.boolean().optional(),
    deleteBranchOnSettle: z.boolean().optional(),
    doneGate: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), { message: "nothing to change" });

app.patch<{ Params: { hash: string } }>("/api/projects/:hash", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = ProjectPatch.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "a name of 1-100 characters, or a project setting, is required" });
  }
  const { name, baseBranch, autoPushBase, deleteBranchOnSettle, doneGate } = parsed.data;

  let project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });

  if (
    baseBranch !== undefined ||
    autoPushBase !== undefined ||
    deleteBranchOnSettle !== undefined ||
    doneGate !== undefined
  ) {
    if (!can(project.membership, "project.write")) {
      return reply.code(403).send({ error: "you cannot change this project" });
    }
    if (baseBranch !== undefined) {
      if (isSessionBranch(baseBranch)) {
        return reply.code(400).send({ error: "a session's own branch cannot be the base branch" });
      }
      const where = await projectGit.branchExists(project.id, baseBranch).catch(() => null);
      if (!where) {
        return reply.code(400).send({ error: `there is no branch "${baseBranch}" in this project, locally or on origin` });
      }
    }
    await workspaceService.setProjectSettings(project.id, { baseBranch, autoPushBase, deleteBranchOnSettle, doneGate });
  }
  if (name !== undefined) {
    project = (await workspaceService.renameProject(request.params.hash, principal.userId, name)) ?? project;
  }
  return {
    id: project.id,
    hash: project.hash,
    name: project.name,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    ...(autoPushBase !== undefined ? { autoPushBase } : {}),
    ...(deleteBranchOnSettle !== undefined ? { deleteBranchOnSettle } : {}),
    ...(doneGate !== undefined ? { doneGate } : {}),
  };
});

app.get<{ Params: { hash: string } }>("/api/projects/:hash/deletion-check", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (!can(project.membership, "workspace.manage")) return reply.code(403).send({ error: "only a workspace admin can delete a project" });
  return projectDeletionCheck(config.WORKSPACE_ROOT, project.id, gitService, (await sessionsElsewhere(project.id)).map((s) => s.hash));
});

app.delete<{ Params: { hash: string }; Body: unknown }>("/api/projects/:hash", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (!can(project.membership, "workspace.manage")) return reply.code(403).send({ error: "only a workspace admin can delete a project" });
  const body = z.object({ name: z.string(), discardChanges: z.boolean().optional() }).safeParse(request.body);
  if (!body.success || body.data.name.trim() !== project.name.trim()) {
    return reply.code(400).send({ error: "type the project name to confirm deletion" });
  }
  const check = await projectDeletionCheck(config.WORKSPACE_ROOT, project.id, gitService, (await sessionsElsewhere(project.id)).map((s) => s.hash));
  if (check.trees.length && !body.data.discardChanges) {
    return reply.code(409).send({ error: "This project has uncommitted changes. Commit them first or confirm discarding them.", trees: check.trees });
  }

  const elsewhere = await filesElsewhere(project.id);
  const result = await workspaceService.deleteProject(request.params.hash, principal.userId);
  if ("error" in result) {
    if (result.error === "busy") {
      return reply
        .code(409)
        .send({ error: "a turn is still running in this project -- stop it, then delete" });
    }
    if (result.error === "forbidden") {
      return reply.code(403).send({ error: "only a workspace admin can delete a project" });
    }
    return reply.code(404).send({ error: "project not found" });
  }

  // Whoever still has it open stops hearing about it now.
  void gateway.revalidate({ projectId: result.projectId }).catch((error) =>
    app.log.error({ err: error }, "could not re-check access"),
  );

  // The project is gone either way; anything left is retried (`emptyTrash`).
  const leftFiles = !(await removeProjectFiles(result.projectId, elsewhere));
  return { ok: true, leftFiles };
});

/**
 * A deleted project's files: its checkout, worktrees, runtime links and
 * attachment staging, once the processes writing to them are stopped. After
 * the row, not before: a failed delete must not leave a project pointing at a
 * directory that is already gone. The id is a uuid from the database rather
 * than anything the caller supplied, so it cannot climb out of the workspace
 * root. One part failing does not stop the rest. False when something was left.
 */
async function removeProjectFiles(projectId: string, elsewhere: readonly LeftBehind[]): Promise<boolean> {
  const errors: unknown[] = [];
  const attempt = (work: Promise<unknown>) => work.catch((error: unknown) => void errors.push(error));

  await attempt(terminals.closeProject(projectId));
  await attempt(queueCleanups(elsewhere));
  // Its code index goes too (plan7 §4): there is no project.deleted event.
  await attempt(codeIndex.remove(projectId));
  await attempt(stopProjectProcesses(config.WORKSPACE_ROOT, projectId, runtimes.binDir(projectId)));
  await Promise.all([
    removeProjectFolders(config.WORKSPACE_ROOT, projectId).then((failed) => void errors.push(...failed)),
    attempt(runtimes.removeProject(projectId)),
    // Every session's memory, under every subject that paid for one.
    attempt(sessionMemory.forget({ projectId })),
    // And every CLI's transcripts of its sessions.
    attempt(removeOrphanCliFiles(config.CREDS_ROOT, config.WORKSPACE_ROOT, (id) => id !== projectId)),
  ]);
  for (const error of errors) app.log.error({ err: error, projectId }, "could not remove all of a deleted project's files");
  return errors.length === 0;
}

/** Files a deletion could not remove, tried again at boot and every hour. */
async function retryTrash(): Promise<void> {
  const left = await emptyTrash(config.WORKSPACE_ROOT);
  if (left.length) app.log.warn({ left }, "some deleted projects' files still cannot be removed");
}
void retryTrash();
setInterval(() => void retryTrash(), 60 * 60_000).unref();

// -- Settling in a session workspace -------------------------------------------
//
// There a session is its own project, so settling it is not a merge: it is
// marked settled (it moves under the sidebar's Settled divider) and its data
// stays until "Delete settled session data" in Workspace Settings removes
// every settled session at once. No name to type: the dialog asks only when
// the session holds files besides `.agent/`.

/** Whether settling this session would put files at stake, for its dialog. Reads only. */
app.get<{ Params: { hash: string } }>("/api/projects/:hash/session-settle", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (project.workspaceKind !== "session") return reply.code(400).send({ error: "not a session workspace's session" });
  const [files, [busy]] = await Promise.all([
    sessionFilesBeyondAgent(config.WORKSPACE_ROOT, project.id),
    db
      .select({ id: threads.id })
      .from(threads)
      .where(and(eq(threads.projectId, project.id), inArray(threads.status, ["queued", "running", "paused", "cancelling"])))
      .limit(1),
  ]);
  return { files: files.count, names: files.names, running: Boolean(busy) };
});

app.post<{ Params: { hash: string } }>("/api/projects/:hash/session-settle", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (project.workspaceKind !== "session") return reply.code(400).send({ error: "not a session workspace's session" });
  if (!can(project.membership, "project.write")) return reply.code(403).send({ error: "you cannot settle this session" });

  const rows = await db
    .select({ id: threads.id, hash: threads.hash, status: threads.status })
    .from(threads)
    .where(eq(threads.projectId, project.id));
  if (rows.some((row) => row.status === "queued" || row.status === "running" || row.status === "paused" || row.status === "cancelling")) {
    return reply.code(409).send({ error: "the agent is still working in this session -- stop it, then settle" });
  }
  await db
    .update(threads)
    .set({ settleState: "settled", settleError: null, settleConflicts: null, mergeCommitSha: null, settledAt: new Date() })
    .where(eq(threads.projectId, project.id));
  for (const row of rows) {
    await store
      .append({ projectId: project.id, threadId: null }, [
        {
          type: "thread.settled",
          projectId: project.id,
          threadId: row.id,
          ...(row.hash ? { hash: row.hash } : {}),
          state: "settled",
          baseBranch: project.defaultBranch ?? "",
          mergeCommitSha: null,
          conflicts: [],
          error: null,
        },
      ])
      .catch((error) => app.log.error({ err: error }, "could not announce a settled session"));
  }
  return { settled: true };
});

/**
 * Deletes every settled session of a session workspace, data and all: the
 * projects whose every session is settled. Unsettled ones are never touched,
 * nor is one with a turn in flight. A workspace admin's, like deleting one.
 */
app.delete<{ Params: { id: string } }>("/api/workspaces/:id/settled-sessions", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  if (!z.string().uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "workspace not found" });
  const membership = await workspaceService.membership(request.params.id, principal.userId);
  if (!membership) return reply.code(404).send({ error: "workspace not found" });
  if (!can(membership, "workspace.manage")) {
    return reply.code(403).send({ error: "only a workspace admin can delete session data" });
  }
  const [workspace] = await db
    .select({ kind: workspaces.kind })
    .from(workspaces)
    .where(eq(workspaces.id, request.params.id))
    .limit(1);
  if (workspace?.kind !== "session") return reply.code(400).send({ error: "not a session workspace" });

  // Every thread settled (and at least one): `bool_and` over the project's threads.
  const settled = await db
    .select({ id: projects.id, hash: projects.hash })
    .from(projects)
    .innerJoin(threads, eq(threads.projectId, projects.id))
    .where(eq(projects.workspaceId, request.params.id))
    .groupBy(projects.id, projects.hash)
    .having(sql`bool_and(${threads.settleState} is not distinct from 'settled')`);

  let deleted = 0;
  let skipped = 0;
  let leftFiles = 0;
  for (const project of settled) {
    const elsewhere = await filesElsewhere(project.id);
    const result = await workspaceService.deleteProject(project.hash, principal.userId);
    if ("error" in result) {
      skipped += 1;
      continue;
    }
    deleted += 1;
    void gateway.revalidate({ projectId: result.projectId }).catch((error) =>
      app.log.error({ err: error }, "could not re-check access"),
    );
    if (!(await removeProjectFiles(result.projectId, elsewhere))) leftFiles += 1;
  }
  return { deleted, skipped, leftFiles };
});

/**
 * Deletes one settled session of a session workspace, data and all: the
 * project, once every one of its sessions is settled. Its creator, or a
 * workspace admin, like abandoning an empty one.
 */
app.delete<{ Params: { hash: string } }>("/api/projects/:hash/settled-session", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "session not found" });
  if (project.workspaceKind !== "session") return reply.code(400).send({ error: "not a session workspace's session" });
  const [owner] = await db.select({ userId: projects.userId }).from(projects).where(eq(projects.id, project.id)).limit(1);
  if (!can(project.membership, "project.write") ||
      (owner?.userId !== principal.userId && !can(project.membership, "workspace.manage"))) {
    return reply.code(403).send({ error: "you cannot delete this session" });
  }
  const [state] = await db
    .select({ settled: sql<boolean>`coalesce(bool_and(${threads.settleState} is not distinct from 'settled'), false)` })
    .from(threads)
    .where(eq(threads.projectId, project.id));
  if (!state?.settled) return reply.code(409).send({ error: "only a settled session can be deleted here" });
  const [busy] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(and(eq(threads.projectId, project.id), inArray(threads.status, ["queued", "running", "paused", "cancelling"])))
    .limit(1);
  if (busy) return reply.code(409).send({ error: "a turn is still running in this session -- stop it, then delete" });

  // Its creator need not be an admin: the row goes directly, then its files.
  const elsewhere = await filesElsewhere(project.id);
  await db.delete(projects).where(eq(projects.id, project.id));
  void gateway.revalidate({ projectId: project.id }).catch((error) => app.log.error({ err: error }, "could not re-check access"));
  if (project.workspaceId) {
    bus.publishToWorkspace(project.workspaceId, { type: "resource.changed", projectId: null, resource: "projects" });
  }
  return { deleted: true, leftFiles: !(await removeProjectFiles(project.id, elsewhere)) };
});

// -- Repositories ------------------------------------------------------------

/**
 * The branches a repository offers, for the new-project dialog.
 *
 * Read with `git ls-remote`, which touches nothing on disk. The URL is held
 * to the same whitelist a clone is, so this cannot be pointed at `ext::`; it
 * can reach any host the server can reach, which is the same reach
 * `project.create` already has and is why it is behind a session.
 */
app.get<{ Querystring: { url?: string } }>("/api/git/refs", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const url = request.query.url?.trim();
  if (!url) return reply.code(400).send({ error: "a repository url is required" });

  try {
    // A token is only ever offered to the host of the account it belongs to,
    // and only to read refs that account can already read. A URL pointing
    // anywhere else is read anonymously.
    return await listRemoteBranches(url, { auth: gitAuthFor(url, await gitAuthSources(principal.userId)) });
  } catch (error) {
    // A bad URL, a private repository, a host that is not there: all of them
    // are the caller's problem to fix, and git's own message says which.
    const message = error instanceof Error ? error.message : String(error);
    return reply.code(400).send({ error: message });
  }
});

/**
 * Searching a project's files, for the search sidebar.
 *
 * GET with the query in the URL rather than POST: it is a read, it is
 * idempotent, and the browser cancels a superseded one by aborting the fetch.
 * The only directory searched is the project's own workspace -- no path comes
 * from the caller -- so this can reach nothing the file tree could not.
 */
app.get<{
  Params: { hash: string };
  Querystring: { q?: string; case?: string; regex?: string; glob?: string; multi?: string };
}>("/api/projects/:hash/search", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  // A session's search is of its own worktree: the files a replace from the
  // results would write are that tree's, so the lines found must be too.
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });

  const query = request.query.q ?? "";
  // An empty box is not a search. Answering it with every line in the project
  // would be slow and useless in equal measure.
  if (!query.trim()) return { matches: [], truncated: false };
  if (query.length > MAX_QUERY_LENGTH) {
    return reply.code(400).send({ error: `a search may be at most ${MAX_QUERY_LENGTH} characters` });
  }

  try {
    return await searchWorkspace(workspaceFiles.root(tree), {
      query,
      caseSensitive: request.query.case === "1",
      regex: request.query.regex === "1",
      multi: request.query.multi === "1",
      glob: request.query.glob?.trim() || null,
    });
  } catch (error) {
    if (error instanceof SearchError) {
      // A bad regular expression is the caller's to fix and says so; a missing
      // ripgrep is the operator's, and must not read as "no matches".
      return reply.code(error.fromQuery ? 400 : 503).send({ error: error.message });
    }
    app.log.error({ err: error, projectId: project.id }, "search failed");
    return reply.code(500).send({ error: "the search could not be run" });
  }
});

/**
 * Replacing what a search found, for the search sidebar.
 *
 * The body names the matches the user left ticked, file by file, and only
 * those are replaced -- each one checked first against the file as it is now
 * (`replace.ts`). A file is written over the exact version this request read,
 * so one that changes in between is skipped and reported, never overwritten.
 * Writes, notices and the activity log go the same way an editor save does.
 */
const ReplaceRequest = z.object({
  query: z.string().min(1).max(MAX_QUERY_LENGTH),
  caseSensitive: z.boolean().default(false),
  regex: z.boolean().default(false),
  multi: z.boolean().default(false),
  replacement: z.string().max(10_000),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(1024),
        matches: z
          .array(z.object({ line: z.number().int().min(1), start: z.number().int().min(0), end: z.number().int().min(1) }))
          .min(1),
      }),
    )
    .min(1)
    .refine((files) => files.reduce((sum, file) => sum + file.matches.length, 0) <= MAX_SEARCH_MATCHES, {
      message: `at most ${MAX_SEARCH_MATCHES} matches can be replaced at once`,
    }),
});

app.post<{ Params: { hash: string } }>("/api/projects/:hash/replace", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });

  const parsed = ReplaceRequest.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "a search and the matches to replace are required" });
  }
  const { query, caseSensitive, regex, multi, replacement, files } = parsed.data;

  let pattern: RegExp;
  try {
    pattern = compilePattern({ query, caseSensitive, regex, multi });
  } catch (error) {
    if (error instanceof SearchError) return reply.code(400).send({ error: error.message });
    throw error;
  }

  const origin = await originOf(request);
  let replaced = 0;
  let changed = 0;
  const skipped: Array<{ path: string; reason: string }> = [];

  for (const file of files) {
    try {
      const before = await workspaceFiles.read(tree, file.path);
      if (before.kind !== "text") {
        skipped.push({ path: file.path, reason: before.kind === "missing" ? "deleted" : "not text" });
        continue;
      }
      const outcome = applyReplacements(before.content, pattern, replacement, file.matches, regex);
      if (outcome.replaced === 0) {
        skipped.push({ path: file.path, reason: "changed since the search" });
        continue;
      }
      const change = await workspaceFiles.write(tree, file.path, outcome.content, before.version);
      await announceFileChange(tree, file.path, change, origin);
      void audit.record({
        projectId: project.id,
        userId: origin?.userId ?? null,
        clientId: origin?.clientId ?? null,
        action: "file.write",
        targetType: "file",
        targetId: file.path,
        summary: `Replaced ${outcome.replaced} in ${file.path}`,
        details: textDelta(before.content, outcome.content),
      });
      replaced += outcome.replaced;
      changed += 1;
      if (outcome.stale > 0) skipped.push({ path: file.path, reason: `${outcome.stale} changed since the search` });
    } catch (error) {
      if (error instanceof StaleWriteError) {
        skipped.push({ path: file.path, reason: "changed while replacing" });
        continue;
      }
      if (error instanceof PathError) {
        skipped.push({ path: file.path, reason: error.message });
        continue;
      }
      throw error;
    }
  }

  return { replaced, files: changed, skipped };
});

// -- Project files -----------------------------------------------------------

/**
 * The workspace on disk, for the file tree and the editor.
 *
 * Every route resolves the project through `findByHash`, so a hash that is
 * not the caller's is refused before any path is touched, and then every path
 * goes through `WorkspaceFiles.resolve`, which confines it to
 * `WORKSPACE_ROOT/{projectId}` -- the same directory, and the same rule, the
 * agent's own file tools are held to.
 */
async function projectFor(
  request: { cookies: Record<string, string | undefined>; params: { hash: string } },
): Promise<ProjectSummary | null> {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return null;
  return workspaceService.findByHash(request.params.hash, principal.userId);
}

/**
 * Turns away a write that adds files to a project whose workspace's owner
 * is over their storage limit (`storage-quota.ts`). True when it did.
 */
async function refuseOverQuota(reply: FastifyReply, projectId: string): Promise<boolean> {
  const refusal = await storageQuota.refusalForProject(projectId);
  if (!refusal) return false;
  await reply.code(507).send({ error: refusal });
  return true;
}

/** What `treeFor` reads of a thread row. */
const TREE_COLUMNS = {
  projectId: threads.projectId,
  hash: threads.hash,
  worktreeState: threads.worktreeState,
  treeHash: threads.treeHash,
};

/**
 * The threads working in the folder a hash names: the one whose hash it
 * is, and any handed off into it (`tree_hash`) -- which still find it once
 * that first one is gone. The web app addresses a session's tree by this
 * hash (`project-workspace.tsx`).
 */
function inTree(hash: string) {
  return or(eq(threads.hash, hash), eq(threads.treeHash, hash))!;
}

/**
 * The tree a project request works on. `?session={threadHash}` names a
 * project session, whose files are its own worktree; without one it is the
 * project's checkout. A session of another project is null, never a
 * fallback to somebody else's tree.
 */
async function sessionTarget(
  request: { query?: unknown },
  project: ProjectSummary,
): Promise<TreeTarget | null> {
  const query = request.query as { session?: unknown } | undefined;
  const session = typeof query?.session === "string" ? query.session : null;
  if (!session) return project.id;
  if (!ThreadHash.safeParse(session).success) return null;
  const [thread] = await db
    .select(TREE_COLUMNS)
    .from(threads)
    .where(and(inTree(session), eq(threads.projectId, project.id)))
    .limit(1);
  if (!thread) return null;
  return { projectId: project.id, tree: treeFor(config.WORKSPACE_ROOT, project.id, thread) };
}

/** The browser tab a request came from, as the web app's fetch stamps it. */
function clientIdOf(request: { headers: Record<string, string | string[] | undefined> }): string {
  const header = request.headers["x-ucch-client"];
  const value = Array.isArray(header) ? header[0] : header;
  return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : "unknown";
}

/** Who made a change and from which tab, for the notices and the activity log. */
async function originOf(request: {
  cookies: Record<string, string | undefined>;
  headers: Record<string, string | string[] | undefined>;
}): Promise<ChangeOrigin | undefined> {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return undefined;
  return { userId: principal.userId, clientId: clientIdOf(request) };
}

/**
 * Which workspace a write belongs to, found before the handler runs: a delete
 * leaves nothing to look up afterwards, and every member of the workspace
 * hears about the change (below).
 */
const workspaceOfRequest = new WeakMap<object, string>();
app.addHook("preHandler", async (request) => {
  if (READ_METHODS.has(request.method)) return;
  const url = request.routeOptions.url ?? "";
  const params = request.params as { id?: string; hash?: string };
  const sshHost = url === "/api/ssh-hosts/:id" || url === "/api/ssh-hosts/:id/retrust";
  if (!url.startsWith("/api/database-connections/:id") && url !== "/api/projects/:hash" && !sshHost) return;
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return;
  const workspaceId = sshHost
    ? params.id && (await sshHosts.get(params.id).catch(() => null))?.workspaceId
    : url.startsWith("/api/database-connections/:id")
      ? params.id && (await databaseConnections.findForUser(params.id, principal.userId))?.workspaceId
      : params.hash && (await workspaceService.findByHash(params.hash, principal.userId))?.workspaceId;
  if (workspaceId) workspaceOfRequest.set(request, workspaceId);
});

/**
 * Every other write, logged once it has succeeded.
 *
 * The routes with something richer to say log themselves (see
 * route-audit.ts); this catches the rest from the route's pattern, so a
 * write cannot reach the database without reaching the history. It also
 * tells the other tabs to refetch what changed.
 */
app.addHook("onResponse", async (request, reply) => {
  if (reply.statusCode < 200 || reply.statusCode >= 300) return;
  const change = describeRoute(
    request.method,
    request.routeOptions.url,
    request.params as Record<string, string | undefined>,
    request.body,
    request.query as Record<string, string | undefined>,
  );
  if (!change) return;
  try {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return;
    const hash = (request.params as { hash?: string }).hash;
    const project =
      change.scope === "project" && hash ? await workspaceService.findByHash(hash, principal.userId) : null;
    const origin = { userId: principal.userId, clientId: clientIdOf(request) };
    await audit.record({
      projectId: project?.id ?? null,
      userId: principal.userId,
      clientId: origin.clientId,
      action: change.action,
      targetType: change.targetType,
      targetId: change.targetId ?? null,
      summary: change.summary,
      ...(change.details ? { details: change.details } : {}),
    });
    if (change.resource) {
      const event: DomainEvent = {
        type: "resource.changed",
        projectId: project?.id ?? null,
        resource: change.resource,
        ...(change.targetId ? { id: change.targetId } : {}),
        origin,
      };
      if (project) bus.publish({ seq: null, projectId: project.id, threadId: null, event });
      bus.publishToUser(principal.userId, event);

      // Everyone else in the workspace: their sidebars list the same
      // projects and connections, their settings the same members.
      const url = request.routeOptions.url ?? "";
      const params = request.params as { id?: string; userId?: string };
      const workspaceId =
        workspaceOfRequest.get(request) ??
        (url.startsWith("/api/workspaces/:id") ? params.id : undefined) ??
        project?.workspaceId;
      if (workspaceId) bus.publishToWorkspace(workspaceId, event);
      // A member added, re-roled or removed hears it on their own topic: it
      // changes which workspaces they have.
      if (url.startsWith("/api/workspaces/:id/members/:userId") && params.userId) {
        bus.publishToUser(params.userId, { ...event, resource: "projects" });
      }
      // A new name or picture shows in every workspace's member list and presence.
      if (change.resource === "account_settings") {
        for (const workspace of await workspaceService.list(principal.userId)) {
          bus.publishToWorkspace(workspace.id, { ...event, resource: "workspace_members" });
        }
      }
    }
  } catch (error) {
    app.log.error({ err: error }, "could not log a change");
  }
});

app.get<{
  Params: { hash: string };
  Querystring: { before?: string; limit?: string; action?: string; user?: string };
}>("/api/projects/:hash/activity", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const before = Number(request.query.before);
  const limit = Number(request.query.limit);
  const user = z.string().uuid().safeParse(request.query.user);
  const entries = await audit.list(project.id, {
    ...(Number.isInteger(before) && before > 0 ? { before } : {}),
    ...(Number.isInteger(limit) && limit > 0 ? { limit } : {}),
    ...(request.query.action ? { action: request.query.action.slice(0, 64) } : {}),
    ...(user.success ? { userId: user.data } : {}),
  });
  return { entries };
});

/** The caller's own account-level history: settings, connections, tokens. */
app.get<{ Querystring: { before?: string; limit?: string; action?: string } }>(
  "/api/activity",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const before = Number(request.query.before);
    const limit = Number(request.query.limit);
    const entries = await audit.listForAccount(principal.userId, {
      ...(Number.isInteger(before) && before > 0 ? { before } : {}),
      ...(Number.isInteger(limit) && limit > 0 ? { limit } : {}),
      ...(request.query.action ? { action: request.query.action.slice(0, 64) } : {}),
    });
    return { entries };
  },
);

/** Remember user work independently of chat turns, including a terminal that changed no files. */
async function markSessionUsed(projectId: string, tree?: string): Promise<void> {
  if (!tree) {
    await db.update(projects).set({ sessionUsedAt: new Date() })
      .where(and(eq(projects.id, projectId), isNull(projects.sessionUsedAt)));
  }
  await db.update(threads).set({ usedAt: new Date() }).where(and(
    eq(threads.projectId, projectId), isNull(threads.usedAt),
    tree ? inTree(tree) : isNull(threads.branch),
  ));
}

/**
 * Records the change so every other view of this project hears about it.
 *
 * The agent's `write_file` and `edit_file` emit exactly this event, so a file
 * the person edits and a file the model edits reach the UI by one path
 * rather than two. `file.changed` has no projection -- it is a notification,
 * and the disk is the state.
 */
async function announceFileChange(
  target: TreeTarget,
  path: string,
  change: "added" | "modified" | "deleted",
  origin?: ChangeOrigin,
): Promise<void> {
  const projectId = projectOf(target);
  const worktreeId = worktreeIdOf(config.WORKSPACE_ROOT, target);
  await markSessionUsed(projectId, worktreeId ?? undefined);
  await store
    .append({ projectId, threadId: null }, [
      { type: "file.changed", projectId, path, change, ...(origin ? { origin } : {}), ...(worktreeId ? { worktreeId } : {}) },
    ])
    .catch((error) => app.log.error({ err: error }, "could not record a file change"));
}

// An agent waiting for a session's next message, once that session is not the same.
providerService.onInvalidated = (userId) => agentTurns.dropWarmOf(userId);
bus.tap(({ event }) => {
  if (event.type === "thread.context_cleared" || event.type === "thread.moved" || event.type === "thread.harness_switched" || (event.type === "thread.updated" && event.archived)) {
    agentTurns.dropWarm(event.threadId);
  }
});

const gitService = new GitService(config.WORKSPACE_ROOT);

/**
 * The Git view's reads, shared by every viewer of a tree (`git-cache.ts`).
 * A file changing stales the status; a commit, a push, a clone or a new
 * worktree stales everything. Viewers hear once per burst that their git
 * state is stale, and fetch it again, mostly from here.
 */
const gitCache = new GitCache({
  onInvalidated: (projectId) =>
    bus.publish({
      seq: null,
      projectId,
      threadId: null,
      event: { type: "resource.changed", projectId, resource: "git" },
    }),
});
bus.tap(({ projectId, event }) => {
  if (event.type === "file.changed") gitCache.invalidate(projectId, FILE_READS);
  else if (
    event.type === "git.committed" ||
    event.type === "git.pushed" ||
    event.type === "project.cloned" ||
    event.type === "thread.worktree_ready"
  ) {
    gitCache.invalidate(projectId);
  }
});

/** Where a project's sessions land, as stored now. */
async function settleSettingsOf(projectId: string): Promise<ProjectSettleSettings> {
  const [row] = await db
    .select({
      baseBranch: projects.defaultBranch,
      autoPushBase: projects.autoPushBase,
      deleteBranchOnSettle: projects.deleteBranchOnSettle,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) throw new Error("project not found");
  return row;
}

/** Why a session must be left alone: it is being moved, or its work went elsewhere. */
async function sessionHeld(session: { id: string }, then: "settle" | "discard" | "merge"): Promise<string | null> {
  if (sessionMover.moving(session.id)) return "This session is being moved. Wait for it, or stop the move.";
  const held = await delegation.client.holds(session.id);
  if (held) return held;
  const [row] = await db.select({ sealedBy: threads.sealedBy }).from(threads).where(eq(threads.id, session.id)).limit(1);
  if (!row?.sealedBy) return null;
  // The old copy of one that left may be deleted. Its work is merged where it is now, and one that is still arriving is no copy yet.
  return then === "discard" && (await delegation.records.origin.get(row.sealedBy)) ? null : "This session is moving to another computer, or has moved there.";
}

/** The other sessions in a session's folder. */
async function sharersOf(session: SessionRecord): Promise<TreeSharers> {
  const [row] = await db
    .select({
      count: sql<number>`count(*)::int`,
      running: sql<boolean>`coalesce(bool_or(${threads.status} in ('queued', 'running', 'cancelling')), false)`,
    })
    .from(threads)
    .where(
      and(
        eq(threads.projectId, session.projectId),
        ne(threads.id, session.id),
        inTree(session.treeHash ?? session.hash),
      ),
    );
  return { count: row?.count ?? 0, running: row?.running ?? false };
}

/** What origin is reached with, and whose name commits carry. */
async function originCredentials(projectId: string): Promise<{ auth: GitAuth | null; author: GitAuthor }> {
  const [credentials, url] = await Promise.all([ownerCredentials(projectId), gitService.remoteUrl(projectId)]);
  return { auth: url ? credentials.authFor(url) : null, author: credentials.author };
}

/**
 * Settling project sessions (their work merged into the base branch), or
 * sweeping them away for having nothing in them. See `session-lifecycle.ts`.
 */
const sessionLifecycle = new SessionLifecycle({
  git: gitService,
  projectGit,
  workspaceRoot: config.WORKSPACE_ROOT,
  projectSettings: settleSettingsOf,
  // The row stays: settled with its merge commit (its worktree is gone, so
  // nothing more runs in it), or failed with the files that conflicted.
  markSettled: async (session, outcome) => {
    if (outcome.state === "settled") await delegation.client.settled(session.id);
    await db
      .update(threads)
      .set(
        outcome.state === "settled"
          ? {
              settleState: "settled",
              settleError: outcome.pushError ? `merged, but pushing ${outcome.baseBranch} failed: ${outcome.pushError}` : null,
              settleConflicts: null,
              settleBaseBranch: outcome.baseBranch,
              mergeCommitSha: session.branch ? outcome.mergeCommitSha : null,
              settledAt: new Date(),
              // Only a session with a worktree of its own lost one. One in the
              // project's checkout keeps working there once revived.
              ...(session.branch ? { worktreeState: "settled" as const } : {}),
            }
          : {
              settleState: "failed",
              settleError: outcome.error,
              settleConflicts: outcome.conflicts,
              settleBaseBranch: outcome.baseBranch,
              mergeCommitSha: null,
              settledAt: null,
            },
      )
      .where(eq(threads.id, session.id));
    if (outcome.state !== "settled") return;
    // Its subagents' clones on other servers. Their work came back as each
    // finished; once more for what a later message had one do. One that
    // cannot be reached keeps its clone until it is deleted.
    const children = await db.select().from(threads)
      .where(and(eq(threads.parentThreadId, session.id), isNotNull(threads.nodeId), isNull(threads.treeHash), isNotNull(threads.branch), eq(threads.worktreeState, "ready")));
    for (const child of children) {
      try {
        await projectGit.importClone(child.projectId, child.hash, child.branch!, projectRoot(config.WORKSPACE_ROOT, child.projectId), child.title);
        await db.update(threads).set({ worktreeState: "settled" }).where(eq(threads.id, child.id));
        await queueCleanups([cloneOf({ ...child, nodeId: child.nodeId! })]);
      } catch (error) {
        app.log.warn({ err: error, threadId: child.id }, "kept a subagent's clone: its work could not be brought back");
      }
    }
  },
  held: sessionHeld,
  neverPushes: async (session) => {
    const [row] = await db.select({ of: threads.orchestratorThreadId }).from(threads).where(eq(threads.id, session.id)).limit(1);
    return Boolean(row?.of);
  },
  hasActivity: async (session) => {
    const [row] = await db.select({ usedAt: threads.usedAt, status: threads.status }).from(threads).where(eq(threads.id, session.id)).limit(1);
    const draft = composer.get(session.id).draft;
    // One that waits for its computer has no turn yet, and is not empty.
    if (await delegation.client.placeOf(session.id)) return true;
    return !row || row.status !== "idle" || !!row.usedAt || presence.list(session.projectId).some((v) => v.location === `thread:${session.id}`) || !!draft.text || draft.attachments.length > 0 || !!draft.reference;
  },
  turnCount: async (threadId) => {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(turns)
      .where(eq(turns.threadId, threadId));
    return row?.count ?? 0;
  },
  sharers: sharersOf,
  // The thread's turns go with it, and so does their spend: its project's
  // totals are summed again in the same transaction. So do its subagent
  // sessions, and every file any of them left on disk.
  deleteThread: (threadId, onlyIfEmpty) => deleteThreadsCompletely(threadId, onlyIfEmpty),
  onSettleRemoves: (session) => {
    agentTurns.stopChecks(session.id, true);
    return settledTasks.removing(session.id);
  },
  // The same token the push route uses: the owner's, and only for a host it
  // belongs to.
  credentials: originCredentials,
  announce: async (projectId, event) => {
    await store
      .append({ projectId, threadId: null }, [event])
      .catch((error) => app.log.error({ err: error }, "could not announce a removed or settled session"));
  },
  onCleanupError: (error, session) =>
    app.log.error({ err: error, threadId: session.id }, "could not remove a session's worktree"),
  onTreeRemoved: (projectId, treeHash) => {
    codeIndexTools.forgetWorktree(sessionTree(config.WORKSPACE_ROOT, projectId, treeHash));
    return terminals.closeSession(projectId, treeHash);
  },
});

/**
 * Deletes a thread for good: the row, with its subagent sessions (which
 * name their parent but are not tied to it by a key), their events and
 * turns by cascade, what they remembered, and the CLIs' transcripts of them
 * under `CREDS_ROOT`. Nothing of a deleted session stays on disk.
 */
async function deleteThreadsCompletely(threadId: string, onlyIfEmpty?: boolean): Promise<boolean> {
  if (!onlyIfEmpty) {
    agentTurns.stopChecks(threadId, true);
    stopSessionContainers(threadId);
  }
  const gone = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ projectId: threads.projectId })
      .from(threads)
      .where(and(eq(threads.id, threadId), onlyIfEmpty ? and(
        isNull(threads.usedAt), eq(threads.status, "idle"),
        sql`not exists (select 1 from "turns" tu where tu."thread_id" = "threads"."id")`,
      ) : undefined))
      .for("update")
      .limit(1);
    if (!row) return null;
    const family = await tx.execute<{ id: string; session_id: string | null }>(sql`
      with recursive tree(id) as (
        select ${threadId}::uuid
        union
        select t.id from threads t join tree on t.parent_thread_id = tree.id
      )
      select tree.id, s.session_id from tree
      left join lateral (
        select provider_session_id as session_id from threads where threads.id = tree.id and provider_session_id is not null
        union
        select e.payload->>'sessionId' from events e where e.thread_id = tree.id and e.type = 'agent.session_started'
      ) s on true
    `);
    const ids = [...new Set(family.map((r) => r.id))];
    // What they left in the tree they worked in -- browser shots, attachment
    // copies -- read off their events before the cascade drops those.
    const trees = await tx
      .select({
        projectId: threads.projectId,
        hash: threads.hash,
        id: threads.id,
        nodeId: threads.nodeId,
        treeHash: threads.treeHash,
        branch: threads.branch,
        worktreeState: threads.worktreeState,
      })
      .from(threads)
      .where(inArray(threads.id, ids));
    // Their clones on other servers -- a subagent's has nobody else to remove
    // it -- unless a session that stays works in one.
    const clones: LeftBehind[] = [];
    for (const t of trees) {
      if (!t.nodeId || !t.branch || t.treeHash) continue;
      const [kept] = await tx.select({ id: threads.id }).from(threads).where(and(eq(threads.treeHash, t.hash), notInArray(threads.id, ids))).limit(1);
      if (!kept) clones.push(cloneOf({ id: t.id, projectId: t.projectId, hash: t.hash, nodeId: t.nodeId }));
    }
    const mentions = await tx
      .select({ text: sql<string>`${dbEvents.payload}::text` })
      .from(dbEvents)
      .where(and(inArray(dbEvents.threadId, ids), sql`${dbEvents.payload}::text ~ '(\.agent/(session|browser)/|attachments/|uploadId)'`));
    const artifacts = sessionArtifactPaths(mentions.map((m) => m.text));
    await tx.delete(threads).where(inArray(threads.id, ids));
    await recomputeProjectStats(tx, row.projectId);
    return {
      projectId: row.projectId,
      ids,
      clones,
      sessionIds: family.map((r) => r.session_id).filter((id): id is string => Boolean(id)),
      artifacts,
      folders: [...new Set(trees.map((t) => treeFor(config.WORKSPACE_ROOT, t.projectId, { ...t, hash: t.hash ?? "" })))],
    };
  });
  if (!gone) return false;
  await queueCleanups(gone.clones).catch((error: unknown) => app.log.error({ err: error, threadId }, "could not note a session's clone for removal"));
  // Its screenshots and attachment copies, wherever it worked (a worktree of
  // its own goes whole with the session anyway).
  for (const folder of gone.folders) {
    await removeSessionArtifacts(folder, gone.artifacts).catch((error) =>
      app.log.error({ err: error, threadId }, "could not delete a session's screenshots and attachments"),
    );
  }
  // What it remembered goes with it: no later run recalls it.
  for (const id of gone.ids) {
    composer.forget(id);
    agentTurns.dropWarm(id);
    await sessionMemory
      .forget({ projectId: gone.projectId, threadId: id })
      .catch((error) => app.log.error({ err: error, threadId: id }, "could not delete a session's memory"));
  }
  await removeCliSessionFiles(config.CREDS_ROOT, gone.sessionIds).catch((error) =>
    app.log.error({ err: error, threadId }, "could not delete a session's CLI transcripts"),
  );
  // Runs on headless nodes kept theirs there (plan10 C6.10).
  const ids = [...gone.sessionIds].filter((id) => id.length >= 16);
  if (ids.length) {
    for (const nodeId of nodeRegistry.online()) {
      void nodeRegistry
        .channel(nodeId)
        ?.call("creds.forget", { sessionIds: ids })
        .catch((error: unknown) => app.log.warn({ err: error, nodeId }, "could not delete a session's CLI transcripts on a node"));
    }
  }
  return true;
}

const SESSION_COLUMNS = {
  id: threads.id,
  projectId: threads.projectId,
  hash: threads.hash,
  title: threads.title,
  status: threads.status,
  usedAt: threads.usedAt,
  branch: threads.branch,
  baseBranch: threads.baseBranch,
  worktreeState: threads.worktreeState,
  treeHash: threads.treeHash,
  parentThreadId: threads.parentThreadId,
  hosted: sql<boolean>`exists (select 1 from ${delegations} where ${delegations.threadId} = ${threads.id} and ${delegations.role} = 'host' and ${delegations.kind} <> 'move')`,
};

/**
 * Deletes a workspace's expired sessions, data and memory, and for good
 * (`SESSION_RETENTION`): in a project workspace each session settled more
 * than two weeks ago -- its worktree is gone already; the thread, its
 * turns and what it remembered go now -- and in a session workspace each
 * session whose threads were all settled more than a week ago, which is a
 * project, files and all. Run whenever the workspace is loaded, by whoever
 * loads it. A session with a turn in flight is left for the next load.
 *
 * At most once every `PURGE_INTERVAL_MS` per workspace: the sessions list,
 * the project list and the workspace lookup all call this, on every load and
 * every warmup, and retention is measured in days -- a session that expired
 * in the last few minutes can wait for the next run. When a run is due the
 * caller still waits for it, so a list never shows what it is deleting.
 */
const PURGE_INTERVAL_MS = 5 * 60 * 1000;
const purgingWorkspaces = new Map<string, Promise<void>>();
const purgedAt = new Map<string, number>();

function purgeExpiredSessions(workspaceId: string): Promise<void> {
  const inFlight = purgingWorkspaces.get(workspaceId);
  if (inFlight) return inFlight;
  const last = purgedAt.get(workspaceId);
  if (last !== undefined && Date.now() - last < PURGE_INTERVAL_MS) return Promise.resolve();
  purgedAt.set(workspaceId, Date.now());
  const next = purgeExpiredSessionsNow(workspaceId)
    .catch((error) => app.log.error({ err: error, workspaceId }, "could not delete expired sessions"))
    .finally(() => purgingWorkspaces.delete(workspaceId));
  purgingWorkspaces.set(workspaceId, next);
  return next;
}

async function purgeExpiredSessionsNow(workspaceId: string): Promise<void> {
  const [workspace] = await db
    .select({ kind: workspaces.kind, ownerUserId: workspaces.ownerUserId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  // The skills workspace's sessions are never purged.
  if (!workspace || workspace.kind === "skills") return;

  if (workspace.kind === "session") {
    const cutoff = new Date(Date.now() - SESSION_RETENTION.sessionSettledMs).toISOString();
    const expired = await db
      .select({ id: projects.id, hash: projects.hash })
      .from(projects)
      .innerJoin(threads, eq(threads.projectId, projects.id))
      .where(eq(projects.workspaceId, workspaceId))
      .groupBy(projects.id, projects.hash)
      .having(
        sql`bool_and(${threads.settleState} is not distinct from 'settled') and max(${threads.settledAt}) < ${cutoff}::timestamptz`,
      );
    for (const project of expired) {
      // As its owner: nobody has to be an admin for a session to expire.
      const elsewhere = await filesElsewhere(project.id);
      const result = await workspaceService.deleteProject(project.hash, workspace.ownerUserId);
      if ("error" in result) continue;
      void gateway.revalidate({ projectId: result.projectId }).catch((error) =>
        app.log.error({ err: error }, "could not re-check access"),
      );
      if (!(await removeProjectFiles(result.projectId, elsewhere))) {
        app.log.error({ projectId: result.projectId }, "an expired session was deleted, but some of its files were left");
      }
    }
    return;
  }

  const cutoff = new Date(Date.now() - SESSION_RETENTION.projectSettledMs);
  const expired: SessionRecord[] = await db
    .select(SESSION_COLUMNS)
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .where(and(eq(projects.workspaceId, workspaceId), eq(threads.settleState, "settled"), lt(threads.settledAt, cutoff)));
  for (const session of expired) {
    try {
      // Settled: merged already, so nothing is left to lose but the thread.
      await sessionLifecycle.discard(session);
    } catch (error) {
      if (!(error instanceof SessionBusyError)) throw error;
    }
  }
}

/** A session workspace stores each session as a project: remove that container too. */
async function removeEmptyWorkspaceSession(projectId: string): Promise<boolean> {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project || project.repoUrl || project.sessionUsedAt || !project.workspaceId) return false;
  const [workspace] = await db.select({ kind: workspaces.kind }).from(workspaces)
    .where(eq(workspaces.id, project.workspaceId)).limit(1);
  if (workspace?.kind !== "session" || presence.list(projectId).length > 0) return false;
  // Initialization must have completed. Its recorded HEAD is the baseline,
  // so committed work remains protected even when the checkout is clean.
  const [cloned] = await db.select({ payload: dbEvents.payload }).from(dbEvents)
    .where(and(eq(dbEvents.projectId, projectId), eq(dbEvents.type, "project.cloned")))
    .orderBy(desc(dbEvents.id)).limit(1);
  if (cloned?.payload.type !== "project.cloned") return false;
  const sessions = await db.select(SESSION_COLUMNS).from(threads).where(eq(threads.projectId, projectId));
  for (const session of sessions) {
    const draft = composer.get(session.id).draft;
    if (session.branch && session.worktreeState !== "ready") return false;
    if (session.usedAt || draft.text || draft.attachments.length || draft.reference) return false;
    if (!SessionLifecycle.isEmpty(await sessionLifecycle.inspect(session))) return false;
  }
  if (await sessionProjectHasWork(config.WORKSPACE_ROOT, projectId, cloned.payload.headSha, gitService)) return false;
  if (presence.list(projectId).length > 0) return false;
  const elsewhere = await filesElsewhere(projectId);
  // Recheck durable activity before deleting. Cascades remove events, turns,
  // other project data rather than retaining tombstones.
  const [removed] = await db.delete(projects).where(and(eq(projects.id, projectId), isNull(projects.sessionUsedAt),
    sql`not exists (select 1 from ${threads} where ${threads.projectId} = ${projectId} and
      (${threads.usedAt} is not null or ${threads.status} <> 'idle'))`,
    sql`not exists (select 1 from ${turns} inner join ${threads} on ${threads.id} = ${turns.threadId}
      where ${threads.projectId} = ${projectId})`,
  )).returning({ id: projects.id });
  if (!removed) return false;
  await removeProjectFiles(projectId, elsewhere);
  bus.publishToWorkspace(project.workspaceId, { type: "resource.changed", projectId: null, resource: "projects" });
  void gateway.revalidate({ projectId }).catch((error) => app.log.error({ err: error }, "could not re-check access"));
  return true;
}

app.delete<{ Params: { hash: string } }>("/api/projects/:hash/empty-session", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const [owner] = await db.select({ userId: projects.userId }).from(projects).where(eq(projects.id, project.id)).limit(1);
  // Creators can abandon their own unused session, including workspace members.
  if (!can(project.membership, "project.write") ||
      (owner?.userId !== principal.userId && !can(project.membership, "workspace.manage"))) {
    return reply.code(403).send({ error: "you cannot remove this session" });
  }
  return { removed: await removeEmptyWorkspaceSession(project.id) };
});

/** How old an empty session has to be before the sweep takes it. */
const EMPTY_SESSION_AGE_MS = 30 * 60_000;

/**
 * Empty sessions nobody is looking at, removed in both workspace kinds. Leaving a session
 * removes it at once (the web app asks); this catches the ones left behind
 * by a closed tab. Session workspaces remove the project container too. Never the Tasks
 * board's, never one with a turn, never one someone has open -- and each is
 * inspected again before it goes, so an edit made meanwhile keeps it.
 */
async function sweepEmptySessions(): Promise<void> {
  const emptyProjects = await db.select({ id: projects.id }).from(projects)
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(and(eq(workspaces.kind, "session"), isNull(projects.sessionUsedAt),
      sql`not exists (select 1 from ${threads} where ${threads.projectId} = ${projects.id}
        and (${threads.usedAt} is not null or ${threads.status} <> 'idle'))`,
      sql`not exists (select 1 from ${turns} inner join ${threads} on ${threads.id} = ${turns.threadId}
        where ${threads.projectId} = ${projects.id})`,
      lt(projects.createdAt, new Date(Date.now() - EMPTY_SESSION_AGE_MS))))
    .limit(200);
  for (const project of emptyProjects) {
    await removeEmptyWorkspaceSession(project.id)
      .catch((error) => app.log.error({ err: error, projectId: project.id }, "could not sweep an empty workspace session"));
  }
  const candidates: SessionRecord[] = await db
    .select(SESSION_COLUMNS)
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(
      and(
        eq(workspaces.kind, "project"),
        eq(threads.status, "idle"),
        isNull(threads.usedAt),
        isNull(threads.parentThreadId),
        // A project keeps its Orchestrator, and a staff session its place (plan20).
        isNull(threads.role),
        isNull(threads.orchestratorThreadId),
        lt(threads.createdAt, new Date(Date.now() - EMPTY_SESSION_AGE_MS)),
        notLike(threads.title, "Task: %"),
        notLike(threads.title, "Verify: %"),
        sql`not exists (select 1 from ${turns} where ${turns.threadId} = ${threads.id})`,
      ),
    )
    .limit(200);
  for (const session of candidates) {
    if (presence.list(session.projectId).some((v) => v.location === `thread:${session.id}`)) continue;
    await sessionLifecycle
      .removeIfEmpty(session)
      .catch((error) => app.log.error({ err: error, threadId: session.id }, "could not sweep a session"));
  }
}

setInterval(() => {
  sweepEmptySessions().catch((error) => app.log.error({ err: error }, "could not sweep empty sessions"));
}, 5 * 60_000).unref();

/**
 * Deletes a project workspace's settled sessions once they have sat in the
 * Settled list for `SETTLED_SESSION_RETENTION_DAYS`: the conversation, and
 * the screenshots and attachments it left in `.agent/session/`
 * (`deleteThreadsCompletely`). Their work is merged already. Pinned ones are
 * kept, as is one somebody revived (it is no longer settled). Through the
 * lifecycle, so every open sidebar hears `thread.removed`.
 */
async function sweepSettledSessions(): Promise<void> {
  const cutoff = new Date(Date.now() - SETTLED_SESSION_RETENTION_DAYS * 86_400_000);
  const expired: SessionRecord[] = await db
    .select(SESSION_COLUMNS)
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(
      and(
        eq(workspaces.kind, "project"),
        eq(threads.settleState, "settled"),
        lt(threads.settledAt, cutoff),
        eq(threads.pinned, false),
        eq(threads.status, "idle"),
        isNull(threads.parentThreadId),
      ),
    )
    .limit(100);
  for (const session of expired) {
    await sessionLifecycle
      .discard(session)
      .catch((error) => app.log.error({ err: error, threadId: session.id }, "could not delete an expired settled session"));
  }
}

setInterval(() => {
  sweepSettledSessions().catch((error) => app.log.error({ err: error }, "could not sweep settled sessions"));
}, 60 * 60_000).unref();
setTimeout(() => {
  sweepSettledSessions().catch((error) => app.log.error({ err: error }, "could not sweep settled sessions"));
}, 60_000).unref();
const notesService = new NotesService(db);

/** `.agent/notes/`: the Knowledge notes as Markdown, rewritten after every save (live edits too). */
const notesMirror = new NotesMirror({
  changes: {
    put: async (projectId, input, previous) => {
      let note = previous ? await notesService.get(projectId, previous.id) : null;
      if (!note) {
        if (!input.parentId) throw new Error("A new Markdown page needs an existing parent");
        note = await notesService.create(projectId, { parentId: input.parentId, title: input.title, id: input.id });
      }
      if (!note) throw new Error("Documentation parent was not found");
      if (previous && note.updatedAt !== previous.updatedAt) throw new Error("Documentation changed during import");
      if (input.parentId && (input.parentId !== note.parentId || input.position !== undefined && input.position !== note.position)) {
        const moved = await notesService.move(projectId, note.id, { parentId: input.parentId, position: input.position ?? note.position });
        if (!Array.isArray(moved)) throw new Error("Invalid documentation hierarchy");
      }
      // Keep open collaborative documents in step with disk imports.
      if (collab && !(await collab.writeNote(note.id, input.content, note.content))) throw new Error("Collaboration unavailable; Markdown import will retry");
      const result = await notesService.update(projectId, note.id, {
        title: input.title, icon: input.icon, cover: input.cover,
        ...(!collab ? { content: input.content, ifUpdatedAt: note.updatedAt } : {}),
      });
      if (!result || "conflict" in result) throw new Error("Documentation changed during import");
      await store.append({ projectId, threadId: null }, [{ type: "note.changed", projectId, noteId: note.id, change: !previous ? "created" : input.parentId !== previous.parentId || input.position !== previous.position ? "moved" : "updated", updatedAt: result.note.updatedAt, fields: { title: input.title, icon: result.note.icon, cover: result.note.cover } }]);
      return result.note;
    },
    remove: async (projectId, note) => {
      const result = await notesService.remove(projectId, note.id);
      if (!result || result === "root") throw new Error("Cannot delete documentation page");
      await store.append({ projectId, threadId: null }, [{ type: "note.changed", projectId, noteId: note.id, change: "deleted", parentId: note.parentId ?? undefined, updatedAt: new Date().toISOString(), fields: {} }]);
    },
  },
  uploads,
  rootOf: (projectId) => projectRoot(config.WORKSPACE_ROOT, projectId),
  notes: async (projectId): Promise<MirroredNote[]> => {
    const rows = await db
      .select({
        id: notes.id,
        parentId: notes.parentId,
        title: notes.title,
        icon: notes.icon,
        cover: notes.cover,
        position: notes.position,
        content: notes.content,
        updatedAt: notes.updatedAt,
      })
      .from(notes)
      .where(eq(notes.projectId, projectId));
    return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
  },
  onError: (err, projectId) => app.log.warn({ err, projectId }, "could not write .agent/notes"),
});

// Desktop has no collaboration sidecar. Never connect to a coincidental local service.
const collabSecretValue = config.UCCH_NATIVE ? null : collabSecret();
const collab = collabSecretValue
  ? new CollabLink({ upstream: config.COLLAB_UPSTREAM, secret: collabSecretValue, log: app.log })
  : null;
if (!collab && !config.UCCH_NATIVE) app.log.error("no SECRET_KEY: the collab service is off, and notes are edited without it");

/**
 * The collab service's calls in, on loopback with the shared secret: never
 * a browser's, which reach this port from outside and know neither.
 */
function fromCollab(request: { socket: { remoteAddress?: string }; headers: Record<string, unknown> }): boolean {
  const address = request.socket.remoteAddress ?? "";
  const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  return loopback && !!collabSecretValue && request.headers[COLLAB_SECRET_HEADER] === collabSecretValue;
}

const CollabFile = z.object({
  projectId: z.string().uuid(),
  /** A session's worktree by its hash, or "" for the project's checkout. */
  worktreeId: z.union([z.literal(""), ThreadHash]),
  path: z.string().min(1).max(1024),
});

const CollabAuthorize = z.object({
  token: z.string().min(1).max(512),
  document: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("note"), noteId: z.string().uuid() }),
    CollabFile.extend({ kind: z.literal("file") }),
  ]),
});

/**
 * The tree a file document is in: the checkout, or a session's worktree that
 * exists. A session still working in the checkout -- its worktree not ready
 * -- has no documents of its own: changes there are told as the checkout's,
 * so a document named for the session would never hear of them. Its editor
 * saves the old way instead.
 */
async function collabTree(projectId: string, worktreeId: string): Promise<TreeTarget | null> {
  if (!worktreeId) return projectId;
  const [thread] = await db
    .select(TREE_COLUMNS)
    .from(threads)
    .where(and(inTree(worktreeId), eq(threads.projectId, projectId)))
    .limit(1);
  if (!thread) return null;
  const tree = { projectId, tree: treeFor(config.WORKSPACE_ROOT, projectId, thread) };
  return worktreeIdOf(config.WORKSPACE_ROOT, tree) === worktreeId ? tree : null;
}

/** Redeems an editor's ticket for the document it opens: the API stays the judge of who may edit what. */
app.post("/api/internal/collab/authorize", async (request, reply) => {
  if (!fromCollab(request)) return reply.code(403).send({ error: "forbidden" });
  const parsed = CollabAuthorize.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "bad request" });
  const principal = await auth.redeemTicket(parsed.data.token);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const { document } = parsed.data;
  const [row] =
    document.kind === "note"
      ? await db
          // A workspace's shared note has no project: its own workspace decides.
          .select({ projectId: notes.projectId, workspaceId: sql<string>`coalesce(${notes.workspaceId}, ${projects.workspaceId})` })
          .from(notes)
          .leftJoin(projects, eq(projects.id, notes.projectId))
          .where(eq(notes.id, document.noteId))
          .limit(1)
      : await db
          .select({ projectId: projects.id, workspaceId: projects.workspaceId })
          .from(projects)
          .where(eq(projects.id, document.projectId))
          .limit(1);
  if (!row || !(await workspaceService.canView(row.workspaceId, principal.userId))) {
    return reply.code(404).send({ error: "not found" });
  }
  if (document.kind === "file" && !(await collabTree(document.projectId, document.worktreeId))) {
    return reply.code(404).send({ error: "not found" });
  }
  const member = await workspaceService.membership(row.workspaceId, principal.userId);
  return {
    userId: principal.userId,
    sessionId: principal.sessionId,
    projectId: row.projectId,
    // A viewer, or a token without write: sees the edits, makes none.
    readOnly: !principal.scopes.includes("write") || member?.role === "viewer",
  };
});

const CollabSaved = z.object({
  projectId: z.string().uuid().nullable().optional(),
  workspaceId: z.string().uuid().nullable().optional(),
  noteId: z.string().uuid(),
  userId: z.string().uuid().optional(),
});

/** A note's body was saved by the collab service: tell the project's tabs, and log the edit. */
app.post("/api/internal/collab/saved", async (request, reply) => {
  if (!fromCollab(request)) return reply.code(403).send({ error: "forbidden" });
  const parsed = CollabSaved.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "bad request" });
  const { projectId, workspaceId, noteId, userId } = parsed.data;
  if (!projectId) {
    // A workspace's shared note: no project feed to tell; the summariser and
    // the agents' catalog hear of it, and the activity log keeps the edit.
    if (!workspaceId) return reply.code(400).send({ error: "bad request" });
    const [note] = await db
      .select({ title: notes.title })
      .from(notes)
      .where(and(eq(notes.id, noteId), eq(notes.workspaceId, workspaceId)))
      .limit(1);
    if (!note) return reply.code(404).send({ error: "not found" });
    workspaceNotesChanged(workspaceId, noteId);
    void audit.record({
      projectId: null,
      userId: userId ?? null,
      clientId: null,
      targetType: "workspace-note",
      targetId: noteId,
      action: "note.update",
      summary: `Edited “${note.title}” in workspace notes`,
      details: { workspaceId },
      coalesce: true,
    });
    return { ok: true };
  }
  const [note] = await db
    .select({ title: notes.title, updatedAt: notes.updatedAt })
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.projectId, projectId)))
    .limit(1);
  if (!note) return reply.code(404).send({ error: "not found" });
  notesMirror.schedule(projectId);
  await store
    .append({ projectId, threadId: null }, [
      // No body: the open editors have it already, through the document.
      { type: "note.changed", projectId, noteId, change: "updated", updatedAt: note.updatedAt.toISOString(), fields: {} },
    ])
    .catch((error) => app.log.error({ err: error }, "could not announce a note change"));
  void audit.record({
    projectId,
    userId: userId ?? null,
    clientId: null,
    targetType: "note",
    targetId: noteId,
    action: "note.update",
    summary: `Edited “${note.title}”`,
    coalesce: true,
  });
  return { ok: true };
});

/**
 * A file's text for the collab service to open as a document; 404 for
 * anything an editor could not open either: missing, not text, too large,
 * or a path the workspace rules refuse.
 */
app.post("/api/internal/collab/files/read", async (request, reply) => {
  if (!fromCollab(request)) return reply.code(403).send({ error: "forbidden" });
  const parsed = CollabFile.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "bad request" });
  const tree = await collabTree(parsed.data.projectId, parsed.data.worktreeId);
  if (!tree) return reply.code(404).send({ error: "not found" });
  const result = await workspaceFiles.read(tree, parsed.data.path).catch((error: unknown) => {
    if (error instanceof PathError) return null;
    throw error;
  });
  if (result?.kind !== "text") return reply.code(404).send({ error: "not found" });
  return { content: result.content };
});

const CollabFileWrite = CollabFile.extend({ content: z.string(), userId: z.string().uuid().optional() });

/**
 * A co-edited file written back by the collab service: on disk, told to the
 * project's other views as the person who typed it, and logged like a save.
 * No version check -- the document is the merge of everyone's edits, and a
 * change on disk reaches it before the next write (`notifyCollab`).
 */
app.post("/api/internal/collab/files/write", { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
  if (!fromCollab(request)) return reply.code(403).send({ error: "forbidden" });
  const parsed = CollabFileWrite.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "bad request" });
  const { projectId, worktreeId, path, content, userId } = parsed.data;
  const tree = await collabTree(projectId, worktreeId);
  if (!tree) return reply.code(404).send({ error: "not found" });
  const before = await workspaceFiles.read(tree, path).catch(() => null);
  try {
    collabWrites.set(`${projectId}\0${worktreeId}\0${path}`, Date.now() + 2000);
    const change = await workspaceFiles.write(tree, path, content);
    await announceFileChange(tree, path, change, userId ? { userId, clientId: "collab" } : undefined);
    void audit.record({
      projectId,
      userId: userId ?? null,
      clientId: null,
      action: change === "added" ? "file.create" : "file.write",
      targetType: "file",
      targetId: path,
      summary: change === "added" ? `Created ${path}` : `Edited ${path}`,
      details: textDelta(before?.kind === "text" ? before.content : "", content),
      coalesce: change === "modified",
    });
    return { change };
  } catch (error) {
    return fileFailure(error, reply);
  }
});

/**
 * Files the collab service just wrote, by tree and path, until when: their
 * `file.changed` coming back is not a change for it to read again.
 */
const collabWrites = new Map<string, number>();

/**
 * A file changed on disk by anything but the collab service -- the agent, a
 * terminal, git, a save from an editor without it: an open document of it
 * takes the change. Bursts are batched in `CollabLink`.
 */
function notifyCollab(projectId: string, worktreeId: string, path: string | null): void {
  if (!collab) return;
  if (path !== null) {
    const key = `${projectId}\0${worktreeId}\0${path}`;
    const until = collabWrites.get(key);
    if (until !== undefined) {
      collabWrites.delete(key);
      if (until >= Date.now()) return;
    }
  }
  collab.filesChanged(projectId, worktreeId, path);
}
bus.tap(({ projectId, event }) => {
  if (!projectId) return;
  if (event.type === "file.changed") {
    notifyCollab(projectId, event.worktreeId ?? "", event.path);
    if (!event.worktreeId && event.path.startsWith(".agent/notes/")) notesMirror.schedule(projectId);
    if (!event.worktreeId && event.path === ".agent/commands.json") {
      void store.append({ projectId, threadId: null }, [{ type: "resource.changed", projectId, resource: "commands" }]);
    }
  }
  else if (event.type === "resource.changed" && event.resource === "files") { notifyCollab(projectId, event.id ?? "", null); if (!event.id) notesMirror.schedule(projectId); }
});

app.get<{ Params: { hash: string } }>("/api/projects/:hash/notes/sync-status", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const query = request.query as { noteId?: string };
  if (collab && query.noteId && z.string().uuid().safeParse(query.noteId).success && await notesService.get(project.id, query.noteId)) {
    if (!(await collab.flushNote(query.noteId))) return { error: "Could not persist collaborative documentation" };
  }
  await notesMirror.flush(project.id);
  return { error: notesMirror.errors.get(project.id) ?? null };
});

registerNoteRoutes(app, {
  projectFor,
  originOf,
  audit: (input) => audit.record(input),
  notes: notesService,
  uploads,
  maxImageBytes: config.UPLOAD_MAX_BYTES,
  announce: async (event) => {
    notesMirror.schedule(event.projectId);
    await store
      .append({ projectId: event.projectId, threadId: null }, [event])
      .catch((error) => app.log.error({ err: error }, "could not announce a note change"));
  },
  ...(collab ? { writeContent: (noteId, content) => collab.writeNote(noteId, content) } : {}),
});

registerWorkspaceNoteRoutes(app, {
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  workspaceAllows: (workspaceId, userId, permission) => workspaceService.allows(workspaceId, userId, permission),
  workspaceName: async (workspaceId) => {
    const [row] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
    return row?.name ?? null;
  },
  notes: notesService,
  assetsDir: join(config.WORKSPACE_ROOT, ".knowledge", "notes-assets"),
  maxImageBytes: config.UPLOAD_MAX_BYTES,
  audit: (input) => audit.record(input),
  ...(collab ? { writeContent: (noteId, content) => collab.writeNote(noteId, content) } : {}),
  changed: (workspaceId, noteId) => workspaceNotesChanged(workspaceId, noteId),
});

/**
 * A workspace's shared notes changed: its pages' descriptions are written
 * again in the background, and agents see the new catalog on their next turn.
 * Listeners are added once the services that care exist.
 */
const workspaceNoteListeners: ((workspaceId: string, noteId: string | null) => void)[] = [
  (workspaceId, noteId) => {
    knowledgeCatalogChanged(workspaceId);
    if (noteId) knowledgeSummaries.schedule({ kind: "note", id: noteId, workspaceId });
  },
];
function workspaceNotesChanged(workspaceId: string, noteId: string | null): void {
  for (const listener of workspaceNoteListeners) {
    try {
      listener(workspaceId, noteId);
    } catch (error) {
      app.log.warn({ err: error, workspaceId }, "a workspace notes listener failed");
    }
  }
}

knowledgeCatalog = new KnowledgeCatalog(db, resourceIndexer, async (workspaceId) =>
  new Map((await resourceStores.list(workspaceId)).map((store) => [store.id, store.name])),
);
knowledgeCatalogListeners.push((workspaceId) => knowledgeCatalog?.invalidate(workspaceId));
agentDatabase = new AgentDatabase({
  ...(agentOutputs ? { outputs: agentOutputs } : {}),
  db,
  secretKey: config.SECRET_KEY,
  adapterFor,
  workspaceAllows: (workspaceId, userId, permission) => workspaceService.allows(workspaceId, userId, permission),
  accountAllows: (userId, area, need) => accountAccess.allows(userId, area, need),
});
agentKnowledge = new AgentKnowledge({
  db,
  notes: notesService,
  knowledge,
  resources: resourceIndexer,
  stores: resourceStores,
  workspaceAllows: (workspaceId, userId, permission) => workspaceService.allows(workspaceId, userId, permission),
  accountAllows: (userId, area, need) => accountAccess.allows(userId, area, need),
  workspaceName: async (workspaceId) => {
    const [row] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
    return row?.name ?? null;
  },
  ...(collab ? { writeContent: (noteId: string, content: Parameters<typeof collab.writeNote>[1]) => collab.writeNote(noteId, content) } : {}),
  projectNoteChanged: async (event) => {
    notesMirror.schedule(event.projectId);
    await store
      .append({ projectId: event.projectId, threadId: null }, [event])
      .catch((error) => app.log.error({ err: error }, "could not announce a note change"));
  },
  workspaceNoteChanged: (workspaceId, noteId) => workspaceNotesChanged(workspaceId, noteId),
  resourceChanged: (workspaceId, storeId, change) => {
    if (change.kind === "written") resourceIndexer.enqueue(workspaceId, storeId, change.key);
    else void resourceIndexer.removed(workspaceId, storeId, change.key).then(() => knowledgeCatalogChanged(workspaceId));
  },
  worktreeFor: async (threadId) => {
    const [thread] = await db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    return thread ? treeFor(config.WORKSPACE_ROOT, thread.projectId, thread) : null;
  },
  documents: { kitDir: documents.kitDir, python: documents.python },
});

/**
 * Tasks (`/task`). An agent's planned task is started by the scheduler when
 * its schedule and its harness's usage allow, then carried by the pipeline
 * in chat threads of its project, under the name of whoever assigned it.
 */
const tasksService = new TasksService(db);
const interruptedTasks = await tasksService.recoverInterrupted();
if (interruptedTasks > 0) app.log.info({ count: interruptedTasks }, "marked interrupted tasks as failed");

/** `.agent/todo.md` and `.agent/references/todo/`: a project's tasks as a file, rewritten after every change. */
const todoMirror = new TodoMirror({
  tasks: tasksService,
  uploads,
  rootOf: (projectId) => projectRoot(config.WORKSPACE_ROOT, projectId),
  onError: (err, projectId) => app.log.warn({ err, projectId }, "could not write .agent/todo.md"),
});

/**
 * To the task's writer and assignee, wherever they are, and to its
 * workspace's open tabs. Never throws.
 */
const announceTaskEvent = async (
  event: Extract<DomainEvent, { type: "task.changed" }>,
  task: ProjectTask | null,
): Promise<void> => {
  try {
    if (event.projectId) todoMirror.schedule(event.projectId);
    const people = new Set<string>();
    if (task) people.add(task.createdBy);
    if (task?.assignee?.kind === "user") people.add(task.assignee.userId);
    for (const userId of people) bus.publishToUser(userId, event);
    if (event.workspaceId) bus.publishToWorkspace(event.workspaceId, event);
  } catch (error) {
    app.log.error({ err: error }, "could not announce a task change");
  }
};

const announceTask = (task: ProjectTask) =>
  announceTaskEvent(
    {
      type: "task.changed",
      projectId: task.project?.id ?? null,
      workspaceId: task.workspace?.id ?? null,
      taskId: task.id,
      change: "updated",
      updatedAt: task.updatedAt,
      task,
    },
    task,
  );

const taskPipeline = new TaskPipeline({
  tasks: tasksService,
  dispatch: (principal, command) => engine.dispatch(principal, command),
  bus,
  agent: agentTurns,
  payerFor: async (task, requestedBy) => {
    const [row] = await db
      .select({ userId: users.id, defaultProvider: users.defaultProvider })
      .from(users)
      .where(eq(users.id, requestedBy ?? task.assignedBy ?? task.createdBy))
      .limit(1);
    return row ?? null;
  },
  verifiesWithOmp: async (projectId) => {
    const [row] = await db
      .select({ agent: workspaces.agentSettings })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(projects.id, projectId))
      .limit(1);
    return row ? readAgentSettings(row.agent).ompVerify.enabled : false;
  },
  announce: announceTask,
  onError: (error, context) => app.log.error({ err: error }, context),
});

/** A settled session's tasks go to Done. A settle that deletes the session calls it from `sessionLifecycle`. */
const settledTasks = new SettledTasks({
  tasks: tasksService,
  cancel: (taskId) => taskPipeline.cancel(taskId),
  announce: announceTask,
  onError: (err, threadId) => app.log.error({ err, threadId }, "could not move a settled session's tasks to Done"),
});
bus.tap(({ event }) => {
  // A settle that failed (a merge conflict) left the work unmerged.
  if (event.type === "thread.settled" && event.state === "settled") {
    agentTurns.stopChecks(event.threadId);
    void settledTasks.settled(event.threadId);
  }
  if (event.type === "thread.updated" && event.archived) agentTurns.stopChecks(event.threadId);
});
void settledTasks.catchUp();

registerRuntimeRoutes(app, {
  projectFor,
  rootOf: (projectId) => projectRoot(config.WORKSPACE_ROOT, projectId),
  runtimes,
  changed: (projectId) =>
    bus.publish({
      seq: null,
      projectId,
      threadId: null,
      event: { type: "resource.changed", projectId, resource: "runtimes" },
    }),
});
// The newest stable PHP, in the background, when none is installed yet.
runtimes.ensureDefaults();

registerTranscribeRoutes(app, {
  projectFor,
  openrouterKeyFor: async (request) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return null;
    const [row] = await db
      .select({ openrouter: accountOpenRouterKey })
      .from(users)
      .where(eq(users.id, principal.userId))
      .limit(1);
    const key = decryptOrNull(row?.openrouter ?? null);
    if (key) keyUsage.touch(principal.userId, "openrouter");
    return key;
  },
  baseUrl: config.OPENROUTER_BASE_URL,
  model: config.TRANSCRIBE_MODEL,
});

registerWritingAssistRoutes(app, {
  userFor: async (request) => (await auth.resolveSession(request.cookies[SESSION_COOKIE]))?.userId ?? null,
  canRead: async (userId, threadId) => Boolean(await access.threadProject(userId, threadId)),
  ask: (input) => agentTurns.askCheap(input),
});

registerCommandRoutes(app, {
  projectFor,
  rootOf: (projectId) => projectRoot(config.WORKSPACE_ROOT, projectId),
  changed: (projectId) => {
    bus.publish({
      seq: null,
      projectId,
      threadId: null,
      event: { type: "resource.changed", projectId, resource: "commands" },
    });
    void sharedAgentFiles.fromProject(projectId);
  },
});

const taskScheduler = new TaskScheduler({
  tasks: tasksService,
  quotaFor: async (userId, provider) => (await sessionQuotasFor(userId))[provider],
  enqueue: (projectId, taskId, requestedBy) => taskPipeline.enqueue(projectId, taskId, { requestedBy }),
  announce: announceTask,
  onError: (error) => app.log.error({ err: error }, "task scheduler failed"),
});
taskScheduler.start();

/** Tasks a week in Done leave the board for a log file and the Activity log. */
new TaskArchiver({
  tasks: tasksService,
  file: config.TASK_LOG_FILE ?? join(dirname(config.WORKSPACE_ROOT), "logs", "completed-tasks.log"),
  audit: (input) => audit.record(input),
  announce: announceTaskEvent,
  onError: (err) => app.log.error({ err }, "could not archive completed tasks"),
}).start();

registerTaskRoutes(app, {
  originOf,
  audit: (input) => audit.record(input),
  tasks: tasksService,
  pipeline: taskPipeline,
  scheduler: taskScheduler,
  uploads,
  uploadSources: async (userId) => {
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, projects.workspaceId))
      .where(eq(workspaceMembers.userId, userId));
    return rows.map((row) => row.id);
  },
  announce: announceTaskEvent,
  membership: (workspaceId, userId) => workspaceService.membership(workspaceId, userId),
  workspaceIdOfHash: async (hash) => {
    const [row] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.hash, hash)).limit(1);
    return row?.id ?? null;
  },
  projectIdOfHash: async (hash) => {
    const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.hash, hash)).limit(1);
    return row?.id ?? null;
  },
  threadInProject: async (threadId, projectId) => {
    const [row] = await db
      .select({ id: threads.id })
      .from(threads)
      .where(and(eq(threads.id, threadId), eq(threads.projectId, projectId)))
      .limit(1);
    return !!row;
  },
});

async function canRunTasks(userId: string, projectId: string): Promise<boolean> {
  const workspaceId = await tasksService.workspaceOfProject(projectId);
  if (!workspaceId) return false;
  const membership = await workspaceService.membership(workspaceId, userId);
  return Boolean(membership && can(membership, "project.write"));
}

// Planned tasks run one after the other in one session (`/queue`).
const sessionQueue = new SessionQueue({
  dispatch: (principal, command) => engine.dispatch(principal, command),
  bus,
  startTask: async (taskId, threadId) => {
    const current = await tasksService.get(taskId);
    if (!current) return "the task was deleted";
    if (current.stage !== "in_progress") await tasksService.move(current.id, "in_progress");
    const task = await tasksService.progress(current.id, { threadId });
    if (task) await announceTask(task);
    return null;
  },
  onError: (error, context) => app.log.error({ err: error }, context),
  store: sessionQueueStore(db),
  recheck: async (threadId, taskId, userId) => {
    const projectId = await access.threadProject(userId, threadId);
    if (!projectId || !(await canRunTasks(userId, projectId))) return { stop: "whoever started the queue can no longer run tasks here" };
    const task = await tasksService.get(taskId);
    if (!task) return { skip: "the task was deleted" };
    return task.stage === "planned" ? null : { skip: "the task is not Planned any more" };
  },
});
// The queues the last process had, on show before anyone asks; they go on
// once the turns it was cut off in are scheduled to.
await sessionQueue.load().catch((error: unknown) => app.log.error({ err: error }, "could not load the session queues"));
void Promise.allSettled(continuing).then(() => {
  const queues = sessionQueue.resume();
  if (queues > 0) app.log.info({ queues }, "carrying on task queues from before the restart");
});

registerSessionQueueRoutes(app, {
  queue: sessionQueue,
  userFor: async (request) => (await auth.resolveSession(request.cookies[SESSION_COOKIE]))?.userId ?? null,
  threadProject: (userId, threadId) => access.threadProject(userId, threadId),
  canWrite: canRunTasks,
  task: (taskId) => tasksService.get(taskId),
});

const envVars = new EnvVarService(
  db,
  (projectId) => projectRoot(config.WORKSPACE_ROOT, projectId),
  config.SECRET_KEY ?? null,
  async (dir) => {
    await refreshIndexFiles(dir);
    const projectId = projectIdOfPath(config.WORKSPACE_ROOT, dir);
    if (projectId) await sharedAgentFiles.fromProject(projectId);
  },
);
envUse = new EnvUseService({
  db,
  env: envVars,
  session: async (threadId) => {
    const [thread] = await db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread) return null;
    const root = treeFor(config.WORKSPACE_ROOT, thread.projectId, thread);
    return {
      projectId: thread.projectId,
      executor: new RoutedExecutor(root, {
        wrapArgv: wrapChild,
        pathPrefix: () => runtimes.pathFor(root),
        extraEnv: () => projectEnv(root, threadId),
      }),
      save: async (path, bytes) => {
        await workspaceFiles.writeBytes({ projectId: thread.projectId, tree: root }, path, bytes);
      },
    };
  },
  changed: (projectId) => bus.publish({ seq: null, projectId, threadId: null, event: { type: "resource.changed", projectId, resource: "keys" } }),
  audit: (entry) => void audit.record(entry),
  followUp: (threadId, userId, text) => sendWhenFree(threadId, userId, text),
  onError: (error) => app.log.error({ err: error }, "environment variable use failed"),
});
await envUse.restore().catch((error: unknown) => app.log.error({ err: error }, "reopening environment variable approvals failed"));
bus.tap(({ event }) => {
  const ended = event.type === "thread.removed" || (event.type === "thread.updated" && event.archived === true) ? event.threadId : null;
  if (ended) void envUse?.endSession(ended).catch((error: unknown) => app.log.error({ err: error }, "ending a session's environment variable approvals failed"));
});

/**
 * Sends a session its next message on behalf of whoever it runs as, once no
 * turn has it. Null when it went or waits its turn; else why it cannot go.
 */
async function sendWhenFree(threadId: string, userId: string, text: string): Promise<string | null> {
  const giveUpAt = Date.now() + ENV_GRANT_MS;
  const attempt = async (): Promise<string | null | "busy"> => {
    const [thread] = await db.select({ owner: threads.credentialUserId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    if (!thread) return "The session is gone.";
    const [last] = await db.select({ model: turns.model }).from(turns).where(eq(turns.threadId, threadId)).orderBy(desc(turns.seq)).limit(1);
    const principal = { userId: thread.owner ?? userId, sessionId: "env-approval", scopes: ["exec" as const], internal: true as const };
    const result = await engine.dispatch(principal, { type: "thread.send", threadId, text, ...(last?.model ? { model: last.model } : {}) });
    if (result.ok) return null;
    return result.code === "conflict" ? "busy" : result.message;
  };
  const first = await attempt();
  if (first !== "busy") return first;
  const again = async (): Promise<void> => {
    while (Date.now() < giveUpAt) {
      await new Promise((resolve) => setTimeout(resolve, 5_000).unref());
      const outcome = await attempt();
      if (outcome === "busy") continue;
      if (outcome) app.log.warn({ threadId, reason: outcome }, "an environment variable answer could not be sent to its session");
      return;
    }
  };
  void again().catch((error: unknown) => app.log.error({ err: error }, "an environment variable answer could not be sent"));
  return null;
}

registerEnvRoutes(app, {
  projectFor,
  userFor: async (request) => (await auth.resolveSession(request.cookies[SESSION_COOKIE]))?.userId ?? null,
  env: envVars,
  use: envUse,
});

registerSessionRoutes(app, {
  db,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  canView: (workspaceId, userId) => workspaceService.canView(workspaceId, userId),
  held: (threadId) => bridgeLeases.isHeld(threadId),
});

/**
 * A key added or removed on the account changes whether its Custom card is
 * ready -- and so whether a session on that person's own subscription may
 * send (`credentialRefusal`): forget the cached card rather than refuse for
 * the rest of its TTL.
 */
app.addHook("onResponse", async (request, reply) => {
  if (READ_METHODS.has(request.method) || reply.statusCode >= 400) return;
  if (!request.routeOptions.url?.startsWith("/api/account/")) return;
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (principal) providerService.invalidate(principal.userId);
});

/** What one model key has left, read from its vendor. */
async function readKeyCredits(kind: "openrouter" | "anonrouter", key: string, keyName: string | null): Promise<KeyCredits> {
  const checkedAt = new Date().toISOString();
  return kind === "openrouter"
    ? openRouterCredits(await keyQuota(key, AbortSignal.timeout(10_000)), keyName, checkedAt)
    : anonRouterCredits(await anonBalance(key, fetch, AbortSignal.timeout(10_000)), keyName, checkedAt);
}

registerModelKeyRoutes(app, {
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  keys: modelKeyStore,
  encryptionAvailable: Boolean(config.SECRET_KEY),
  check: (kind, key) => checkModelKeyLive(kind, key),
  checkBalanceKey: (key) => checkBalanceKeyLive(key),
  credits: readKeyCredits,
  defaultOpenRouterKey: async (userId) => {
    const [row] = await db
      .select({ openrouter: accountOpenRouterKey })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return decryptOrNull(row?.openrouter ?? null);
  },
  audit: async (entry) => {
    await audit.record({
      projectId: null,
      userId: entry.userId,
      clientId: null,
      action: entry.action,
      targetType: "model_key",
      targetId: entry.keyId,
      summary: entry.summary,
      details: entry.details,
    });
  },
});

// "Import to cloud" from UCCH Native. The desktop's own server receives none.
if (!config.UCCH_NATIVE) {
  await registerProjectImports(app, {
    principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
    root: join(dirname(config.WORKSPACE_ROOT), "project-imports"),
    maxBytes: 4 * 1024 ** 3,
    sources: gitAuthSources,
    canCreate: (workspaceId, userId) => workspaceService.allows(workspaceId, userId, "project.create"),
    quotaRefusal: (workspaceId) => storageQuota.refusalForWorkspace(workspaceId),
    create: async (principal, input) => {
      const result = await engine.dispatch(principal, { type: "project.create", ...input });
      if (!result.ok) return { error: result.message };
      const created = result.events.find((e) => e.event.type === "project.created")?.event;
      if (created?.type !== "project.created") return { error: "the project was not created" };
      bus.publishToWorkspace(input.workspaceId, { type: "resource.changed", projectId: null, resource: "projects" });
      await audit.record({ projectId: created.projectId, userId: principal.userId, clientId: null, action: "project.create", targetType: "project", targetId: created.projectId, summary: "Imported the project from a computer" });
      return { id: created.projectId, hash: created.hash };
    },
    cloned: async (projectId) => {
      await clones.drain();
      const [row] = await db.select({ id: dbEvents.id }).from(dbEvents)
        .where(and(eq(dbEvents.projectId, projectId), eq(dbEvents.type, "project.cloned"))).limit(1);
      return Boolean(row);
    },
  });
}

registerGitAccountRoutes(app, {
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  accounts: gitAccountStore,
  encryptionAvailable: Boolean(config.SECRET_KEY),
  check: (provider, baseUrl, token) => checkTokenLive(provider, baseUrl, token, hostFetch),
  // The sign-in stands in for a GitHub account only where none was saved.
  sources: async (userId) => {
    const all = await gitAuthSources(userId);
    const saved = all.some((s) => s.provider === "github" && s.id !== GITHUB_LOGIN_ACCOUNT);
    return all.filter((s) => s.id !== GITHUB_LOGIN_ACCOUNT || !saved);
  },
  learnLogin: (id, login) => gitAccountStore.learnLogin(id, login),
  fetch: hostFetch,
  audit: async (entry) => {
    await audit.record({
      projectId: null,
      userId: entry.userId,
      clientId: null,
      action: entry.action,
      targetType: "git_account",
      targetId: entry.accountId,
      summary: entry.summary,
      details: entry.details,
    });
  },
  changed: (userId) =>
    bus.publishToUser(userId, { type: "resource.changed", projectId: null, resource: "account_settings" }),
  onError: (error) => app.log.error({ err: error }, "git host call failed"),
});

/** One store for every route that asks for a fresh password (keys, remote access, pairing). */
const stepUpStore = new DbStepUpStore(db);

/** How long one AI review of a part of a skill may take. */
const SKILL_REVIEW_TIMEOUT_MS = 4 * 60_000;
const skillStore = dbSkillStore(db);
const skillsChanged = (userId: string) =>
  bus.publishToUser(userId, { type: "resource.changed", projectId: null, resource: "account_settings" });
const skillsError = (error: unknown) => app.log.warn({ err: error }, "skills");
const skillAuditor = new SkillAuditor({
  store: skillStore,
  // The person's summary agent (Settings → Preferences), with no tools and no web.
  ask: async (userId, prompt) => {
    const [row] = await db
      .select({ provider: users.summaryAgentProvider, model: users.summaryAgentModel })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const stored = row?.provider;
    return inScratchDir((cwd) =>
      agentTurns.askOnce({
        userId,
        projectId: null,
        provider: stored === "claude" || stored === "codex" ? stored : "native",
        model: row?.model ?? null,
        prompt,
        cwd,
        timeoutMs: SKILL_REVIEW_TIMEOUT_MS,
        signal: AbortSignal.timeout(SKILL_REVIEW_TIMEOUT_MS + 10_000),
      }),
    );
  },
  notify: skillsChanged,
  onError: skillsError,
});
const skillLibrary = new SkillLibrary({
  store: skillStore,
  home: skillHome({
    db,
    workspaces: workspaceService,
    dispatch: (principal, command) => engine.dispatch(principal, command),
    projectsReady: () => clones.drain(),
  }),
  rootOf: (projectId) => projectRoot(config.WORKSPACE_ROOT, projectId),
  changed: (userId, skillId) => skillAuditor.queue(userId, skillId),
  notify: skillsChanged,
  onError: skillsError,
});
// The skill folders are synced after a change on disk, and after each turn there.
bus.tap(({ projectId, event }) => {
  if (!projectId) return;
  if (
    (event.type === "file.changed" && !event.worktreeId) ||
    (event.type === "resource.changed" && event.resource === "files") ||
    event.type === "agent.turn_completed" ||
    event.type === "agent.turn_failed"
  ) {
    skillLibrary.schedule(projectId);
  }
});

registerSkillRoutes(app, {
  store: skillStore,
  library: skillLibrary,
  auditor: skillAuditor,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  chatRefusal: (userId) => accountAccess.chatRefusal(userId),
});

const publicSessions = new PublicSessions(db, () => webOrigin(config));
const eventStreams = new EventStreams({ bus, sessions: publicSessions, active: (sessionId) => auth.sessionActive(sessionId) });
registerPublicApiRoutes(app, {
  get origin() {
    return webOrigin(config);
  },
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  dispatch: (principal, command) => gateway.dispatch(principal, "api", command),
  sessions: publicSessions,
  streams: eventStreams,
  projectByHash: (hash, userId) => workspaceService.findByHash(hash, userId),
  projectIds: async (userId, workspaceId) => {
    if (workspaceId && !(await access.canAccessWorkspace(userId, workspaceId))) return null;
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, projects.workspaceId), eq(workspaceMembers.userId, userId)))
      .where(workspaceId ? eq(projects.workspaceId, workspaceId) : undefined);
    return rows.map((row) => row.id);
  },
  canAccessProject: (userId, projectId) => access.canAccessProject(userId, projectId),
  usageToday: async (userId, timeZone) => {
    const { totals } = await usageReport(db, { userId }, "today", timeZone);
    return { costUsd: totals.costUsd, requests: totals.requests, tokens: totals.tokens };
  },
});

const webhookService = new WebhookService(db, {
  secretKey: config.SECRET_KEY,
  production: config.NODE_ENV === "production",
  get origin() {
    return webOrigin(config);
  },
  onError: (error, message) => app.log.error({ err: error }, message),
});
webhookService.start(bus);
registerWebhookRoutes(app, {
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  webhooks: webhookService,
});

registerApiKeyRoutes(app, {
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  store: apiKeyStore,
});

registerAccountKeyRoutes(app, {
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  // Listing and removing need no SECRET_KEY; storing and revealing are
  // refused without one before this is reached.
  keys: new DbAccountKeys(db, config.SECRET_KEY ?? ""),
  encryptionAvailable: Boolean(config.SECRET_KEY),
  check: (provider, key) => checkKeyLive(provider, key),
  password: {
    check: (userId, password) => auth.checkPassword(userId, password),
    // Under DEV_AUTH_BYPASS any cookie is the dev user already, so the hour
    // a first password must wait guards nothing; waived so a local run (and
    // the e2e suite) can set one and use it at once.
    state: async (userId) => {
      const state = await auth.passwordState(userId);
      return config.DEV_AUTH_BYPASS ? { ...state, addedAt: null } : state;
    },
  },
  stepUp: stepUpStore,
  audit: async (entry) => {
    await audit.record({
      projectId: null,
      userId: entry.userId,
      clientId: null,
      action: entry.action,
      targetType: "api_key",
      targetId: entry.provider,
      summary: entry.summary,
      details: entry.details,
    });
  },
  changed: (userId, provider) => {
    // A new key has a new balance; the old one's must not show for a minute.
    if (provider === "openrouter") {
      quotaCache.delete(userId);
    }
    bus.publishToUser(userId, { type: "resource.changed", projectId: null, resource: "account_settings" });
  },
});

// Metadata for keys stored before `account_keys` existed: decrypted once,
// here, for their prefix and last four. A no-op once caught up.
if (config.SECRET_KEY) {
  backfillAccountKeyMetadata(db, config.SECRET_KEY, (provider, userId) =>
    app.log.warn({ provider, userId }, "a stored key could not be decrypted for its metadata"),
  ).then(
    (written) => written > 0 && app.log.info({ written }, "backfilled account key metadata"),
    (error) => app.log.error({ err: error }, "account key metadata backfill failed"),
  );
}

// Sessions whose first message came before the engine titled them, still
// "Untitled": named the way the engine names them now. A no-op once caught up.
backfillSessionTitles(db).then(
  (titled) => titled > 0 && app.log.info({ titled }, "titled sessions left untitled"),
  (error) => app.log.error({ err: error }, "session title backfill failed"),
);

registerDatabaseRoutes(app, {
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  workspaceAllows: (workspaceId, userId, permission) =>
    workspaceService.allows(workspaceId, userId, permission),
  connections: databaseConnections,
  secretKey: config.SECRET_KEY,
  probe,
  adapterFor,
});

/**
 * The agent beside the Terminal section's shells: native turns on an SSH
 * host, their events to the person's own topic.
 */
/**
 * Files staged for that agent's messages: `WORKSPACE_ROOT/.remote-uploads`,
 * per person, swept a day after their last use.
 */
const remoteChatUploads = new RemoteChatUploads(join(config.WORKSPACE_ROOT, ".remote-uploads"), {
  maxBytes: REMOTE_CHAT_MAX_UPLOAD_BYTES,
  ttlMs: 24 * 3600_000,
});
remoteChatUploads.startSweeper(30 * 60_000, (error) =>
  app.log.error({ err: error }, "could not sweep the server agent's staged files"),
);
const remoteChats = new RemoteChatReactor(
  {
    native: (input) => agentTurns.runRemoteTurn(input),
    // Claude Code, Codex, OMP and Antigravity, reaching the host through the `ssh_*` tools.
    cli: (input) => agentTurns.runRemoteCliTurn(input),
  },
  {
    store: new DbRemoteChatStore(db),
    uploads: remoteChatUploads,
    publishToUser: (userId, event) => bus.publishToUser(userId, event),
    onError: (error) => app.log.error({ err: error }, "remote agent turn failed"),
  },
);

registerSshRoutes(app, {
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  workspaceAllows: (workspaceId, userId, permission) =>
    workspaceService.allows(workspaceId, userId, permission),
  hosts: sshHosts,
  pool: sshPool,
  terminals,
  watched: (terminalId) => bus.watching({ name: "terminal", terminalId }),
  chats: remoteChats,
  chatUploads: remoteChatUploads,
  secretKey: config.SECRET_KEY,
  maxUploadBytes: config.UPLOAD_MAX_BYTES,
});

registerResourceRoutes(app, {
  changed: (workspaceId, storeId, change) => {
    if (change.kind === "written") resourceIndexer.enqueue(workspaceId, storeId, change.key);
    else void resourceIndexer.removed(workspaceId, storeId, change.key).then(() => knowledgeCatalogChanged(workspaceId));
  },
  describe: async (workspaceId, storeId, key, summary) => {
    const ok = await resourceIndexer.setSummary(workspaceId, storeId, key, summary);
    if (ok) knowledgeCatalogChanged(workspaceId);
    return ok;
  },
  indexed: async (workspaceId, storeId, prefix) =>
    (await resourceIndexer.list(workspaceId, { storeId, ...(prefix ? { prefix } : {}), limit: 500 }))
      .filter((r) => !r.key.slice(prefix ? prefix.length + 1 : 0).includes("/"))
      .map((r) => ({ key: r.key, summary: r.summary, summarySource: r.summarySource, status: r.status })),
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  workspaceAllows: (workspaceId, userId, permission) =>
    workspaceService.allows(workspaceId, userId, permission),
  stores: resourceStores,
  secretKey: config.SECRET_KEY,
  maxUploadBytes: config.UPLOAD_MAX_BYTES,
});

registerKnowledgeRoutes(app, {
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  workspaceAllows: (workspaceId, userId, permission) =>
    workspaceService.allows(workspaceId, userId, permission),
  knowledge,
  maxUploadBytes: config.UPLOAD_MAX_BYTES,
});

function workspaceAccessChanged(userId: string): void {
  const failed = (error: unknown) => app.log.error({ err: error }, "could not re-check access");
  void gateway.revalidate({ userId }).catch(failed);
  void preview.revalidate(userId).catch(failed);
  void browserLive?.revalidate(userId).catch(failed);
  collab?.accessChanged({ userId });
  void terminals
    .closeLost(userId, async (projectId) => {
      const workspaceId = await access.workspaceOfProject(projectId);
      return workspaceId !== null && (await workspaceService.allows(workspaceId, userId, "project.write"));
    })
    .catch(failed);
}

registerAdminUserRoutes(app, {
  db,
  auth,
  quota: storageQuota,
  adminEmails: config.SERVER_ADMIN_EMAILS,
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  isServerAdmin: serverAdminCheck,
  accessChanged: (userId) => accountAccess.forget(userId),
  workspaceAccessChanged: (userId, workspaceId) => {
    workspaceAccessChanged(userId);
    bus.publishToUser(userId, { type: "resource.changed", projectId: null, resource: "projects" });
    bus.publishToWorkspace(workspaceId, { type: "resource.changed", projectId: null, resource: "workspace_members" });
  },
  deleteProject: async (hash, ownerId) => {
    const [target] = await db.select({ id: projects.id }).from(projects).where(eq(projects.hash, hash)).limit(1);
    const elsewhere = target ? await filesElsewhere(target.id) : [];
    const result = await workspaceService.deleteProject(hash, ownerId, { account: true });
    if ("error" in result) return result.error !== "busy";
    void gateway.revalidate({ projectId: result.projectId }).catch((error) =>
      app.log.error({ err: error }, "could not re-check access"),
    );
    await removeProjectFiles(result.projectId, elsewhere);
    return true;
  },
});

// -- Headless nodes (plan10 C1–C2) ------------------------------------------

/** Server consoles (plan10 C8): a shell on a node, for admins, audited. */
const nodeConsoles = new NodeConsoles({
  registry: nodeRegistry,
  onOpen: ({ nodeId, userId, ptyId }) =>
    void audit
      .record({ projectId: null, clientId: null, userId, action: "node.console", targetType: "node", targetId: nodeId, summary: "Opened a server console", details: { ptyId } })
      .catch(() => {}),
});

app.addHook("onClose", async () => {
  nodeConsoles.close();
  nodeRegistry.close();
});

registerNodeRoutes(app, {
  mainVersion: NODE_RELEASE,
  consoles: nodeConsoles,
  store: nodeStore,
  registry: nodeRegistry,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  isAdmin: serverAdminCheck,
  hasPassword: async (userId) => (await auth.passwordState(userId)).hasPassword,
  stepUp: stepUpStore,
  mainUrl: () => webOrigin(config),
  image: config.UCCH_HEADLESS_IMAGE ?? null,
  distDir: config.HEADLESS_DIST_DIR ?? null,
  audit: async (entry) => {
    if (entry.action === "node.revoke" || entry.action === "node.device_sign_out") void delegation.deviceGone(entry.targetId ?? "").catch((error: unknown) => app.log.error({ err: error }, "could not end a removed computer's work"));
    await audit.record({ projectId: null, clientId: null, ...entry });
  },
  localCapacity,
  canCreateWorkspaces: (userId) => auth.canCreateWorkspaces(userId),
  placeFor: async (kind, id, userId) => {
    if (!z.string().uuid().safeParse(id).success) return null;
    const workspaceId = kind === "project" ? id : await access.workspaceOfProject(id);
    const membership = workspaceId ? await workspaceService.membership(workspaceId, userId) : null;
    if (!workspaceId || !membership || !can(membership, kind === "project" ? "project.create" : "session.create")) return null;
    return { nodeId: kind === "project" ? ((await storageResolver.placementOf(workspaceId))?.primaryNodeId ?? LOCAL_NODE_ID) : await storageResolver.nodeOfProject(id) };
  },
});
const sessionCaller = (request: FastifyRequest) => auth.resolveSession(request.cookies[SESSION_COOKIE]);
if (config.UCCH_NATIVE) registerComputerRoutes(app, { db, service: delegation, secret: launchSecret, principal: sessionCaller, signedIn: () => deviceOwner !== null, enabled: config.DELEGATION });
registerDelegationRoutes(app, {
  db,
  service: delegation,
  principal: sessionCaller,
  projectGit,
  project: async (principal, hash) => {
    const project = await workspaceService.findByHash(hash, principal.userId);
    const membership = project && project.workspaceId ? await workspaceService.membership(project.workspaceId, principal.userId) : null;
    return project && membership && can(membership, "session.create") ? { id: project.id, defaultBranch: project.defaultBranch ?? "main", mode: project.mode ?? "cloud", homeNodeId: project.homeNodeId ?? null } : null;
  },
  createNative: async (principal, { workspaceId, name, homeNodeId, defaultBranch }) => {
    if (!(await workspaceService.allows(workspaceId, principal.userId, "project.create"))) return { error: "You cannot create projects in this workspace.", status: 403 };
    const [workspace] = await db.select({ hash: workspaces.hash, kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
    if (workspace?.kind !== "project") return { error: "Choose a project workspace.", status: 400 };
    const result = await engine.dispatch({ ...principal, internal: true }, { type: "project.create", workspaceId, name, homeNodeId, sessionBranches: false, ...(defaultBranch ? { branch: defaultBranch } : {}) });
    const created = result.ok ? result.events.find((e) => e.event.type === "project.created")?.event : undefined;
    if (created?.type !== "project.created") return { error: result.ok ? "the project was not created" : result.message, status: 400 };
    bus.publishToWorkspace(workspaceId, { type: "resource.changed", projectId: null, resource: "projects" });
    await audit.record({ projectId: created.projectId, userId: principal.userId, clientId: null, action: "project.create", targetType: "project", targetId: created.projectId, summary: "Added a project from a computer" });
    return { id: created.projectId, hash: created.hash, workspaceHash: workspace.hash };
  },
  syncedTo: async (projectId, nodeId) =>
    (await db.select({ id: projectDevices.projectId }).from(projectDevices).where(and(eq(projectDevices.projectId, projectId), eq(projectDevices.nodeId, nodeId))).limit(1)).length > 0,
  session: async (principal, hash) => {
    const [thread] = await db.select({ id: threads.id }).from(threads).where(eq(threads.hash, hash)).limit(1);
    const projectId = thread ? await access.threadProject(principal.userId, thread.id) : null;
    const workspaceId = projectId ? await access.workspaceOfProject(projectId) : null;
    const membership = workspaceId ? await workspaceService.membership(workspaceId, principal.userId) : null;
    return thread && membership ? { id: thread.id, write: can(membership, "project.write") } : null;
  },
  online: (nodeId) => (nodeId ? nodeRegistry.isOnline(nodeId) : true),
  audit: (entry) => audit.record({ projectId: null, clientId: null, targetType: "node", ...entry }),
});
registerMoveRoutes(app, {
  db,
  service: delegation,
  leave: leaving,
  enabled: config.SESSION_MOVE && config.DELEGATION,
  principal: sessionCaller,
  session: async (principal, hash) => {
    const [thread] = await db.select({ id: threads.id }).from(threads).where(eq(threads.hash, hash)).limit(1);
    const projectId = thread ? await access.threadProject(principal.userId, thread.id) : null;
    const workspaceId = projectId ? await access.workspaceOfProject(projectId) : null;
    const membership = workspaceId ? await workspaceService.membership(workspaceId, principal.userId) : null;
    return thread && membership ? { id: thread.id, write: can(membership, "project.write") } : null;
  },
  online: (nodeId) => (nodeId ? nodeRegistry.isOnline(nodeId) : delegation.cloudOnline()),
  room: async (bytes) => ((await noRoomFor(bytes)) ? "There is not enough free disk space here to pack it." : null),
  audit: (entry) => audit.record({ clientId: null, targetType: "thread", ...entry }),
});
registerDeviceRoutes(app, {
  native: nativeStore,
  store: nodeStore,
  registry: nodeRegistry,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  servers: {
    isAdmin: serverAdminCheck,
    steppedUp: stepUpCheck({ hasPassword: async (userId) => (await auth.passwordState(userId)).hasPassword, stepUp: stepUpStore }),
  },
  mainUrl: () => webOrigin(config),
  audit: async (entry) => {
    if (entry.action === "node.revoke" || entry.action === "node.device_sign_out") void delegation.deviceGone(entry.targetId ?? "").catch((error: unknown) => app.log.error({ err: error }, "could not end a removed computer's work"));
    await audit.record({ projectId: null, clientId: null, ...entry });
  },
});

// -- Workspace backups and import (plan10 H) ----------------------------------------

const backupDir = config.BACKUP_DIR ?? join(dirname(config.WORKSPACE_ROOT), "workspace-backups");
const backupRecords = new DrizzleBackupRecords(db, config.SECRET_KEY ?? null);
const nodeName = async (nodeId: string): Promise<string> =>
  nodeId === LOCAL_NODE_ID ? "main" : ((await nodeStore.getNode(nodeId))?.name ?? nodeId);
const backupSource = new DrizzleBackupSource(db, config.SECRET_KEY ?? null);
const importSink = new DrizzleImportSink({
  db,
  secretKey: config.SECRET_KEY ?? null,
  createWorkspace: (userId, name, kind, placement) => workspaceService.create(userId, name, kind, placement),
  addMember: (workspaceId, actorId, identifier, role) => workspaceMemberService.add(workspaceId, actorId, identifier, role),
  dispatch: (principal, command) => engine.dispatch(principal, command),
  removeWorkspace: async (workspaceId) => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  },
  audit: async (entry) => {
    await audit.record({ projectId: null, clientId: null, ...entry });
  },
});
const importPlacementRefusal = async (primaryNodeId: string, secondaryNodeId: string | null) =>
  primaryNodeId === LOCAL_NODE_ID && !secondaryNodeId ? null : placementRefusal(primaryNodeId, secondaryNodeId);
const backupService = new BackupService({
  records: backupRecords,
  source: backupSource,
  targets: {
    mainDir: backupDir,
    channel: (nodeId) => nodeRegistry.channel(nodeId),
    bucket: async (workspaceId, storeId) => {
      const backend = await resourceStores.backend(workspaceId, storeId);
      return backend instanceof S3Backend ? backend : null;
    },
  },
  workspaceRoot: config.WORKSPACE_ROOT,
  ucchVersion: NODE_RELEASE,
  nodeName,
  log: (message) => app.log.warn(message),
  onFailure: (ws, error) => {
    void audit.record({
      projectId: null,
      clientId: null,
      userId: ws.ownerUserId,
      action: "workspace.backup_failed",
      targetType: "workspace",
      targetId: ws.workspaceId,
      summary: `The scheduled backup of “${ws.name}” failed: ${error.message}`,
      details: { error: error.message },
    });
  },
});
backupService.start();
app.addHook("onClose", async () => backupService.stop());

registerBackupRoutes(app, {
  service: backupService,
  records: backupRecords,
  sink: importSink,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  canManage: async (workspaceId, userId) => {
    const membership = await workspaceService.membership(workspaceId, userId);
    return Boolean(membership && can(membership, "workspace.manage"));
  },
  canCreateWorkspaces: (userId) => auth.canCreateWorkspaces(userId),
  targets: async (workspaceId) => {
    const nodes = await nodeStore.listNodes();
    const stores = await resourceStores.list(workspaceId);
    return [
      { value: "main", label: "Main server", online: true },
      ...nodes
        .filter((n) => n.id !== LOCAL_NODE_ID && n.status !== "revoked")
        .map((n) => ({ value: `node:${n.id}`, label: `Server “${n.name}”`, online: nodeRegistry.channel(n.id) !== null })),
      ...stores.filter((s) => s.kind === "s3").map((s) => ({ value: `store:${s.id}`, label: `Bucket “${s.name}”`, online: true })),
    ];
  },
  placementRefusal: importPlacementRefusal,
  secretKey: config.SECRET_KEY ?? null,
  workspaceRoot: config.WORKSPACE_ROOT,
  tmpDir: join(backupDir, ".incoming"),
  maxImportBytes: config.IMPORT_MAX_BYTES,
  audit: async (entry) => {
    await audit.record({ projectId: null, clientId: null, ...entry });
  },
});

// -- Where workspaces live: replication, moves, failover (plan10 D3, G) -------------

const placementChanged = (workspaceId: string) => {
  bus.publishToWorkspace(workspaceId, { type: "resource.changed", projectId: null, resource: "workspace_placement", id: workspaceId });
  void refreshFences(workspaceId).catch((error: unknown) => app.log.warn({ err: error }, "could not tell a server which workspaces fail over"));
};
// "Reconnecting to …" on the sessions whose agents go on without main, as it begins and ends.
remoteRunsHere.onAway((_nodeId, scope) => {
  void (async () => {
    const [row] = await db.select({ workspaceId: projects.workspaceId }).from(projects).leftJoin(threads, eq(threads.projectId, projects.id))
      .where(or(eq(projects.id, scope), eq(threads.id, scope))).limit(1);
    const id = row?.workspaceId ?? scope;
    bus.publishToWorkspace(id, { type: "resource.changed", projectId: null, resource: "workspace_placement", id });
  })().catch((error: unknown) => app.log.warn({ err: error }, "could not say that a session waits for its server"));
});
/** A workspace got or lost its second copy: its first server learns whether to stop its work when main is gone. */
async function refreshFences(workspaceId: string): Promise<void> {
  const nodeId = (await nodeStore.placementOf(workspaceId))?.primaryNodeId;
  if (!nodeId || !nodeRegistry.has(nodeId, NODE_FEATURES.procAttach)) return;
  await nodeRegistry.channel(nodeId)?.call("proc.fence", { fences: await fencesOn(nodeId) });
}
const replicationRelay = new ReplicationRelay({
  store: nodeStore,
  registry: nodeRegistry,
  journals: localJournals(config.WORKSPACE_ROOT),
  log: (m) => app.log.warn(m),
  onState: (workspaceId) => placementChanged(workspaceId),
});
const placementProgress = new Map<string, PlacementProgress>();
/** The threads mid-turn in each workspace when its server went down: continued after a failover (G6). */
const cutOff = new Map<string, string[]>();
nodeRegistry.on((e) => {
  if (e.type !== "down") return;
  void (async () => {
    const running = agentTurns.runningThreads();
    if (!running.length) return;
    const rows = await db
      .select({ threadId: threads.id, projectId: threads.projectId, nodeId: threads.nodeId, ownNode: projects.nodeId, workspaceId: projects.workspaceId, secondary: workspaces.secondaryNodeId })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(inArray(threads.id, running));
    for (const r of rows) {
      if ((await storageResolver.nodeOfThread(r)) !== e.nodeId) continue;
      // With a second copy, the workspace fails over and its turns go on there.
      // Any other turn goes on when its server is back (`RemoteRuns`), or fails and is tried again (`turn-retry.ts`), which waits for the server.
      if (!r.nodeId && !r.ownNode && r.secondary) cutOff.set(r.workspaceId, [...(cutOff.get(r.workspaceId) ?? []), r.threadId]);
    }
  })().catch((error: unknown) => app.log.warn({ err: error }, "could not note the turns a server took down"));
});
nodeRegistry.on((e) => {
  if (e.type !== "up") return;
  // Back before its workspaces failed over: their turns went on, and are not the next failover's to continue.
  void (async () => {
    for (const workspaceId of cutOff.keys()) if ((await nodeStore.placementOf(workspaceId))?.primaryNodeId === e.nodeId) cutOff.delete(workspaceId);
  })().catch((error: unknown) => app.log.warn({ err: error }, "could not clear a server's cut-off turns"));
});
const placementControl = new PlacementControl({
  store: nodeStore,
  registry: nodeRegistry,
  relay: replicationRelay,
  gate: runGate,
  forget: (workspaceId) => storageResolver.forget(workspaceId),
  backup: async (workspaceId, userId) => {
    await backupService.run(workspaceId, { trigger: "pre_move", userId, target: "main" });
  },
  isFull: async (nodeId, factor = 1) => {
    const candidate = (await placementCandidates(nodeStore, nodeRegistry, localCapacity)).find((c) => c.id === nodeId);
    const capacity = candidate?.capacity ?? null;
    if (factor > 1 && capacity && capacity.diskFree < diskThreshold(capacity) * factor) return { full: true, why: "not yet twice the free disk it needs" };
    return isFull(capacity, nodeRegistry.state(nodeId)?.history ?? [], Date.now());
  },
  onProgress: (p) => {
    placementProgress.set(p.workspaceId, p);
    placementChanged(p.workspaceId);
  },
  onInterrupted: (workspaceId) => {
    const ids = cutOff.get(workspaceId) ?? [];
    cutOff.delete(workspaceId);
    ids.forEach((threadId, i) => {
      void agentTurns.scheduleContinue(threadId, "restart", {}, { delayMs: 5_000 + i * 5_000 }).catch((error: unknown) => app.log.warn({ err: error }, "could not continue a turn after failover"));
    });
  },
  onBothFull: (workspaceId, why) => {
    void (async () => {
      const [ws] = await db.select({ name: workspaces.name, owner: workspaces.ownerUserId }).from(workspaces).where(eq(workspaces.id, workspaceId));
      if (!ws) return;
      await audit.record({ projectId: null, clientId: null, userId: ws.owner, action: "workspace.out_of_space", targetType: "workspace", targetId: workspaceId, summary: `Both servers of “${ws.name}” are out of space (${why}): new agent runs are on hold`, details: { why } });
    })().catch(() => {});
  },
  audit: async (entry) => {
    await audit.record({ projectId: null, clientId: null, userId: null, action: entry.action, targetType: "workspace", targetId: entry.workspaceId, summary: entry.summary, details: entry.details ?? {} });
  },
  log: (m) => app.log.warn(m),
});
placementControl.listen();

/** Moves one project between servers, and deletes the copies moves and deleted sessions leave. */
const projectMover = new ProjectMover({
  store: nodeStore,
  registry: nodeRegistry,
  relay: replicationRelay,
  resolver: storageResolver,
  gate: runGate,
  sessionMoving: (projectId) => sessionMover.movingIn(projectId),
  busy: async (projectId) => {
    const [row] = await db.select({ id: threads.id }).from(threads)
      .where(and(eq(threads.projectId, projectId), isNull(threads.nodeId), inArray(threads.status, ["queued", "running", "paused", "cancelling"]))).limit(1);
    return Boolean(row);
  },
  quiesce: async (projectId) => {
    agentTurns.stopProjectChecks(projectId);
    await terminals.closeProject(projectId);
    if ((await storageResolver.nodeOfProject(projectId)) === LOCAL_NODE_ID) await stopProjectProcesses(config.WORKSPACE_ROOT, projectId, runtimes.binDir(projectId));
  },
  settled: async (projectId, from, to) => {
    await rewriteDatabaseUrl(projectId, from, to).catch((error: unknown) => app.log.warn({ err: error, projectId }, "could not point a moved project at its database"));
    // A worktree and its repository name each other by absolute path, which
    // is another one on another server.
    const rows = await db.select({ hash: threads.hash }).from(threads)
      .where(and(eq(threads.projectId, projectId), isNull(threads.nodeId), isNull(threads.treeHash), isNotNull(threads.branch), eq(threads.worktreeState, "ready")));
    const linked = rows.map((r) => sessionTree(config.WORKSPACE_ROOT, projectId, r.hash));
    if (linked.length) await projectGit.git(projectId, ["worktree", "repair", ...linked]);
    gitCache.invalidate(projectId);
    fileWatcher.moved(projectId);
    await previewTunnels.forget(projectId);
    portWatcher.invalidate(projectId);
  },
  onProgress: ({ projectId }) => bus.publish({ seq: null, projectId, threadId: null, event: { type: "resource.changed", projectId, resource: "project_placement" } }),
  audit: async (entry) => {
    await audit.record({ projectId: entry.projectId, clientId: null, userId: entry.userId, action: entry.action, targetType: "project", targetId: entry.projectId, summary: entry.summary, details: entry.details ?? {} });
  },
  nodeName,
  log: (m) => app.log.warn(m),
});

const WORKING = ["queued", "running", "paused", "cancelling"];
const sessionMoveSeconds = registry.histogram("ucch_session_move_seconds", "How long each part of moving a session to another server took.", [0.1, 0.5, 1, 5, 15, 60, 300, 1_800], ["phase"]);
/** Moves one session to another server (plan17 Phase 7). */
const sessionMover: SessionMover = new SessionMover({
  store: nodeStore,
  registry: nodeRegistry,
  relay: replicationRelay,
  resolver: storageResolver,
  gate: runGate,
  projectGit,
  workspaceRoot: config.WORKSPACE_ROOT,
  session: async (threadId) => {
    const [row] = await db.select({ thread: threads, location: projects.location }).from(threads).innerJoin(projects, eq(projects.id, threads.projectId)).where(eq(threads.id, threadId)).limit(1);
    if (!row) return null;
    const t = row.thread;
    const refusal = async (): Promise<string | null> => {
      if (await delegation.client.holds(threadId)) return "This session is being moved to a computer. Wait for it, or stop the move.";
      if (t.sealedBy) return "This session has moved to another computer.";
      if (row.location !== "cloud") return "Only a session of a cloud project can move: this project also lives on a device.";
      if (delegation.host.hosts(threadId) || (await delegation.client.isMirror(threadId))) return "This session works for another computer, and stays there.";
      if (t.parentThreadId) return "A subagent's session cannot be moved.";
      if (!t.branch || !t.baseBranch) return "This session works in the project's own folder. Move the project instead, in Project Settings.";
      if (t.treeHash) return "This session works in another session's folder. Move that one, or start a new session.";
      if (t.worktreeState === "settled") return "This session is settled: its folder is gone.";
      if (t.worktreeState !== "ready") return "This session's folder is not ready.";
      if (t.provider === "antigravity") return "Antigravity only runs on the main server.";
      const others = await db.select({ id: threads.id }).from(threads).where(and(eq(threads.projectId, t.projectId), ne(threads.id, threadId), inTree(t.hash))).limit(1);
      if (others.length) return "Other sessions work in its folder.";
      const children = await db.select({ id: threads.id }).from(threads).where(and(eq(threads.parentThreadId, threadId), inArray(threads.status, WORKING))).limit(1);
      if (children.length || agentTurns.subagentsRunning(threadId)) return "Its subagents are still running. Wait for them, or stop them.";
      return null;
    };
    return { threadId, projectId: t.projectId, hash: t.hash, branch: t.branch ?? "", baseBranch: t.baseBranch ?? "", refusal: await refusal() };
  },
  busy: async (threadId) => {
    const [row] = await db.select({ status: threads.status }).from(threads).where(eq(threads.id, threadId)).limit(1);
    return Boolean(row && WORKING.includes(row.status));
  },
  quiesce: async (session, nodeId) => {
    agentTurns.stopChecks(session.threadId);
    terminals.closeSession(session.projectId, session.hash);
    if (nodeId === LOCAL_NODE_ID) {
      stopSessionContainers(session.threadId);
      await stopProjectProcesses(config.WORKSPACE_ROOT, session.projectId, "", 2_000, sessionTree(config.WORKSPACE_ROOT, session.projectId, session.hash));
    }
  },
  transcript: async (session, tree, from, to) => {
    const cli = await agentTurns.cliSessionOf(session.threadId);
    // Nothing started yet, or a harness that keeps its conversation here: nothing is left behind.
    return cli ? copyTranscript({ registry: nodeRegistry, credsRoot: config.CREDS_ROOT, workspaceRoot: config.WORKSPACE_ROOT }, cli, tree, from, to) : true;
  },
  swap: async (move) => {
    const event: DomainEvent = { type: "thread.moved", threadId: move.session.threadId, nodeId: move.nodeId, generation: move.generation, from: move.from.name, to: move.to.name, transcript: move.transcript, files: move.files, userId: move.userId };
    await store.append({ projectId: move.session.projectId, threadId: move.session.threadId }, [event], async (tx) => {
      await applyProjection(tx, [event], null);
      await tx.insert(placementCleanups).values(move.cleanup);
    });
  },
  settled: async (session) => {
    const tree = sessionTree(config.WORKSPACE_ROOT, session.projectId, session.hash);
    codeIndexTools.forgetWorktree(tree);
    gitCache.invalidate(session.projectId);
    fileWatcher.moved(session.projectId);
    await previewTunnels.forget(session.projectId);
    portWatcher.invalidate(session.projectId);
    await sharedAgentFiles.seed(session.projectId, session.hash);
  },
  room: async (nodeId, bytes) => {
    const capacity = nodeId === LOCAL_NODE_ID ? await localCapacity() : ((await placementCandidates(nodeStore, nodeRegistry, localCapacity)).find((c) => c.id === nodeId)?.capacity ?? null);
    if (!capacity || capacity.diskFree - bytes >= diskThreshold(capacity)) return null;
    return `“${await nodeName(nodeId)}” has too little free disk for it: ${sizeOf(capacity.diskFree)} free, and up to ${sizeOf(bytes)} needed on top of what it keeps free.`;
  },
  sweeping: () => projectMover.sweeping(),
  nodeName,
  onProgress: ({ projectId, threadId }) => bus.publish({ seq: null, projectId, threadId: null, event: { type: "resource.changed", projectId, resource: "session_placement", id: threadId } }),
  onPhase: (phase, seconds) => sessionMoveSeconds.observe({ phase }, seconds),
  audit: async (entry) => {
    await audit.record({ projectId: entry.session.projectId, clientId: null, userId: entry.userId, action: entry.action, targetType: "thread", targetId: entry.session.threadId, summary: entry.summary, details: entry.details ?? {} });
  },
  log: (m) => app.log.warn(m),
});
registerSessionMoveRoutes(app, {
  store: nodeStore,
  registry: nodeRegistry,
  mover: sessionMover,
  enabled: config.SESSION_MOVE,
  principal: sessionCaller,
  session: async (principal, hash) => {
    const [thread] = await db.select({ id: threads.id, projectId: threads.projectId, nodeId: threads.nodeId, status: threads.status }).from(threads).where(eq(threads.hash, hash)).limit(1);
    const projectId = thread ? await access.threadProject(principal.userId, thread.id) : null;
    const workspaceId = projectId ? await access.workspaceOfProject(projectId) : null;
    const membership = workspaceId ? await workspaceService.membership(workspaceId, principal.userId) : null;
    if (!thread || !membership) return null;
    return { threadId: thread.id, projectId: thread.projectId, nodeId: await storageResolver.nodeOfThread(thread), busy: WORKING.includes(thread.status), write: can(membership, "project.write") };
  },
  refusal: workRefusal,
});
/** The projects and sessions of a workspace that are on people's own computers. */
async function computersIn(workspaceId: string): Promise<{ id: string; nodeId: string }[]> {
  const [homes, away] = await Promise.all([
    db.select({ id: projects.id, nodeId: projects.homeNodeId }).from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), eq(projects.location, "native"), isNotNull(projects.homeNodeId))),
    db.selectDistinctOn([delegations.threadId], { id: delegations.threadId, nodeId: delegations.peerNodeId, kind: delegations.kind }).from(delegations)
      .innerJoin(projects, eq(projects.id, delegations.projectId))
      .where(and(eq(projects.workspaceId, workspaceId), eq(delegations.role, "origin"), inArray(delegations.kind, ["session", "place"]), isNotNull(delegations.threadId), isNotNull(delegations.peerNodeId)))
      .orderBy(delegations.threadId, desc(delegations.createdAt)),
  ]);
  return [...homes, ...away].map((row) => ({ id: row.id!, nodeId: row.nodeId! }));
}
/** A person's computer came or went: whoever shows its work hears it at once. */
nodeRegistry.on((e) => {
  if (e.type !== "up" && e.type !== "down") return;
  void (async () => {
    const node = await nodeStore.getNode(e.nodeId);
    if (node?.kind !== "personal") return;
    const rows = await db.selectDistinct({ workspaceId: projects.workspaceId }).from(projects).leftJoin(delegations, eq(delegations.projectId, projects.id))
      .where(or(eq(projects.homeNodeId, e.nodeId), and(eq(delegations.peerNodeId, e.nodeId), eq(delegations.role, "origin"))));
    for (const { workspaceId } of rows) if (workspaceId) bus.publishToWorkspace(workspaceId, { type: "resource.changed", projectId: null, resource: "delegation" });
    if (node.ownerUserId) bus.publishToUser(node.ownerUserId, { type: "resource.changed", projectId: null, resource: "delegation" });
  })().catch((error: unknown) => app.log.warn({ err: error }, "a computer's state was not announced"));
});

registerProjectServerRoutes(app, {
  store: nodeStore,
  registry: nodeRegistry,
  mover: projectMover,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  canView: (workspaceId, userId) => workspaceService.canView(workspaceId, userId),
  waitingFor: (nodeId) => remoteRunsHere.waitingFor(nodeId),
  placedIn: async (workspaceId) => ({
    projects: (await db.select({ id: projects.id, nodeId: projects.nodeId }).from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), isNotNull(projects.nodeId)))).map((p) => ({ id: p.id, nodeId: p.nodeId! })),
    sessions: (await db.select({ id: threads.id, nodeId: threads.nodeId }).from(threads).innerJoin(projects, eq(projects.id, threads.projectId))
      .where(and(eq(projects.workspaceId, workspaceId), isNotNull(threads.nodeId)))).map((t) => ({ id: t.id, nodeId: t.nodeId! })),
  }),
  onComputers: (workspaceId) => computersIn(workspaceId),
  project: async (hash, userId) => {
    const found = await workspaceService.findByHash(hash, userId);
    if (!found) return null;
    const [row] = await db.select({ location: projects.location }).from(projects).where(eq(projects.id, found.id)).limit(1);
    return {
      id: found.id,
      nodeId: await storageResolver.nodeOfProject(found.id),
      canWrite: can(found.membership, "project.write"),
      refusal: row?.location === "cloud" ? null : "Only a cloud project can move: this one also lives on a device.",
    };
  },
  refusal: workRefusal,
});
// What is on a worker, known before the first terminal asks.
await storageResolver.warm([
  ...(await db.select({ projectId: projects.id }).from(projects).innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(or(isNotNull(projects.nodeId), ne(workspaces.primaryNodeId, LOCAL_NODE_ID)))),
  ...(await db.select({ projectId: threads.projectId, hash: threads.hash }).from(threads).where(isNotNull(threads.nodeId))),
]);
// A move the restart cut off never switched: the project is where it was.
await db.update(projects).set({ placementState: "ok" }).where(eq(projects.placementState, "moving"));
replicationRelay.start();
const placementTimer = setInterval(() => {
  void projectMover.sweep().catch((error: unknown) => app.log.warn({ err: error }, "could not remove old project copies"));
  void placementControl.checkCapacity().catch((error: unknown) => app.log.warn({ err: error }, "capacity check failed"));
  void (async () => {
    const ids = (await db.select({ id: workspaceReplicas.workspaceId }).from(workspaceReplicas).where(like(workspaceReplicas.error, "retired:%"))).map((r) => r.id);
    if (ids.length) await placementControl.sweepRetired([...new Set(ids)]);
  })().catch((error: unknown) => app.log.warn({ err: error }, "could not remove moved copies"));
}, 60_000);
placementTimer.unref?.();
app.addHook("onClose", async () => {
  clearInterval(placementTimer);
  replicationRelay.stop();
  placementControl.close();
});

registerPlacementRoutes(app, {
  store: nodeStore,
  registry: nodeRegistry,
  relay: replicationRelay,
  control: placementControl,
  workspaceRoot: config.WORKSPACE_ROOT,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  canManage: async (workspaceId, userId) => {
    const membership = await workspaceService.membership(workspaceId, userId);
    return Boolean(membership && can(membership, "workspace.manage"));
  },
  refusal: async (nodeId, role, workspaceId) => {
    const p = await nodeStore.placementOf(workspaceId);
    if (role === "primary") return placementRefusal(nodeId, null);
    return p ? placementRefusal(p.primaryNodeId, nodeId) : "no such workspace";
  },
  lastProgress: (workspaceId) => placementProgress.get(workspaceId) ?? null,
});

await registerCliRoutes(app, {
  tokenDir: backupDir,
  source: backupSource,
  sink: importSink,
  workspaceRoot: config.WORKSPACE_ROOT,
  ucchVersion: NODE_RELEASE,
  tmpDir: join(backupDir, ".incoming"),
  nodeName,
  placementRefusal: importPlacementRefusal,
  findWorkspace: async (ref) => {
    const rows = await db
      .select({ id: workspaces.id, primaryNodeId: workspaces.primaryNodeId })
      .from(workspaces)
      .where(
        z.string().uuid().safeParse(ref).success
          ? eq(workspaces.id, ref)
          : or(eq(workspaces.hash, ref), eq(workspaces.slug, ref)),
      );
    if (rows.length > 1) return { ambiguous: rows.map((r) => r.id) };
    return rows[0] ?? null;
  },
  actor: async (email) => {
    if (email) {
      const [user] = await db.select({ id: users.id }).from(users).where(eq(sql`lower(${users.email})`, email.toLowerCase()));
      return user?.id ?? null;
    }
    for (const user of await db.select({ id: users.id }).from(users).orderBy(users.createdAt)) {
      if (await serverAdminCheck(user.id)) return user.id;
    }
    return null;
  },
});

registerDockerRoutes(app, {
  monitor: dockerMonitor,
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  isAdmin: (userId) => isServerAdmin(db, config.SERVER_ADMIN_EMAILS, userId),
  projectFor: (hash, userId) => workspaceService.findByHash(hash, userId),
  describe: (containers) => describeContainers(db, containers),
});

registerMetricsUrlRoutes(app, {
  store: metricsUrl,
  db,
  logs: new ServiceLogs(config.LOG_DIR ?? join(dirname(config.WORKSPACE_ROOT), "logs"), (value) => cleanValue(value, 8_000)),
  containerLogs: dockerMonitor ? (id, tail) => dockerMonitor.logs(id, tail) : null,
  system: () => systemReport({ db, config, boot: boot.record, docker: dockerMonitor }),
  history: metricsHistory,
  registry,
  bootId: metricsBootId,
  startedAt: metricsStartedAt,
  build: process.env.BUILD_ID || null,
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  isAdmin: (userId) => isServerAdmin(db, config.SERVER_ADMIN_EMAILS, userId),
  audit: async (userId, action, summary) => {
    await audit.record({ projectId: null, userId, clientId: null, action, targetType: "server", summary });
  },
});

registerReliabilityRoutes(app, {
  reliability: new Reliability({ db, boots: () => bootHistory }),
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  isAdmin: (userId) => isServerAdmin(db, config.SERVER_ADMIN_EMAILS, userId),
});
registerSetupRoutes(app, {
  setup: firstSetup,
  probes: addressProbes,
  accountCreated: async (userId) => void (await workspaceService.ensureDefault(userId)),
});
registerServerSettingsRoutes(app, {
  db,
  address: serverAddress,
  probes: addressProbes,
  previewPort: () => config.PUBLIC_PREVIEW_PORT,
  store: serverSettings,
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  adminEmails: config.SERVER_ADMIN_EMAILS,
  live: () => {
    const cpu = resources.cpuReading;
    const memory = resources.memoryReading;
    return {
      cpuPercent: cpu ? Math.round(cpu.rawPercent * 10) / 10 : null,
      cores: cpu ? cpu.cores : null,
      memoryPercent: memory && memory.limitBytes > 0 ? Math.round((memory.usedBytes / memory.limitBytes) * 1000) / 10 : null,
      memoryUsedBytes: memory?.usedBytes ?? null,
      memoryLimitBytes: memory?.limitBytes ?? null,
      holding: governor.holding,
      sampledAt: memory ? new Date(memory.at).toISOString() : null,
      history: resourceHistory.list(),
    };
  },
  disk: async () => {
    const stats = await statfs(config.WORKSPACE_ROOT);
    const totalBytes = stats.blocks * stats.bsize;
    return { totalBytes, usedBytes: totalBytes - stats.bavail * stats.bsize };
  },
  collaboraEnvUrl: config.COLLABORA_URL?.replace(/\/+$/, ""),
  consumers: () =>
    listConsumers({
      db,
      running: () => governor.running(),
      treeUsage: (pid) => resources.treeUsage(pid),
      groupUsage: () => resources.groupUsage(),
      background: () => resources.backgroundUsage(),
      cores: () => resources.cpuReading?.cores ?? null,
    }),
  stopBackground: async (id, userId) => {
    if (config.UCCH_NATIVE) return false;
    const stopped = await stopBackgroundLaunch(id, projectOfPath);
    if (!stopped) return false;
    await audit.record({
      projectId: stopped.projectId,
      userId,
      clientId: null,
      action: "server.background_stop",
      targetType: "server",
      summary: `Stopped ${stopped.label}, left running (${stopped.pids.length} ${stopped.pids.length === 1 ? "process" : "processes"})`,
    });
    // The page reads the list again at once.
    await resources.sample();
    return true;
  },
});

/**
 * Office and PDF files in Collabora Online (wopi.ts): the editor's URL for
 * the browser, and the WOPI host Collabora reads and saves them through.
 */
registerWopiRoutes(app, {
  tokens: new WopiTokens(config.SECRET_KEY),
  collaboraUrl: () => serverSettings.integrations.collaboraUrl || config.COLLABORA_URL?.replace(/\/+$/, "") || null,
  get hostOrigin() {
    return (config.WOPI_HOST_ORIGIN ?? webOrigin(config)).replace(/\/+$/, "");
  },
  get webOrigin() {
    return webOrigin(config);
  },
  bodyLimit: config.UPLOAD_MAX_BYTES,
  principalFor: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  project: async (hash, userId) => {
    const project = await workspaceService.findByHash(hash, userId);
    return project ? { id: project.id, canWrite: can(project.membership, "project.write"), summary: project } : null;
  },
  tree: (project, session) =>
    sessionTarget({ query: session ? { session } : {} }, project.summary),
  displayName: async (userId) => {
    const [row] = await db.select({ name: users.name, login: users.login }).from(users).where(eq(users.id, userId)).limit(1);
    return row?.name || row?.login || "Someone";
  },
  resolve: (tree, path) => workspaceFiles.resolve(tree, path),
  readBytes: async (tree, path) => {
    const read = await workspaceFiles.readBytes(tree, path);
    return read.kind === "file" ? readAll(read.stream, read.size + 1) : null;
  },
  writeBytes: (tree, path, bytes) => workspaceFiles.writeBytes(tree, path, bytes),
  overQuota: (projectId) => storageQuota.refusalForProject(projectId),
  saved: async (tree, projectId, path, change, userId) => {
    await announceFileChange(tree, path, change, { userId, clientId: "collabora" });
    void audit.record({
      projectId,
      userId,
      clientId: "collabora",
      action: change === "added" ? "file.create" : "file.write",
      targetType: "file",
      targetId: path,
      summary: `Edited ${path} in Collabora`,
      coalesce: true,
    });
  },
  log: app.log,
});

/**
 * "Resume now" on a session paused for the server's limits (plan6 §3): a
 * frozen turn thaws, a stopped one continues at once.
 */
app.post<{ Params: { hash: string; threadId: string } }>("/api/projects/:hash/threads/:threadId/resume-now", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (!can(project.membership, "project.write")) return reply.code(403).send({ error: "you cannot resume this session" });
  if (!z.string().uuid().safeParse(request.params.threadId).success) return reply.code(404).send({ error: "session not found" });
  const [thread] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(and(eq(threads.id, request.params.threadId), eq(threads.projectId, project.id)))
    .limit(1);
  if (!thread) return reply.code(404).send({ error: "session not found" });
  const resumed = await agentTurns.resumeNow(thread.id, principal.userId);
  if (!resumed) return reply.code(409).send({ error: "you have no paused turn in this session" });
  return { ok: true };
});

/**
 * A session's progress file (plan6 §5), as the agent keeps it: the spec and
 * the todo list, with how many steps are ticked. Null when there is none.
 */
app.get<{ Params: { hash: string; threadId: string } }>("/api/projects/:hash/threads/:threadId/progress", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (!z.string().uuid().safeParse(request.params.threadId).success) return reply.code(404).send({ error: "session not found" });
  const [thread] = await db
    .select()
    .from(threads)
    .where(and(eq(threads.id, request.params.threadId), eq(threads.projectId, project.id)))
    .limit(1);
  if (!thread) return reply.code(404).send({ error: "session not found" });
  const path = progressFileFor(thread.id);
  const text = await readFile(join(treeFor(config.WORKSPACE_ROOT, project.id, thread), path), "utf8").catch(() => null);
  if (text === null) return { path, progress: null };
  return { path, progress: progressOf(text.slice(0, 256 * 1024)) };
});

/**
 * `/export-chat`: the session as one Markdown file -- every event of its log,
 * its turns' usage and context, and every session under it -- for debugging
 * the harness. Any member who can read the project may export its sessions.
 */
app.get<{ Params: { hash: string; threadId: string } }>("/api/projects/:hash/threads/:threadId/export", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (!z.string().uuid().safeParse(request.params.threadId).success) return reply.code(404).send({ error: "session not found" });
  const [thread] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(and(eq(threads.id, request.params.threadId), eq(threads.projectId, project.id)))
    .limit(1);
  if (!thread) return reply.code(404).send({ error: "session not found" });
  const loaded = await loadSessionExport(db, (id) => store.readThread(id), thread.id);
  if (!loaded) return reply.code(404).send({ error: "session not found" });
  const exportedAt = new Date();
  const markdown = renderSessionExport({ project: { name: project.name, hash: project.hash }, exportedAt, ...loaded });
  const name = exportFileName(loaded.sessions[0]!.thread, exportedAt);
  return reply
    .header("content-type", "text/markdown; charset=utf-8")
    .header("content-disposition", `attachment; filename="${name}"`)
    .header("cache-control", "no-store")
    .send(markdown);
});

const workspaceMemberService = new WorkspaceMemberService(db, workspaceService, config.SECRET_KEY);

/**
 * Signing in on a link sent to one address (`email-sign-in.ts`): the same
 * throttle and session as the sign-in page, plus making the account the
 * first time an address with none is used.
 */
const emailSignIn: EmailSignIn = {
  async next(email) {
    const account = await auth.accountByEmail(email);
    if (!account) return "set-password";
    return account.hasPassword ? "password" : "github";
  },
  async signIn(request, reply, email, password) {
    const wait = loginThrottle.retryAfter(email, clientIpOf(request));
    if (wait > 0) {
      void reply.code(429).header("retry-after", wait).send({ error: "too many attempts for this account; try again later" });
      return null;
    }
    const account = await auth.accountByEmail(email);
    let userId: string | null;
    if (!account) {
      if (password.length < NEW_PASSWORD_MIN) {
        void reply.code(400).send({ error: `the password must be at least ${NEW_PASSWORD_MIN} characters` });
        return null;
      }
      userId = await auth.createPasswordAccount(email, password);
      if (!userId) {
        void reply.code(409).send({ error: "an account was just made for this address; sign in with its password" });
        return null;
      }
    } else if (!account.hasPassword) {
      void reply.code(409).send({ error: "this account signs in with GitHub; sign in that way, then open the link again" });
      return null;
    } else {
      userId = await auth.verifyCredentials(email, password);
      if (!userId) {
        loginThrottle.failed(email, clientIpOf(request));
        void reply.code(401).send({ error: "that password is not right" });
        return null;
      }
    }
    loginThrottle.succeeded(email, clientIpOf(request));
    if (await auth.isSuspended(userId)) {
      void reply.code(403).send({ error: "this account is suspended; ask the server's admin to restore it" });
      return null;
    }
    await startSession(request, reply, userId);
    return userId;
  },
};

const fileShareService = new FileShareService(db, workspaceService, config.SECRET_KEY);
registerFileShareRoutes(app, {
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  shares: fileShareService,
  findProject: async (hash, userId) => {
    const project = await workspaceService.findByHash(hash, userId);
    return project?.workspaceId ? { id: project.id, workspaceId: project.workspaceId } : null;
  },
  emailOf: async (userId) => {
    const [row] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
    return row?.email ?? null;
  },
  isMemberEmail: async (workspaceId, email) => {
    const [row] = await db
      .select({ id: users.id })
      .from(users)
      .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), sql`lower(${users.email}) = ${email}`))
      .limit(1);
    return !!row;
  },
  // Derived from SECRET_KEY so a website preview survives a restart; without one, until the next.
  grantKey: config.SECRET_KEY
    ? createHash("sha256").update(`share-site-grant:${config.SECRET_KEY}`).digest()
    : randomBytes(32),
  files: workspaceFiles,
  emailSignIn,
  changed: async (projectId, path, change, userId) => {
    await announceFileChange(projectId, path, change, userId ? { userId, clientId: "share" } : undefined);
    void audit.record({
      projectId,
      userId,
      clientId: "share",
      action: "file.write",
      targetType: "file",
      targetId: path,
      summary: `Edited ${path} through a share link`,
      coalesce: true,
    });
  },
});
// The code index follows the workspace's switches: off frees the disk, on indexes every project.
workspaceMemberService.onAgentSettingsChange((workspaceId, before, after) => {
  void codeIndex.workspaceSettingsChanged(workspaceId, before, after).catch((error: unknown) => app.log.warn({ err: error }, "code index settings change failed"));
});
registerCodeIndexRoutes(app, {
  db,
  service: codeIndex,
  store: serverSettings,
  adminEmails: config.SERVER_ADMIN_EMAILS,
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  workspaceAllows: (workspaceId, userId, permission) => workspaceService.allows(workspaceId, userId, permission),
});
registerWorkspaceMemberRoutes(app, {
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  members: workspaceMemberService,
  join: { members: workspaceMemberService, emailSignIn },
  accessChanged: workspaceAccessChanged,
});

/** The Antigravity pilot's sign-ins (plan11): the CLI's own remote flow, driven from Settings. */
const antigravityAuth = new AntigravityAuth({
  eligible: (subject) => providerService.antigravityEligible(subject),
  start: (subject, timeoutMs) => providerService.antigravityLogin(subject, timeoutMs),
  signedIn: async (subject) => providerService.antigravityChanged(subject),
});

registerAgentProfileRoutes(app, {
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  profiles: agentProfiles,
  health: (subject, provider, profile, fresh) => providerService.profileHealth(subject, provider, profile, { fresh }),
  quota: (subject, provider, profile) =>
    provider === "antigravity" ? providerService.antigravityQuota(subject, profile, "cached") : providerService.quotas.get(subject, provider, profile),
  signOut: (subject, provider, profile) => providerService.signOut(subject, provider, profile),
  runSessionTimer: (row) => sessionWarmups.run(row),
  antigravity: {
    eligible: (subject) => providerService.antigravityEligible(subject),
    auth: antigravityAuth,
    quota: (subject, profile, mode) => providerService.antigravityQuota(subject, profile, mode),
    stopRuns: async (subject) => {
      await agentTurns.stopProviderRuns(subject, "antigravity");
    },
  },
  project: async (hash, userId) => {
    const found = await workspaceService.findByHash(hash, userId);
    if (!found) return null;
    const [row] = await db
      .select({ id: projects.id, workspaceId: projects.workspaceId, requiredContext: projects.requiredContext })
      .from(projects)
      .where(eq(projects.id, found.id))
      .limit(1);
    return row ?? null;
  },
  allows: (workspaceId, userId, permission) => workspaceService.allows(workspaceId, userId, permission),
  setRequiredContext: async (projectId, context) => {
    await db.update(projects).set({ requiredContext: context }).where(eq(projects.id, projectId));
  },
});

for (const register of [registerDbManagerRoutes, registerDbRowRoutes, registerDbObjectRoutes, registerDbServerRoutes]) {
  register(app, {
    principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
    connections: databaseConnections,
    secretKey: config.SECRET_KEY,
    adapterFor,
  });
}

/**
 * The read-only public site: on or off, and its address.
 *
 * Owner-only, like the preview port; the visitor-facing side is in
 * `registerPublicRoutes` and checks nothing but the slug.
 */
const PublicBody = z.object({ enabled: z.boolean() });

function withPublicUrl(state: { enabled: boolean; slug: string | null }) {
  return { ...state, url: state.slug ? `${webOrigin(config)}/${state.slug}` : null };
}

app.get<{ Params: { hash: string } }>("/api/projects/:hash/public", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const state = await workspaceService.publicSite(request.params.hash, principal.userId);
  if (!state) return reply.code(404).send({ error: "project not found" });
  return withPublicUrl(state);
});

app.patch<{ Params: { hash: string } }>("/api/projects/:hash/public", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const parsed = PublicBody.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "enabled must be true or false" });
  const state = await workspaceService.setPublic(request.params.hash, principal.userId, parsed.data.enabled);
  if (!state) return reply.code(404).send({ error: "project not found" });
  return withPublicUrl(state);
});

/**
 * Whether OMP may run the repository's own language-server and debugger
 * config (solution §0.3, OM7.6). Any member reads it; a workspace admin
 * changes it.
 */
const OmpTrustBody = z.object({ trusted: z.boolean() });

app.get<{ Params: { hash: string } }>("/api/projects/:hash/omp-trust", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const state = await workspaceService.ompTrust(request.params.hash, principal.userId);
  if (!state) return reply.code(404).send({ error: "project not found" });
  return state;
});

app.patch<{ Params: { hash: string } }>("/api/projects/:hash/omp-trust", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const parsed = OmpTrustBody.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "trusted must be true or false" });
  const state = await workspaceService.setOmpTrust(request.params.hash, principal.userId, parsed.data.trusted);
  if (!state) return reply.code(404).send({ error: "project not found" });
  if ("error" in state) return reply.code(403).send({ error: "only a workspace admin can change whether a project is trusted" });
  return state;
});

/**
 * What `@reviewer` and `@council` use when a message names nothing. Any
 * member reads it; a workspace admin changes it.
 */
app.get<{ Params: { hash: string } }>("/api/projects/:hash/deliberation", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const state = await workspaceService.deliberation(request.params.hash, principal.userId);
  if (!state) return reply.code(404).send({ error: "project not found" });
  return state;
});

app.patch<{ Params: { hash: string } }>("/api/projects/:hash/deliberation", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const parsed = DeliberationSettings.partial().strict().safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "those are not reviewer and council settings" });
  const state = await workspaceService.setDeliberation(request.params.hash, principal.userId, parsed.data);
  if (!state) return reply.code(404).send({ error: "project not found" });
  if ("error" in state) return reply.code(403).send({ error: "only a workspace admin can change the reviewer and council defaults" });
  return state;
});

/**
 * Framework profiles (plan3 §1.4, §3.7). The profiles themselves are in
 * `@ucch/protocol`; this answers what the server adds: whether it may make
 * starters, which optional tools it has, and the version lines its runtimes
 * offer. And per project: the chosen framework, or the one its stack
 * suggests. Changing it is the `project.framework_set` command.
 */
const frameworkTools = Object.fromEntries(
  (["mold", "sccache", "lld", "clang"] as const).map((tool) => [
    tool,
    (process.env.PATH ?? "").split(":").some((dir) => dir && existsSync(join(dir, tool === "lld" ? "ld.lld" : tool))),
  ]),
) as FrameworksResponse["tools"];

app.get("/api/frameworks", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const lines: FrameworksResponse["lines"] = {};
  await Promise.all(
    runtimes.providers.map(async (provider) => {
      const versions = await runtimes.available(provider.id).then(
        (releases) => releases.map((r) => r.version),
        () => runtimes.installed(provider.id),
      );
      const releases = versions.filter((v) => !v.includes("-"));
      if (provider.id === "php") lines.php = linesOf(releases).slice(0, 6);
      else if (provider.id === "node" || provider.id === "dotnet") {
        lines[provider.id] = [...new Set(releases.map((v) => v.split(".")[0]!))].slice(0, 6);
      }
    }),
  );
  const response: FrameworksResponse = {
    scaffold: config.FRAMEWORK_SCAFFOLD,
    tools: frameworkTools,
    runtimes: runtimes.providers.map((p) => p.id),
    lines,
  };
  return response;
});

app.get<{ Params: { hash: string } }>("/api/projects/:hash/framework", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const { file, error } = readFrameworkFile(projectRoot(config.WORKSPACE_ROOT, project.id));
  const response: ProjectFrameworkResponse = {
    framework: file?.framework ?? null,
    options: (file?.options ?? {}) as ProjectFrameworkResponse["options"],
    dismissed: file?.dismissed === true,
    overrides: (file?.overrides ?? {}) as Record<string, string>,
    error,
    suggested: !file && !error ? frameworkForStack(project.stack) : null,
    stack: project.stack,
    canChange: project.membership ? can(project.membership, "project.write") : false,
  };
  return response;
});

registerPublicRoutes(app, {
  findPublic: (slug) => workspaceService.findPublic(slug),
  notes: notesService,
  files: workspaceFiles,
  git: gitService,
  uploads,
});

if (config.BROWSER_ENABLED && !browserExecutable) app.log.warn("no Chromium found: agents get no browser tools");
/** Sync mode (plan14 §3): runner leases, two-way file sync with devices, the device outbox, mode moves. */
const syncService: SyncService = new SyncService({
  store: new DrizzleSyncStore(db),
  chunks: new FsChunkStore(join(dirname(config.WORKSPACE_ROOT), "sync-chunks")),
  projectRoot: (projectId) => projectRoot(config.WORKSPACE_ROOT, projectId),
  fs: routedFs as unknown as FolderFs,
  isMember: async (workspaceId, userId) => Boolean(await workspaceService.membership(workspaceId, userId)),
  appendUploaded: eventStoreAppender(db, store),
  // A forced Run here during main's turn: stop that turn, as the stop button does.
  onLease: (threadId, events) => {
    for (const e of events) {
      if (e.type === "cancel-turn" && e.nodeId === null) agentTurns.cancelSyncTurn(threadId, e.turnId);
      // A device runs it from here: checks of main's copy would race its files.
      if (e.type === "owner-changed" && e.to !== null) agentTurns.stopChecks(threadId);
    }
  },
});
syncTurnGate = syncService;
runGate.setRunnerLookup((threadId) => syncService.runnerFor(threadId));
registerSyncRoutes(app, {
  sync: syncService,
  resolve: async (request) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return null;
    const project = await workspaceService.findByHash(request.params.hash, principal.userId);
    return project ? { projectId: project.id, userId: principal.userId, canWrite: principal.scopes.includes("exec") } : null;
  },
  online: (nodeId) => nodeRegistry.channel(nodeId) !== null,
  prepare: async (projectId) => {
    const [project] = await db.select({ location: projects.location, branch: projects.defaultBranch }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (project?.location === "native") await ensureSyncTarget(join(config.WORKSPACE_ROOT, projectId), project.branch);
  },
  rerun: async (threadId, turnId, userId) => {
    await agentTurns.rerunOnServer(threadId, turnId, userId);
  },
});

registerBrowserRoutes(app, {
  browser,
  unavailable: browserUnavailable,
  projectFor,
  principalFor: (cookies) => auth.resolveSession(cookies[SESSION_COOKIE]),
  threadInProject: async (threadId, projectId) => {
    const [row] = await db.select({ projectId: threads.projectId }).from(threads).where(eq(threads.id, threadId)).limit(1);
    return row?.projectId === projectId;
  },
  workspaceRoot: config.WORKSPACE_ROOT,
});
const browserLive = browser
  ? new BrowserLive({
      browser,
      redeemTicket: (ticket) => auth.redeemTicket(ticket),
      canAccessProject: (userId, projectId) => access.canAccessProject(userId, projectId),
    })
  : null;

// Whatever a session still holds open goes with it.
auth.onSessionsEnded((sessionIds) => {
  gateway.closeSessions(sessionIds);
  eventStreams.closeSessions(sessionIds);
  preview.closeSessions(sessionIds);
  browserLive?.closeSessions(sessionIds);
  collab?.accessChanged({ sessionIds });
});

registerGitRoutes(app, {
  projectFor,
  treeFor: sessionTarget,
  git: gitService,
  cache: gitCache,
  credentialsFor: ownerCredentials,
  worktreeIdOf: (tree) => worktreeIdOf(config.WORKSPACE_ROOT, tree),
  remoteChanged: (projectId, url) => workspaceService.setRepoUrl(projectId, url),
  askSummaryAgent: async (request, project, prompt, cwd): Promise<string> => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) throw new Error("unauthorized");
    const [row] = await db
      .select({ provider: users.summaryAgentProvider, model: users.summaryAgentModel })
      .from(users)
      .where(eq(users.id, principal.userId))
      .limit(1);
    const stored = row?.provider;
    const provider = stored === "claude" || stored === "codex" || stored === "native" ? stored : null;
    const reactor: AgentTurnReactor = agentTurns;
    return reactor.askOnce({
      userId: principal.userId,
      projectId: project.id,
      provider,
      model: row?.model ?? null,
      prompt,
      cwd,
      signal: AbortSignal.timeout(120_000),
    });
  },
  pullContextFor: async (request, project, remoteUrl) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return null;
    const [row] = await db
      .select({ ownerId: projects.userId, gitAccountId: projects.gitAccountId })
      .from(projects)
      .where(eq(projects.id, project.id))
      .limit(1);
    return pullContextOf(remoteUrl, [
      // The caller's own account first, so what they write is theirs.
      { sources: await gitAuthSources(principal.userId), preferred: row?.ownerId === principal.userId ? row.gitAccountId : null },
      ...(row && row.ownerId !== principal.userId ? [{ sources: await gitAuthSources(row.ownerId), preferred: row.gitAccountId }] : []),
    ], hostFetch);
  },
  announce: async (projectId, events) => {
    await store
      .append({ projectId, threadId: null }, events)
      .catch((error) => app.log.error({ err: error }, "could not announce a git change"));
  },
});

const sessionLanding = new SessionLanding({
  projectGit,
  workspaceRoot: config.WORKSPACE_ROOT,
  projectSettings: settleSettingsOf,
  credentials: originCredentials,
  session: async (threadId) => (await db.select(SESSION_COLUMNS).from(threads).where(eq(threads.id, threadId)).limit(1))[0] ?? null,
  busy: async (session) => {
    const [[row], sharers, held] = await Promise.all([
      db.select({ status: threads.status }).from(threads).where(eq(threads.id, session.id)).limit(1),
      sharersOf(session),
      sessionHeld(session, "merge"),
    ]);
    if (held) return held;
    const working = row && (row.status === "queued" || row.status === "running" || row.status === "paused" || row.status === "cancelling");
    return working || sharers.running ? "the agent is still working in this session" : null;
  },
  cached: async (session, read) => (await gitCache.read(session.projectId, sessionTree(config.WORKSPACE_ROOT, session.projectId, treeHashOf(session)), "landing", read)).value,
  setBase: async (session, baseBranch) => {
    // A failed settle was about the branch it worked for before.
    await db
      .update(threads)
      .set({ baseBranch, settleState: null, settleError: null, settleConflicts: null })
      .where(and(eq(threads.projectId, session.projectId), inTree(treeHashOf(session))));
    bus.publish({ seq: null, projectId: session.projectId, threadId: null, event: { type: "resource.changed", projectId: session.projectId, resource: "sessions" } });
  },
  ask: (session, userId, text) => sendWhenFree(session.id, userId, text),
  // A staff session's work is merged by the Orchestrator's steps, once its checks passed: looking at its changes must not.
  staff: (session) => orchestrators.standing(session.id),
  mergeStaff: (session) => orchestrators.mergeByPerson(session.id),
  announce: async (projectId, events) => {
    await store.append({ projectId, threadId: null }, events).catch((error) => app.log.error({ err: error }, "could not announce a merged session"));
    if (events.some((event) => event.type === "git.committed")) void codeIndex.settled(projectId).catch((error: unknown) => app.log.warn({ err: error }, "code index HEAD check failed"));
  },
  changed: (projectId) => gitCache.invalidate(projectId),
  onError: (err, threadId) => app.log.error({ err, threadId }, "could not merge a session's work"),
});
bus.tap(({ projectId, event }) => {
  if (projectId) sessionLanding.heard(projectId, event);
});

/** Projects' Orchestrators and the sessions that work for them (plan20). */
const orchestrators: OrchestratorService = new OrchestratorService({
  db,
  store,
  dispatch: (principal, command) => engine.dispatch(principal, command),
  principalOf: async (threadId) => {
    if (!agentTurns.messaging) throw new Error("project messaging is unavailable");
    return (await agentTurns.messaging.source(threadId)).principal;
  },
  message: async (from, to, text) => {
    const sent = await agentTurns.messaging?.call(from, "ucch_message", { sessionId: to, text });
    return !sent ? "project messaging is unavailable" : "error" in sent ? sent.error : null;
  },
  deliver: (threadId) => agentTurns.messaging?.requestDelivery(threadId),
  route: (...args) => agentTurns.routeStaff(...args),
  harnesses: (threadId, userId) => agentTurns.staffHarnesses(threadId, userId),
  landing: {
    waiting: async (session) => (await sessionLanding.state(session)).waiting,
    land: (session, resolved) => sessionLanding.landStaff(session, resolved),
    fix: (session, userId) => sessionLanding.fixStaff(session, userId),
  },
  session: async (threadId) => (await db.select(SESSION_COLUMNS).from(threads).where(eq(threads.id, threadId)).limit(1))[0] ?? null,
  changedFiles: async (session) => {
    const [at] = await db.select({ nodeId: threads.nodeId }).from(threads).where(eq(threads.id, session.id)).limit(1);
    if ((await storageResolver.nodeOfThread({ projectId: session.projectId, nodeId: at?.nodeId ?? null })) !== LOCAL_NODE_ID) return null;
    const { baseBranch } = await settleSettingsOf(session.projectId);
    const tree = sessionTree(config.WORKSPACE_ROOT, session.projectId, treeHashOf(session));
    const git = async (argv: string[]) => (await runGit(argv, tree, 10_000, { read: true })).split("\0").filter(Boolean);
    const [base] = await git(["merge-base", "HEAD", session.baseBranch ?? baseBranch]);
    const [changed, untracked] = await Promise.all([
      git(["diff", "--name-only", "-z", base!.trim(), "--"]),
      git(["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    return [...new Set([...changed, ...untracked])];
  },
  tasks: {
    open: async (projectId, userId) => {
      const workspaceId = await tasksService.workspaceOfProject(projectId);
      if (!workspaceId) return [];
      return (await tasksService.listWorkspace(workspaceId, userId, projectId))
        .filter((task) => task.stage !== "done" && task.stage !== "canceled")
        .slice(0, 60)
        .map(({ id, title, description, stage, priority, dueDate }) => ({ id, title, description: description.slice(0, 1_000), stage, priority, dueDate }));
    },
    start: async (taskId, projectId, threadId) => {
      const task = z.string().uuid().safeParse(taskId).success ? await tasksService.get(taskId) : null;
      if (task?.project?.id !== projectId) return "no such task in this project";
      const moved = await tasksService.progress(taskId, { stage: "in_progress", threadId });
      if (moved) await announceTask(moved);
      return null;
    },
    merged: async (threadId) => {
      for (const taskId of await tasksService.startedIn(threadId)) {
        const moved = await tasksService.progress(taskId, { stage: "in_review" });
        if (moved) await announceTask(moved);
      }
    },
  },
  // The lists, and an open Changes view, which says how staff work stands.
  changed: (projectId) => {
    for (const resource of ["sessions", "git"] as const) bus.publish({ seq: null, projectId, threadId: null, event: { type: "resource.changed", projectId, resource } });
  },
  onError: (error) => app.log.error({ err: error }, "an Orchestrator's step failed"),
});
bus.tap(({ event }) => orchestrators.heard(event));
if (agentTurns.messaging) agentTurns.messaging.onAutomaticLimit = (threadId) => orchestrators.askToContinue(threadId);
const sweepStaff = () => void orchestrators.sweep().catch((error: unknown) => app.log.error({ err: error }, "could not go on with staff sessions' work"));
setInterval(sweepStaff, 60_000).unref();
setTimeout(sweepStaff, 10_000).unref();

const enquiries = new EnquiryService(db, envUse);
registerEnquiryRoutes(app, { enquiries, projectFor, userFor: async (request) => (await auth.resolveSession(request.cookies[SESSION_COOKIE]))?.userId ?? null });
registerOrchestratorRoutes(app, {
  db,
  orchestrators,
  enquiries,
  projectFor,
  canView: (workspaceId, userId) => workspaceService.canView(workspaceId, userId),
  canWrite: (project) => can(project.membership, "project.write"),
  userFor: async (request) => (await auth.resolveSession(request.cookies[SESSION_COOKIE]))?.userId ?? null,
});
registerProjectBoardRoutes(app, {
  db,
  projectFor,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  canView: (workspaceId, userId) => workspaceService.canView(workspaceId, userId),
  canWrite: (project) => can(project.membership, "project.write"),
  changed: (workspaceId) => bus.publishToWorkspace(workspaceId, { type: "resource.changed", projectId: null, resource: "projects" }),
});
registerSessionLandingRoutes(app, {
  landing: sessionLanding,
  projectFor,
  canWrite: (project) => can(project.membership, "project.write"),
  sessionFor: async (projectId, tree, hash) => {
    if (!ThreadHash.safeParse(tree).success) return null;
    const rows = await db.select(SESSION_COLUMNS).from(threads).where(and(inTree(tree), eq(threads.projectId, projectId)));
    return (hash ? rows.find((row) => row.hash === hash) : undefined) ?? rows.find((row) => row.hash === tree) ?? rows[0] ?? null;
  },
  userFor: async (request) => (await auth.resolveSession(request.cookies[SESSION_COOKIE]))?.userId ?? null,
  fresh: async (session) => {
    gitCache.invalidate(session.projectId);
    const tree = { projectId: session.projectId, tree: sessionTree(config.WORKSPACE_ROOT, session.projectId, treeHashOf(session)) };
    return (await gitCache.read(session.projectId, gitService.dir(tree), "status", () => gitService.status(tree))).value;
  },
  push: async (project, branch) => {
    const { auth: origin } = await originCredentials(project.id);
    const remoteSha = await projectGit.pushBase(project.id, branch, origin);
    await store.append({ projectId: project.id, threadId: null }, [{ type: "git.pushed", projectId: project.id, branch, remoteSha }]);
  },
});

registerReviewRoutes(app, {
  db,
  projectFor,
  threadsOfTree: async (projectId, session) =>
    (await db.select({ id: threads.id }).from(threads).where(and(inTree(session), eq(threads.projectId, projectId)))).map((row) => row.id),
});

/** Turns a refused path into a 400 and a clash into a 409. */
function fileFailure(error: unknown, reply: { code(status: number): { send(body: unknown): unknown } }) {
  if (error instanceof PathError) return reply.code(400).send({ error: error.message });
  if (error instanceof ConflictError) return reply.code(409).send({ error: error.message });
  throw error;
}

app.get<{ Params: { hash: string } }>("/api/projects/:hash/files", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });
  return workspaceFiles.tree(tree);
});

app.get<{ Params: { hash: string }; Querystring: { path?: string } }>(
  "/api/projects/:hash/file",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!request.query.path) return reply.code(400).send({ error: "a path is required" });

    try {
      const result = await workspaceFiles.read(tree, request.query.path);
      switch (result.kind) {
        case "text":
          return { path: request.query.path, content: result.content, version: result.version };
        case "missing":
          return reply.code(404).send({ error: "file not found" });
        case "directory":
          return reply.code(400).send({ error: "that is a directory" });
        case "binary":
          // 415 rather than an error string in the editor: the file is fine,
          // it is this editor that cannot show it.
          return reply.code(415).send({ error: "this file is not text" });
        case "too_large":
          return reply.code(413).send({ error: `this file is ${result.size} bytes, too large to open` });
      }
    } catch (error) {
      return fileFailure(error, reply);
    }
  },
);

/**
 * A file's bytes, for the image and PDF preview in the file view.
 *
 * Serving workspace files inline from this origin is the risk here, and the
 * headers are the answer to it rather than an afterthought:
 *
 * The type comes from `mediaTypeFor`, which reads the extension against a
 * short allow-list. Anything not on it is refused outright -- an `.html` in
 * the repository must never be served inline, because that is script
 * execution on this origin, and no preview is worth it.
 *
 * `nosniff` stops the browser overriding that type from the content, which
 * is what would otherwise turn a `.png` full of markup back into HTML.
 *
 * The CSP is the belt to that brace, and what makes SVG previewable at all:
 * `sandbox` puts the response in an opaque origin with scripts disabled, and
 * `default-src 'none'` stops it fetching anything of its own. An SVG carrying
 * a script tag therefore renders as a picture and does nothing else -- and
 * the client renders it in an `<img>`, which would not run it either way.
 *
 * `Content-Disposition: inline` with no filename: the name is already in the
 * URL, and quoting a workspace-controlled filename into a header is a class
 * of bug worth not having.
 */
app.get<{ Params: { hash: string }; Querystring: { path?: string; download?: string } }>(
  "/api/projects/:hash/file/raw",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!request.query.path) return reply.code(400).send({ error: "a path is required" });

    // `download=1`: any file, as an attachment, which no browser renders --
    // the tree's Download. Otherwise only what the preview may show inline.
    const download = Boolean(request.query.download);
    const mediaType = download ? "application/octet-stream" : mediaTypeFor(request.query.path);
    if (!mediaType) return reply.code(415).send({ error: "this file cannot be previewed" });

    try {
      // The preview cap is for what the page loads whole. A download goes to
      // disk and a video is played by range, so either may be any size.
      const result = await workspaceFiles.readBytesRanged(
        tree,
        request.query.path,
        request.headers.range,
        download || previewKindFor(request.query.path) === "video" ? Infinity : undefined,
      );
      switch (result.kind) {
        case "unsatisfiable":
          return unsatisfiable(reply, result.size);
        case "missing":
          return reply.code(404).send({ error: "file not found" });
        case "directory":
          return reply.code(400).send({ error: "that is a directory" });
        case "too_large":
          return reply
            .code(413)
            .send({ error: `this file is ${result.size} bytes, too large to preview` });
        case "file":
          applyRange(reply, result.range, result.size);
          return reply
            .header("content-type", mediaType)
            .header("x-content-type-options", "nosniff")
            .header(
              "content-security-policy",
              "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
            )
            .header("content-disposition", download ? "attachment" : "inline")
            // The workspace is mutable and per-user: a cached preview would
            // survive the agent rewriting the file underneath it.
            .header("cache-control", "private, no-store")
            .send(result.stream);
      }
    } catch (error) {
      return fileFailure(error, reply);
    }
  },
);

/**
 * A folder as a .zip, for the tree's Download on a folder.
 *
 * Walked the way the tree is -- `.git` left out and `node_modules` and the
 * like not entered -- and streamed one file at a time, so a large folder is
 * never one buffer, whatever is in it. A file that cannot be opened (gone
 * since the walk, a link out of the tree) is left out rather than failing the
 * whole archive.
 */
app.get<{ Params: { hash: string }; Querystring: { path?: string } }>(
  "/api/projects/:hash/folder/zip",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const folder = request.query.path;
    if (!folder) return reply.code(400).send({ error: "a path is required" });

    try {
      const listed = await workspaceFiles.filesUnder(tree, folder);
      if (!listed) return reply.code(404).send({ error: "folder not found" });
      const name = basenameOf(listed.folder);
      const prefix = listed.folder.slice(0, listed.folder.length - name.length);
      const entries = listed.paths.map((path) => ({
        // Named from the folder down, so it unpacks as the folder itself.
        name: path.slice(prefix.length),
        open: async () => {
          const result = await workspaceFiles.readBytesRanged(tree, path, undefined, Infinity);
          return result.kind === "file" ? result : null;
        },
      }));
      return reply
        .header("content-type", "application/zip")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", contentDisposition(`${name}.zip`))
        .header("cache-control", "private, no-store")
        .send(Readable.from(zipStream(entries)));
    } catch (error) {
      return fileFailure(error, reply);
    }
  },
);

function basenameOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || "folder";
}

const FileWrite = z.object({
  path: z.string().min(1).max(1024),
  content: z.string(),
  /** The version the editor opened; a file changed since is a 409, not an overwrite. */
  ifVersion: z.string().max(64).optional(),
});

app.put<{ Params: { hash: string } }>("/api/projects/:hash/file", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (await refuseOverQuota(reply, project.id)) return reply;
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });

  const parsed = FileWrite.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "a path and content are required" });

  const origin = await originOf(request);
  const { path, content, ifVersion } = parsed.data;
  // What it held before, for how much this save changed. Read before the
  // write, best-effort: a file that cannot be read is simply "new".
  const before = await workspaceFiles.read(tree, path).catch(() => null);
  try {
    const change = await workspaceFiles.write(tree, path, content, ifVersion);
    await announceFileChange(tree, path, change, origin);
    void audit.record({
      projectId: project.id,
      userId: origin?.userId ?? null,
      clientId: origin?.clientId ?? null,
      action: change === "added" ? "file.create" : "file.write",
      targetType: "file",
      targetId: path,
      summary: change === "added" ? `Created ${path}` : `Edited ${path}`,
      details: textDelta(before?.kind === "text" ? before.content : "", content),
      coalesce: change === "modified",
    });
    return { path, change, version: contentVersion(content) };
  } catch (error) {
    if (error instanceof StaleWriteError) {
      void audit.record({
        projectId: project.id,
        userId: origin?.userId ?? null,
        clientId: origin?.clientId ?? null,
        action: "file.conflict",
        targetType: "file",
        targetId: path,
        summary: `Save of ${path} refused: changed elsewhere, reverted`,
      });
      return reply.code(409).send({
        error:
          error.content === null
            ? "This file was deleted elsewhere."
            : "This file was changed elsewhere since you opened it.",
        content: error.content,
        version: error.version,
      });
    }
    return fileFailure(error, reply);
  }
});

/** Which diagrams the project has, for the documentation sidebar to list. */
app.get<{ Params: { hash: string } }>("/api/projects/:hash/diagrams", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });
  return { kinds: await drawnKinds((path) => workspaceFiles.has(tree, path)) };
});

/**
 * Redraws one of the documentation page's diagrams from the codebase, and
 * saves it into the repository where the page reads it.
 *
 * A job rather than one long request: the agent takes a minute or more on a
 * real repository, longer than the web app's proxy holds a request open.
 * POST starts it and answers at once; GET says how it is going, and after it
 * finishes, how it went -- until the next POST. One job per diagram at a
 * time, since a second click would only pay for the same answer twice.
 * A job that runs past five minutes is stopped.
 */
type DiagramJob =
  | { state: "running" }
  | { state: "done"; path: string; source: string; model: string }
  | { state: "failed"; error: string };
const diagramJobs = new Map<string, DiagramJob>();
const DIAGRAM_TIMEOUT_MS = 5 * 60_000;

async function runDiagramJob(
  project: ProjectSummary,
  tree: TreeTarget,
  kind: DiagramKind,
  userId: string,
): Promise<DiagramJob> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DIAGRAM_TIMEOUT_MS);
  try {
    const outcome = await agentTurns.generateFromCodebase({
      projectId: project.id,
      userId,
      stack: project.stack,
      ask: diagramAsk(kind),
      signal: controller.signal,
    });
    const source = extractMermaid(outcome.text, kind);
    const path = DIAGRAM_FILES[kind];
    const change = await workspaceFiles.write(tree, path, source);
    await announceFileChange(tree, path, change);
    return { state: "done", path, source, model: outcome.model };
  } catch (error) {
    if (controller.signal.aborted) {
      return { state: "failed", error: "Generating the diagram took too long and was stopped." };
    }
    app.log.warn({ err: error }, "diagram generation failed");
    return { state: "failed", error: error instanceof Error ? error.message : "Could not generate the diagram." };
  } finally {
    clearTimeout(timer);
  }
}

app.post<{ Params: { hash: string; kind: string } }>(
  "/api/projects/:hash/diagrams/:kind/generate",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    const { kind } = request.params;
    if (!isDiagramKind(kind)) return reply.code(400).send({ error: "that diagram cannot be generated yet" });
    const key = `${project.id}:${kind}`;
    if (diagramJobs.get(key)?.state === "running") {
      return reply.code(409).send({ error: "This diagram is already being generated." });
    }
    diagramJobs.set(key, { state: "running" });
    // Every viewer of the diagram, not just this tab, sees it start and end.
    const announceJob = () =>
      bus.publish({
        seq: null,
        projectId: project.id,
        threadId: null,
        event: { type: "resource.changed", projectId: project.id, resource: "diagrams", id: kind },
      });
    announceJob();
    void runDiagramJob(project, tree, kind, principal.userId).then((job) => {
      diagramJobs.set(key, job);
      announceJob();
    });
    return reply.code(202).send({ state: "running" });
  },
);

app.get<{ Params: { hash: string; kind: string } }>(
  "/api/projects/:hash/diagrams/:kind/generate",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!isDiagramKind(request.params.kind)) {
      return reply.code(400).send({ error: "that diagram cannot be generated yet" });
    }
    return diagramJobs.get(`${project.id}:${request.params.kind}`) ?? { state: "idle" };
  },
);

const FileCreate = z.object({
  path: z.string().min(1).max(1024),
  kind: z.enum(["file", "directory"]),
});

app.post<{ Params: { hash: string } }>("/api/projects/:hash/file", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (await refuseOverQuota(reply, project.id)) return reply;
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });

  const parsed = FileCreate.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "a path and a kind are required" });

  try {
    await workspaceFiles.create(tree, parsed.data.path, parsed.data.kind);
    const origin = await originOf(request);
    // A new directory holds nothing, so there is no file to announce.
    if (parsed.data.kind === "file") await announceFileChange(tree, parsed.data.path, "added", origin);
    void audit.record({
      projectId: project.id,
      userId: origin?.userId ?? null,
      clientId: origin?.clientId ?? null,
      action: parsed.data.kind === "file" ? "file.create" : "folder.create",
      targetType: parsed.data.kind,
      targetId: parsed.data.path,
      summary: `Created ${parsed.data.kind === "file" ? "" : "folder "}${parsed.data.path}`,
    });
    return reply.code(201).send({ path: parsed.data.path, kind: parsed.data.kind });
  } catch (error) {
    return fileFailure(error, reply);
  }
});

app.delete<{ Params: { hash: string }; Querystring: { path?: string } }>(
  "/api/projects/:hash/file",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!request.query.path) return reply.code(400).send({ error: "a path is required" });

    try {
      const removed = await workspaceFiles.remove(tree, request.query.path);
      if (!removed) return reply.code(404).send({ error: "file not found" });
      const origin = await originOf(request);
      await announceFileChange(tree, request.query.path, "deleted", origin);
      void audit.record({
        projectId: project.id,
        userId: origin?.userId ?? null,
        clientId: origin?.clientId ?? null,
        action: "file.delete",
        targetType: "file",
        targetId: request.query.path,
        summary: `Deleted ${request.query.path}`,
      });
      return { path: request.query.path, change: "deleted" };
    } catch (error) {
      return fileFailure(error, reply);
    }
  },
);

const FileMove = z.object({
  from: z.string().min(1).max(1024),
  to: z.string().min(1).max(1024),
});

app.patch<{ Params: { hash: string } }>("/api/projects/:hash/file", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });

  const parsed = FileMove.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "a from and a to path are required" });

  try {
    const moved = await workspaceFiles.move(tree, parsed.data.from, parsed.data.to);
    if (!moved) return reply.code(404).send({ error: "file not found" });
    // A move is a departure and an arrival to everyone else: the two events
    // that already exist say exactly that, so there is no third kind.
    const origin = await originOf(request);
    await announceFileChange(tree, parsed.data.from, "deleted", origin);
    await announceFileChange(tree, parsed.data.to, "added", origin);
    void audit.record({
      projectId: project.id,
      userId: origin?.userId ?? null,
      clientId: origin?.clientId ?? null,
      action: "file.move",
      targetType: "file",
      targetId: parsed.data.to,
      summary: `Moved ${parsed.data.from} to ${parsed.data.to}`,
      details: { from: parsed.data.from, to: parsed.data.to },
    });
    return { from: parsed.data.from, to: parsed.data.to };
  } catch (error) {
    return fileFailure(error, reply);
  }
});

// -- Settings ----------------------------------------------------------------

/**
 * A stored secret in the clear, or null when it cannot be had.
 *
 * Null covers all three ways that happens -- nothing stored, no `SECRET_KEY`
 * to decrypt with, and a value encrypted under a `SECRET_KEY` that has since
 * changed -- because every caller does the same thing with them: carry on
 * without the capability the secret would have granted.
 */
function decryptOrNull(encrypted: string | null): string | null {
  if (!encrypted || !config.SECRET_KEY) return null;
  try {
    return decryptSecret(encrypted, config.SECRET_KEY);
  } catch {
    return null;
  }
}

/** The token signing in with GitHub left, or null. */
async function githubLoginToken(userId: string): Promise<{ token: string } | null> {
  const [row] = await db
    .select({ oauth: users.accessTokenEncrypted })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const token = decryptOrNull(row?.oauth ?? null);
  return token ? { token } : null;
}

/**
 * The git accounts to act as this person with, oldest first, and last the
 * token their GitHub sign-in left.
 *
 * That order is the whole policy: a token the person deliberately saved is
 * the one they meant to grant, and the login token is a fallback that makes
 * GitHub work out of the box without anybody configuring anything.
 */
/**
 * The pull requests a message names, for its turn (`pull-mentions.ts`): read
 * from the project's `origin` with the sender's git account, else the
 * owner's. Null when there is no remote, no covering account, or none exists.
 */
async function pullRequestsFor(projectId: string, userId: string, numbers: number[]): Promise<string | null> {
  const url = await gitService.remoteUrl(projectId).catch(() => null);
  if (!url) return null;
  const [row] = await db
    .select({ ownerId: projects.userId, gitAccountId: projects.gitAccountId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const ctx = pullContextOf(url, [
    { sources: await gitAuthSources(userId), preferred: row?.ownerId === userId ? row.gitAccountId : null },
    ...(row && row.ownerId !== userId ? [{ sources: await gitAuthSources(row.ownerId), preferred: row.gitAccountId }] : []),
  ], hostFetch);
  if (!ctx) return null;
  const host = pullHost(ctx.provider);
  const described = (
    await Promise.all(
      numbers.map(async (number) => {
        try {
          const [pull, comments] = await Promise.all([host.get(ctx, number), host.comments(ctx, number).catch(() => [])]);
          return describePull(pull, comments);
        } catch {
          // `#3` may be an issue, or nothing: only pull requests are described.
          return null;
        }
      }),
    )
  ).filter((text): text is string => text !== null);
  return described.length > 0 ? pullRequestsBlock(ctx.repo, described) : null;
}

async function gitAuthSources(userId: string): Promise<(GitAuthSource & { name: string })[]> {
  const [saved, signIn] = await Promise.all([gitAccountStore.sources(userId), githubLoginToken(userId)]);
  if (!signIn) return saved;
  return [
    ...saved,
    {
      id: GITHUB_LOGIN_ACCOUNT,
      provider: "github",
      name: "GitHub sign-in",
      baseUrl: GITHUB_URL,
      login: null,
      token: () => signIn.token,
    },
  ];
}

/**
 * The model this account's turns use when nothing names one.
 *
 * The account's own choice, or the server's configured default when it has
 * made none. Resolved per call rather than cached: it is one indexed read, and
 * a stale answer here would bill a turn to a model the person had just changed
 * away from.
 */
async function defaultModelFor(userId: string): Promise<string> {
  const [row] = await db
    .select({ model: users.defaultModel })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.model || config.DEFAULT_MODEL;
}

/**
 * What a settings reply may say about a stored key: that there is one, and
 * its last four from `account_keys` -- read, never decrypted. The full
 * metadata is `GET /api/account/keys`.
 */
function describeKey(encrypted: string | null, last4: string | null | undefined): { configured: boolean; hint: string | null } {
  if (!encrypted) return { configured: false, hint: null };
  return { configured: true, hint: last4 ? `…${last4}` : null };
}

/**
 * Staging for one project: what is waiting, what to accept, what to drop.
 *
 * A staged file is not in the project. It sits outside every workspace root
 * until `attach_upload` -- or the attach route below -- places it, which is
 * what keeps a screenshot dropped into the chat out of `git status` and out
 * of the agent's reach until somebody means it to be there.
 */
app.get<{ Params: { hash: string } }>("/api/projects/:hash/uploads", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  return { uploads: await uploads.list(project.id) };
});

app.post<{ Params: { hash: string }; Querystring: { name?: string; type?: string } }>(
  "/api/projects/:hash/uploads",
  { bodyLimit: config.UPLOAD_MAX_BYTES },
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (await refuseOverQuota(reply, project.id)) return reply;

    if (!Buffer.isBuffer(request.body)) {
      return reply
        .code(415)
        .send({ error: "send the file as application/octet-stream" });
    }
    if (!request.query.name) return reply.code(400).send({ error: "a name is required" });

    try {
      const upload = await uploads.stage(
        project.id,
        request.query.name,
        request.query.type ?? "application/octet-stream",
        request.body,
      );
      return reply.code(201).send(await stagedWithText(project.id, upload));
    } catch (error) {
      return fileFailure(error, reply);
    }
  },
);

/**
 * A staged upload as the composer receives it: the record, and the text read
 * out of it, up to what one message could ever inline. The composer decides
 * how much of that the chosen model's window has room for; the rest is read
 * from the workspace copy (`UploadStore.materialize`).
 */
async function stagedWithText(
  projectId: string,
  upload: StagedUpload,
): Promise<{ upload: StagedUpload; text?: string; textTruncated?: boolean }> {
  const text = upload.extract ? await uploads.readText(projectId, upload.id) : null;
  if (!text) return { upload };
  const cut = text.length > MAX_INLINE_ATTACHMENT_CHARS;
  return { upload, text: cut ? text.slice(0, MAX_INLINE_ATTACHMENT_CHARS) : text, textTruncated: cut || upload.extract!.truncated };
}

const UploadLink = z.object({ url: z.string().min(1).max(4096) });

/**
 * A link, staged as an attachment: the server fetches it (`link-fetch.ts`,
 * public addresses only) and stages what came back -- a page, a PDF, a
 * spreadsheet -- so it is read the same way a dropped file is, by whichever
 * model answers. Throttled: each call is a request out of the harness.
 */
app.post<{ Params: { hash: string } }>(
  "/api/projects/:hash/uploads/link",
  { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (await refuseOverQuota(reply, project.id)) return reply;
    const parsed = UploadLink.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "a url is required" });

    // A video's page says nothing about the video: stage its details and
    // captions, and name the tool that shows the agent the picture.
    const video = videoLink(parsed.data.url);
    if (video) {
      try {
        const { info, transcript } = await videoReader.describe(video, AbortSignal.timeout(60_000));
        const text = [
          describeVideo(info),
          `This is a video. To see it, call the \`video_read\` tool with source ${info.url ?? video.url}.${transcript ? "" : " It has no captions; `video_read` can also transcribe its speech."}`,
          ...(transcript ? [`## Transcript\n\n${transcript}`] : []),
        ].join("\n\n");
        const slug = info.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60);
        const upload = await uploads.stage(project.id, `${info.platform}-${slug || info.id}.md`, "text/markdown", Buffer.from(text), { sourceUrl: info.url ?? video.url });
        return reply.code(201).send(await stagedWithText(project.id, upload));
      } catch (error) {
        if (!(error instanceof VideoError)) return fileFailure(error, reply);
        return reply.code(422).send({ error: `Could not read the video: ${error.message}` });
      }
    }

    let link;
    try {
      link = await fetchLink(parsed.data.url, { maxBytes: Math.min(config.UPLOAD_MAX_BYTES, 25 * 1024 * 1024) });
    } catch (error) {
      if (error instanceof LinkError) return reply.code(422).send({ error: `Could not read the link: ${error.message}` });
      throw error;
    }
    try {
      const upload = await uploads.stage(project.id, link.name, link.contentType, link.bytes, { sourceUrl: link.finalUrl });
      return reply.code(201).send(await stagedWithText(project.id, upload));
    } catch (error) {
      return fileFailure(error, reply);
    }
  },
);

/**
 * A staged attachment's bytes: the preview in the chat, and the download.
 *
 * The two modes are one route because they serve the same bytes, and they are
 * modes rather than a single behaviour because inline and attachment are
 * different risks:
 *
 * `?download=1` always answers `application/octet-stream`, which no browser
 * renders, so any attachment can be taken back out whatever it is. That is
 * what makes it safe to offer for every file.
 *
 * Inline is the narrow one, and is held to exactly what `/file/raw` is held
 * to: the type comes from `mediaTypeFor`, an extension allow-list, and
 * anything not on it is refused rather than guessed at. The uploader's own
 * `contentType` is deliberately ignored here -- it is a claim made by
 * whoever sent the file, and serving `text/html` inline on this origin on the
 * strength of it would be script execution in the app. `nosniff` stops the
 * browser overriding the type from the content, and the sandbox CSP puts the
 * response in an opaque origin with nothing it can fetch or run, which is
 * what makes an SVG safe to look at.
 */
app.get<{ Params: { hash: string; id: string }; Querystring: { download?: string } }>(
  "/api/projects/:hash/uploads/:id/content",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });

    const upload = await uploads.find(project.id, request.params.id);
    if (!upload) return reply.code(404).send({ error: "that upload is no longer staged" });

    const download = request.query.download === "1";
    // Read from the name, not from what the uploader said the type was.
    const mediaType = mediaTypeFor(upload.name);
    if (!download && !mediaType) {
      return reply.code(415).send({ error: "this attachment cannot be previewed" });
    }

    const file = await uploads.openStream(project.id, request.params.id, request.headers.range);
    if (!file) return reply.code(404).send({ error: "that upload is no longer staged" });
    if (file.range === "unsatisfiable") return unsatisfiable(reply, file.size);
    applyRange(reply, file.range, file.size);

    return reply
      .header("content-type", download ? "application/octet-stream" : mediaType!)
      .header("x-content-type-options", "nosniff")
      .header(
        "content-security-policy",
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      )
      .header("content-disposition", download ? contentDisposition(upload.name) : "inline")
      // Staging is per-user and expires; a cached copy would outlive it.
      .header("cache-control", "private, no-store")
      .send(file.stream);
  },
);

/**
 * The first page of a staged PDF or Word file as a small PNG, for the chat's
 * preview tile (`UploadStore.thumbnail`). Drawn by the server, so the page is
 * a picture and nothing in the document runs. 404 when it cannot be drawn;
 * the tile then shows the file's kind instead.
 */
app.get<{ Params: { hash: string; id: string } }>(
  "/api/projects/:hash/uploads/:id/thumbnail",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const png = await uploads.thumbnail(project.id, request.params.id);
    if (!png) return reply.code(404).send({ error: "no preview for this attachment" });
    return reply
      .header("content-type", "image/png")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      // The upload's own content never changes; the copy expires with the session's tab.
      .header("cache-control", "private, max-age=3600")
      .send(png);
  },
);

/**
 * A staged attachment as text, for previewing one that is not a picture.
 *
 * JSON rather than bytes, and that is the point: a text file served inline
 * from this origin is the thing `/content` refuses to do, so the text comes
 * back as a string the page puts in an element. Nothing is rendered as a
 * document, so a `.html` attachment is as safe to read here as a `.txt`.
 *
 * The NUL-byte test is the same one the editor uses on workspace files: it is
 * the practical answer to "is this text", and a file that fails it gets the
 * download rather than a page of mojibake.
 */
app.get<{ Params: { hash: string; id: string } }>(
  "/api/projects/:hash/uploads/:id/text",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });

    const upload = await uploads.find(project.id, request.params.id);
    if (!upload) return reply.code(404).send({ error: "that upload is no longer staged" });

    // A document's extracted text first: a PDF or a workbook previews as what
    // the model reads, which is the useful thing to check before sending.
    const extracted = upload.extract && upload.extract.kind !== "text" ? await uploads.readText(project.id, upload.id) : null;
    if (extracted) {
      const cut = extracted.length > UPLOAD_TEXT_PREVIEW_BYTES;
      return {
        name: upload.name,
        size: upload.size,
        text: cut ? extracted.slice(0, UPLOAD_TEXT_PREVIEW_BYTES) : extracted,
        truncated: cut || upload.extract!.truncated,
        summary: upload.extract!.summary,
      };
    }

    const file = await uploads.readBytes(project.id, request.params.id);
    if (!file) return reply.code(404).send({ error: "that upload is no longer staged" });
    if (file.bytes.subarray(0, 8000).includes(0)) {
      return reply.code(415).send({ error: "this attachment is not text" });
    }

    // Capped at the preview's own limit rather than the upload limit: a 40 MB
    // log is a download, not something to put in a dialog. The flag is what
    // lets the dialog say so instead of silently showing part of a file.
    const truncated = file.bytes.length > UPLOAD_TEXT_PREVIEW_BYTES;
    const bytes = truncated ? file.bytes.subarray(0, UPLOAD_TEXT_PREVIEW_BYTES) : file.bytes;

    return {
      name: upload.name,
      size: upload.size,
      text: bytes.toString("utf8"),
      truncated,
    };
  },
);

const UploadAttach = z.object({ path: z.string().max(1024).optional() });

/**
 * Moves a staged file into the workspace from the browser.
 *
 * The same operation `attach_upload` performs, exposed so a person can place
 * a file without asking the model to -- and so the two can never diverge,
 * since both call the one store method.
 */
app.post<{ Params: { hash: string; id: string } }>(
  "/api/projects/:hash/uploads/:id/attach",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });

    const parsed = UploadAttach.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "path must be a string" });

    try {
      const attached = await uploads.attach(project.id, request.params.id, parsed.data.path ?? "");
      // A person placed it, not the agent: their own tab knows it already.
      await announceFileChange(project.id, attached.path, "added", await originOf(request));
      return attached;
    } catch (error) {
      if (error instanceof UnknownUploadError) {
        return reply.code(404).send({ error: "that upload is no longer staged" });
      }
      if (error instanceof UploadConflictError) {
        return reply.code(409).send({ error: error.message });
      }
      return fileFailure(error, reply);
    }
  },
);

/** At most this many files come along when a Resources folder is dropped on the tree. */
const RESOURCE_COPY_MAX_FILES = 500;
/** And at most this many bytes, all told. */
const RESOURCE_COPY_MAX_BYTES = 512 * 1024 * 1024;

/**
 * The backend for a resource the caller is copying out, when they can see
 * that workspace; the reply is sent otherwise.
 */
async function resourceSource(
  request: { cookies: Record<string, string | undefined> },
  reply: FastifyReply,
  copy: ResourceCopy,
) {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal || !(await workspaceService.allows(copy.workspaceId, principal.userId, "workspace.view"))) {
    void reply.code(404).send({ error: "resource not found" });
    return null;
  }
  const backend = await resourceStores.backend(copy.workspaceId, copy.storeId);
  if (!backend) void reply.code(404).send({ error: "store not found" });
  return backend;
}

/** `name.ext`, else `name (1).ext`, `name (2).ext`... -- whichever is free first. */
async function freePath(tree: TreeTarget, dir: string, name: string): Promise<string> {
  const at = (n: string) => (dir ? `${dir}/${n}` : n);
  if (!(await workspaceFiles.has(tree, at(name)))) return at(name);
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 1; i < 1000; i++) {
    const candidate = at(`${stem} (${i})${ext}`);
    if (!(await workspaceFiles.has(tree, candidate))) return candidate;
  }
  throw new ConflictError(`${name} already exists`);
}

/**
 * A Resources file or folder copied into the project's tree: what dropping
 * it on a folder in the file panel does. Never overwrites -- a name already
 * taken becomes `name (1)` -- and a folder is copied whole, within limits.
 */
app.post<{ Params: { hash: string } }>("/api/projects/:hash/file/from-resource", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (await refuseOverQuota(reply, project.id)) return reply;
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });
  const parsed = ResourceCopy.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "a workspace, store and key are required" });
  const backend = await resourceSource(request, reply, parsed.data);
  if (!backend) return reply;

  try {
    const key = keyOf(parsed.data.key);
    const dir = (parsed.data.dir ?? "").replace(/^\/+|\/+$/g, "");
    if (dir) workspaceFiles.resolve(tree, dir);
    const kind = await backend.kindOf(key);
    if (!kind) return reply.code(404).send({ error: "resource not found" });

    const origin = await originOf(request);
    const target = await freePath(tree, dir, resourceName(key));
    const files =
      kind === "file"
        ? [{ key, path: target }]
        : (await backend.walk(key, RESOURCE_COPY_MAX_FILES)).map((f) => ({
            key: f.key,
            path: `${target}/${f.key.slice(key.length + 1)}`,
            size: f.size,
          }));
    if (files.length > RESOURCE_COPY_MAX_FILES) {
      return reply.code(413).send({ error: `that folder holds more than ${RESOURCE_COPY_MAX_FILES} files` });
    }
    if (kind === "folder" && files.length === 0) {
      await workspaceFiles.create(tree, target, "directory");
    }
    let total = 0;
    for (const f of files) {
      const read = await backend.read(f.key);
      if (!read) continue;
      const bytes = await readAll(read.stream, RESOURCE_COPY_MAX_BYTES - total);
      total += bytes.length;
      await workspaceFiles.createBytes(tree, f.path, bytes);
      await announceFileChange(tree, f.path, "added", origin);
    }
    void audit.record({
      projectId: project.id,
      userId: origin?.userId ?? null,
      clientId: origin?.clientId ?? null,
      action: "file.create",
      targetType: kind === "file" ? "file" : "directory",
      targetId: target,
      summary: `Copied ${resourceName(key)} from Resources to ${target}`,
    });
    return reply.code(201).send({ path: target, files: files.length });
  } catch (error) {
    if (error instanceof PathError || error instanceof ConflictError) return fileFailure(error, reply);
    return resourceFailure(error, reply);
  }
});

/**
 * A file dragged in from the desktop and dropped on a folder in the file
 * tree: written straight into the project, as `application/octet-stream`
 * with its name and the folder in the query string, the way the composer's
 * uploads are. Never overwrites -- a name already taken becomes `name (1)`.
 */
app.post<{ Params: { hash: string }; Querystring: { name?: string; dir?: string } }>(
  "/api/projects/:hash/file/upload",
  { bodyLimit: config.UPLOAD_MAX_BYTES },
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!Buffer.isBuffer(request.body)) {
      return reply.code(415).send({ error: "send the file as application/octet-stream" });
    }
    const name = (request.query.name ?? "").trim();
    if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      return reply.code(400).send({ error: "a file name is required" });
    }

    try {
      const dir = (request.query.dir ?? "").replace(/^\/+|\/+$/g, "");
      if (dir) workspaceFiles.resolve(tree, dir);
      const path = await freePath(tree, dir, name);
      await workspaceFiles.createBytes(tree, path, request.body);
      const origin = await originOf(request);
      await announceFileChange(tree, path, "added", origin);
      void audit.record({
        projectId: project.id,
        userId: origin?.userId ?? null,
        clientId: origin?.clientId ?? null,
        action: "file.create",
        targetType: "file",
        targetId: path,
        summary: `Uploaded ${path}`,
      });
      return reply.code(201).send({ path });
    } catch (error) {
      return fileFailure(error, reply);
    }
  },
);

/**
 * A Word or Excel document saved from the file editor: the whole file as
 * `application/octet-stream`, the path (and the version it was opened at)
 * in the query string. Overwrites, unlike the upload above -- but with
 * `ifVersion` only over the bytes that version names, so a document the
 * agent rewrote meanwhile is a 409 rather than lost.
 */
app.put<{ Params: { hash: string }; Querystring: { path?: string; ifVersion?: string } }>(
  "/api/projects/:hash/file/bytes",
  { bodyLimit: config.UPLOAD_MAX_BYTES },
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (await refuseOverQuota(reply, project.id)) return reply;
    const tree = await sessionTarget(request, project);
    if (!tree) return reply.code(404).send({ error: "session not found" });
    if (!Buffer.isBuffer(request.body)) {
      return reply.code(415).send({ error: "send the file as application/octet-stream" });
    }
    const path = request.query.path ?? "";
    if (!path) return reply.code(400).send({ error: "a path is required" });
    const ifVersion = request.query.ifVersion || undefined;

    const origin = await originOf(request);
    try {
      const change = await workspaceFiles.writeBytes(tree, path, request.body, ifVersion);
      await announceFileChange(tree, path, change, origin);
      void audit.record({
        projectId: project.id,
        userId: origin?.userId ?? null,
        clientId: origin?.clientId ?? null,
        action: change === "added" ? "file.create" : "file.write",
        targetType: "file",
        targetId: path,
        summary: change === "added" ? `Created ${path}` : `Edited ${path}`,
        coalesce: change === "modified",
      });
      return { path, change, version: contentVersion(request.body) };
    } catch (error) {
      if (error instanceof StaleWriteError) {
        void audit.record({
          projectId: project.id,
          userId: origin?.userId ?? null,
          clientId: origin?.clientId ?? null,
          action: "file.conflict",
          targetType: "file",
          targetId: path,
          summary: `Save of ${path} refused: changed elsewhere`,
        });
        return reply.code(409).send({
          error:
            error.content === null
              ? "This file was deleted elsewhere."
              : "This file was changed elsewhere since you opened it.",
          deleted: error.content === null,
          version: error.version,
        });
      }
      return fileFailure(error, reply);
    }
  },
);

const FileCopy = z.object({
  from: z.string().min(1).max(1024),
  /** The folder the copy goes into, "" for the root. */
  dir: z.string().max(1024).default(""),
});

/**
 * A file copied within the project: the tree's Copy, then Paste on a folder.
 * Never overwrites -- pasted beside itself, `a.txt` becomes `a (1).txt`.
 */
app.post<{ Params: { hash: string } }>("/api/projects/:hash/file/copy", async (request, reply) => {
  const project = await projectFor(request);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (await refuseOverQuota(reply, project.id)) return reply;
  const tree = await sessionTarget(request, project);
  if (!tree) return reply.code(404).send({ error: "session not found" });
  const parsed = FileCopy.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "a file and a folder are required" });

  try {
    const read = await workspaceFiles.readBytes(tree, parsed.data.from);
    if (read.kind === "missing") return reply.code(404).send({ error: "file not found" });
    if (read.kind === "directory") return reply.code(400).send({ error: "only files can be copied" });
    if (read.kind === "too_large") return reply.code(413).send({ error: `this file is ${read.size} bytes, too large to copy` });
    const bytes = await readAll(read.stream, read.size + 1);
    const dir = parsed.data.dir.replace(/^\/+|\/+$/g, "");
    if (dir) workspaceFiles.resolve(tree, dir);
    const name = parsed.data.from.split("/").pop()!;
    const path = await freePath(tree, dir, name);
    await workspaceFiles.createBytes(tree, path, bytes);
    const origin = await originOf(request);
    await announceFileChange(tree, path, "added", origin);
    void audit.record({
      projectId: project.id,
      userId: origin?.userId ?? null,
      clientId: origin?.clientId ?? null,
      action: "file.create",
      targetType: "file",
      targetId: path,
      summary: `Copied ${parsed.data.from} to ${path}`,
    });
    return reply.code(201).send({ path });
  } catch (error) {
    return fileFailure(error, reply);
  }
});

app.delete<{ Params: { hash: string; id: string } }>(
  "/api/projects/:hash/uploads/:id",
  async (request, reply) => {
    const project = await projectFor(request);
    if (!project) return reply.code(404).send({ error: "project not found" });

    const discarded = await uploads.discard(project.id, request.params.id);
    if (!discarded) return reply.code(404).send({ error: "that upload is no longer staged" });
    return reply.code(204).send();
  },
);

/**
 * The Dashboard's quota card: what this account's OpenRouter key has left.
 *
 * Read through the key itself, so it is exactly the figure OpenRouter would
 * bill against, and cached briefly per account: the Dashboard is opened far
 * more often than a balance changes, and OpenRouter rate-limits the key
 * endpoint. 404 with `no_key` is the one non-error: the card then says to
 * add a key rather than that something failed.
 */
const quotaCache = new Map<string, { at: number; quota: KeyQuota }>();
const QUOTA_TTL_MS = 60_000;

app.get("/api/account/openrouter/quota", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const cached = quotaCache.get(principal.userId);
  if (cached && Date.now() - cached.at < QUOTA_TTL_MS) return cached.quota;

  const [row] = await db
    .select({ openrouter: accountOpenRouterKey })
    .from(users)
    .where(eq(users.id, principal.userId))
    .limit(1);
  const apiKey = decryptOrNull(row?.openrouter ?? null);
  if (!apiKey) return reply.code(404).send({ error: "no_key" });
  keyUsage.touch(principal.userId, "openrouter");

  try {
    const quota = await keyQuota(apiKey, AbortSignal.timeout(10_000));
    quotaCache.set(principal.userId, { at: Date.now(), quota });
    return quota;
  } catch (error) {
    request.log.warn({ err: error }, "openrouter quota lookup failed");
    return reply.code(502).send({ error: "openrouter unavailable" });
  }
});

/**
 * The sidebar's three meters: how much of each harness's allowance is used.
 *
 * One request for all three rather than one each, and each provider fails
 * on its own -- a Codex that is not signed in does not blank the Claude
 * bar. Claude Code and Codex readings are the CLIs' own, through
 * `providerService.quotas` (`quotas.ts`), which caches them; OpenRouter's
 * figure comes through the same cache the Dashboard fills.
 */
app.get("/api/account/quotas", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  return sessionQuotasFor(principal.userId);
});

/**
 * The icon rail's meter: every Claude Code and Codex account and every
 * OpenRouter and AnonRouter key, each with its own reading
 * (`account-quotas.ts`). Key credits are kept a minute, as the card's are.
 */
const railCreditsCache = new Map<string, { at: number; value: KeyCredits }>();
app.get("/api/account/quotas/accounts", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  return accountQuotasFor(principal.userId, {
    profiles: (userId) => agentProfiles.list(userId),
    subscriptionQuota: (userId, provider, profile) =>
      provider === "antigravity" ? providerService.antigravityQuota(userId, profile, "cached") : providerService.quotas.get(userId, provider, profile),
    keys: (userId) => modelKeyStore.list(userId),
    hasLegacyOpenRouterKey: async (userId) => {
      const [row] = await db.select({ openrouter: users.openrouterKeyEncrypted }).from(users).where(eq(users.id, userId)).limit(1);
      return Boolean(row?.openrouter);
    },
    keyCredits: async (userId, keyId) => {
      const cacheKey = `${userId}:${keyId}`;
      const hit = railCreditsCache.get(cacheKey);
      if (hit && Date.now() - hit.at < QUOTA_TTL_MS) return hit.value;
      let source: { kind: "openrouter" | "anonrouter"; name: string | null; key: string | null } | null;
      if (keyId === "default") {
        const [row] = await db.select({ openrouter: accountOpenRouterKey }).from(users).where(eq(users.id, userId)).limit(1);
        source = { kind: "openrouter", name: null, key: decryptOrNull(row?.openrouter ?? null) };
      } else {
        source = await modelKeyStore.creditsKey(userId, keyId);
      }
      let value: KeyCredits;
      if (!source) value = { status: "unavailable", kind: "openrouter", keyName: null, error: "No such key." };
      else if (!source.key) value = { status: "no_key", kind: source.kind, keyName: source.name };
      else {
        try {
          value = await readKeyCredits(source.kind, source.key, source.name);
        } catch (error) {
          request.log.warn({ err: error, kind: source.kind }, "rail key credits lookup failed");
          value = { status: "unavailable", kind: source.kind, keyName: source.name, error: error instanceof Error ? error.message : String(error) };
        }
      }
      railCreditsCache.set(cacheKey, { at: Date.now(), value });
      return value;
    },
  });
});

/** One account's usage of each provider -- the Tasks board's auto-run checks it before starting. */
async function sessionQuotasFor(userId: string): Promise<SessionQuotas> {
  const checkedAt = new Date().toISOString();
  const failed = (provider: ProviderId, error: unknown): SessionQuota => {
    app.log.warn({ err: error, provider }, "session quota lookup failed");
    return { provider, status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  };

  const claude = providerService.quotas.get(userId, "claude");
  const codex = providerService.quotas.get(userId, "codex");

  const native = (async (): Promise<SessionQuota> => {
    const hit = quotaCache.get(userId);
    if (hit && Date.now() - hit.at < QUOTA_TTL_MS) {
      return { provider: "native", status: "ok", windows: openRouterWindows(hit.quota), checkedAt };
    }
    const [row] = await db
      .select({ openrouter: accountOpenRouterKey })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const apiKey = decryptOrNull(row?.openrouter ?? null);
    if (!apiKey) return { provider: "native", status: "no_auth" };
    keyUsage.touch(userId, "openrouter");
    try {
      const quota = await keyQuota(apiKey, AbortSignal.timeout(10_000));
      quotaCache.set(userId, { at: Date.now(), quota });
      return { provider: "native", status: "ok", windows: openRouterWindows(quota), checkedAt };
    } catch (error) {
      return failed("native", error);
    }
  })();

  // OMP turns are billed to the same OpenRouter key as the native loop, so
  // they share its windows.
  const openRouter = await native;
  const quotas: SessionQuotas = {
    claude: await claude,
    codex: await codex,
    native: openRouter,
    omp: { ...openRouter, provider: "omp" },
    // Read on its own route (`/api/account/quotas/antigravity`), with its own refresh rules.
    antigravity: { provider: "antigravity", status: "unavailable" },
  };
  return quotas;
}

app.get("/api/settings", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const [row] = await db
    .select({
      openrouter: users.openrouterKeyEncrypted,
      resend: users.resendKeyEncrypted,
      oauth: users.accessTokenEncrypted,
      defaultModel: users.defaultModel,
      defaultProvider: users.defaultProvider,
      agentPermissionMode: users.agentPermissionMode,
      contextHandoffPercent: users.contextHandoffPercent,
      summaryAgentProvider: users.summaryAgentProvider,
      summaryAgentModel: users.summaryAgentModel,
      sessionBranches: users.sessionBranches,
    })
    .from(users)
    .where(eq(users.id, principal.userId))
    .limit(1);
  const metas = await db
    .select({ provider: accountKeys.provider, last4: accountKeys.last4 })
    .from(accountKeys)
    .where(eq(accountKeys.userId, principal.userId));
  const github = (await gitAccountStore.list(principal.userId)).find((a) => a.provider === "github");
  const last4 = (provider: string) => metas.find((m) => m.provider === provider)?.last4;

  // Only ever whether a key is set and its last four characters. The values
  // themselves are decrypted where they are used and nowhere else.
  return {
    openrouter: describeKey(row?.openrouter ?? null, last4("openrouter")),
    resend: describeKey(row?.resend ?? null, last4("resend")),
    github: {
      ...describeKey(github ? "set" : null, github?.last4),
      // Whether the repository list will work without a token of its own,
      // which is the difference between "set one up" and "you already can".
      inheritedFromLogin: Boolean(decryptOrNull(row?.oauth ?? null)),
    },
    // Both, because the page has two things to say: which model is in force,
    // and whether that is a choice this account made or the server's own
    // default showing through.
    defaultModel: row?.defaultModel || config.DEFAULT_MODEL,
    chosenModel: row?.defaultModel ?? null,
    serverDefaultModel: config.DEFAULT_MODEL,
    defaultProvider: row?.defaultProvider ?? "native",
    agentPermissionMode: agentPermissionModeOf(row?.agentPermissionMode ?? null),
    // The percent in force, and whether it is this account's choice or the default.
    contextHandoffPercent: Math.round(handoffRatioOf(row?.contextHandoffPercent) * 100),
    contextHandoffChosen: isContextHandoffPercent(row?.contextHandoffPercent),
    // Who drafts commit messages in the Changes view; nulls follow the defaults.
    summaryAgent: { provider: row?.summaryAgentProvider ?? null, model: row?.summaryAgentModel ?? null },
    sessionBranches: row?.sessionBranches ?? false,
    encryptionAvailable: Boolean(config.SECRET_KEY),
  };
});

/** Whether each session this account starts gets a branch of its own. Sessions already open keep what they have. */
app.put("/api/settings/session-branches", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const parsed = z.object({ enabled: z.boolean() }).safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "enabled must be true or false" });
  await db.update(users).set({ sessionBranches: parsed.data.enabled }).where(eq(users.id, principal.userId));
  return { sessionBranches: parsed.data.enabled };
});

/** A stored mode, or Normal for an account that never chose (or a value from a newer build). */
function agentPermissionModeOf(stored: string | null): AgentPermissionMode {
  const parsed = AgentPermissionMode.safeParse(stored);
  return parsed.success ? parsed.data : DEFAULT_AGENT_PERMISSION_MODE;
}

const AgentPermissionBody = z.object({ mode: AgentPermissionMode });

/**
 * How much the agent may do before asking. Applies from the next question
 * on -- a running turn picks it up too -- except on a chat already set to
 * "Allow All" from its own prompt.
 */
app.put("/api/settings/agent-permission-mode", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = AgentPermissionBody.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "mode must be strict, normal or allow_all" });
  }

  await db
    .update(users)
    .set({ agentPermissionMode: parsed.data.mode })
    .where(eq(users.id, principal.userId));

  return { agentPermissionMode: parsed.data.mode };
});

const ContextHandoffBody = z.object({ percent: z.number().nullable() });

/**
 * When the server compacts this account's sessions between turns: a share
 * of the context window (`CONTEXT_HANDOFF_PERCENT_MIN`-`_MAX`, in steps of
 * `CONTEXT_HANDOFF_STEP`), or null for the default. Applies from the next
 * turn that ends.
 */
app.put("/api/settings/context-handoff", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = ContextHandoffBody.safeParse(request.body);
  const percent = parsed.success ? parsed.data.percent : undefined;
  if (percent === undefined || (percent !== null && !isContextHandoffPercent(percent))) {
    return reply.code(400).send({
      error: `percent must be null or a whole number from ${CONTEXT_HANDOFF_PERCENT_MIN} to ${CONTEXT_HANDOFF_PERCENT_MAX} in steps of ${CONTEXT_HANDOFF_STEP}`,
    });
  }

  await db.update(users).set({ contextHandoffPercent: percent }).where(eq(users.id, principal.userId));
  return {
    contextHandoffPercent: Math.round(handoffRatioOf(percent) * 100),
    contextHandoffChosen: percent !== null,
  };
});

const SummaryAgentBody = z.object({
  /** null follows the account's default model on the native loop. */
  provider: z.enum(["native", "claude", "codex"]).nullable(),
  /** null is the harness's own first model (or the account default, for native). */
  model: z.string().trim().min(1).max(200).nullable(),
});

/**
 * The summary agent: which harness and model draft a commit's summary and
 * description from its diff (the brain button in the Changes view).
 */
app.put("/api/settings/summary-agent", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const parsed = SummaryAgentBody.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "provider must be native, claude, codex or null" });
  const provider = parsed.data.provider;
  const model = provider ? parsed.data.model : null;
  await db
    .update(users)
    .set({ summaryAgentProvider: provider, summaryAgentModel: model })
    .where(eq(users.id, principal.userId));
  return { summaryAgent: { provider, model } };
});

// The account's own keys -- OpenRouter, Resend, GitHub -- and the older
// `PUT /api/settings/:provider` routes live in account-keys-routes.ts.

const DefaultModelBody = z.object({
  /** null clears the choice, so the server's own default applies again. */
  model: z.string().trim().min(1).max(200).nullable(),
});

/**
 * The account's default model.
 *
 * Not checked against the catalogue. That sounds like the careful thing to do
 * and is the wrong trade: the catalogue is a cached fetch from OpenRouter, so a
 * refresh that happened to be failing would start refusing models that work,
 * and a model that appeared this morning would be refused until the cache
 * turned over. The picker only ever offers real entries, and a bad id fails at
 * the one turn that uses it with OpenRouter's own message -- which is both
 * recoverable and more accurate than anything this could say.
 */
app.put("/api/settings/default-model", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = DefaultModelBody.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "a model id or null is required" });

  await db
    .update(users)
    .set({ defaultModel: parsed.data.model })
    .where(eq(users.id, principal.userId));

  return {
    defaultModel: parsed.data.model || config.DEFAULT_MODEL,
    chosenModel: parsed.data.model,
    serverDefaultModel: config.DEFAULT_MODEL,
  };
});

// -- Agent providers ---------------------------------------------------------

/**
 * The three provider cards: installed, signed in, how, and as whom (masked).
 * Probed through the CLIs themselves, cached briefly; `?fresh=1` after a
 * sign-in forces another look.
 */
app.get<{ Querystring: { fresh?: string } }>("/api/providers", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const subject = principal.userId;

  const [row] = await db
    .select({ defaultProvider: users.defaultProvider })
    .from(users)
    .where(eq(users.id, principal.userId))
    .limit(1);

  const providers = await providerService.health(subject, {
    fresh: request.query.fresh === "1",
  });
  return {
    // Antigravity's card only for its pilot user (plan11).
    providers: providerService.visibleCards(subject, providers, { admin: await serverAdminCheck(principal.userId) }),
    defaultProvider: row?.defaultProvider ?? "native",
    cliEnabled: cliProvidersEnabled(config),
    encryptionAvailable: Boolean(config.SECRET_KEY),
  };
});

/**
 * Looks for newly installed CLIs: PATH re-read from a login shell and every
 * cached probe dropped, so a Claude or Codex installed since the server
 * started is found without restarting it. Answers like `GET /api/providers`.
 */
app.post("/api/providers/refresh", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  const subject = principal.userId;

  const [row] = await db
    .select({ defaultProvider: users.defaultProvider })
    .from(users)
    .where(eq(users.id, principal.userId))
    .limit(1);

  const providers = await providerService.refresh(subject);
  return {
    providers: providerService.visibleCards(subject, providers, { admin: await serverAdminCheck(principal.userId) }),
    defaultProvider: row?.defaultProvider ?? "native",
    cliEnabled: cliProvidersEnabled(config),
    encryptionAvailable: Boolean(config.SECRET_KEY),
  };
});

/**
 * Settings -> AI providers -> Update harnesses: each vendor CLI's version
 * against its latest release. Server-wide, so a server admin's only.
 */
app.get("/api/admin/harness-versions", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  if (!(await serverAdminCheck(principal.userId))) {
    return reply.code(403).send({ error: "only an admin of the server can update harnesses" });
  }
  return { harnesses: await harnessUpdater.check(), busy: harnessUpdater.busy };
});

/**
 * Installs the latest Claude Code, Codex and Antigravity where newer than
 * what runs (harness-updates.ts), then drops every cached probe so the cards
 * show the new versions. Takes as long as the downloads; a second click
 * while one runs waits on the same update.
 */
app.post("/api/admin/harness-update", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });
  if (!(await serverAdminCheck(principal.userId))) {
    return reply.code(403).send({ error: "only an admin of the server can update harnesses" });
  }
  const results = await harnessUpdater.updateAll();
  for (const result of results) {
    if (result.outcome === "updated" || result.outcome === "failed") {
      console.log(JSON.stringify({ msg: "harness update", id: result.id, outcome: result.outcome, from: result.previous ?? null, to: result.installed, error: result.message }));
    }
  }
  if (results.some((r) => r.outcome === "updated")) await providerService.refresh(principal.userId);
  return { results };
});

/** Signs a CLI provider out: its credential directory emptied. */
app.delete<{ Params: { id: string } }>(
  "/api/providers/:id/credentials",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });

    const id = request.params.id;
    if (id !== "claude" && id !== "codex") return reply.code(404).send({ error: "unknown provider" });
    const subject = principal.userId;

    await providerService.signOut(subject, id);
    return reply.code(204).send();
  },
);

const DefaultProviderBody = z.object({
  /** null clears the choice, so the native loop applies again. */
  provider: ProviderId.nullable(),
});

app.put("/api/settings/default-provider", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const parsed = DefaultProviderBody.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "a provider id or null is required" });
  if (parsed.data.provider === "antigravity" && !providerService.antigravityEligible(principal.userId)) {
    return reply.code(400).send({ error: "a provider id or null is required" });
  }

  await db
    .update(users)
    .set({ defaultProvider: parsed.data.provider })
    .where(eq(users.id, principal.userId));

  return { defaultProvider: parsed.data.provider ?? "native" };
});

/**
 * OpenRouter's catalogue, for the model picker.
 *
 * Cached in memory: it changes daily at most, and the picker is opened far
 * more often than that. A failed fetch serves the last good list rather than
 * emptying the picker.
 */
if (!config.UCCH_NATIVE) app.post("/api/native-router/chat", { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal || request.headers["x-router-owner"] !== principal.userId) return reply.code(401).send();
  const keyId = request.headers["x-router-key"];
  const payload = z.object({ model: z.string().min(1), messages: z.array(z.unknown()), stream: z.literal(true) }).passthrough().safeParse(request.body);
  if (!payload.success || (keyId && !z.string().uuid().safeParse(keyId).success)) return reply.code(400).send();
  let source;
  if (typeof keyId === "string" && keyId) source = await modelKeyStore.use(principal.userId, keyId);
  else {
    const [row] = await db.select({ encrypted: accountOpenRouterKey }).from(users).where(eq(users.id, principal.userId)).limit(1);
    const key = decryptOrNull(row?.encrypted ?? null);
    if (key) {
      keyUsage.touch(principal.userId, "openrouter");
      source = { kind: "openrouter" as const, key };
    }
  }
  if (!source) return reply.code(422).send();
  const controller = new AbortController();
  reply.raw.once("close", () => controller.abort());
  const upstream = await fetch(baseUrlFor(source.kind) + "/chat/completions", {
    method: "POST", redirect: "error", signal: controller.signal,
    headers: { authorization: "Bearer " + source.key, "content-type": "application/json", "x-title": "UCCH" },
    body: JSON.stringify(payload.data),
  }).catch(() => null);
  if (!upstream?.ok || !upstream.body) {
    await upstream?.body?.cancel();
    return reply.code(502).send();
  }
  return reply.type("text/event-stream").header("cache-control", "no-store").send(Readable.from(upstream.body));
});

app.get("/api/models", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  if (request.headers["x-router-owner"] && request.headers["x-router-owner"] !== principal.userId) return reply.code(403).send();
  if (nativeRouter) {
    try {
      return await deviceModels();
    } catch {
      // Keep the offline picker usable for local harnesses.
      return { models: [], defaultKey: false, keys: [], catalogues: { openrouter: [], anonrouter: [] } };
    }
  }
  // The cache lives in `openrouter.ts` now: the agent needs the same
  // catalogue to read each model's window before deciding to compact, and
  // two caches would have meant two answers to the same question.
  // The account's default rather than the server's, so a new conversation
  // opens on the model chosen in Settings. This is the one place the composer
  // reads it from, which is why setting it there needs nothing else wired up.
  const defaultModel = await defaultModelFor(principal.userId);

  // The named keys, and each kind's catalogue once (not once per key): the
  // composer lists a key's models under the key's name. A catalogue that
  // cannot be reached is an empty list, not a failed picker.
  const [named, [own]] = await Promise.all([
    modelKeyStore.list(principal.userId),
    db
      .select({ has: sql<boolean>`${accountOpenRouterKey} is not null` })
      .from(users)
      .where(eq(users.id, principal.userId))
      .limit(1),
  ]);
  const keys = named.map((k) => ({ id: k.id, name: k.name, kind: k.kind }));
  const defaultKey = Boolean(own?.has);
  const anonrouter = named.some((k) => k.kind === "anonrouter")
    ? await anonCatalogue().catch((error: unknown) => {
        app.log.warn({ err: error }, "could not refresh the AnonRouter catalogue");
        return [];
      })
    : [];

  try {
    const models = await catalogue();
    return { models, defaultModel, defaultKey, keys, catalogues: { openrouter: models, anonrouter } };
  } catch (error) {
    app.log.warn({ err: error }, "could not refresh the model catalogue");
    const stale = cachedCatalogue();
    if (!stale) return reply.code(502).send({ error: "model catalogue unavailable" });
    return { models: stale, defaultModel, defaultKey, keys, catalogues: { openrouter: stale, anonrouter } };
  }
});

// -- Threads -----------------------------------------------------------------

app.get<{ Params: { hash: string } }>("/api/projects/:hash/threads", async (request, reply) => {
  const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
  if (!principal) return reply.code(401).send({ error: "unauthorized" });

  const project = await workspaceService.findByHash(request.params.hash, principal.userId);
  if (!project) return reply.code(404).send({ error: "project not found" });
  if (project.workspaceId) await purgeExpiredSessions(project.workspaceId);

  const rows = await db
    .select({
      id: threads.id,
      hash: threads.hash,
      title: threads.title,
      status: threads.status,
      provider: threads.provider,
      profileId: threads.profileId,
      baseBranch: threads.baseBranch,
      branch: threads.branch,
      worktreeState: threads.worktreeState,
      worktreeError: threads.worktreeError,
      settleState: threads.settleState,
      settleError: threads.settleError,
      settleConflicts: threads.settleConflicts,
      settleBaseBranch: threads.settleBaseBranch,
      mergeCommitSha: threads.mergeCommitSha,
      settledAt: threads.settledAt,
      treeHash: threads.treeHash,
      handoffFromThreadId: threads.handoffFromThreadId,
      // A subagent's session: listed so its page can open by hash, and left
      // out of every list a person picks sessions from.
      parentThreadId: threads.parentThreadId,
      // A project's Orchestrator and its staff, in a tab of their own.
      role: threads.role,
      orchestratorThreadId: threads.orchestratorThreadId,
      staffState: threads.staffState,
      pinned: threads.pinned,
      design: threads.design,
      archivedAt: threads.archivedAt,
      lastActivityAt: threads.lastActivityAt,
      createdByUserId: threads.createdByUserId,
      createdAt: threads.createdAt,
    })
    .from(threads)
    .where(eq(threads.projectId, project.id))
    .orderBy(desc(threads.createdAt));

  return { threads: rows };
});

/**
 * What settling a project session would involve, for its dialog: whether it
 * has work that settling merges (uncommitted edits or commits of its own),
 * and the base branch it would be merged into. Reads only.
 */
app.get<{ Params: { hash: string; sessionHash: string } }>(
  "/api/projects/:hash/sessions/:sessionHash/settle",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });

    const project = await workspaceService.findByHash(request.params.hash, principal.userId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (!ThreadHash.safeParse(request.params.sessionHash).success) {
      return reply.code(404).send({ error: "session not found" });
    }
    const [session] = await db
      .select(SESSION_COLUMNS)
      .from(threads)
      .where(and(eq(threads.hash, request.params.sessionHash), eq(threads.projectId, project.id)))
      .limit(1);
    if (!session) return reply.code(404).send({ error: "session not found" });

    const inspection = await sessionLifecycle.inspect(session);
    const settings = await settleSettingsOf(project.id);
    const baseBranch = await projectGit.baseFor(project.id, session.baseBranch, settings.baseBranch);
    // What its branch does not have yet; what already landed is nothing to merge.
    const waiting = SessionLanding.applies(session)
      ? (await projectGit.landing({ projectId: project.id, tree: sessionTree(config.WORKSPACE_ROOT, project.id, treeHashOf(session)), baseBranch })).waiting
      : inspection.dirty || inspection.unpushed > 0;
    return {
      changes: waiting,
      hasRemote: inspection.hasRemote,
      running: inspection.running || inspection.sharers.running,
      branch: session.branch,
      treeHash: session.branch ? treeHashOf(session) : null,
      baseBranch,
    };
  },
);

/**
 * Settles or removes a project session. By default it settles it: any
 * uncommitted edits are committed and its branch merged into the project's
 * base branch; the session is kept, marked settled. A conflict aborts the
 * merge and answers 409 with the conflicting files; so does anything that
 * stops the merge from starting (a dirty base checkout, a base that has
 * diverged from origin). With `?ifEmpty=1` it is
 * only removed when it has nothing in it -- what the web app asks when a
 * session is left -- and is otherwise left alone. With `?discard=1` it is
 * removed without committing or pushing: its changes are dropped.
 */
app.delete<{ Params: { hash: string; sessionHash: string }; Querystring: { ifEmpty?: string; discard?: string } }>(
  "/api/projects/:hash/sessions/:sessionHash",
  async (request, reply) => {
    const principal = await auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });

    const project = await workspaceService.findByHash(request.params.hash, principal.userId);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (!can(project.membership, "project.write")) {
      return reply.code(403).send({ error: "you cannot change this project" });
    }
    if (!ThreadHash.safeParse(request.params.sessionHash).success) {
      return reply.code(404).send({ error: "session not found" });
    }
    const [session] = await db
      .select(SESSION_COLUMNS)
      .from(threads)
      .where(and(eq(threads.hash, request.params.sessionHash), eq(threads.projectId, project.id)))
      .limit(1);
    if (!session) return reply.code(404).send({ error: "session not found" });
    const [{ role } = { role: null }] = await db.select({ role: threads.role }).from(threads).where(eq(threads.id, session.id)).limit(1);
    if (role === "orchestrator") {
      if (request.query.ifEmpty === "1") return { removed: false, pushed: null };
      return reply.code(409).send({ error: "a project keeps its Orchestrator; move the project to Archive instead" });
    }

    const record = (summary: string) =>
      audit
        .record({
          projectId: project.id,
          userId: principal.userId,
          clientId: clientIdOf(request),
          action: "session.remove",
          targetType: "session",
          targetId: session.hash,
          summary,
        })
        .catch((error) => app.log.error({ err: error }, "could not log a removed session"));

    try {
      if (request.query.ifEmpty === "1") {
        const removed = await sessionLifecycle.removeIfEmpty(session);
        return { removed, pushed: null };
      }
      if (request.query.discard === "1") {
        await sessionLifecycle.discard(session);
        await record(`Discarded “${session.title}” without committing its changes`);
        return { removed: true, pushed: null };
      }
      const result = await sessionLifecycle.settle(session);
      if (result.state === "removed") {
        await record(`Settled “${session.title}”`);
        return { removed: true, pushed: null, settled: true };
      }
      if (result.state === "failed") {
        await record(`Could not settle “${session.title}” into ${result.baseBranch}: ${result.error}`);
        return reply.code(409).send({
          error: result.error,
          settled: false,
          baseBranch: result.baseBranch,
          conflicts: result.conflicts,
          reason: result.reason,
        });
      }
      // A session in the project's own checkout had nothing to merge.
      const merged = Boolean(session.branch);
      await record(
        merged
          ? `Settled “${session.title}”: merged into ${result.baseBranch} at ${result.mergeCommitSha.slice(0, 7)}` +
              (result.pushed ? `, pushed` : "")
          : `Settled “${session.title}”`,
      );
      return {
        removed: false,
        settled: true,
        pushed: result.pushed ? result.baseBranch : null,
        pushError: result.pushError,
        baseBranch: result.baseBranch,
        mergeCommitSha: merged ? result.mergeCommitSha : null,
      };
    } catch (error) {
      if (
        error instanceof SessionBusyError ||
        error instanceof SessionUnsavedError ||
        error instanceof SettleRefusedError
      ) {
        return reply.code(409).send({ error: error.message });
      }
      throw error;
    }
  },
);

// -- Password login ----------------------------------------------------------

const Credentials = z.object({
  email: z.string().trim().max(320).refine((value) =>
    z.string().email().safeParse(value).success || /^[a-z0-9][a-z0-9_.-]{2,63}$/i.test(value)),
  // The bound a password can be set with; hashing is not free.
  password: z.string().min(1).max(1024),
});
const loginThrottle = new LoginThrottle();

app.post("/api/auth/login", {
  config: {
    // Per address: twenty tries a minute is far more than a person mistyping
    // and far less than a guesser, whether it aims at one account or sprays
    // one password across many. scrypt was the only brake before this.
    rateLimit: { max: 20, timeWindow: "1 minute" },
  },
}, async (request, reply) => {
  const parsed = Credentials.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "username or email and password are required" });
  }

  const wait = loginThrottle.retryAfter(parsed.data.email, clientIpOf(request));
  if (wait > 0) {
    return reply.code(429).header("retry-after", wait).send({ error: "too many attempts for this account; try again later" });
  }

  const userId = await auth.verifyCredentials(parsed.data.email, parsed.data.password);
  if (!userId) {
    loginThrottle.failed(parsed.data.email, clientIpOf(request));
    // One message for both "no such user" and "wrong password": distinguishing
    // them would let an unauthenticated caller enumerate registered addresses.
    return reply.code(401).send({ error: "invalid username, email or password" });
  }

  loginThrottle.succeeded(parsed.data.email, clientIpOf(request));
  // After the password, so a suspension says nothing about an address to
  // someone who does not know its password.
  if (await auth.isSuspended(userId)) return reply.code(403).send({ error: "this account is suspended; ask the server's admin to restore it" });
  const { pending } = await startSession(request, reply, userId);
  return { ok: true, userId, pending };
});

// -- GitHub OAuth ------------------------------------------------------------

app.get("/api/auth/github", async (request, reply) => {
  if (config.DEV_AUTH_BYPASS) return reply.redirect("/");
  // The first account is made with the setup code, not by whoever signs in first.
  if (firstSetup.required) return reply.redirect("/setup");

  // Without this, an unset client id is interpolated as the string
  // "undefined" and the user lands on a GitHub error page with no clue why.
  if (!config.GITHUB_CLIENT_ID || !config.GITHUB_CLIENT_SECRET) {
    return reply
      .code(503)
      .type("text/plain")
      .send("GitHub sign-in is not configured on this server. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, or sign in with email and password.");
  }

  const state = randomBytes(16).toString("base64url");
  reply.setCookie(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: secureFor(request),
    path: "/",
    maxAge: 600,
  });

  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", config.GITHUB_CLIENT_ID);
  url.searchParams.set("redirect_uri", `${publicOrigin()}/api/auth/github/callback`);
  // `repo` is required to clone and push private repositories, which is the
  // whole point of the harness.
  // `read:org` only when sign-in depends on organisation membership, which
  // GitHub will not report for a private membership without it.
  url.searchParams.set("scope", config.GITHUB_ALLOWED_ORGS.length ? "repo read:user read:org" : "repo read:user");
  url.searchParams.set("state", state);
  return reply.redirect(url.toString());
});

app.get<{ Querystring: { code?: string; state?: string } }>(
  "/api/auth/github/callback",
  async (request, reply) => {
    if (firstSetup.required) return reply.redirect("/setup");
    const { code, state } = request.query;
    const expected = request.cookies[OAUTH_STATE_COOKIE];
    reply.clearCookie(OAUTH_STATE_COOKIE, { path: "/" });

    // CSRF: without this check an attacker could complete the flow in the
    // victim's browser and bind their own GitHub account to it.
    if (!code || !state || !expected || state !== expected) {
      return reply.code(400).send({ error: "invalid oauth state" });
    }

    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_id: config.GITHUB_CLIENT_ID,
        client_secret: config.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: `${publicOrigin()}/api/auth/github/callback`,
      }),
    });

    const token = (await tokenResponse.json()) as { access_token?: string; error?: string };
    if (!token.access_token) {
      request.log.warn({ error: token.error }, "github token exchange failed");
      return reply.code(400).send({ error: "oauth exchange failed" });
    }

    const userResponse = await fetch("https://api.github.com/user", {
      headers: { authorization: `Bearer ${token.access_token}`, accept: "application/vnd.github+json" },
    });
    if (!userResponse.ok) return reply.code(400).send({ error: "could not read github profile" });

    const profile = (await userResponse.json()) as {
      id: number;
      login: string;
      name: string | null;
      avatar_url: string | null;
    };

    if (!config.SECRET_KEY) {
      return reply.code(500).send({ error: "SECRET_KEY is required to store GitHub credentials" });
    }

    const admitted = await admitGithubUser(
      { allowedUsers: config.GITHUB_ALLOWED_USERS, allowedOrgs: config.GITHUB_ALLOWED_ORGS },
      {
        login: profile.login,
        existing: await auth.hasGithubUser(String(profile.id)),
        isOrgMember: async (org) => {
          const response = await fetch(
            `https://api.github.com/user/memberships/orgs/${encodeURIComponent(org)}`,
            { headers: { authorization: `Bearer ${token.access_token}`, accept: "application/vnd.github+json" } },
          );
          if (!response.ok) return false;
          const membership = (await response.json()) as { state?: string };
          return membership.state === "active";
        },
      },
    );
    if (!admitted) {
      request.log.warn({ login: profile.login }, "github sign-in refused: not on the allowlist");
      return reply
        .code(403)
        .type("text/plain")
        .send("This GitHub account is not allowed to sign in here. Ask the operator to add it to GITHUB_ALLOWED_USERS or GITHUB_ALLOWED_ORGS.");
    }

    const userId = await auth.upsertGithubUser({
      githubId: String(profile.id),
      login: profile.login,
      name: profile.name,
      avatarUrl: profile.avatar_url,
      accessTokenEncrypted: encryptSecret(token.access_token, config.SECRET_KEY),
    });

    // An operator gets a Personal workspace; anyone else is asked to make
    // their first one when they land.
    if (await auth.isSuspended(userId)) {
      return reply.code(403).type("text/plain").send("This account is suspended. Ask the server's admin to restore it.");
    }
    if (await auth.getsPersonalWorkspace(userId)) await workspaceService.ensureDefault(userId);

    // A device the approval gate holds lands on the app, which sends it to
    // /approve-device.
    await startSession(request, reply, userId);
    return reply.redirect("/");
  },
);

app.post("/api/auth/logout", async (request, reply) => {
  const token = request.cookies[SESSION_COOKIE];
  if (token) await auth.revokeSession(token);
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
  return { ok: true };
});

// -- UCCH Connect: remote access, pairing, approving devices (plan9) --------

registerConnectRoutes(app, {
  connect,
  pairings,
  principal: (request) => auth.resolveSession(request.cookies[SESSION_COOKIE]),
  isAdmin: serverAdminCheck,
  auth: {
    createSession: (userId, scopes, device, options) => auth.createSession(userId, scopes, device, options),
    sessionIdOf: (token) => auth.sessionIdOf(token),
    approveDevice: (userId, match) => auth.approveDevice(userId, match),
    approvalStatus: (token) => auth.approvalStatus(token),
    revokeRemoteSessions: () => auth.revokeRemoteSessions(),
    isSuspended: (userId) => auth.isSuspended(userId),
    hasPassword: async (userId) => (await auth.passwordState(userId)).hasPassword,
  },
  stepUp: stepUpStore,
  setSessionCookie: (request, reply, token) => setSessionCookie(request, reply, token),
  sessionToken: (request) => request.cookies[SESSION_COOKIE],
  clientIp: (request) => clientIpOf(request),
  viaTunnel: (request) => viaTunnel(request),
  pairingOrigin: () => {
    const tunnelUrl = connect.tunnelUrl;
    if (tunnelUrl) return { origin: new URL(tunnelUrl).origin, reachableRemotely: true };
    const origin = webOrigin(config);
    const host = new URL(origin).hostname;
    const local = host === "localhost" || host.endsWith(".localhost") || /^127\.|^\[?::1\]?$/.test(host);
    return { origin, reachableRemotely: !local };
  },
  audit: async (entry) => {
    await audit.record({ projectId: null, clientId: null, ...entry });
  },
  notify: (userId, resource) => bus.publishToUser(userId, { type: "resource.changed", projectId: null, resource }),
});

tunnel.on("status", (status: { state: string; url: string | null; lastError: string | null }) => {
  if (status.state === "error" || status.state === "binary_missing") {
    app.log.warn({ state: status.state, error: status.lastError }, "UCCH Connect tunnel is not running");
  }
});

// -- WebSocket upgrade -------------------------------------------------------

app.server.on("upgrade", (request, socket, head) => {
  if (!hasLocalSecret(launchSecret, request.headers[LOCAL_SECRET_HEADER])) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  if (launchSecret) delete request.headers[LOCAL_SECRET_HEADER];
  // A preview host's upgrades (Vite HMR, say) belong to the dev server.
  if (preview.handleUpgrade(request, socket, head)) return;

  if (config.NODE_ENV === "development" && web?.handleDevUpgrade(request, socket, head)) return;

  // Editors' documents: the collab service's (collab-link.ts).
  if (collab?.handleUpgrade(request, socket, head)) return;

  const url = new URL(request.url ?? "/", "http://localhost");
  // Headless nodes (plan10 C1). Never on a DEV_AUTH_BYPASS server unless asked for.
  if (url.pathname === "/api/nodes/ws") {
    if (config.UCCH_NATIVE || (config.DEV_AUTH_BYPASS && !config.NODES_DEV_INSECURE)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nnodes are refused under DEV_AUTH_BYPASS; set NODES_DEV_INSECURE=1");
      socket.destroy();
      return;
    }
    nodeRegistry.handleUpgrade(request, socket, head);
    return;
  }
  // A server console (plan10 C8): the ticket was minted after admin, exec and step-up checks.
  if (nodeConsoles.handleUpgrade(request, socket, head)) return;
  // One browser tab, live, for the Browser view.
  if (url.pathname === "/browser-ws" && browserLive) return browserLive.handleUpgrade(request, socket, head);
  if (url.pathname !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  void gateway.handleUpgrade(request, socket, head);
});

function publicOrigin(): string {
  // A saved address may carry a port; the environment's is as it always was.
  return serverAddress.source === "saved" ? webOrigin(config) : `${config.PUBLIC_SCHEME}://${config.ROOT_DOMAIN}`;
}

// -- Boot --------------------------------------------------------------------

/**
 * The bypass principal is a real row, not a synthetic id: projects carry a
 * foreign key to `users`, so a fabricated user id would fail on first insert.
 */
if (localPrincipal) {
  await db
    .insert(users)
    .values({ id: DEV_USER_ID, githubId: config.UCCH_NATIVE ? null : "dev", login: config.UCCH_NATIVE ? "desktop" : "dev", name: config.UCCH_NATIVE ? "You" : "Local Developer", isServerAdmin: true })
    .onConflictDoUpdate({ target: users.id, set: { isServerAdmin: true } });
  if (config.DEV_AUTH_BYPASS) app.log.warn("DEV_AUTH_BYPASS is enabled: every connection is authenticated as the local dev user");
}

/**
 * The default account, so a fresh install has a way in before any GitHub App
 * is configured. Creation is skipped when the email already exists, so a
 * changed password is never reset by a restart. Not while first setup is due,
 * which makes this account itself, nor after it has made one.
 */
if (config.DEFAULT_USER_EMAIL && config.DEFAULT_USER_PASSWORD && !firstSetup.required && !serverAddress.setupDone) {
  const { id, created } = await auth.ensurePasswordUser({
    email: config.DEFAULT_USER_EMAIL,
    password: config.DEFAULT_USER_PASSWORD,
    login: config.DEFAULT_USER_EMAIL.split("@")[0]!,
    name: config.DEFAULT_USER_EMAIL.split("@")[0]!,
  });
  await workspaceService.ensureDefault(id);
  // The operator's account runs the server, whatever else changes.
  await db.update(users).set({ isServerAdmin: true }).where(eq(users.id, id));
  if (created) {
    app.log.warn(
      { email: config.DEFAULT_USER_EMAIL },
      "created the default account -- change its password before exposing this server",
    );
  }
}


let shuttingDown = false;
/** The most a shutdown takes: inside the container's 75 s, so it is this process that ends it and says why. */
const SHUTDOWN_LIMIT_MS = 60_000;
/** `crash` is the error it shuts down for: the exit code then says so, and the service manager starts it again. */
const shutdown = async (signal: string, crash?: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal, ...(crash ? { crash } : {}) }, "shutting down");
  boot.exited(crash ? { crash } : { signal });
  const code = crash ? 1 : 0;
  setTimeout(() => {
    app.log.error({ signal }, "the shutdown took too long; exiting");
    process.exit(code || 1);
  }, SHUTDOWN_LIMIT_MS).unref();
  await runSteps(
    [
      // First: a turn cut off below must not read as a task someone cancelled.
      ["session queues", () => Promise.race([sessionQueue.freeze(), new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref())])],
      // No new turns from here on (plan15 L3d): the queued ones wait for the next process.
      ["admission", () => turnScheduler.setAdmissionGate(() => false, () => "memory")],
      ["fleet", () => fleet.hold()],
      ["resources", () => resources.stop()],
      ["watchdog", () => watchdog.stop()],
      ["ports", () => portWatcher.stop()],
      ["preview tunnels", () => previewTunnels.close()],
      ["gateway", () => gateway.close()],
      ["event streams", () => eventStreams.closeAll()],
      ["engine", () => engine.worker.stop()],
      // After the engine: a command still in the queue can still queue a clone.
      ["clones", () => clones.worker.stop()],
      // Running turns get up to 20 s to reach a tool boundary before they are
      // killed below; the next boot closes them `interrupted` and continues them.
      ["turns", async () => {
        const drained = await agentTurns.drain(20_000);
        if (drained.running.length > 0) app.log.info({ threads: drained.running, atBoundary: drained.atBoundary }, "turns left to continue after the restart");
      }],
      // Every run in a session waits `restart`; the next boot carries it on (plan15 L3d).
      ["runs", () => runDriver.drain()],
      ["run driver", () => runDriver.stop()],
      // Shells do not survive the server that spawned them, and nor do CLI
      // turns: SIGTERM here, so the CLI records nothing and resumes the
      // unfinished turn next time, rather than the SIGINT the stop button sends.
      // Waits for their OMP bridge files to be deleted: they hold a key.
      ["terminals", () => terminals.closeAll()],
      ["remote chats", () => remoteChats.stopAll()],
      ["ssh", () => sshPool.closeAll()],
      ["file watcher", () => fileWatcher.closeAll()],
      // It goes on after the restart: the other side only waits.
      ["delegation", () => delegation.stop()],
      ["agents", () => agentTurns.killAll()],
      // After the turns: none of them can ask the code index anything now.
      ["code index", () => codeIndex.stop()],
      ["code index process", () => cbm.dispose()],
      ["bridges", () => bridgeLeases.close()],
      // After the turns, whose end is still told; what is unsent waits for the next process.
      ["webhooks", () => webhookService.stop()],
      // Saves the minute in progress, so a deploy loses none of it.
      ["metrics", () => metricsHistory.stop()],
      ["live browser", () => browserLive?.close()],
      // Before the server closes: the tunnel's child goes with the process.
      ["connect", () => connect.stop()],
      // Saves every session's cookies for the next start.
      ["browser", () => browser?.close()],
      // Their sockets are the server's: open, they would keep it from ever closing.
      ["nodes", () => nodeRegistry.close()],
      ["http", () => app.close()],
      ["web", () => web?.close()],
    ],
    (step, error) => app.log.error({ err: error, step }, "a shutdown step failed"),
  );
  process.exit(code);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// Longer than Traefik's idle timeout, so the proxy closes a pooled connection
// before Node does and never sends a request down a socket being torn down.
app.server.keepAliveTimeout = 65_000;
app.server.headersTimeout = 66_000;

if (config.UCCH_NATIVE) {
  await nativeFolders(app, db, config.WORKSPACE_ROOT, launchSecret, DEV_USER_ID,
    (workspace) => workspaceService.allows(workspace, DEV_USER_ID, "project.create"), projectWorkspaces);
  registerNativeImport(app, {
    scratch: join(dirname(config.WORKSPACE_ROOT), "native-import"),
    folder: async (hash) => {
      const [row] = await db.select({ id: projects.id, path: projectDevices.localPath, distro: projectDevices.wslDistro })
        .from(projects).innerJoin(projectDevices, eq(projectDevices.projectId, projects.id))
        .where(and(eq(projects.hash, hash), eq(projects.location, "native"), eq(projectDevices.nodeId, LOCAL_NODE_ID))).limit(1);
      return row ?? null;
    },
    busy: async (projectId) => (await db.select({ id: threads.id }).from(threads)
      .where(and(eq(threads.projectId, projectId), inArray(threads.status, ["running", "cancelling"]))).limit(1)).length > 0,
    author: async (projectId) => (await ownerCredentials(projectId)).author,
    remoteChanged: async (projectId, url) => {
      await workspaceService.setRepoUrl(projectId, url);
      await db.update(projects).set({ sessionBranches: true }).where(eq(projects.id, projectId));
    },
  });
  await db.update(workspaces).set({ name: "This computer" }).where(and(eq(workspaces.ownerUserId, DEV_USER_ID), eq(workspaces.name, "Personal")));
  const account = await nativeAccount(db, config.CREDS_ROOT, undefined, (owner) => {
    const before = deviceOwner;
    deviceOwner = owner;
    if (before && before !== owner) void delegation.signedOut().catch((error: unknown) => app.log.error({ err: error }, "could not end the cloud's work"));
  });
  app.get("/api/native/account", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return account();
  });
}
await app.listen({ port: config.PORT, host: config.HOST });

// The tunnel points at the listener, so it comes back only once that is up.
void connect.resume().then((refused) => {
  if (refused) app.log.warn({ reason: refused }, "UCCH Connect is configured but did not start");
});

// Beside the credential directories, owner only. If it cannot listen the
// server still runs, and bridge calls are refused rather than run unmetered.
await bridgeLeases
  .listen(BRIDGE_SOCKET)
  .catch((error: unknown) => app.log.warn({ err: error, path: BRIDGE_SOCKET }, "could not open the OMP bridge's scheduler socket"));
// Subagent runs a restart cut off: background ones continue on their own
// sessions (plan15 L3a), then the inbox is delivered.
await agentTurns.recoverSubagents();
await delegation.resume();
hostedChanged();
onShell("delegate-stop-all", () => void delegation.host.stopHere().catch((error: unknown) => app.log.error({ err: error }, "could not stop the cloud's work")));
await recoverDeliberations(db, store);

// What deleted work left behind before deleting cleaned up after itself:
// subagent sessions whose parent is gone, the CLIs' transcripts of projects
// that no longer exist, and the `.knowledge/` copies older versions put in
// every tree. In the background; each part on its own.
void (async () => {
  const orphans = await db
    .select({ id: threads.id })
    .from(threads)
    // Qualified by hand: Drizzle leaves a one-table select's columns bare, and
    // a bare `parent_thread_id` would bind to the subquery's own row.
    .where(sql`"threads"."parent_thread_id" is not null and not exists (select 1 from "threads" p where p."id" = "threads"."parent_thread_id")`);
  for (const orphan of orphans) await deleteThreadsCompletely(orphan.id);
  const live = new Set((await db.select({ id: projects.id }).from(projects)).map((row) => row.id));
  const transcripts = await removeOrphanCliFiles(config.CREDS_ROOT, config.WORKSPACE_ROOT, (id) => live.has(id));
  const copies = await knowledge.removeLegacyCopies();
  if (orphans.length || transcripts || copies) {
    app.log.info({ orphans: orphans.length, transcripts, copies }, "removed what deleted sessions and projects left behind");
  }
})().catch((error: unknown) => app.log.error({ err: error }, "could not clean up after deleted sessions"));

// A base branch that does not exist in the project's repository -- the old
// `"main"` default on a repository whose branch is `master`, or a clone that
// fell back to the remote's HEAD before the clone recorded which -- is
// replaced with the repository's own: origin's default, else the checked-out
// branch. One that exists is a choice, and is left alone. Reads git only.
void (async () => {
  const rows = await db.select({ id: projects.id, baseBranch: projects.defaultBranch }).from(projects);
  for (const row of rows) {
    // Routed: a project on a headless node is checked there (and skipped while it is offline).
    if (!(await routedExists(join(projectRoot(config.WORKSPACE_ROOT, row.id), ".git")).catch(() => false))) continue;
    try {
      if (await projectGit.branchExists(row.id, row.baseBranch)) continue;
      const detected = await projectGit.detectBaseBranch(row.id);
      if (!detected || detected === row.baseBranch) continue;
      await workspaceService.setProjectSettings(row.id, { baseBranch: detected });
      app.log.info({ projectId: row.id, from: row.baseBranch, to: detected }, "repaired a project's base branch");
    } catch (error) {
      app.log.warn({ err: error, projectId: row.id }, "could not check a project's base branch");
    }
  }
})();

// Knowledge text and graphs from before plan10 F1 move out of their rows
// into blobs beside the originals. Idempotent: a moved row is skipped.
void knowledge
  .migrateToBlobs()
  .then((moved) => {
    if (moved) app.log.info({ moved }, "moved knowledge text into blobs");
  })
  .catch((error: unknown) => app.log.warn({ err: error }, "could not move knowledge text into blobs"));

// Every project keeps its knowledge in `.agent/` (once `.ucch/`), and projects made before
// that did not get the folder at creation. Each turn fills it in too; this is
// for the projects nobody has opened a chat in. Checkouts only: a clone still
// queued must find its directory empty.
void (async () => {
  const rows = await db.select({ id: projects.id, name: projects.name }).from(projects);
  for (const row of rows) {
    const dir = join(config.WORKSPACE_ROOT, row.id);
    if (!(await routedExists(join(dir, ".git")).catch(() => false))) continue;
    await ensureProjectInfo(dir, (description) => renderDefaultInfo(row.name, description)).catch((err: unknown) =>
      app.log.warn({ err, projectId: row.id }, "could not write .agent/index.md"),
    );
    // What the app holds that predates the mirrors, or changed while the server was down.
    await todoMirror.flush(row.id);
    await notesMirror.flush(row.id);
  }
})().catch((err: unknown) => app.log.warn({ err }, ".agent backfill failed"));
app.log.info(
  {
    rootDomain: config.ROOT_DOMAIN,
    devAuthBypass: config.DEV_AUTH_BYPASS,
    devUser: config.DEV_AUTH_BYPASS ? DEV_USER_ID : undefined,
  },
  "ucch server ready",
);
if (firstSetup.code) {
  app.log.warn(`UCCH is not set up yet. Open this server in a browser and enter this setup code: ${firstSetup.code}`);
}
guard.ready();
