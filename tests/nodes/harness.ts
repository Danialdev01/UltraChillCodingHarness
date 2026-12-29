import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkChannel, memoryTransportPair } from "../../packages/node-link/src/index.js";
import { NODE_HEARTBEAT_MS, NODE_PROTOCOL, type NodeFrame } from "../../packages/protocol/src/index.js";
import { setStorageRouter } from "../../packages/workspace-fs/src/index.js";
import type { NodeConfig } from "../../apps/headless/src/config.js";
import { loadOrCreateIdentity, signBoxKey, signChallenge } from "../../apps/headless/src/identity.js";
import { CAPABILITIES, HeadlessNode, type HeadlessNodeOptions } from "../../apps/headless/src/node.js";
import { NodeRegistry } from "../../apps/server/src/nodes/registry.js";
import { RemoteRuns, setRemoteRuns } from "../../apps/server/src/nodes/remote-runs.js";
import { StorageResolver } from "../../apps/server/src/nodes/storage.js";
import { JOIN_TOKEN_TTL_MS, MemoryNodeStore } from "../../apps/server/src/nodes/store.js";
import { CredentialVault, MemoryVaultStore } from "../../apps/server/src/nodes/credential-vault.js";

/**
 * Main and N headless nodes in one process (plan10 implementation notes):
 * main's registry, store and storage router, and real `HeadlessNode`s with
 * temporary data folders, joined through the store and linked over memory
 * transports with the real signed handshake. No Docker, no sockets.
 */

export interface HarnessNode {
  id: string;
  name: string;
  node: HeadlessNode;
  dataDir: string;
  /** Drops the link, as a network split or a stopped container would. */
  disconnect(): void;
  /** Links again (the node's own reconnect). */
  connect(): Promise<void>;
}

export interface Harness {
  store: MemoryNodeStore;
  registry: NodeRegistry;
  resolver: StorageResolver;
  runs: RemoteRuns;
  /** Main's login vault over `credsRoot` (plan10 E). */
  vault: CredentialVault;
  vaultStore: MemoryVaultStore;
  /** Main's `WORKSPACE_ROOT`. */
  mainRoot: string;
  /** Main's `CREDS_ROOT`. */
  credsRoot: string;
  nodes: HarnessNode[];
  addNode(name: string, options?: HeadlessNodeOptions & { availability?: "always_on" | "intermittent" }): Promise<HarnessNode>;
  close(): Promise<void>;
}

async function waitUp(registry: NodeRegistry, nodeId: string): Promise<void> {
  while (!registry.isOnline(nodeId)) await new Promise((r) => setTimeout(r, 5));
}

export function configFor(dataDir: string, name: string): NodeConfig {
  return {
    mainUrl: "https://main.invalid",
    joinToken: null,
    name,
    dataDir,
    workspaceRoot: join(dataDir, "workspaces"),
    identityDir: join(dataDir, "identity"),
    credsCacheDir: join(dataDir, "creds-cache"),
    journalDir: join(dataDir, "journal"),
    stateDir: join(dataDir, "state"),
    runDir: join(dataDir, "run"),
    backupsDir: join(dataDir, "backups"),
    directUrl: null,
    maxRuns: 8,
    diskReserveBytes: 0,
    updateCommand: null,
    updater: false,
    allowEphemeralData: true,
  };
}

export async function createHarness(options: { now?: () => number; handlers?: ConstructorParameters<typeof NodeRegistry>[0]["handlers"]; detachMs?: number; fenceMs?: number } = {}): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "ucch-harness-"));
  const mainRoot = join(base, "main", "workspaces");
  await mkdir(mainRoot, { recursive: true });
  const credsRoot = join(base, "main", "creds");
  await mkdir(credsRoot, { recursive: true });
  const store = new MemoryNodeStore(options.now);
  const vaultStore = new MemoryVaultStore();
  const vault: CredentialVault = new CredentialVault({ credsRoot, store: vaultStore, boxKeyOf: (id) => registry.state(id)?.boxKey ?? null });
  let prepare: NonNullable<ConstructorParameters<typeof NodeRegistry>[0]["prepare"]> = async () => {};
  const registry: NodeRegistry = new NodeRegistry({
    prepare: (...args) => prepare(...args),
    store,
    mainVersion: "0.1.0",
    boxKey: vault.box.publicKey,
    ...(options.now ? { now: options.now } : {}),
    handlers: (nodeId) => ({ ...vault.handlers(nodeId), ...options.handlers?.(nodeId) }),
  });
  const resolver = new StorageResolver({ store, registry, workspaceRoot: mainRoot });
  resolver.install();
  const fences = async (nodeId: string) => (await store.fencedOn(nodeId)).map((workspaceId) => ({ workspaceId, ms: options.fenceMs ?? 25_000 }));
  const runs = new RemoteRuns({ registry, fenced: async (id) => Boolean((await store.placementOf(id))?.secondaryNodeId), ...(options.detachMs ? { detachMs: options.detachMs } : {}), ...(options.fenceMs ? { fenceMs: options.fenceMs } : {}) });
  prepare = async (nodeId, channel, features) => runs.reconcile(nodeId, channel, features, await fences(nodeId));
  setRemoteRuns(runs);
  const nodes: HarnessNode[] = [];

  const addNode: Harness["addNode"] = async (name, nodeOptions = {}) => {
    const dataDir = join(base, name);
    const config = configFor(dataDir, name);
    const node = new HeadlessNode(config, { log: () => {}, ...nodeOptions });
    for (const dir of [config.workspaceRoot, config.credsCacheDir, config.journalDir, config.stateDir, config.runDir, config.backupsDir]) await mkdir(dir, { recursive: true });
    await node.placements.load();
    const identity = await loadOrCreateIdentity(config.identityDir);
    node.identity = identity;
    const minted = (await store.createJoinToken({ name, availability: nodeOptions.availability ?? "always_on", labels: [], createdBy: "admin", ttlMs: JOIN_TOKEN_TTL_MS }))!;
    const row = (await store.joinWithToken(minted.token, { publicKey: identity.publicKey, hostname: name, os: "linux", arch: "x64", version: "0.1.0", capabilities: CAPABILITIES }))!;
    const handlers = node.handlers();
    let current: LinkChannel | null = null;

    const connect = () =>
      new Promise<void>((resolve, reject) => {
        // Direct attachment skips HeadlessNode.start and its heartbeat loop.
        // Keep real-time transfers connected. Tests with a manual clock control liveness.
        let beat: ReturnType<typeof setInterval> | undefined;
        const [mainSide, nodeSide] = memoryTransportPair();
        const channel: LinkChannel = new LinkChannel(nodeSide, {
          handlers,
          serves: node.serves,
          checkFence: (method, _p, generation, workspaceId) => node.placements.check(method, generation, workspaceId),
          maxConcurrent: 256,
          onFrame: (frame: NodeFrame) => {
            if (frame.t === "challenge") channel.send({ t: "auth", nodeId: row.id, sig: signChallenge(identity, frame.nonce, row.id) });
            else if (frame.t === "ready") {
              node.placements.replaceAll(frame.placements);
              node.mainBoxKey = frame.mainBoxKey ?? null;
              node.mainFeatures = frame.features ?? [];
              node.attach(channel);
              current = channel;
              if (!options.now) {
                beat = setInterval(() => void node.heartbeat(channel), NODE_HEARTBEAT_MS);
                beat.unref();
              }
              void node.creds.flushUnsent();
              // Up for main's callers only once it has reconciled what runs here.
              void waitUp(registry, row.id).then(resolve);
            }
          },
          onClose: (code, reason) => {
            clearInterval(beat);
            if (current === channel) node.attach(null);
            if (!current) reject(new Error(`refused: ${code} ${reason}`));
          },
        });
        registry.accept(mainSide);
        channel.send({ t: "hello", nodeId: row.id, protocol: NODE_PROTOCOL, version: "0.1.0", os: "linux", arch: "x64", hostname: name, capabilities: CAPABILITIES, boxKey: identity.box.publicKey, boxSig: signBoxKey(identity, row.id) });
      });

    await connect();
    const entry: HarnessNode = {
      id: row.id,
      name,
      node,
      dataDir,
      disconnect: () => {
        const c = current;
        current = null;
        c?.close(1006, "split");
      },
      connect: async () => {
        current = null;
        await connect();
      },
    };
    nodes.push(entry);
    return entry;
  };

  return {
    store,
    registry,
    resolver,
    runs,
    vault,
    vaultStore,
    mainRoot,
    credsRoot,
    nodes,
    addNode,
    async close() {
      setStorageRouter(null);
      setRemoteRuns(null);
      for (const n of nodes) {
        n.disconnect();
        await n.node.stop().catch(() => {});
      }
      registry.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}
