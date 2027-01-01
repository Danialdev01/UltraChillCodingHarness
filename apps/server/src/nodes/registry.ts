import { createPublicKey, randomBytes, verify } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { LinkChannel, boxKeyMessage, type Handlers, type Transport } from "@ucch/node-link";
import {
  LOCAL_NODE_ID,
  NODE_FEATURES,
  NODE_CLOSE_AUTH,
  NODE_CLOSE_PROTOCOL,
  NODE_CLOSE_REPLACED,
  NODE_CLOSE_REVOKED,
  NODE_HEARTBEAT_MS,
  NODE_MISSED_HEARTBEATS,
  NODE_PROTOCOL,
  NODE_TO_MAIN,
  nodeAuthMessage,
  type NodeFrame,
  type NodeMethod,
  type NodeMetrics,
} from "@ucch/protocol";
import { LATENCY_BUCKETS, registry as metrics } from "../metrics.js";
import type { NodeRow, NodeStore } from "./store.js";

const linkRtt = metrics.histogram("ucch_node_link_rtt_seconds", "Round trip of a probe over a server's link.", LATENCY_BUCKETS, ["node"]);
const linkOutage = metrics.histogram("ucch_node_link_outage_seconds", "How long a server's link was away before it came back.", [0.5, 1, 2, 3, 5, 10, 30, 60, 120, 300, 600, 3600], ["node"]);
const linkDown = metrics.counter("ucch_node_link_down_total", "Server links that ended, by why.", ["node", "reason"]);
const linkBytes = metrics.counter("ucch_node_link_bytes_total", "Bytes over server links: on the wire, and the streams' own bytes.", ["node", "direction", "kind"]);

/**
 * Main's side of every node link (plan10 C1).
 *
 * A node connects to `/api/nodes/ws` and proves who it is:
 *
 *   node → hello{nodeId, protocol}   registry checks the node exists and may connect
 *   main → challenge{nonce}          32 fresh random bytes
 *   node → auth{sig}                 Ed25519 over (context, nodeId, nonce)
 *   main → ready{placements}         the node's workspaces and their generations
 *
 * Until `ready`, the node may call nothing. After it, the registry holds the
 * node's `LinkChannel` for the rest of main to call, watches its heartbeats,
 * and calls it down after `NODE_MISSED_HEARTBEATS` missed ones.
 */

export const NODE_CLOSE_TIMEOUT = 4408;
const HANDSHAKE_MS = 15_000;
const TOUCH_EVERY_MS = 60_000;
const RING = 360;

export interface NodeLiveState {
  channel: LinkChannel;
  since: number;
  lastBeat: number;
  metrics: NodeMetrics | null;
  history: { at: number; diskFree: number; memFree: number; load1: number }[];
  lastTouch: number;
  version: string;
  /** Round trip of the last probe the node answered, in ms; null from a node that answers none. */
  rttMs: number | null;
  /** The node's X25519 key, signed with its identity key: what logins are sealed for (plan10 E1). */
  boxKey: string | null;
  /** The optional parts of the protocol it has (`NODE_FEATURES`). */
  features: readonly string[];
  /** Whether it may be used: false while `prepare` runs. */
  ready: boolean;
}

export type RegistryEvent =
  | { type: "up"; nodeId: string }
  | { type: "down"; nodeId: string; reason: string }
  | { type: "metrics"; nodeId: string; metrics: NodeMetrics }
  | { type: "event"; nodeId: string; kind: string; payload: unknown };

/** The link before this one: when it went and why (kept while main runs). */
export interface LinkDrop {
  at: number;
  reason: LinkDropReason;
  detail: string;
}

/** Why a link ended, as a small fixed set: it labels a metric. */
export type LinkDropReason = "lost" | "silent" | "replaced" | "revoked" | "disabled" | "restarted" | "other";

export function dropReason(code: number): LinkDropReason {
  if (code === 1006) return "lost";
  if (code === NODE_CLOSE_TIMEOUT) return "silent";
  if (code === NODE_CLOSE_REPLACED) return "replaced";
  if (code === NODE_CLOSE_REVOKED) return "revoked";
  if (code === NODE_CLOSE_AUTH) return "disabled";
  if (code === 1000 || code === 1001 || code === 1005) return "restarted";
  return "other";
}

export interface NodeRegistryOptions {
  store: NodeStore;
  mainVersion: string;
  /** Main's X25519 key for this process: nodes seal write-backs for it (plan10 E2). */
  boxKey?: string;
  /** What nodes may call on main: the bridge relay, credential write-back and lease. */
  handlers?: (nodeId: string) => Handlers;
  /**
   * Runs once a node proved itself and before anything else may use it: main
   * ends what it does not know there (`RemoteRuns.reconcile`). A failure
   * drops the link, and the node connects again.
   */
  prepare?: (nodeId: string, channel: LinkChannel, features: readonly string[]) => Promise<void>;
  /** The optional parts of the protocol main offers; all of them when left out. */
  features?: () => readonly string[];
  now?: () => number;
  log?: (message: string) => void;
}

/** The public key main stored, as a key object. */
export function nodePublicKey(raw: string) {
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw, "base64")]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

/** Whether the node vouched for this box key with its identity key. */
export function verifyBoxKey(publicKey: string, nodeId: string, boxKey: string, sig: string): boolean {
  try {
    return verify(null, boxKeyMessage(nodeId, boxKey), nodePublicKey(publicKey), Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

export function verifyNodeSignature(publicKey: string, nonce: string, nodeId: string, sig: string): boolean {
  try {
    return verify(null, nodeAuthMessage(nonce, nodeId), nodePublicKey(publicKey), Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

function wsTransport(socket: WebSocket): Transport {
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    onMessage: (listener) => socket.on("message", (data) => listener(data.toString())),
    onClose: (listener) => socket.on("close", (code, reason) => listener(code, reason.toString())),
  };
}

export class NodeRegistry {
  private readonly live = new Map<string, NodeLiveState>();
  private readonly drops = new Map<string, LinkDrop>();
  private readonly listeners = new Set<(e: RegistryEvent) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  private readonly sweep: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private readonly log: (m: string) => void;

  constructor(private readonly options: NodeRegistryOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.sweep = setInterval(() => this.checkHealth(), NODE_HEARTBEAT_MS / 2);
    this.sweep.unref?.();
  }

  on(listener: (e: RegistryEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: RegistryEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (error) {
        this.log(`registry listener failed: ${String(error)}`);
      }
    }
  }

  /** Takes `/api/nodes/ws` upgrades; false for any other path. */
  handleUpgrade(request: IncomingMessage, socket: NodeJS.Socket & { destroy(): void }, head: Buffer): boolean {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/nodes/ws") return false;
    this.wss.handleUpgrade(request, socket as never, head, (ws) => this.accept(wsTransport(ws)));
    return true;
  }

  /** Runs the handshake on one connection. */
  accept(transport: Transport): void {
    const serves = new Set<NodeMethod>();
    // Empty until the node proves who it is; filled in on `auth`.
    const handlers: Handlers = {};
    let nodeId: string | null = null;
    let nonce: string | null = null;
    let node: NodeRow | null = null;
    let version = "";
    let boxKey: string | null = null;
    let authed = false;
    let answers = false;
    let features: readonly string[] = [];
    let probeSeq = 0;
    let probedAt = 0;
    const handshake = setTimeout(() => {
      if (!authed) channel.close(NODE_CLOSE_TIMEOUT, "handshake timed out");
    }, HANDSHAKE_MS);
    handshake.unref?.();

    const refuse = (code: number, reason: string) => {
      clearTimeout(handshake);
      channel.close(code, reason);
    };

    const channel: LinkChannel = new LinkChannel(transport, {
      serves,
      handlers,
      onFrame: (frame: NodeFrame) => {
        void (async () => {
          if (frame.t === "hello" && !nonce) {
            if (frame.protocol !== NODE_PROTOCOL) return refuse(NODE_CLOSE_PROTOCOL, `main speaks node protocol ${NODE_PROTOCOL}, this node ${frame.protocol}`);
            if (!frame.nodeId || frame.nodeId === LOCAL_NODE_ID) return refuse(NODE_CLOSE_AUTH, "join first");
            node = await this.options.store.getNode(frame.nodeId);
            if (!node || !node.publicKey) return refuse(NODE_CLOSE_REVOKED, "unknown node");
            if (node.status === "revoked") return refuse(NODE_CLOSE_REVOKED, "this node was revoked");
            if (node.status === "disabled" || node.status === "pending") return refuse(NODE_CLOSE_AUTH, `this node is ${node.status}`);
            // A desktop cannot pass as a server, nor a server as someone's desktop (plan14 §6).
            if ((frame.kind ?? "server") !== node.kind) return refuse(NODE_CLOSE_AUTH, `this node is registered as ${node.kind}`);
            nodeId = frame.nodeId;
            version = frame.version;
            // A desktop never runs main's processes and refuses `proc.*`, yet older apps announce `proc-attach`.
            features = node.kind === "personal" ? frame.capabilities.filter((name) => name !== NODE_FEATURES.procAttach) : frame.capabilities;
            answers = frame.capabilities.includes(NODE_FEATURES.ack);
            boxKey = frame.boxKey && frame.boxSig && verifyBoxKey(node.publicKey, frame.nodeId, frame.boxKey, frame.boxSig) ? frame.boxKey : null;
            nonce = randomBytes(32).toString("base64url");
            channel.send({ t: "challenge", nonce });
            await this.options.store.updateNode(nodeId, {
              version: frame.version,
              os: frame.os,
              arch: frame.arch,
              hostname: frame.hostname,
              capabilities: frame.capabilities,
              protocol: frame.protocol,
              ...(frame.appVersion ? { appVersion: frame.appVersion } : {}),
              ...(frame.shellVersion ? { shellVersion: frame.shellVersion } : {}),
            });
            return;
          }
          if (frame.t === "auth" && nonce && nodeId && node && !authed) {
            if (frame.nodeId !== nodeId || !verifyNodeSignature(node.publicKey!, nonce, nodeId, frame.sig)) return refuse(NODE_CLOSE_AUTH, "bad signature");
            authed = true;
            clearTimeout(handshake);
            for (const m of NODE_TO_MAIN) serves.add(m);
            Object.assign(handlers, this.options.handlers?.(nodeId) ?? {});
            const previous = this.live.get(nodeId);
            if (previous) previous.channel.close(NODE_CLOSE_REPLACED, "replaced by a newer connection");
            const now = this.now();
            this.live.set(nodeId, { channel, since: now, lastBeat: now, metrics: null, history: [], lastTouch: 0, version, rttMs: null, boxKey, features, ready: false });
            const dropped = this.drops.get(nodeId);
            if (dropped && dropped.reason !== "replaced") linkOutage.observe({ node: nodeId }, (now - dropped.at) / 1000);
            const placements = await this.options.store.placementsOn(nodeId);
            channel.send({ t: "ready", nodeId, name: node.name, placements, mainVersion: this.options.mainVersion, protocol: NODE_PROTOCOL, features: [...(this.options.features?.() ?? Object.values(NODE_FEATURES))], ...(this.options.boxKey ? { mainBoxKey: this.options.boxKey } : {}) });
            await this.options.store.touchNode(nodeId, { lastSeenAt: new Date(now) });
            await this.options.prepare?.(nodeId, channel, features);
            const state = this.live.get(nodeId);
            // It went, or a newer link took its place, while that ran.
            if (state?.channel !== channel) return;
            state.ready = true;
            this.log(`node ${node.name} (${nodeId}) connected`);
            this.emit({ type: "up", nodeId });
            return;
          }
          refuse(NODE_CLOSE_AUTH, `unexpected ${frame.t}`);
        })().catch((error: unknown) => refuse(1011, error instanceof Error ? error.message : "handshake failed"));
      },
      onHeartbeat: (metrics, at) => {
        if (!authed || !nodeId) return;
        const state = this.live.get(nodeId);
        if (!state || state.channel !== channel) return;
        const now = this.now();
        state.lastBeat = now;
        if (answers) {
          probedAt = performance.now();
          channel.probe(++probeSeq);
        }
        state.metrics = metrics;
        state.history.push({ at, diskFree: metrics.diskFree, memFree: metrics.memFree, load1: metrics.load1 });
        if (state.history.length > RING) state.history.shift();
        this.emit({ type: "metrics", nodeId, metrics });
        if (now - state.lastTouch >= TOUCH_EVERY_MS) {
          state.lastTouch = now;
          const { inflight: _i, journalLag: _j, ...capacity } = metrics;
          void this.options.store.touchNode(nodeId, { lastSeenAt: new Date(now), capacity }).catch(() => {});
        }
      },
      onProbeAck: (seq) => {
        const state = nodeId ? this.live.get(nodeId) : undefined;
        if (state?.channel !== channel || seq !== probeSeq) return;
        state.rttMs = performance.now() - probedAt;
        linkRtt.observe({ node: nodeId! }, state.rttMs / 1000);
      },
      onTraffic: (direction, wire, payload) => {
        if (!authed || !nodeId) return;
        linkBytes.inc({ node: nodeId, direction, kind: "wire" }, wire);
        if (payload) linkBytes.inc({ node: nodeId, direction, kind: "payload" }, payload);
      },
      onEvent: (kind, payload) => {
        if (authed && nodeId) this.emit({ type: "event", nodeId, kind, payload });
      },
      onClose: (code, reason) => {
        clearTimeout(handshake);
        if (!nodeId || !authed) return;
        linkDown.inc({ node: nodeId, reason: dropReason(code) });
        const state = this.live.get(nodeId);
        if (state?.channel !== channel) return;
        this.live.delete(nodeId);
        this.drops.set(nodeId, { at: this.now(), reason: dropReason(code), detail: reason || String(code) });
        const known = state.ready;
        this.log(`node ${nodeId} disconnected (${code}${reason ? `: ${reason}` : ""})`);
        void this.options.store.touchNode(nodeId, { lastSeenAt: new Date(this.now()) }).catch(() => {});
        // Never up for anyone else: nothing to call down.
        if (known) this.emit({ type: "down", nodeId, reason: reason || String(code) });
      },
      defaultDeadlineMs: 60_000,
    });
  }

  /** Calls down every node whose heartbeats stopped, even if its socket looks open. */
  checkHealth(): void {
    const limit = NODE_HEARTBEAT_MS * NODE_MISSED_HEARTBEATS;
    for (const [id, state] of this.live) {
      if (this.now() - state.lastBeat > limit) {
        this.log(`node ${id} missed ${NODE_MISSED_HEARTBEATS} heartbeats`);
        state.channel.close(NODE_CLOSE_TIMEOUT, "missed heartbeats");
      }
    }
  }

  channel(nodeId: string): LinkChannel | null {
    const state = this.live.get(nodeId);
    return state?.ready && state.channel.isOpen ? state.channel : null;
  }

  /** Whether the node, connected now, has an optional part of the protocol. */
  has(nodeId: string, feature: string): boolean {
    return this.live.get(nodeId)?.features.includes(feature) ?? false;
  }

  isOnline(nodeId: string): boolean {
    return nodeId === LOCAL_NODE_ID || this.channel(nodeId) !== null;
  }

  state(nodeId: string): Omit<NodeLiveState, "channel"> | null {
    const s = this.live.get(nodeId);
    if (!s) return null;
    const { channel: _c, ...rest } = s;
    return rest;
  }

  /** How this node's last link ended, since main started. */
  lastDrop(nodeId: string): LinkDrop | null {
    return this.drops.get(nodeId) ?? null;
  }

  online(): string[] {
    return [...this.live].filter(([, state]) => state.ready).map(([id]) => id);
  }

  /** Revokes a node for good: its socket closes with 4401 and its key is never accepted again. */
  async revoke(nodeId: string): Promise<void> {
    await this.options.store.updateNode(nodeId, { status: "revoked" });
    this.live.get(nodeId)?.channel.close(NODE_CLOSE_REVOKED, "revoked");
  }

  /** Disconnects without revoking: a disabled node keeps retrying until it is enabled. */
  disconnect(nodeId: string, reason: string): void {
    this.live.get(nodeId)?.channel.close(NODE_CLOSE_AUTH, reason);
  }

  close(): void {
    clearInterval(this.sweep);
    for (const state of this.live.values()) state.channel.close(1001, "main shutting down");
    this.wss.close();
  }
}
