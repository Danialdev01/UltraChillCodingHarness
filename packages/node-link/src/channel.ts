import {
  FENCED_IF_GIVEN,
  FENCED_METHODS,
  NODE_STREAM_WINDOW,
  isNodeMethod,
  parseNodeFrame,
  parseNodeParams,
  type NodeErrorCode,
  type NodeFrame,
  type NodeFrameOf,
  type NodeMethod,
  type NodeMetrics,
  type NodeParams,
  type NodeResult,
} from "@ucch/protocol";

/**
 * One end of a node link (plan10 C1): main's view of a node, or a node's view
 * of main. Both ends are this same class over a `Transport`, so the framing,
 * flow control and failure rules exist once.
 *
 * - `call` sends a `req` and resolves with its `res`.
 * - `open` does the same and also hands back the call's streams: an upload
 *   (`in`) and the replies (`out`, `err`). Every stream is flow-controlled:
 *   a sender may have at most `NODE_STREAM_WINDOW` bytes unacknowledged, and
 *   the receiver grants more as its consumer reads.
 * - A deadline or an abort sends `cancel`; the other end's handler sees its
 *   `signal` abort.
 * - When the transport closes, every pending call rejects with `ENODE_DOWN`
 *   and every running handler is aborted. Nothing waits forever.
 */

export interface Transport {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: string) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
}

export class NodeCallError extends Error {
  constructor(
    readonly code: NodeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "NodeCallError";
  }
}

export type Channel = "in" | "out" | "err";

/** A byte stream into the link: `write` resolves once the window has room. */
export interface StreamSink {
  write(chunk: Buffer | string): Promise<void>;
  end(): void;
  readonly ended: boolean;
  /** Bytes the other end's consumer has taken, as far as it said. */
  readonly acked: number;
}

export interface HandlerContext {
  id: string;
  method: NodeMethod;
  generation: number | undefined;
  workspaceId: string | undefined;
  signal: AbortSignal;
  /** The caller's upload, when it sent one. */
  input: AsyncIterable<Buffer>;
  out: StreamSink;
  err: StreamSink;
}

export type Handler = (params: any, ctx: HandlerContext) => Promise<unknown>;
export type Handlers = Partial<Record<NodeMethod, Handler>>;

export interface ChannelOptions {
  handlers?: Handlers;
  /** Methods this end will serve; anything else is answered `EUNSUPPORTED`. Default: every handler. */
  serves?: ReadonlySet<NodeMethod>;
  /** Called for each write method with its generation; throw `ESTALE_GENERATION` to refuse. */
  checkFence?: (method: NodeMethod, params: unknown, generation: number | undefined, workspaceId: string | undefined) => void;
  onEvent?: (kind: string, payload: unknown) => void;
  onHeartbeat?: (metrics: NodeMetrics, at: number) => void;
  /** The other end answered `probe(seq)`. */
  onProbeAck?: (seq: number) => void;
  /** Every frame's size on the wire, for the byte counters; `payload` is a stream piece's own size. */
  onTraffic?: (direction: "in" | "out", wireBytes: number, payloadBytes: number) => void;
  /** Frames the channel does not handle itself: the handshake. */
  onFrame?: (frame: NodeFrame) => void;
  onClose?: (code: number, reason: string) => void;
  defaultDeadlineMs?: number;
  /** Most handlers this end runs at once; more are refused with `EBUSY`. */
  maxConcurrent?: number;
  window?: number;
}

export interface CallOptions {
  deadlineMs?: number;
  generation?: number;
  workspaceId?: string;
  signal?: AbortSignal;
}

export interface OpenCall<T> {
  result: Promise<T>;
  /** The upload to the other end. */
  input: StreamSink;
  out: AsyncIterable<Buffer>;
  err: AsyncIterable<Buffer>;
}

/** A readable queue of chunks with credit given back as they are consumed. */
class Inbox implements AsyncIterable<Buffer> {
  private chunks: Buffer[] = [];
  private waiting: ((v: IteratorResult<Buffer>) => void) | null = null;
  private failure: Error | null = null;
  private done = false;
  private consumed = 0;
  private iterating = false;

  constructor(
    private readonly grant: (bytes: number) => void,
    private readonly window: number,
  ) {}

  push(chunk: Buffer): void {
    if (this.done) return;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      this.taken(chunk.length);
      w({ value: chunk, done: false });
    } else this.chunks.push(chunk);
  }

  end(): void {
    this.done = true;
    if (this.waiting && this.chunks.length === 0) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: undefined, done: true });
    }
  }

  fail(error: Error): void {
    this.failure = error;
    this.end();
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: undefined, done: true });
    }
  }

  private taken(bytes: number): void {
    this.consumed += bytes;
    if (this.consumed >= this.window / 2) {
      this.grant(this.consumed);
      this.consumed = 0;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Buffer> {
    if (this.iterating) throw new Error("a link stream can be read once");
    this.iterating = true;
    return {
      next: () => {
        const chunk = this.chunks.shift();
        if (chunk) {
          this.taken(chunk.length);
          return Promise.resolve({ value: chunk, done: false });
        }
        if (this.failure) return Promise.reject(this.failure);
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => {
          this.waiting = (v) => (this.failure ? reject(this.failure) : resolve(v));
        });
      },
      return: () => {
        this.chunks = [];
        this.done = true;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** A writable stream into the link, held back by the receiver's credit. */
class Outbox implements StreamSink {
  private credit: number;
  private seq = 0;
  private waiters: (() => void)[] = [];
  private closed = false;
  ended = false;
  acked = 0;

  constructor(
    private readonly sendFrame: (frame: NodeFrameOf<"stream">) => void,
    private readonly id: string,
    private readonly ch: Channel,
    window: number,
  ) {
    this.credit = window;
  }

  grant(bytes: number): void {
    this.credit += bytes;
    this.acked += bytes;
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  abort(): void {
    this.closed = true;
    this.grant(0);
  }

  async write(chunk: Buffer | string): Promise<void> {
    if (this.ended) throw new Error("write after end");
    let buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    // One frame stays well under any WebSocket message limit.
    const MAX = 256 * 1024;
    while (buf.length > 0) {
      while (this.credit <= 0 && !this.closed) await new Promise<void>((r) => this.waiters.push(r));
      if (this.closed) throw new NodeCallError("ECANCELLED", "stream closed");
      const piece = buf.subarray(0, Math.min(MAX, this.credit, buf.length));
      buf = buf.subarray(piece.length);
      this.credit -= piece.length;
      this.sendFrame({ t: "stream", id: this.id, seq: this.seq++, ch: this.ch, chunk: piece.toString("base64") });
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.closed) this.sendFrame({ t: "stream", id: this.id, seq: this.seq++, ch: this.ch, end: true });
  }
}

interface Pending {
  method: NodeMethod;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  inboxes: Partial<Record<Channel, Inbox>>;
  outbox: Outbox | null;
  cleanup: () => void;
}

interface Running {
  abort: AbortController;
  inbox: Inbox;
  outboxes: Record<"out" | "err", Outbox>;
}

let counter = 0;

/** The bytes a base64 text stands for. */
function payloadSize(base64: string): number {
  const pad = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length * 3) / 4 - pad;
}

export class LinkChannel {
  private readonly pending = new Map<string, Pending>();
  private readonly running = new Map<string, Running>();
  private readonly handlers: Handlers;
  private readonly window: number;
  private closedWith: { code: number; reason: string } | null = null;
  private readonly prefix = `${process.pid.toString(36)}${(counter++).toString(36)}-`;
  private seq = 0;

  constructor(
    private readonly transport: Transport,
    private readonly options: ChannelOptions = {},
  ) {
    this.handlers = options.handlers ?? {};
    this.window = options.window ?? NODE_STREAM_WINDOW;
    transport.onMessage((data) => this.receive(data));
    transport.onClose((code, reason) => this.closed(code, reason));
  }

  get isOpen(): boolean {
    return this.closedWith === null;
  }

  get inflight(): number {
    return this.running.size;
  }

  send(frame: NodeFrame): void {
    if (this.closedWith) return;
    const data = JSON.stringify(frame);
    // Frames are ASCII but for names and messages: the length is the size, near enough to count.
    this.options.onTraffic?.("out", data.length, frame.t === "stream" && frame.chunk ? payloadSize(frame.chunk) : 0);
    this.transport.send(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.closedWith) return;
    this.transport.close(code, reason);
    this.closed(code, reason);
  }

  event(kind: string, payload: unknown): void {
    this.send({ t: "event", kind, payload });
  }

  heartbeat(metrics: NodeMetrics): void {
    this.send({ t: "heartbeat", at: Date.now(), metrics });
  }

  /** Asks the other end to answer; only when it named the `ack` feature, or it stays silent. */
  probe(seq: number): void {
    this.send({ t: "probe", seq });
  }

  call<M extends NodeMethod>(method: M, params: NodeParams<M>, options: CallOptions = {}): Promise<NodeResult<M>> {
    const call = this.start(method, params, options, false);
    return call.result;
  }

  open<M extends NodeMethod>(method: M, params: NodeParams<M>, options: CallOptions = {}): OpenCall<NodeResult<M>> {
    return this.start(method, params, options, true);
  }

  private start<M extends NodeMethod>(method: M, params: NodeParams<M>, options: CallOptions, streams: boolean): OpenCall<NodeResult<M>> {
    const id = `${this.prefix}${(this.seq++).toString(36)}`;
    const grant = (ch: Channel) => (bytes: number) => this.send({ t: "credit", id, ch, bytes });
    const inboxes: Partial<Record<Channel, Inbox>> = {};
    let out: Inbox;
    let err: Inbox;
    if (streams) {
      out = inboxes.out = new Inbox(grant("out"), this.window);
      err = inboxes.err = new Inbox(grant("err"), this.window);
    } else {
      // A plain call still drains whatever the handler streams, so it never stalls on credit.
      out = inboxes.out = new Inbox(grant("out"), 0);
      err = inboxes.err = new Inbox(grant("err"), 0);
    }
    const outbox = new Outbox((f) => this.send(f), id, "in", this.window);

    const result = new Promise<NodeResult<M>>((resolve, reject) => {
      if (this.closedWith) {
        reject(new NodeCallError("ENODE_DOWN", `link closed (${this.closedWith.code})`));
        return;
      }
      const deadlineMs = options.deadlineMs ?? this.options.defaultDeadlineMs;
      const onAbort = () => this.fail(id, new NodeCallError("ECANCELLED", `${method} cancelled`), true);
      const timer = deadlineMs
        ? setTimeout(() => this.fail(id, new NodeCallError("ETIMEOUT", `${method} timed out after ${deadlineMs} ms`), true), deadlineMs)
        : null;
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        inboxes,
        outbox,
        cleanup: () => options.signal?.removeEventListener("abort", onAbort),
      });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      this.send({
        t: "req",
        id,
        method,
        params,
        ...(options.generation !== undefined ? { generation: options.generation } : {}),
        ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
        ...(deadlineMs ? { deadlineMs } : {}),
      });
    });
    // Nobody may be listening to a plain call's streams: never let them become unhandled.
    if (!streams) {
      void (async () => {
        try {
          for await (const _ of out);
        } catch {}
      })();
      void (async () => {
        try {
          for await (const _ of err);
        } catch {}
      })();
    }
    result.catch(() => {});
    return { result, input: outbox, out, err };
  }

  private fail(id: string, error: Error, cancel: boolean): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    p.cleanup();
    p.outbox?.abort();
    for (const inbox of Object.values(p.inboxes)) inbox?.fail(error);
    if (cancel) this.send({ t: "cancel", id });
    p.reject(error);
  }

  private receive(data: string): void {
    const frame = parseNodeFrame(data);
    if (!frame) return;
    this.options.onTraffic?.("in", data.length, frame.t === "stream" && frame.chunk ? payloadSize(frame.chunk) : 0);
    switch (frame.t) {
      case "req":
        void this.serve(frame);
        return;
      case "res": {
        const p = this.pending.get(frame.id);
        if (!p) return;
        this.pending.delete(frame.id);
        if (p.timer) clearTimeout(p.timer);
        p.cleanup();
        if (frame.ok) {
          p.resolve(frame.result);
          // The result settles the call; streams already ended stay readable to the end.
          for (const inbox of Object.values(p.inboxes)) inbox?.end();
        } else {
          const error = new NodeCallError(frame.error?.code ?? "EINTERNAL", frame.error?.message ?? "call failed");
          p.outbox?.abort();
          for (const inbox of Object.values(p.inboxes)) inbox?.fail(error);
          p.reject(error);
        }
        return;
      }
      case "stream": {
        const chunk = frame.chunk ? Buffer.from(frame.chunk, "base64") : null;
        if (frame.ch === "in") {
          const r = this.running.get(frame.id);
          if (!r) return;
          if (chunk) r.inbox.push(chunk);
          if (frame.end) r.inbox.end();
        } else {
          const inbox = this.pending.get(frame.id)?.inboxes[frame.ch];
          if (!inbox) return;
          if (chunk) inbox.push(chunk);
          if (frame.end) inbox.end();
        }
        return;
      }
      case "credit": {
        if (frame.ch === "in") this.pending.get(frame.id)?.outbox?.grant(frame.bytes);
        else this.running.get(frame.id)?.outboxes[frame.ch].grant(frame.bytes);
        return;
      }
      case "cancel": {
        const r = this.running.get(frame.id);
        r?.abort.abort(new NodeCallError("ECANCELLED", "cancelled by caller"));
        return;
      }
      case "heartbeat":
        this.options.onHeartbeat?.(frame.metrics, frame.at);
        return;
      case "probe":
        this.send({ t: "probe_ack", seq: frame.seq });
        return;
      case "probe_ack":
        this.options.onProbeAck?.(frame.seq);
        return;
      case "event":
        this.options.onEvent?.(frame.kind, frame.payload);
        return;
      default:
        this.options.onFrame?.(frame);
    }
  }

  private async serve(frame: NodeFrameOf<"req">): Promise<void> {
    const reply = (ok: boolean, result?: unknown, error?: { code: NodeErrorCode; message: string }) =>
      this.send(ok ? { t: "res", id: frame.id, ok: true, result } : { t: "res", id: frame.id, ok: false, error: error! });

    const method = frame.method;
    const handler = isNodeMethod(method) ? this.handlers[method] : undefined;
    if (!isNodeMethod(method) || !handler || (this.options.serves && !this.options.serves.has(method))) {
      reply(false, undefined, { code: "EUNSUPPORTED", message: `unsupported method: ${method}` });
      return;
    }
    if (this.options.maxConcurrent !== undefined && this.running.size >= this.options.maxConcurrent) {
      reply(false, undefined, { code: "EBUSY", message: "too many requests in flight" });
      return;
    }
    let params: unknown;
    try {
      params = parseNodeParams(method, frame.params);
      if (FENCED_METHODS.has(method) || (FENCED_IF_GIVEN.has(method) && frame.generation !== undefined)) this.options.checkFence?.(method, params, frame.generation, frame.workspaceId);
    } catch (e) {
      reply(false, undefined, toWireError(e, "EINVAL"));
      return;
    }

    const abort = new AbortController();
    const timer = frame.deadlineMs ? setTimeout(() => abort.abort(new NodeCallError("ETIMEOUT", "deadline passed")), frame.deadlineMs) : null;
    const inbox = new Inbox((bytes) => this.send({ t: "credit", id: frame.id, ch: "in", bytes }), this.window);
    const send = (f: NodeFrameOf<"stream">) => this.send(f);
    const outboxes = { out: new Outbox(send, frame.id, "out", this.window), err: new Outbox(send, frame.id, "err", this.window) };
    this.running.set(frame.id, { abort, inbox, outboxes });
    abort.signal.addEventListener("abort", () => {
      outboxes.out.abort();
      outboxes.err.abort();
      inbox.fail(new NodeCallError("ECANCELLED", "cancelled"));
    });
    try {
      const result = await handler(params, {
        id: frame.id,
        method,
        generation: frame.generation,
        workspaceId: frame.workspaceId,
        signal: abort.signal,
        input: inbox,
        out: outboxes.out,
        err: outboxes.err,
      });
      outboxes.out.end();
      outboxes.err.end();
      if (abort.signal.aborted) reply(false, undefined, toWireError(abort.signal.reason, "ECANCELLED"));
      else reply(true, result === undefined ? {} : result);
    } catch (e) {
      reply(false, undefined, toWireError(abort.signal.aborted ? abort.signal.reason : e, "EINTERNAL"));
    } finally {
      if (timer) clearTimeout(timer);
      this.running.delete(frame.id);
    }
  }

  private closed(code: number, reason: string): void {
    if (this.closedWith) return;
    this.closedWith = { code, reason };
    for (const id of [...this.pending.keys()]) this.fail(id, new NodeCallError("ENODE_DOWN", `link closed (${code}${reason ? `: ${reason}` : ""})`), false);
    for (const r of this.running.values()) r.abort.abort(new NodeCallError("ENODE_DOWN", "link closed"));
    this.options.onClose?.(code, reason);
  }
}

/** Maps a thrown error onto the wire: node fs codes keep their meaning, everything else is generic. */
export function toWireError(e: unknown, fallback: NodeErrorCode): { code: NodeErrorCode; message: string } {
  if (e instanceof NodeCallError) return { code: e.code, message: e.message };
  const err = e as { code?: string; message?: string } | undefined;
  const code = err?.code;
  const known: Record<string, NodeErrorCode> = {
    ENOENT: "ENOENT",
    EEXIST: "EEXIST",
    EACCES: "EACCES",
    EPERM: "EACCES",
    ENOSPC: "EFULL",
    EDQUOT: "EFULL",
    ENOTDIR: "EINVAL",
    EISDIR: "EINVAL",
    ENOTEMPTY: "EEXIST",
    ABORT_ERR: "ECANCELLED",
  };
  return { code: (code && known[code]) || fallback, message: String(err?.message ?? e ?? "error").slice(0, 4000) };
}

/** The reverse: a wire error as an Error with the fs `code` callers already check for. */
export function asFsError(e: unknown): Error {
  if (!(e instanceof NodeCallError)) return e as Error;
  const fsCode: Partial<Record<NodeErrorCode, string>> = { ENOENT: "ENOENT", EEXIST: "EEXIST", EACCES: "EACCES", EFULL: "ENOSPC", EINVAL: "EINVAL", EJAIL: "EACCES" };
  const error = new Error(e.message) as Error & { code?: string; nodeCode?: NodeErrorCode };
  error.code = fsCode[e.code] ?? e.code;
  error.nodeCode = e.code;
  return error;
}

/** Two transports wired to each other in memory: for tests and an in-process node. */
export function memoryTransportPair(): [Transport, Transport] {
  type Side = { message: ((d: string) => void)[]; close: ((c: number, r: string) => void)[]; closed: boolean };
  const a: Side = { message: [], close: [], closed: false };
  const b: Side = { message: [], close: [], closed: false };
  const make = (self: Side, other: Side): Transport => ({
    send(data) {
      if (self.closed) return;
      queueMicrotask(() => {
        if (!other.closed) for (const l of other.message) l(data);
      });
    },
    close(code = 1000, reason = "") {
      if (self.closed) return;
      self.closed = other.closed = true;
      queueMicrotask(() => {
        for (const l of self.close) l(code, reason);
        for (const l of other.close) l(code, reason);
      });
    },
    onMessage(l) {
      self.message.push(l);
    },
    onClose(l) {
      self.close.push(l);
    },
  });
  return [make(a, b), make(b, a)];
}

/** Collects a stream into one buffer. */
export async function collect(stream: AsyncIterable<Buffer>, limit = Number.POSITIVE_INFINITY): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new NodeCallError("EINVAL", `stream larger than ${limit} bytes`);
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
