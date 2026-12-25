import { sign } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Handlers, LinkChannel } from "@ucch/node-link";
import { MAIN_TO_NODE, NODE_HEARTBEAT_MS } from "@ucch/protocol";
import { fsHandlers, watchHandlers } from "@ucch/workspace-fs";
import { BridgeRelay } from "./bridge-relay.js";
import { DevDbRelay } from "./dev-db.js";
import { tcpHandlers } from "./services/tcp.js";
import { helloFields, isNative, type NodeConfig } from "./config.js";
import { fromShell, toShell } from "./shell-port.js";
import { forgetNodeId, loadOrCreateIdentity, saveNodeId, type NodeIdentity } from "./identity.js";
import { desktopLogin } from "./services/desktop-login.js";
import { NodeCredentials } from "./services/creds.js";
import { MainLink, NODE_VERSION } from "./link.js";
import { gitHandlers } from "./services/git.js";
import { backupHandlers } from "./services/backups.js";
import { journalHandlers } from "./services/journal.js";
import { createCpuSampler, readMetrics, nodeHandlers, UPDATE_TRIGGER } from "./services/metrics.js";
import { procHandlers, type CredentialMaterialiser } from "./services/proc.js";
import { ptyHandlers, type PtySpawn } from "./services/pty.js";
import { PlacementState } from "./state.js";
import { UsageOutbox, UsageUploader } from "./services/usage-outbox.js";
import { DeviceSyncLoop } from "./services/sync-loop.js";
import type { UsageDay } from "@ucch/protocol";
import { HostProcessHost } from "@ucch/providers";
import { probePriorityTools, unwrapped, wrapperFor, type ArgvWrapper } from "@ucch/providers/child-priority";

/**
 * A headless node (plan10 B): its services, the link to main, the bridge
 * relay and the heartbeat, put together.
 */

export interface HeadlessNodeOptions {
  /** Extra handlers: credentials, journal, backups (plan10 E, G, H). */
  extraHandlers?: (node: HeadlessNode) => Handlers;
  credentials?: (node: HeadlessNode) => CredentialMaterialiser;
  /** Called with every change the fs service made: the replication journal hooks in here. */
  onFsChange?: (change: { op: "put" | "rm" | "rename" | "mkdir"; path: string; to?: string }) => void;
  ptySpawn?: PtySpawn;
  log?: (message: string) => void;
  fetch?: typeof fetch;
  minDelayMs?: number;
  maxDelayMs?: number;
}

export const CAPABILITIES = ["fs", "git", "proc", "pty", "bridge", "metrics", "creds", "backup", "console", "journal", "project-placement", "tcp", "devdb"];

export class HeadlessNode {
  readonly placements: PlacementState;
  link: MainLink | null = null;
  private relay: BridgeRelay | null = null;
  private devDb: DevDbRelay | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private proc: ReturnType<typeof procHandlers> | null = null;
  private readonly sampleCpu = createCpuSampler();
  private readonly log: (m: string) => void;
  /** The node's keys, loaded at start (or given by a test harness). */
  identity: NodeIdentity | null = null;
  /** Main's box key for this connection: write-backs are sealed for it. */
  mainBoxKey: string | null = null;
  readonly creds: NodeCredentials;
  private closeLogins?: () => Promise<void>;
  /** Native usage roll-ups waiting for main (plan14 §4); only a personal node uploads. */
  readonly usage: UsageUploader;
  private closeUsage?: () => void;
  private usageSecret?: string;
  /** Sync mode's rounds, leases, outbox and chat queue (plan14 §3); only a personal node runs it. */
  readonly sync: DeviceSyncLoop;

  constructor(
    readonly config: NodeConfig,
    private readonly options: HeadlessNodeOptions = {},
  ) {
    this.placements = new PlacementState(config.stateDir);
    this.log = options.log ?? ((m) => console.log(`[ucch-node] ${m}`));
    this.creds = new NodeCredentials({
      cacheDir: config.credsCacheDir,
      personal: config.kind === "personal",
      retryAccount: (channel) => this.retryAccount(channel),
      liveDir: join(config.runDir, "creds"),
      sessionsDir: join(config.stateDir, "cli-sessions"),
      root: config.workspaceRoot,
      box: () => this.identity?.box ?? null,
      mainBoxKey: () => this.mainBoxKey,
      channel: () => this.channel,
      log: this.log,
    });
    this.usage = new UsageUploader(new UsageOutbox(join(config.stateDir, "usage-outbox.json"), { onChange: () => this.postLinkState() }), {
      upload: () => {
        const channel = this.channel;
        return channel && config.kind === "personal" ? (rows) => channel.call("usage.upload", { rows }) : null;
      },
      // Keyed by the device's own key: main cannot map a project key back to a project.
      rollUp: () => (this.identity ? { secret: (this.usageSecret ??= sign(null, Buffer.from("ucch usage project key"), this.identity.privateKey).toString("hex")) } : null),
      log: this.log,
    });
    this.sync = new DeviceSyncLoop({
      nodeId: () => this.link?.id ?? this.identity?.nodeId ?? null,
      stateDir: config.stateDir,
      // The local runner (the desktop's own server) takes these through the shell.
      onMessages: (threadId, messages) => toShell({ type: "sync-messages", threadId, messages }),
      onCancelTurn: (threadId, turnId) => toShell({ type: "sync-cancel-turn", threadId, turnId }),
      log: this.log,
    });
  }

  /** Starts the sync loop on a channel that just came up (personal devices only). */
  startSync(channel: LinkChannel): void {
    if (this.config.kind !== "personal") return;
    void this.sync.start((method, params) => channel.call(method as never, params as never));
  }

  /** Tells the desktop shell whether main is reachable and what waits to upload. */
  postLinkState(): void {
    if (this.config.kind !== "personal") return;
    const outbox = this.usage.outbox.status();
    toShell({ type: "link-state", online: this.channel !== null, queuedUsage: outbox.queued, outboxFull: outbox.full });
  }

  /** The local server's usage records for some days (`usage-days` from the shell). */
  async reportUsage(days: readonly UsageDay[]): Promise<void> {
    if (this.config.kind !== "personal") return;
    await this.usage.report(days);
  }

  /** Refuses to run on a container's throwaway layer: the node's data must survive a restart. */
  static async checkDataDir(config: NodeConfig): Promise<void> {
    if (config.allowEphemeralData) return;
    const [data, root] = await Promise.all([stat(config.dataDir).catch(() => null), stat("/").catch(() => null)]);
    if (data && root && data.dev === root.dev) {
      throw new Error(`${config.dataDir} is not a mounted volume: workspaces would be lost on restart. Mount one, or set ALLOW_EPHEMERAL_DATA=1.`);
    }
  }

  private attached: LinkChannel | null = null;

  /** The live link to main: the dialled one, or one attached in-process (tests, `tests/nodes/harness.ts`). */
  get channel(): LinkChannel | null {
    return this.attached ?? this.link?.channel ?? null;
  }

  /** Serves this node over a channel made elsewhere, without dialling main. */
  attach(channel: LinkChannel | null): void {
    this.attached = channel;
  }

  get bridgeSocket(): string {
    return join(this.config.runDir, "scheduler.sock");
  }

  private watches: ReturnType<typeof watchHandlers> | null = null;

  /** Agent CLIs and commands below main's own work here too: the same oom score and niceness (plan10 B5). */
  private wrap: ArgvWrapper | null = null;

  private wrapper(): ArgvWrapper {
    if (!this.wrap) {
      const priority = { oomScoreAdj: 800, nice: 10 };
      const probe = probePriorityTools(priority);
      this.wrap = probe.tools ? wrapperFor(probe.tools, priority) : unwrapped;
    }
    return this.wrap;
  }

  handlers(): Handlers {
    this.watches?.close();
    const watches = (this.watches = watchHandlers(this.config.workspaceRoot, { emit: (batch) => this.channel?.event("fs.changes", batch) }));
    const proc = (this.proc = procHandlers({
      root: this.config.workspaceRoot,
      runRoot: join(this.config.runDir, "runs"),
      bridgeSocket: this.bridgeSocket,
      // Main's scheduler holds agent runs to `maxRuns`. What starts here is
      // more than those -- an agent's commands, version checks -- so this is
      // only the stop on a runaway.
      maxRuns: Math.max(32, this.config.maxRuns * 8),
      host: new HostProcessHost({ wrapArgv: this.wrapper() }),
      credentials: this.options.credentials ? this.options.credentials(this) : this.creds,
    }));
    return {
      ...fsHandlers(this.config.workspaceRoot, { ...(this.options.onFsChange ? { onChange: this.options.onFsChange } : {}) }),
      ...watches,
      ...gitHandlers(this.config.workspaceRoot),
      ...tcpHandlers(this.config.workspaceRoot),
      ...proc,
      ...this.creds.handlers(),
      ...ptyHandlers({ root: this.config.workspaceRoot, consoleCwd: this.config.dataDir, paths: { root: this.config.workspaceRoot, bridge: this.bridgeSocket }, ...(this.options.ptySpawn ? { spawn: this.options.ptySpawn } : {}) }),
      ...backupHandlers(this.config.backupsDir),
      ...journalHandlers({ workspaceRoot: this.config.workspaceRoot, journalDir: this.config.journalDir, placements: this.placements }),
      ...nodeHandlers({
        version: NODE_VERSION,
        updateCommand: this.config.updateCommand,
        updateTrigger: this.config.updater ? join(this.config.runDir, UPDATE_TRIGGER) : null,
        restart: () => process.exit(0),
      }),
      ...this.options.extraHandlers?.(this),
    };
  }

  async start(): Promise<void> {
    for (const dir of [this.config.workspaceRoot, this.config.credsCacheDir, this.config.journalDir, this.config.stateDir, this.config.runDir, this.config.backupsDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    // Logins decrypted before a crash: nothing uses them now.
    await rm(join(this.config.runDir, "creds"), { recursive: true, force: true });
    await this.placements.load();
    const identity = (this.identity = await loadOrCreateIdentity(this.config.identityDir, this.config.injectedIdentity));
    if (this.config.kind === "personal") {
      this.closeLogins = desktopLogin(this.creds);
      await this.usage.outbox.load();
      await this.sync.load();
      this.closeUsage = fromShell((message) => {
        const m = message as { type?: string; days?: unknown; threadId?: unknown };
        if (m?.type === "usage-days" && Array.isArray(m.days)) void this.reportUsage(m.days as UsageDay[]).catch((e: unknown) => this.log(`usage roll-up: ${(e as Error).message}`));
        // A turn running here: file rounds every 2 s until it ends.
        if ((m?.type === "turn-start" || m?.type === "turn-end") && typeof m.threadId === "string") this.sync.setTurnActive(m.threadId, m.type === "turn-start");
      });
    }
    const handlers = this.handlers();
    this.link = new MainLink({
      mainUrl: this.config.mainUrl,
      name: this.config.name,
      identity,
      joinToken: this.config.joinToken,
      capabilities: CAPABILITIES,
      ...(isNative(this.config)
        ? {
            hello: helloFields(this.config),
            // The desktop shell listens on the utility-process port and updates before syncing (plan14 §6).
            onMainProtocol: (protocol: number) => toShell({ type: "main-protocol", protocol }),
          }
        : {}),
      channel: {
        handlers,
        serves: MAIN_TO_NODE,
        checkFence: (method, _params, generation, workspaceId) => this.placements.check(method, generation, workspaceId),
        maxConcurrent: 256,
      },
      onJoined: (nodeId) => saveNodeId(this.config.identityDir, nodeId),
      onReady: (info, channel) => {
        this.placements.replaceAll(info.placements);
        this.mainBoxKey = info.mainBoxKey;
        if (this.config.kind === "personal") {
          void this.syncAccount(channel);
          void this.usage.kick();
          this.startSync(channel);
          this.postLinkState();
        }
        void this.heartbeat(channel);
      },
      onDown: () => {
        this.log("lost the link to main; retrying");
        this.sync.stop();
        this.postLinkState();
      },
      onRevoked: async () => {
        await rm(join(this.config.runDir, "creds"), { recursive: true, force: true });
        await rm(this.config.credsCacheDir, { recursive: true, force: true });
        await mkdir(this.config.credsCacheDir, { recursive: true, mode: 0o700 });
        await forgetNodeId(this.config.identityDir);
        if (this.config.kind === "personal") toShell({ type: "device-revoked" });
      },
      log: this.log,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(this.options.minDelayMs !== undefined ? { minDelayMs: this.options.minDelayMs } : {}),
      ...(this.options.maxDelayMs !== undefined ? { maxDelayMs: this.options.maxDelayMs } : {}),
    });
    this.relay = new BridgeRelay(() => this.channel);
    await this.relay.listen(this.bridgeSocket);
    if (this.config.kind !== "personal") {
      this.devDb = new DevDbRelay(() => this.channel, this.log);
      await this.devDb.listen();
    }
    this.beat = setInterval(() => {
      const channel = this.channel;
      if (channel) void this.heartbeat(channel);
    }, NODE_HEARTBEAT_MS);
    this.beat.unref?.();
    await this.link.start();
  }

  private async syncAccount(channel: LinkChannel): Promise<void> {
    try {
      const defaults = await this.creds.accountDefaults(channel);
      if (this.channel === channel) toShell({ type: "device-account", defaults });
    } catch (error) {
      this.log("device account sync: " + (error as Error).message);
      this.retryAccount(channel);
    }
  }

  private accountRetry?: NodeJS.Timeout;
  private retryAccount(channel: LinkChannel): void {
    clearTimeout(this.accountRetry);
    this.accountRetry = setTimeout(() => {
      if (this.channel === channel) void this.syncAccount(channel);
    }, 60_000);
    this.accountRetry.unref();
  }

  async heartbeat(channel: LinkChannel): Promise<void> {
    channel.heartbeat(await readMetrics(this.config.workspaceRoot, {
      runs: this.proc?.running() ?? 0,
      maxRuns: this.config.maxRuns,
      inflight: channel.inflight,
      cpuPercent: this.sampleCpu(),
    }));
  }

  async stop(): Promise<void> {
    if (this.beat) clearInterval(this.beat);
    await this.closeLogins?.();
    this.closeUsage?.();
    this.usage.stop();
    this.sync.stop();
    await this.sync.flush();
    this.watches?.close();
    this.link?.stop();
    await this.relay?.close();
    await this.devDb?.close();
    await this.placements.flush();
  }
}
