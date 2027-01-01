import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkChannel, memoryTransportPair } from "../../packages/node-link/src/index.js";
import { MAIN_TO_NODE, NODE_FEATURES, PERSONAL_SERVES, type NodeMethod } from "../../packages/protocol/src/index.js";
import { loadOrCreateIdentity } from "../../apps/headless/src/identity.js";
import { MainLink, type MainLinkOptions } from "../../apps/headless/src/link.js";
import { CAPABILITIES, capabilitiesOf, HeadlessNode } from "../../apps/headless/src/node.js";
import { NodeRegistry, type NodeRegistryOptions } from "../../apps/server/src/nodes/registry.js";
import { RemoteRuns } from "../../apps/server/src/nodes/remote-runs.js";
import { MemoryNodeStore } from "../../apps/server/src/nodes/store.js";
import { faultLink, upgradeServer, type FaultLink } from "./fault-link.js";
import { configFor } from "./harness.js";

/** The node's own watch on its link (plan17 Phase 1), over real sockets through a proxy that misbehaves. */
describe("a node's link to main", () => {
  let dir: string;
  let registry: NodeRegistry;
  let store: MemoryNodeStore;
  let http: Awaited<ReturnType<typeof upgradeServer>>;
  let proxy: FaultLink;
  const links: MainLink[] = [];
  let id: string;
  let identity: Awaited<ReturnType<typeof loadOrCreateIdentity>>;
  let oldMain = false;

  const events: string[] = [];
  const start = async (options: Partial<MainLinkOptions> = {}) => {
    const link = new MainLink({
      mainUrl: proxy.url,
      name: "vps",
      identity: { ...identity, nodeId: id },
      joinToken: null,
      capabilities: ["ack"],
      channel: { handlers: {} },
      onJoined: async () => {},
      onReady: () => void events.push("up"),
      onDown: () => void events.push("down"),
      onRevoked: async () => void events.push("revoked"),
      minDelayMs: 20,
      maxDelayMs: 40,
      probeMs: 60,
      deadMs: 300,
      network: () => "same",
      ...options,
    });
    links.push(link);
    await link.start();
    await vi.waitFor(() => expect(link.channel).not.toBeNull(), 5_000);
    return link;
  };

  beforeEach(async () => {
    events.length = 0;
    oldMain = false;
    dir = await mkdtemp(join(tmpdir(), "ucch-link-"));
    store = new MemoryNodeStore();
    identity = await loadOrCreateIdentity(dir);
    const { token } = (await store.createJoinToken({ name: "vps", availability: "always_on", labels: [], createdBy: "a", ttlMs: 60_000 }))!;
    id = (await store.joinWithToken(token, { publicKey: identity.publicKey, hostname: "h", os: "linux", arch: "x64", version: "0", capabilities: [] }))!.id;
    registry = new NodeRegistry({
      store,
      mainVersion: "0",
      // As main does before it uses a node.
      prepare: (nodeId, channel, features) => new RemoteRuns({ registry }).reconcile(nodeId, channel, features, []),
    } satisfies NodeRegistryOptions);
    http = await upgradeServer((request, socket, head) => {
      if (!oldMain) return registry.handleUpgrade(request, socket as never, head);
      // A main from before plan17: it names no features and drops `probe` frames it does not know.
      const accept = registry.accept.bind(registry);
      registry.accept = (transport) =>
        accept({
          ...transport,
          send: (data) => {
            const frame = JSON.parse(data) as { t: string; features?: unknown };
            delete frame.features;
            if (frame.t !== "probe_ack" && frame.t !== "probe") transport.send(JSON.stringify(frame));
          },
        });
      registry.handleUpgrade(request, socket as never, head);
      registry.accept = accept;
    });
    proxy = await faultLink(http.port);
  });
  afterEach(async () => {
    for (const l of links.splice(0)) l.stop();
    registry.close();
    await proxy.close();
    await http.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("gives up a socket that is open but dead, and connects again when the network is back", async () => {
    const link = await start();
    proxy.freeze();
    const at = Date.now();
    await vi.waitFor(() => expect(events).toContain("down"), 3_000);
    expect(Date.now() - at).toBeGreaterThan(150);
    expect(Date.now() - at).toBeLessThan(1_500);
    proxy.restore();
    await vi.waitFor(() => expect(link.channel).not.toBeNull(), 3_000);
  });

  it("stays up on a quiet, healthy link, and measures it", async () => {
    const link = await start();
    await new Promise((r) => setTimeout(r, 900));
    expect(events).toEqual(["up"]);
    expect(link.rttMs).not.toBeNull();
    expect(link.provenAt).toBeGreaterThan(0);
  });

  it("watches an older main by WebSocket pongs", async () => {
    oldMain = true;
    const link = await start();
    await new Promise((r) => setTimeout(r, 700));
    expect(events).toEqual(["up"]);
    proxy.freeze();
    await vi.waitFor(() => expect(events).toEqual(["up", "down"]), 3_000);
    expect(link.channel).toBeNull();
  });

  it("checks at once when the network changes", async () => {
    let network = "wifi";
    // Far too patient to notice by itself within this test.
    await start({ probeMs: 200, deadMs: 60_000, network: () => network });
    proxy.freeze();
    network = "ethernet";
    await vi.waitFor(() => expect(events).toContain("down"), 6_000);
  });

  it("checks at once after sleep, on a clock that counts it", async () => {
    let skipped = 0;
    await start({ probeMs: 200, deadMs: 3_600_000, now: () => performance.now() + skipped });
    proxy.freeze();
    skipped = 20 * 60_000;
    await vi.waitFor(() => expect(events).toContain("down"), 6_000);
  });

  it("a check while waiting to retry connects now", async () => {
    const link = await start({ minDelayMs: 60_000, maxDelayMs: 60_000 });
    proxy.cut();
    await vi.waitFor(() => expect(events).toContain("down"));
    link.check();
    await vi.waitFor(() => expect(link.channel).not.toBeNull(), 2_000);
  });

  it("main notes how the link ended", async () => {
    await start();
    proxy.cut();
    await vi.waitFor(() => expect(registry.lastDrop(id)?.reason).toBe("lost"));
  });

  it.each([
    ["this version", () => capabilitiesOf("personal")],
    ["an older version, which announces proc-attach", () => CAPABILITIES],
  ])("connects a personal computer with %s, and keeps it connected", async (_name, capabilities) => {
    await store.updateNode(id, { kind: "personal" });
    const device = new HeadlessNode({ ...configFor(dir, "laptop"), kind: "personal" }, { log: () => {} });
    await start({ capabilities: capabilities(), hello: { kind: "personal" }, channel: { handlers: device.handlers(), serves: device.serves } });
    await vi.waitFor(() => expect(registry.isOnline(id)).toBe(true), 2_000);
    expect(registry.has(id, NODE_FEATURES.procAttach)).toBe(false);
    expect(registry.has(id, NODE_FEATURES.delegate)).toBe(true);
    expect(events).toEqual(["up"]);
    await device.stop();
  });
});

it("retries at most 10 s apart at first, then 30 s", () => {
  const top = (max: number) => MainLink.backoff(20, 1000, max, () => 1);
  expect(top(10_000)).toBe(10_000);
  expect(MainLink.backoff(20, 1000, undefined, () => 1)).toBe(30_000);
});

describe("a personal device", () => {
  it("refuses everything that would act on it, and starts nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-personal-"));
    const node = new HeadlessNode({ ...configFor(dir, "laptop"), kind: "personal" }, { log: () => {} });
    const [a, b] = memoryTransportPair();
    const main = new LinkChannel(a);
    const device = new LinkChannel(b, { handlers: node.handlers(), serves: node.serves });
    const refused = [...MAIN_TO_NODE].filter((m) => !PERSONAL_SERVES.has(m));
    expect(refused).toEqual(expect.arrayContaining(["proc.spawn", "pty.open", "git.exec", "fs.read", "fs.write", "tcp.connect", "creds.transcript"]));
    for (const method of refused) {
      await expect(main.call(method as NodeMethod, {} as never), method).rejects.toMatchObject({ code: "EUNSUPPORTED" });
    }
    await expect(main.call("node.info", {})).resolves.toBeDefined();
    expect(device.inflight).toBe(0);
    main.close();
    await node.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("a server still serves them", () => {
    const node = new HeadlessNode({ ...configFor("/tmp/none", "vps") }, { log: () => {} });
    expect(node.serves).toBe(MAIN_TO_NODE);
  });
});
