import { spawn } from "node:child_process";

/**
 * The process boundary.
 *
 * The spec puts the CLIs inside the project container, reached through
 * `docker exec`. There is no container runtime yet, so they run on the host
 * in the workspace directory -- the same trade the `bash` tool and the
 * terminal already make, behind the same gate. This interface is what keeps
 * that a swap rather than a rewrite: a `DockerProcessHost` implements the
 * same two methods and nothing in the providers changes.
 *
 * Commands are argv arrays, never shell strings. The prompt travels on
 * stdin, never in argv: it has no length limit there and does not appear in
 * `ps` for every other process on the machine to read.
 */

export interface SpawnSpec {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  /** Written to the child and closed. Absent closes stdin immediately. */
  stdin?: string;
  /**
   * Keep stdin open after the initial write, for a CLI that talks back --
   * Claude Code's permission prompts arrive on stdout and are answered on
   * stdin. The caller ends it with `ChildHandle.endStdin()`; a child that
   * waits for more input would otherwise never exit.
   */
  holdStdin?: boolean;
}

export interface OutputLine {
  stream: "stdout" | "stderr";
  line: string;
}

export interface ExitStatus {
  code: number | null;
  signal: string | null;
}

/** SIGSTOP and SIGCONT freeze and thaw the group for the resource governor (plan6 §3). */
export type ChildSignal = "SIGINT" | "SIGTERM" | "SIGKILL" | "SIGSTOP" | "SIGCONT";

export interface ChildHandle {
  /** Complete lines, in arrival order across both streams. */
  lines: AsyncIterable<OutputLine>;
  exited: Promise<ExitStatus>;
  signal(sig: ChildSignal): void;
  /** The child's pid; undefined when it could not be spawned. */
  readonly pid?: number;
  /** One line to stdin. Only meaningful with `holdStdin`; a no-op after it closes. */
  write(line: string): void;
  endStdin(): void;
}

export interface RunResult extends ExitStatus {
  stdout: string;
  stderr: string;
}

export interface ProcessHost {
  /** A streaming child: for turns. */
  spawn(spec: SpawnSpec): ChildHandle;
  /**
   * A one-shot child, output buffered: for probes, version checks and
   * print-mode asks. `signal` stops it as the timeout does, with SIGTERM.
   */
  run(spec: SpawnSpec, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RunResult>;
}

/** What the CLIs exit with after SIGTERM: 128 + 15. */
export const EXIT_SIGTERM = 143;

/**
 * Splits a byte stream into lines, keeping whatever has not been terminated.
 *
 * JSONL arrives split across chunk boundaries as a matter of course, and a
 * `JSON.parse` on half a line is the bug every stream reader ships once.
 * `flush()` returns the unterminated tail when the stream ends, because the
 * last line of a stream frequently has no newline after it.
 */
export function splitLines(): { push(chunk: string): string[]; flush(): string | null } {
  let pending = "";
  return {
    push(chunk) {
      pending += chunk;
      const lines: string[] = [];
      let at: number;
      while ((at = pending.indexOf("\n")) !== -1) {
        let line = pending.slice(0, at);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        lines.push(line);
        pending = pending.slice(at + 1);
      }
      return lines;
    },
    flush() {
      if (pending.length === 0) return null;
      const tail = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
      pending = "";
      return tail.length === 0 ? null : tail;
    },
  };
}

/** How long a process gets to exit on SIGTERM before SIGKILL follows. */
const KILL_GRACE_MS = 2_000;

/**
 * Runs children on the host.
 *
 * Each child is its own process group, so a signal reaches what the CLI
 * started in that group. Not all of it: Claude Code runs each shell command
 * in a session of its own, so a dev server it put in the background outlives
 * the turn. Settings → Admin → Usage lists those, to be stopped by hand
 * (apps/server/src/background-processes.ts).
 */
export interface HostProcessHostOptions {
  /**
   * Rewrites a child's argv just before it starts: the server puts it behind
   * a lower priority (apps/server/src/child-priority.ts). Messages still name
   * the command itself.
   */
  /**
   * Stops reading a child's output while this many bytes of it wait to be
   * taken, so the child waits on its pipe. Only for a consumer that reads
   * `lines` to the end: a child left paused never closes.
   */
  maxQueuedBytes?: number;
  wrapArgv?: (argv: readonly string[], env?: NodeJS.ProcessEnv, cwd?: string) => string[];
}

export class HostProcessHost implements ProcessHost {
  constructor(private readonly options: HostProcessHostOptions = {}) {}

  spawn(spec: SpawnSpec): ChildHandle {
    const [command] = spec.argv;
    if (!command) throw new Error("spawn requires a command");

    const [file, ...args] = this.options.wrapArgv?.(spec.argv, spec.env, spec.cwd) ?? spec.argv;
    const child = spawn(file!, args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const signalGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };

    // A queue between the event-driven streams and the pull-driven
    // iterator, so no line is lost while the consumer is awaiting a write.
    const queue: OutputLine[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let spawnError: Error | null = null;
    const notify = () => {
      wake?.();
      wake = null;
    };

    const limit = this.options.maxQueuedBytes ?? Infinity;
    let queued = 0;
    const full = () => queued > limit;
    const take = (): OutputLine | undefined => {
      const line = queue.shift();
      if (line) {
        queued -= line.line.length;
        if (queued <= limit / 2) for (const source of [child.stdout, child.stderr]) if (source.isPaused()) source.resume();
      }
      return line;
    };

    const attach = (stream: "stdout" | "stderr", source: NodeJS.ReadableStream) => {
      const splitter = splitLines();
      source.setEncoding("utf8");
      source.on("data", (chunk: string) => {
        for (const line of splitter.push(chunk)) {
          queue.push({ stream, line });
          queued += line.length;
        }
        if (full()) source.pause();
        notify();
      });
      source.on("end", () => {
        const tail = splitter.flush();
        if (tail !== null) {
          queue.push({ stream, line: tail });
          queued += tail.length;
        }
        notify();
      });
    };
    attach("stdout", child.stdout);
    attach("stderr", child.stderr);

    const exited = new Promise<ExitStatus>((settle) => {
      child.on("error", (error) => {
        // Most often ENOENT: the binary is not installed. Recorded so the
        // consumer can say that, then settled as an exit so nothing hangs.
        spawnError = error;
        closed = true;
        notify();
        settle({ code: null, signal: null });
      });
      child.on("close", (code, signal) => {
        closed = true;
        notify();
        settle({ code, signal });
      });
    });

    child.stdin.on("error", () => {
      /* the child closed its end first; its exit status says why */
    });
    let stdinOpen = true;
    const endStdin = () => {
      if (!stdinOpen) return;
      stdinOpen = false;
      child.stdin.end();
    };
    if (spec.stdin !== undefined) child.stdin.write(spec.stdin);
    if (!spec.holdStdin) endStdin();
    void exited.then(endStdin);

    const lines: AsyncIterable<OutputLine> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<OutputLine>> {
            for (;;) {
              const line = take();
              if (line) return { value: line, done: false };
              if (closed) {
                if (spawnError) throw new Error(`could not run ${command}: ${spawnError.message}`);
                return { value: undefined, done: true };
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        };
      },
    };

    let killTimer: NodeJS.Timeout | undefined;
    return {
      lines,
      exited,
      pid: child.pid,
      write(line) {
        if (!stdinOpen || child.stdin.destroyed) return;
        child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
      },
      endStdin,
      signal(sig) {
        // A frozen group cannot act on what it is sent: thaw it first.
        if (sig !== "SIGSTOP" && sig !== "SIGCONT") signalGroup("SIGCONT");
        signalGroup(sig);
        if (sig === "SIGTERM" && !killTimer) {
          // A process that ignores SIGTERM does not get to hold the turn open.
          killTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
          killTimer.unref();
          void exited.then(() => clearTimeout(killTimer));
        }
      },
    };
  }

  async run(spec: SpawnSpec, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
    const child = this.spawn(spec);
    const timer = options.timeoutMs
      ? setTimeout(() => child.signal("SIGTERM"), options.timeoutMs)
      : undefined;
    timer?.unref();
    const stop = () => child.signal("SIGTERM");
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener("abort", stop, { once: true });
    const done = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
    };
    const out: string[] = [];
    const err: string[] = [];
    try {
      for await (const { stream, line } of child.lines) (stream === "stdout" ? out : err).push(line);
    } catch (error) {
      done();
      throw error;
    }
    const status = await child.exited;
    done();
    return { ...status, stdout: out.join("\n"), stderr: err.join("\n") };
  }
}
