import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Handlers, LinkChannel } from "@ucch/node-link";
import { MAIN_TO_NODE, NODE_HEARTBEAT_MS } from "@ucch/protocol";
import { fsHandlers, watchHandlers } from "@ucch/workspace-fs";
import { BridgeRelay } from "./bridge-relay.js";
import type { NodeConfig } from "./config.js";
import { forgetNodeId, loadOrCreateIdentity, saveNodeId, type NodeIdentity } from "./identity.js";
import { NodeCredentials } from "./services/creds.js";
import { MainLink, NODE_VERSION } from "./link.js";
import { gitHandlers } from "./services/git.js";
import { backupHandlers } from "./services/backups.js";
import { journalHandlers } from "./services/journal.js";
import { createCpuSampler, readMetrics, nodeHandlers, UPDATE_TRIGGER } from "./services/metrics.js";
import { procHandlers, type CredentialMaterialiser } from "./services/proc.js";
import { ptyHandlers, type PtySpawn } from "./services/pty.js";
import { PlacementState } from "./state.js";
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

export const CAPABILITIES = ["fs", "git", "proc", "pty", "bridge", "metrics", "creds", "backup", "console", "journal"];

export class HeadlessNode {
  readonly placements: PlacementState;
  link: MainLink | null = null;
  private relay: BridgeRelay | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private proc: ReturnType<typeof procHandlers> | null = null;
  private readonly sampleCpu = createCpuSampler();
  private readonly log: (m: string) => void;
  /** The node's keys, loaded at start (or given by a test harness). */
  identity: NodeIdentity | null = null;
  /** Main's box key for this connection: write-backs are sealed for it. */
  mainBoxKey: string | null = null;
  readonly creds: NodeCredentials;

  constructor(
    readonly config: NodeConfig,
    private readonly options: HeadlessNodeOptions = {},
  ) {
    this.placements = new PlacementState(config.stateDir);
    this.log = options.log ?? ((m) => console.log(`[ucch-node] ${m}`));
    this.creds = new NodeCredentials({
      cacheDir: config.credsCacheDir,
      liveDir: join(config.runDir, "creds"),
      sessionsDir: join(config.stateDir, "cli-sessions"),
      root: config.workspaceRoot,
      box: () => this.identity?.box ?? null,
      mainBoxKey: () => this.mainBoxKey,
      channel: () => this.channel,
      log: this.log,
    });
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
      maxRuns: this.config.maxRuns,
      host: new HostProcessHost({ wrapArgv: this.wrapper() }),
      credentials: this.options.credentials ? this.options.credentials(this) : this.creds,
    }));
    return {
      ...fsHandlers(this.config.workspaceRoot, { ...(this.options.onFsChange ? { onChange: this.options.onFsChange } : {}) }),
      ...watches,
      ...gitHandlers(this.config.workspaceRoot),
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
    const identity = (this.identity = await loadOrCreateIdentity(this.config.identityDir));
    const handlers = this.handlers();
    this.link = new MainLink({
      mainUrl: this.config.mainUrl,
      name: this.config.name,
      identity,
      joinToken: this.config.joinToken,
      capabilities: CAPABILITIES,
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
        void this.heartbeat(channel);
      },
      onDown: () => this.log("lost the link to main; retrying"),
      onRevoked: async () => {
        await rm(join(this.config.runDir, "creds"), { recursive: true, force: true });
        await rm(this.config.credsCacheDir, { recursive: true, force: true });
        await mkdir(this.config.credsCacheDir, { recursive: true, mode: 0o700 });
        await forgetNodeId(this.config.identityDir);
      },
      log: this.log,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(this.options.minDelayMs !== undefined ? { minDelayMs: this.options.minDelayMs } : {}),
      ...(this.options.maxDelayMs !== undefined ? { maxDelayMs: this.options.maxDelayMs } : {}),
    });
    this.relay = new BridgeRelay(() => this.channel);
    await this.relay.listen(this.bridgeSocket);
    this.beat = setInterval(() => {
      const channel = this.channel;
      if (channel) void this.heartbeat(channel);
    }, NODE_HEARTBEAT_MS);
    this.beat.unref?.();
    await this.link.start();
  }

  async heartbeat(channel: LinkChannel): Promise<void> {
    channel.heartbeat(await readMetrics(this.config.workspaceRoot, {
      runs: this.proc?.running() ?? 0,
      inflight: channel.inflight,
      cpuPercent: this.sampleCpu(),
    }));
  }

  async stop(): Promise<void> {
    if (this.beat) clearInterval(this.beat);
    this.watches?.close();
    this.link?.stop();
    await this.relay?.close();
    await this.placements.flush();
  }
}
