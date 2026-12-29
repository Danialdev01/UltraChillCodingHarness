import { randomUUID } from "node:crypto";
import { NodeCallError, type LinkChannel, type OpenCall } from "@ucch/node-link";
import { NODE_DETACH_MS, NODE_FEATURES, NODE_FENCE_MS, type NodeParams } from "@ucch/protocol";
import { registry as metrics } from "../metrics.js";
import type { NodeRegistry } from "./registry.js";

/**
 * Processes and terminals on servers that outlive a lost link (plan17 D3).
 *
 * `RemoteRuns` knows what main has going on every server. When a server's
 * link drops, each run waits for it, says which bytes of output it already
 * has, sends on the input the server did not get, and reads on; the caller
 * sees one uninterrupted process. On every connect, before anything else may
 * use the server, whatever main does not know -- another main's runs, or one
 * stopped during the cut -- is ended there.
 *
 * A run is given up, and fails as it did before, when the server is an older
 * one, when it stays away longer than its processes live without main, and
 * when it no longer has the run (it restarted).
 */

const attached = metrics.counter("ucch_node_run_attach_total", "Runs and terminals after a server's link came back, by what became of them.", ["result"]);

export interface RunTarget {
  channel: LinkChannel;
  nodeId: string;
  workspaceId: string;
  generation: number;
}

export interface RunExit {
  pid: number | null;
  code: number | null;
  signal: string | null;
}

export interface RemoteRun {
  readonly id: string;
  readonly result: Promise<RunExit>;
  write(data: Buffer): void;
  endInput(): void;
  signal(signal: "SIGINT" | "SIGTERM" | "SIGKILL" | "SIGSTOP" | "SIGCONT"): void;
}

/** `scope` is the placement: a workspace, or a project or session on a server of its own. */
type Listener = (nodeId: string, scope: string, waiting: boolean) => void;

/** Everything sent to a process, kept until its server says it has it. */
class SentInput {
  private chunks: Buffer[] = [];
  private start = 0;
  end = 0;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.end += chunk.length;
  }

  trim(offset: number): void {
    while (this.chunks.length && this.start + this.chunks[0]!.length <= offset) this.start += this.chunks.shift()!.length;
  }

  /** What follows `offset`; null when that is gone or was never sent. */
  from(offset: number): Buffer | null {
    if (offset < this.start || offset > this.end) return null;
    return Buffer.concat(this.chunks).subarray(offset - this.start);
  }
}

export interface RemoteRunsOptions {
  registry: NodeRegistry;
  detachMs?: number;
  fenceMs?: number;
  /** Whether a placement has a second copy, which takes over: its runs are given up before it does. */
  fenced?: (workspaceId: string) => Promise<boolean>;
  /** Off: a lost link ends what ran over it, as before plan17. */
  enabled?: boolean;
}

export class RemoteRuns {
  private readonly known = new Map<string, string>();
  private readonly terminals = new Map<string, string>();
  /** Runs waiting for their server, by server and placement. */
  private readonly away = new Map<string, Map<string, number>>();
  private readonly listeners = new Set<Listener>();
  private readonly detachMs: number;
  private readonly fenceMs: number;

  constructor(private readonly options: RemoteRunsOptions) {
    this.detachMs = options.detachMs ?? NODE_DETACH_MS;
    this.fenceMs = options.fenceMs ?? NODE_FENCE_MS;
  }

  /** How long something started there now lives without main; null when the server cannot keep it. */
  detachFor(target: RunTarget): number | null {
    if (this.options.enabled === false || !this.options.registry.has(target.nodeId, NODE_FEATURES.procAttach)) return null;
    return this.detachMs;
  }

  /** How long to wait for a server that went. */
  private async patience(target: RunTarget, holdMs: number): Promise<number> {
    const fenced = (await this.options.fenced?.(target.workspaceId).catch(() => false)) ?? false;
    return fenced ? Math.min(this.fenceMs, holdMs) : holdMs;
  }

  /** Told when a placement's first run starts to wait for its server, and when its last one stops. */
  onAway(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The placements whose runs wait for this server. */
  waitingFor(nodeId: string): string[] {
    return [...(this.away.get(nodeId)?.keys() ?? [])];
  }

  get detached(): number {
    return [...this.away.values()].flatMap((scopes) => [...scopes.values()]).reduce((a, b) => a + b, 0);
  }

  private setAway(nodeId: string, scope: string, by: 1 | -1): void {
    const scopes = this.away.get(nodeId) ?? new Map<string, number>();
    this.away.set(nodeId, scopes);
    const next = (scopes.get(scope) ?? 0) + by;
    if (next > 0) scopes.set(scope, next);
    else scopes.delete(scope);
    if (scopes.size === 0) this.away.delete(nodeId);
    if (next === 0 || (next === 1 && by === 1)) for (const l of this.listeners) l(nodeId, scope, next > 0);
  }

  /** The server's next link, or null when it is not back in time or nobody wants it any more. */
  private async back({ nodeId, workspaceId: scope }: RunTarget, withinMs: number, signal: AbortSignal): Promise<LinkChannel | null> {
    const { registry } = this.options;
    const now = registry.channel(nodeId);
    if (now) return now;
    if (signal.aborted) return null;
    this.setAway(nodeId, scope, 1);
    try {
      return await new Promise<LinkChannel | null>((resolve) => {
        const finish = (channel: LinkChannel | null) => {
          clearTimeout(timer);
          off();
          signal.removeEventListener("abort", gone);
          resolve(channel);
        };
        const gone = () => finish(null);
        const timer = setTimeout(gone, withinMs);
        timer.unref?.();
        const off = registry.on((e) => {
          if (e.type === "up" && e.nodeId === nodeId) finish(registry.channel(nodeId));
        });
        signal.addEventListener("abort", gone, { once: true });
      });
    } finally {
      this.setAway(nodeId, scope, -1);
    }
  }

  /**
   * Before a connected server may be used: ends what it runs that this main
   * does not know, and tells it which placements fail over.
   */
  async reconcile(nodeId: string, channel: LinkChannel, features: readonly string[], fences: { workspaceId: string; ms: number }[]): Promise<void> {
    if (!features.includes(NODE_FEATURES.procAttach)) return;
    const { runs, terminals } = await channel.call("proc.list", {}, { deadlineMs: 15_000 });
    const runIds = runs.filter((r) => this.known.get(r.runId) !== nodeId).map((r) => r.runId);
    const ptyIds = terminals.filter((t) => this.terminals.get(t.ptyId) !== nodeId).map((t) => t.ptyId);
    if (runIds.length || ptyIds.length) {
      attached.inc({ result: "stopped" }, runIds.length + ptyIds.length);
      await channel.call("proc.drop", { runIds, ptyIds }, { deadlineMs: 30_000 });
    }
    await channel.call("proc.fence", { fences }, { deadlineMs: 15_000 });
  }

  /** Starts a process on a server. `onData` gets each stream's bytes once and in order, over however many links it takes. */
  start(
    target: RunTarget,
    params: Omit<NodeParams<"proc.spawn">, "runId" | "detachMs">,
    onData: (stream: "stdout" | "stderr", chunk: Buffer) => void,
  ): RemoteRun {
    const id = randomUUID();
    const holdMs = this.detachFor(target);
    const { nodeId } = target;
    let channel = target.channel;
    const got = { stdout: 0, stderr: 0 };
    const sent = new SentInput();
    /** Where the current call's input starts in all that was sent. */
    let inputBase = 0;
    let ended = !params.holdStdin;
    /** Whether a server was ever asked to start it: only then could it be running, or have run. */
    let asked = false;
    const stopped = new AbortController();
    let call: OpenCall<RunExit>;
    /** One write at a time, and the end after them: a write may wait for the server to take what came before. */
    let writing: Promise<unknown> = Promise.resolve();
    const send = (data: Buffer) => {
      const { input } = call;
      writing = writing.then(() => input.write(data)).catch(() => {});
    };
    const end = () => {
      const { input } = call;
      writing = writing.then(() => input.end());
    };

    /** Reads one link's part; resolves once both streams of it are at an end. */
    const read = (c: OpenCall<RunExit>): Promise<unknown> => {
      const pump = async (stream: AsyncIterable<Buffer>, name: "stdout" | "stderr") => {
        try {
          for await (const chunk of stream) {
            got[name] += chunk.length;
            onData(name, chunk);
          }
        } catch {
          // The call's result says why.
        }
      };
      return Promise.all([pump(c.out, "stdout"), pump(c.err, "stderr")]);
    };

    const follow = async (): Promise<RunExit> => {
      for (;;) {
        const reading = read(call);
        try {
          const exit = await call.result;
          await reading;
          return exit;
        } catch (error) {
          await reading;
          if (holdMs === null || !(error instanceof NodeCallError) || error.code !== "ENODE_DOWN") throw error;
          const resumed = await this.resume(target, id, await this.patience(target, holdMs), got, stopped.signal, (next, has) => {
            if (has === null && asked) return false;
            const from = has ?? 0;
            const rest = sent.from(from);
            if (!rest) return false;
            // In one step: a line written from here on goes to this call, after the rest.
            channel = next;
            call = !asked ? spawn(next) : next.open("proc.attach", { runId: id, out: got.stdout, err: got.stderr, input: from }, { deadlineMs: 0 });
            inputBase = from;
            sent.trim(from);
            writing = Promise.resolve();
            if (rest.length) send(rest);
            if (ended) end();
            return true;
          });
          if (stopped.signal.aborted) return { pid: null, code: null, signal: "SIGTERM" };
          if (!resumed) throw error;
        }
      }
    };

    const spawn = (on: LinkChannel) => {
      asked = on.isOpen;
      return on.open(
        "proc.spawn",
        { ...params, runId: id, ...(holdMs !== null ? { detachMs: holdMs } : {}) },
        { deadlineMs: 0, workspaceId: target.workspaceId, generation: target.generation },
      );
    };
    call = spawn(channel);
    if (ended) end();
    this.known.set(id, nodeId);
    const result = follow().finally(() => {
      this.known.delete(id);
      // It has the result, or gave up: either way the server need not keep it.
      if (holdMs !== null) void this.options.registry.channel(nodeId)?.call("proc.drop", { runIds: [id] }).catch(() => {});
    });
    result.catch(() => {});

    return {
      id,
      result,
      write: (data) => {
        if (ended) return;
        if (holdMs !== null) {
          sent.trim(inputBase + call.input.acked);
          sent.push(data);
        }
        send(data);
      },
      endInput: () => {
        if (ended) return;
        ended = true;
        end();
      },
      signal: (signal) => {
        // Away: it is stopped here now, and there before its server is used again (`reconcile`).
        if (!channel.isOpen && holdMs !== null && (signal === "SIGTERM" || signal === "SIGKILL")) {
          this.known.delete(id);
          stopped.abort();
          return;
        }
        void channel.call("proc.signal", { runId: id, signal }).catch(() => {});
      },
    };
  }

  private async resume(
    target: RunTarget,
    id: string,
    holdMs: number,
    got: { stdout: number; stderr: number },
    stopped: AbortSignal,
    /** Attaches over this link, sending on from a byte of input; false when that input is gone, or the run is (null). */
    attach: (channel: LinkChannel, input: number | null) => boolean,
  ): Promise<boolean> {
    const until = performance.now() + holdMs;
    for (;;) {
      const channel = await this.back(target, Math.max(0, until - performance.now()), stopped);
      if (stopped.aborted) return false;
      if (!channel) {
        attached.inc({ result: "expired" });
        return false;
      }
      try {
        const { runs } = await channel.call("proc.list", {}, { deadlineMs: 15_000 });
        const run = runs.find((r) => r.runId === id);
        if (stopped.aborted) return false;
        const ok = attach(channel, run ? run.input : null);
        attached.inc({ result: ok ? "attached" : run ? "mismatch" : "missing" });
        return ok;
      } catch (error) {
        // Gone again in between: wait for the next one.
        if (error instanceof NodeCallError && error.code === "ENODE_DOWN" && performance.now() < until) continue;
        return false;
      }
    }
  }

  /** A terminal, over however many links it takes. `lost` is told when it waits for its server, and `back` when it goes on. */
  async terminal(
    target: RunTarget,
    params: Omit<NodeParams<"pty.open">, "detachMs">,
    onData: (chunk: Buffer) => void,
    onLink: (state: "lost" | "back", channel: LinkChannel) => void,
    /** Closed while its server is away: it is ended there before that server is used again. */
    closed: AbortSignal,
  ): Promise<{ code: number | null; signal: number | null }> {
    const holdMs = this.detachFor(target);
    const { nodeId } = target;
    const { ptyId } = params;
    let got = 0;
    let call = target.channel.open(
      "pty.open",
      { ...params, ...(holdMs !== null ? { detachMs: holdMs } : {}) },
      { deadlineMs: 0, workspaceId: target.workspaceId, generation: target.generation },
    );
    let channel = target.channel;
    this.terminals.set(ptyId, nodeId);
    try {
      for (;;) {
        call.input.end();
        const reading = (async () => {
          try {
            for await (const chunk of call.out) {
              got += chunk.length;
              onData(chunk);
            }
          } catch {
            // The result says why.
          }
        })();
        try {
          const exit = await call.result;
          await reading;
          return exit;
        } catch (error) {
          await reading;
          if (holdMs === null || !(error instanceof NodeCallError) || error.code !== "ENODE_DOWN") throw error;
          onLink("lost", channel);
          const next = await this.back(target, await this.patience(target, holdMs), closed);
          if (closed.aborted) return { code: null, signal: 15 };
          if (!next) throw error;
          channel = next;
          call = channel.open("pty.attach", { ptyId, out: got }, { deadlineMs: 0 });
          onLink("back", channel);
        }
      }
    } finally {
      this.terminals.delete(ptyId);
      if (holdMs !== null) void this.options.registry.channel(nodeId)?.call("proc.drop", { ptyIds: [ptyId] }).catch(() => {});
    }
  }

}

let current: RemoteRuns | null = null;

/** The process's one `RemoteRuns`, for code that only has a path (as `setStorageRouter` for files). */
export function setRemoteRuns(runs: RemoteRuns | null): void {
  current = runs;
}

export function remoteRuns(): RemoteRuns {
  if (!current) throw new Error("remote runs are not set up");
  return current;
}
