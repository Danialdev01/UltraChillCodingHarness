import { arch, hostname, platform } from "node:os";
import WebSocket from "ws";
import { LinkChannel, type ChannelOptions, type Transport } from "@ucch/node-link";
import { NODE_CLOSE_PROTOCOL, NODE_CLOSE_REVOKED, NODE_PROTOCOL, NODE_RELEASE, type NodeFrame, type NodeOs } from "@ucch/protocol";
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
 * retried with exponential backoff from 1 s to 30 s, with jitter. Close code
 * 4401 means revoked: the node stops for good until it is given a new token.
 */

export const NODE_VERSION = NODE_RELEASE;

export interface ReadyInfo {
  nodeId: string;
  name: string;
  placements: { workspaceId: string; role: "primary" | "secondary"; generation: number }[];
  /** Main's X25519 key for this connection's write-backs (plan10 E2). */
  mainBoxKey: string | null;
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
  log?: (message: string) => void;
  fetch?: typeof fetch;
  /** What a desktop adds to its hello (plan14 §6): `personal`, and its app and shell versions. */
  hello?: { kind?: "server" | "personal"; appVersion?: string | null; shellVersion?: string | null };
  /** Main's protocol from its `ready` frame: a newer one means the desktop updates before syncing. */
  onMainProtocol?: (protocol: number) => void;
  /** Backoff bounds, for tests. */
  minDelayMs?: number;
  maxDelayMs?: number;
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

  constructor(private readonly options: MainLinkOptions) {
    this.nodeId = options.identity.nodeId;
    this.log = options.log ?? (() => {});
  }

  get channel(): LinkChannel | null {
    return this.current?.isOpen ? this.current : null;
  }

  get id(): string | null {
    return this.nodeId;
  }

  async start(): Promise<void> {
    if (!this.nodeId) await this.join();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.current?.close(1000, "node stopping");
    this.socket?.terminate();
  }

  async join(): Promise<string> {
    const token = this.options.joinToken;
    if (!token) throw new JoinError("This node has not joined yet: set UCCH_JOIN_TOKEN to a token from Admin → Servers.");
    const res = await (this.options.fetch ?? fetch)(`${this.options.mainUrl}/api/nodes/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token,
        publicKey: this.options.identity.publicKey,
        name: this.options.name,
        hostname: hostname(),
        os: nodeOs(),
        arch: arch(),
        version: NODE_VERSION,
        capabilities: this.options.capabilities,
      }),
    });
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

    const channel = new LinkChannel(wsTransport(socket), {
      ...this.options.channel,
      onFrame: (frame: NodeFrame) => {
        if (frame.t === "challenge") {
          channel.send({ t: "auth", nodeId, sig: signChallenge(this.options.identity, frame.nonce, nodeId) });
        } else if (frame.t === "ready") {
          ready = true;
          this.attempt = 0;
          this.current = channel;
          this.log(`connected to main as "${frame.name}"`);
          this.options.onReady({ nodeId: frame.nodeId, name: frame.name, placements: frame.placements, mainBoxKey: frame.mainBoxKey ?? null }, channel);
          if (frame.protocol !== undefined) this.options.onMainProtocol?.(frame.protocol);
        }
      },
      onClose: (code, reason) => {
        if (this.current === channel) this.current = null;
        if (ready) this.options.onDown();
        if (code === NODE_CLOSE_REVOKED) {
          this.log("main revoked this node; stopping");
          this.stopped = true;
          void this.options.onRevoked();
          return;
        }
        if (code === NODE_CLOSE_PROTOCOL) this.log(`main speaks another protocol: ${reason}. Update this node.`);
        this.retry();
      },
    });

    socket.on("open", () => {
      channel.send({ t: "hello", nodeId, protocol: NODE_PROTOCOL, version: NODE_VERSION, os: nodeOs(), arch: arch(), hostname: hostname(), capabilities: this.options.capabilities, boxKey: this.options.identity.box.publicKey, boxSig: signBoxKey(this.options.identity, nodeId), ...helloExtras(this.options.hello) });
    });
    socket.on("error", (e) => this.log(`link error: ${e.message}`));
  }

  /** The next retry's delay: exponential from the minimum to the cap, with up to 30 % jitter. */
  static backoff(attempt: number, min = 1000, max = 30_000, random = Math.random): number {
    const base = Math.min(max, min * 2 ** attempt);
    return Math.round(base * (0.7 + 0.3 * random()));
  }

  private retry(): void {
    if (this.stopped) return;
    const delay = MainLink.backoff(this.attempt++, this.options.minDelayMs, this.options.maxDelayMs);
    this.timer = setTimeout(() => this.connect(), delay);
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
