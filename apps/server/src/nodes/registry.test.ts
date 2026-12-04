import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { LinkChannel, memoryTransportPair, type Handlers } from "@ucch/node-link";
import { MAIN_TO_NODE, NODE_CLOSE_PROTOCOL, NODE_CLOSE_REVOKED, NODE_HEARTBEAT_MS, NODE_MISSED_HEARTBEATS, NODE_PROTOCOL, nodeAuthMessage, type NodeFrame } from "@ucch/protocol";
import { NODE_CLOSE_AUTH, NODE_CLOSE_TIMEOUT, NodeRegistry, type RegistryEvent } from "./registry.js";
import { JOIN_TOKEN_TTL_MS, MemoryNodeStore } from "./store.js";

function rawPublicKey(key: KeyObject): string {
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - 32)).toString("base64");
}

const until = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
};

let clock = 1_000_000;
const registries: NodeRegistry[] = [];

async function setup() {
  clock = 1_000_000;
  const store = new MemoryNodeStore(() => clock);
  const registry = new NodeRegistry({ store, mainVersion: "0.1.0", now: () => clock });
  registries.push(registry);
  const events: RegistryEvent[] = [];
  registry.on((e) => events.push(e));
  const { privateKey } = generateKeyPairSync("ed25519");
  const minted = (await store.createJoinToken({ name: "vps-1", availability: "always_on", labels: [], createdBy: "u1", ttlMs: JOIN_TOKEN_TTL_MS }))!;
  const node = (await store.joinWithToken(minted.token, { publicKey: rawPublicKey(privateKey), hostname: "vps-1", os: "linux", arch: "x64", version: "0.1.0", capabilities: [] }))!;
  store.addWorkspace("ws-1", { primaryNodeId: node.id, generation: 3 });
  return { store, registry, events, privateKey, nodeId: node.id };
}

/** A node's side of the handshake, by hand: what `apps/headless` link.ts does. */
function connect(
  registry: NodeRegistry,
  nodeId: string,
  key: KeyObject,
  options: { protocol?: number; tamper?: boolean; handlers?: Handlers } = {},
) {
  const [mainSide, nodeSide] = memoryTransportPair();
  const frames: NodeFrame[] = [];
  const closed: { code: number; reason: string }[] = [];
  const channel: LinkChannel = new LinkChannel(nodeSide, {
    serves: MAIN_TO_NODE,
    handlers: options.handlers ?? {},
    onFrame: (frame) => {
      frames.push(frame);
      if (frame.t === "challenge") {
        const sig = sign(null, nodeAuthMessage(frame.nonce, nodeId), key);
        if (options.tamper) sig[0] = sig[0]! ^ 0xff;
        channel.send({ t: "auth", nodeId, sig: sig.toString("base64") });
      }
    },
    onClose: (code, reason) => closed.push({ code, reason }),
  });
  registry.accept(mainSide);
  channel.send({ t: "hello", nodeId, protocol: (options.protocol ?? NODE_PROTOCOL) as typeof NODE_PROTOCOL, version: "0.1.0", os: "linux", arch: "x64", hostname: "vps-1", capabilities: ["fs"] });
  return { channel, frames, closed };
}

afterEach(() => {
  for (const r of registries.splice(0)) r.close();
});

describe("NodeRegistry handshake", () => {
  it("lets a joined node in after a signed challenge, and hands it its placements", async () => {
    const { registry, events, privateKey, nodeId } = await setup();
    const node = connect(registry, nodeId, privateKey, { handlers: { "node.restart": async () => ({}) } });
    await until(() => node.frames.some((f) => f.t === "ready"));
    const ready = node.frames.find((f) => f.t === "ready") as Extract<NodeFrame, { t: "ready" }>;
    expect(ready.placements).toEqual([{ workspaceId: "ws-1", role: "primary", generation: 3 }]);
    expect(events).toContainEqual({ type: "up", nodeId });
    expect(registry.isOnline(nodeId)).toBe(true);
    // Main can now call the node.
    await expect(registry.channel(nodeId)!.call("node.restart", {})).resolves.toEqual({});
  });

  it("refuses a bad signature, an unknown node and another protocol", async () => {
    const { registry, privateKey, nodeId } = await setup();
    const forged = connect(registry, nodeId, privateKey, { tamper: true });
    await until(() => forged.closed.length > 0);
    expect(forged.closed[0]!.code).toBe(NODE_CLOSE_AUTH);
    expect(registry.isOnline(nodeId)).toBe(false);

    const stranger = connect(registry, "no-such-node", privateKey);
    await until(() => stranger.closed.length > 0);
    expect(stranger.closed[0]!.code).toBe(NODE_CLOSE_REVOKED);

    const old = connect(registry, nodeId, privateKey, { protocol: 99 });
    await until(() => old.closed.length > 0);
    expect(old.closed[0]!.code).toBe(NODE_CLOSE_PROTOCOL);
  });

  it("calls nothing on main before auth", async () => {
    const { registry, nodeId } = await setup();
    const [mainSide, nodeSide] = memoryTransportPair();
    const closed: number[] = [];
    const channel = new LinkChannel(nodeSide, { onClose: (code) => closed.push(code) });
    registry.accept(mainSide);
    channel.send({ t: "auth", nodeId, sig: "AAAA" });
    await until(() => closed.length > 0);
    expect(closed[0]).toBe(NODE_CLOSE_AUTH);
  });

  it("revoking closes the link with 4401 and refuses the key from then on", async () => {
    const { registry, events, privateKey, nodeId } = await setup();
    const node = connect(registry, nodeId, privateKey);
    await until(() => registry.isOnline(nodeId));
    await registry.revoke(nodeId);
    await until(() => node.closed.length > 0);
    expect(node.closed[0]!.code).toBe(NODE_CLOSE_REVOKED);
    expect(events.some((e) => e.type === "down" && e.nodeId === nodeId)).toBe(true);

    const again = connect(registry, nodeId, privateKey);
    await until(() => again.closed.length > 0);
    expect(again.closed[0]!.code).toBe(NODE_CLOSE_REVOKED);
  });

  it("a newer connection replaces the older one", async () => {
    const { registry, privateKey, nodeId } = await setup();
    const first = connect(registry, nodeId, privateKey);
    await until(() => registry.isOnline(nodeId));
    const second = connect(registry, nodeId, privateKey);
    await until(() => first.closed.length > 0 && second.frames.some((f) => f.t === "ready"));
    expect(registry.isOnline(nodeId)).toBe(true);
  });
});

describe("NodeRegistry health", () => {
  it("records heartbeats and calls a silent node down after the missed-beat limit", async () => {
    const { registry, store, events, privateKey, nodeId } = await setup();
    const node = connect(registry, nodeId, privateKey);
    await until(() => registry.isOnline(nodeId));

    const metrics = { diskTotal: 100, diskFree: 60, memTotal: 8, memFree: 4, cpus: 2, load1: 0.5, runs: 0, inflight: 0, journalLag: {} };
    node.channel.heartbeat(metrics as never);
    await until(() => registry.state(nodeId)?.metrics !== null);
    expect(registry.state(nodeId)!.history).toHaveLength(1);
    expect((await store.getNode(nodeId))!.capacity).toMatchObject({ diskFree: 60 });

    clock += NODE_HEARTBEAT_MS * (NODE_MISSED_HEARTBEATS - 1);
    registry.checkHealth();
    expect(registry.isOnline(nodeId)).toBe(true);

    clock += NODE_HEARTBEAT_MS * 2;
    registry.checkHealth();
    await until(() => node.closed.length > 0);
    expect(node.closed[0]!.code).toBe(NODE_CLOSE_TIMEOUT);
    expect(registry.isOnline(nodeId)).toBe(false);
    expect(events.some((e) => e.type === "down")).toBe(true);
  });
});
