import { arch, hostname, networkInterfaces, platform, uptime } from "node:os";
import WebSocket from "ws";
import { LinkChannel, type ChannelOptions, type Transport } from "@ucch/node-link";
import { NODE_CLOSE_AUTH, NODE_CLOSE_PROTOCOL, NODE_CLOSE_REVOKED, NODE_FEATURES, NODE_LINK_DEAD_MS, NODE_PROBE_MS, NODE_PROTOCOL, NODE_RELEASE, type NodeFrame, type NodeOs } from "@ucch/protocol";
import { nodeSocketUrl } from "./config.js";
import { signBoxKey, signChallenge, type NodeIdentity } from "./identity.js";

/**
 * The node's connection to main (plan10 B2).
 *
 * First boot: `POST /api/nodes/join` with the one-time token and the public
 * key; main answers with the node's id. Every connect after that:
 *
 *   node → hello{nodeId}   main → challenge{nonce}
 *   node → auth{sig}       main → ready{placements}
 *
 * Then the link is a `LinkChannel` both ends call over. A dropped link is
 * retried with exponential backoff from 1 s, with jitter: at most 10 s apart
 * for the first 5 minutes, then 30 s. Close code 4401 means revoked: the node
 * stops for good until it is given a new token.
 *
 * The node also watches the link itself (plan17 Phase 1). Every 10 s it asks
 * main to answer, and after 25 s without an answer it gives the socket up:
 * after sleep or a change of network the system can hold a dead socket for
 * many minutes. An answer is a `probe_ack`, or, from a main that has none, a
 * WebSocket pong.
 */

export const NODE_VERSION = NODE_RELEASE;

export interface ReadyInfo {
  nodeId: string;
  name: string;
  placements: { workspaceId: string; role: "primary" | "secondary"; generation: number }[];
  /** Main's X25519 key for this connection's write-backs (plan10 E2). */
  mainBoxKey: string | null;
  features: readonly string[];
}

export interface MainLinkOptions {
  mainUrl: string;
  name: string;
  identity: NodeIdentity;
  joinToken: string | null;
  capabilities: string[];
  channel: Omit<ChannelOptions, "onFrame" | "onClose">;
  onJoined: (nodeId: string) => Promise<void>;
  onReady: (info: ReadyInfo, channel: LinkChannel) => void;
  onDown: () => void;
  onRevoked: () => Promise<void>;
  /** Main refused this node for now (it is disabled): it must not work on, though it keeps asking. */
  onRefused?: () => void;
  log?: (message: string) => void;
  /** Asks an admin to let this server in, when there is no token (`sign-in.ts`). Null: it was stopped meanwhile. */
  signIn?: () => Promise<{ nodeId: string; identity: NodeIdentity } | null>;
  /** Makes new keys, when main says these belong to a server it removed. */
  renewIdentity?: () => Promise<NodeIdentity>;
  /** Something went wrong with the link, in words for a person (`ucch-node status`). */
  onProblem?: (message: string) => void;
  fetch?: typeof fetch;
  /** What a desktop adds to its hello (plan14 §6): `personal`, and its app and shell versions. */
  hello?: { kind?: "server" | "personal"; appVersion?: string | null; shellVersion?: string | null };
  /** Main's protocol from its `ready` frame: a newer one means the desktop updates before syncing. */
  onMainProtocol?: (protocol: number) => void;
  /** Backoff bounds, for tests. */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** The watch's timings and clock, for tests. */
  probeMs?: number;
  deadMs?: number;
  now?: () => number;
  /** Names the machine's network addresses: a new answer means the network changed. */
  network?: () => string;
}

/** After this long without a link the retries slow down. */
const FAST_RETRY_MS = 5 * 60_000;
const FAST_RETRY_CAP_MS = 10_000;
/** A link that may be stale (the machine woke, the network changed) gets this long to answer. */
const RECHECK_MS = 3_000;

/** Milliseconds since boot. Counts time asleep, and no clock change moves it. */
export function bootMs(): number {
  return uptime() * 1000;
}

function networkSignature(): string {
  return Object.entries(networkInterfaces())
    .flatMap(([name, list]) => (list ?? []).filter((a) => !a.internal).map((a) => `${name}=${a.address}`))
    .sort()
    .join(",");
}

export class JoinError extends Error {}

export function nodeOs(): NodeOs {
  const p = platform();
  return p === "win32" ? "windows" : p === "darwin" ? "darwin" : "linux";
}

function wsTransport(socket: WebSocket): Transport {
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    onMessage: (listener) => socket.on("message", (data) => listener(data.toString())),
    onClose: (listener) => socket.on("close", (code, reason) => listener(code, reason.toString())),
  };
}

export class MainLink {
  private stopped = false;
  private socket: WebSocket | null = null;
  private current: LinkChannel | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nodeId: string | null;
  private readonly log: (m: string) => void;
  private readonly now: () => number;
  private watch: ReturnType<typeof setInterval> | null = null;
  private readonly probes = new Map<number, number>();
  private probeSeq = 0;
  private lastProbe = 0;
  /** Set while a link in doubt must answer sooner than usual. */
  private answerBy: number | null = null;
  private strong = false;
  private downSince: number;
  private proof = 0;
  /** Anything received: under a long transfer an answer may queue behind the bytes that prove as much. */
  private heard = 0;
  private rtt: number | null = null;
  private identity: NodeIdentity;

  constructor(private readonly options: MainLinkOptions) {
    this.identity = options.identity;
    this.nodeId = options.identity.nodeId;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? bootMs;
    this.downSince = this.now();
  }

  /**
   * When the last probe main answered was *sent*, on this machine's own clock
   * (`bootMs`): from then on main cannot be known to have been there.
   */
  get provenAt(): number {
    return this.proof;
  }

  get rttMs(): number | null {
    return this.rtt;
  }

  /**
   * The machine woke or its network changed: the link has 3 s to answer, and
   * a link that is waiting to retry does so now.
   */
  check(): void {
    if (this.stopped || !this.nodeId) return;
    if (this.channel) {
      this.sendProbe();
      this.answerBy = this.now() + RECHECK_MS;
      return;
    }
    this.attempt = 0;
    this.downSince = this.now();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.connect();
    } else this.socket?.terminate();
  }

  private sendProbe(): void {
    const channel = this.channel;
    if (!channel) return;
    const seq = ++this.probeSeq;
    this.lastProbe = this.now();
    this.probes.set(seq, this.lastProbe);
    if (this.probes.size > 16) this.probes.delete(this.probes.keys().next().value!);
    if (this.strong) channel.probe(seq);
    else {
      try {
        this.socket?.ping(String(seq));
      } catch {
        // The socket is closing: its close event follows.
      }
    }
  }

  private answered(seq: number): void {
    const sent = this.probes.get(seq);
    if (sent === undefined) return;
    this.probes.delete(seq);
    this.rtt = Math.max(0, this.now() - sent);
    this.proof = Math.max(this.proof, sent);
    if (this.answerBy !== null && sent >= this.answerBy - RECHECK_MS) this.answerBy = null;
  }

  /** Runs every second or so while the link is started. */
  private startWatch(): void {
    if (this.watch) return;
    const probeMs = this.options.probeMs ?? NODE_PROBE_MS;
    const deadMs = this.options.deadMs ?? NODE_LINK_DEAD_MS;
    const every = Math.min(1000, Math.max(5, probeMs / 4));
    const network = this.options.network ?? networkSignature;
    let last = this.now();
    let addresses = network();
    let lookedAt = last;
    this.watch = setInterval(() => {
      const now = this.now();
      const slept = now - last > every + 10_000;
      last = now;
      if (now - lookedAt >= Math.min(5_000, probeMs)) {
        lookedAt = now;
        const current = network();
        if (current !== addresses) {
          addresses = current;
          this.log("the network changed; checking the link to main");
          this.check();
          return;
        }
      }
      if (slept) {
        this.log("this machine was asleep; checking the link to main");
        this.check();
        return;
      }
      if (!this.channel) return;
      if (now - Math.max(this.proof, this.heard) > deadMs || (this.answerBy !== null && now > this.answerBy)) {
        this.log("main stopped answering; giving up this link");
        this.answerBy = null;
        this.socket?.terminate();
        return;
      }
      if (now - this.lastProbe >= probeMs) this.sendProbe();
    }, every);
    this.watch.unref?.();
  }

  get channel(): LinkChannel | null {
    return this.current?.isOpen ? this.current : null;
  }

  get id(): string | null {
    return this.nodeId;
  }

  async start(): Promise<void> {
    if (!this.nodeId && !(await this.join())) return;
    this.startWatch();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watch) clearInterval(this.watch);
    this.current?.close(1000, "node stopping");
    this.socket?.terminate();
  }

  /** The id main gives this node; null when it was stopped before an admin answered. */
  async join(): Promise<string | null> {
    const token = this.options.joinToken;
    if (!token && this.options.signIn) {
      const approved = await this.options.signIn();
      if (!approved || this.stopped) return null;
      const { nodeId } = approved;
      this.identity = approved.identity;
      this.nodeId = nodeId;
      await this.options.onJoined(nodeId);
      this.log(`approved; this server is ${nodeId}`);
      return nodeId;
    }
    if (!token) throw new JoinError("This node has not joined yet: set UCCH_JOIN_TOKEN to a token from Admin → Servers.");
    const ask = () => (this.options.fetch ?? fetch)(`${this.options.mainUrl}/api/nodes/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token,
        publicKey: this.identity.publicKey,
        name: this.options.name,
        hostname: hostname(),
        os: nodeOs(),
        arch: arch(),
        version: NODE_VERSION,
        capabilities: this.options.capabilities,
      }),
    });
    let res = await ask();
    if (res.status === 409 && this.options.renewIdentity) {
      this.identity = await this.options.renewIdentity();
      res = await ask();
    }
    const body = (await res.json().catch(() => ({}))) as { nodeId?: string; error?: string };
    if (!res.ok || !body.nodeId) throw new JoinError(`main refused the join: ${body.error ?? res.status}`);
    this.nodeId = body.nodeId;
    await this.options.onJoined(body.nodeId);
    this.log(`joined as ${body.nodeId}`);
    return body.nodeId;
  }

  private connect(): void {
    if (this.stopped || !this.nodeId) return;
    const nodeId = this.nodeId;
    const socket = new WebSocket(nodeSocketUrl(this.options.mainUrl), { handshakeTimeout: 15_000, maxPayload: 64 * 1024 * 1024 });
    this.socket = socket;
    let ready = false;
    // `handshakeTimeout` covers the upgrade only: a main that accepts and then says nothing is given up too.
    const silent = setTimeout(() => socket.terminate(), this.options.deadMs ?? NODE_LINK_DEAD_MS);
    silent.unref?.();

    const channel = new LinkChannel(wsTransport(socket), {
      ...this.options.channel,
      onFrame: (frame: NodeFrame) => {
        if (frame.t === "challenge") {
          channel.send({ t: "auth", nodeId, sig: signChallenge(this.identity, frame.nonce, nodeId) });
        } else if (frame.t === "ready") {
          ready = true;
          clearTimeout(silent);
          this.attempt = 0;
          this.probes.clear();
          this.answerBy = null;
          this.strong = frame.features?.includes(NODE_FEATURES.ack) ?? false;
          this.proof = this.lastProbe = this.now();
          this.current = channel;
          this.log(`connected to main as "${frame.name}"`);
          this.options.onReady({ nodeId: frame.nodeId, name: frame.name, placements: frame.placements, mainBoxKey: frame.mainBoxKey ?? null, features: frame.features ?? [] }, channel);
          if (frame.protocol !== undefined) this.options.onMainProtocol?.(frame.protocol);
        }
      },
      onProbeAck: (seq) => {
        if (this.current === channel) this.answered(seq);
      },
      onClose: (code, reason) => {
        clearTimeout(silent);
        if (this.current === channel) this.current = null;
        if (ready) {
          this.downSince = this.now();
          this.options.onDown();
        }
        if (code === NODE_CLOSE_REVOKED) {
          this.log("main revoked this node; stopping");
          this.stopped = true;
          void this.options.onRevoked();
          return;
        }
        if (code === NODE_CLOSE_AUTH) this.options.onRefused?.();
        if (!this.stopped && (reason || ready)) this.options.onProblem?.(reason ? `main closed the link: ${reason} (${code})` : `the link was lost (${code})`);
        if (code === NODE_CLOSE_PROTOCOL) this.log(`main speaks another protocol: ${reason}. Update this node.`);
        this.retry();
      },
    });

    socket.on("open", () => {
      channel.send({ t: "hello", nodeId, protocol: NODE_PROTOCOL, version: NODE_VERSION, os: nodeOs(), arch: arch(), hostname: hostname(), capabilities: this.options.capabilities, boxKey: this.identity.box.publicKey, boxSig: signBoxKey(this.identity, nodeId), ...helloExtras(this.options.hello) });
    });
    socket.on("message", () => {
      if (this.current === channel) this.heard = this.now();
    });
    socket.on("pong", (data: Buffer) => {
      if (this.current === channel && !this.strong) this.answered(Number(data.toString()));
    });
    socket.on("error", (e) => {
      this.log(`link error: ${e.message}`);
      this.options.onProblem?.(e.message);
    });
  }

  /** The next retry's delay: exponential from the minimum to the cap, with up to 30 % jitter. */
  static backoff(attempt: number, min = 1000, max = 30_000, random = Math.random): number {
    const base = Math.min(max, min * 2 ** attempt);
    return Math.round(base * (0.7 + 0.3 * random()));
  }

  private retry(): void {
    if (this.stopped) return;
    const delay = MainLink.backoff(this.attempt++, this.options.minDelayMs, this.options.maxDelayMs ?? (this.now() - this.downSince < FAST_RETRY_MS ? FAST_RETRY_CAP_MS : undefined));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }
}

/** The optional hello fields, only those that are set: a container's hello is unchanged. */
export function helloExtras(hello: MainLinkOptions["hello"]): { kind?: "server" | "personal"; appVersion?: string; shellVersion?: string } {
  if (!hello) return {};
  return {
    ...(hello.kind && hello.kind !== "server" ? { kind: hello.kind } : {}),
    ...(hello.appVersion ? { appVersion: hello.appVersion } : {}),
    ...(hello.shellVersion ? { shellVersion: hello.shellVersion } : {}),
  };
}
