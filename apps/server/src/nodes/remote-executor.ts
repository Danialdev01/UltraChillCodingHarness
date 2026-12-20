import { EmbeddedExecutor } from "./embedded-executor.js";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, resolve as resolvePath, sep } from "node:path";
import { ExecInterruptedError, HostExecutor, type ExecOptions, type ExecResult, type Executor, type HostExecutorOptions } from "@ucch/agent";
import { asFsError } from "@ucch/node-link";
import { routeOf, rootOfRoute, storage, toNodePaths, type RemoteTarget } from "@ucch/workspace-fs";

/**
 * The native agent loop's executor for any workspace (plan10 C4).
 *
 * Built where a `HostExecutor` was, with the same options. Each call asks
 * where the workspace is: on `local`, the host executor does it as before;
 * on a headless node, commands are a `proc.spawn` there and files go through
 * the routed storage. Paths are resolved by the host executor's own rules
 * either way, so the model is confined identically -- and the node's jail
 * checks again on its side.
 */

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 2_000;

class Capture {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly cap: number) {}
  push(chunk: Buffer): void {
    if (this.size >= this.cap) {
      this.truncated = true;
      return;
    }
    const room = this.cap - this.size;
    if (chunk.length > room) {
      this.truncated = true;
      chunk = chunk.subarray(0, room);
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

/**
 * `assertRealpathInside` through the routed storage: the path, or its
 * deepest existing ancestor, must really live inside `root`. The node's own
 * jail only keeps a path inside the node's root -- every workspace on it --
 * so this is what keeps a link in one project from reaching another.
 */
async function assertInside(root: string, absolute: string, refuse: () => Error): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await storage.realpath(root);
  } catch {
    return;
  }
  let probe = absolute;
  for (;;) {
    const real = await storage.realpath(probe).catch(() => null);
    if (real !== null) {
      if (real !== realRoot && !real.startsWith(realRoot + sep)) throw refuse();
      return;
    }
    if (await storage.lstat(probe).then(() => true, () => false)) throw refuse();
    const parent = dirname(probe);
    if (parent === probe) return;
    probe = parent;
  }
}

export class RoutedExecutor implements Executor {
  private readonly local: HostExecutor;

  constructor(
    root: string,
    private readonly options: HostExecutorOptions = {},
  ) {
    const Local = process.env.UCCH_NATIVE === "1" ? EmbeddedExecutor : HostExecutor;
    this.local = new Local(root, options);
  }

  root(): string {
    return this.local.root();
  }

  resolve(path: string): string {
    return this.local.resolve(path);
  }

  private readOnlyRoot(path: string): string | undefined {
    const absolute = resolvePath(path);
    for (const root of this.options.readOnlyRoots ?? []) {
      const base = resolvePath(root);
      if (absolute === base || absolute.startsWith(base + sep)) return base;
    }
    return undefined;
  }

  private async confined(path: string, read = false): Promise<string> {
    const absolute = this.resolve(path);
    const readRoot = read && isAbsolute(path) ? this.readOnlyRoot(path) : undefined;
    await assertInside(readRoot ?? this.root(), absolute, () => new Error(`path escapes the workspace through a symlink: ${path}`));
    return absolute;
  }

  private async target(): Promise<RemoteTarget | null> {
    try {
      return await routeOf(this.local.root());
    } catch (e) {
      throw asFsError(e);
    }
  }

  async exec(argv: string[], options: ExecOptions): Promise<ExecResult> {
    const target = await this.target();
    if (!target) return this.local.exec(argv, options);
    // The same one-at-a-time gate for heavy jobs (renders) as locally.
    const gate = this.options.heavyJobs;
    if (!gate?.isHeavy(argv)) return this.remoteExec(target, argv, options);
    const release = await gate.acquire(options.signal);
    try {
      return await this.remoteExec(target, argv, options);
    } finally {
      release();
    }
  }

  private async remoteExec(target: RemoteTarget, argv: string[], options: ExecOptions): Promise<ExecResult> {
    const [command] = argv;
    if (!command) throw new Error("exec requires a command");
    const cwd = options.cwd ? this.resolve(options.cwd) : this.root();
    const mainRoot = rootOfRoute(this.root(), target);
    const env: Record<string, string> = {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "C.UTF-8",
      TERM: "dumb",
    };
    for (const [k, v] of Object.entries(this.options.extraEnv?.() ?? {})) if (typeof v === "string") env[k] = toNodePaths(v, mainRoot);
    const runId = randomUUID();
    const cap = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdout = new Capture(cap);
    const stderr = new Capture(cap);
    const call = target.channel.open(
      "proc.spawn",
      { argv: argv.map((a) => toNodePaths(a, mainRoot)), cwd: toNodePaths(cwd, mainRoot), env, runId },
      { deadlineMs: 0 },
    );
    call.input.end();
    let interrupted: "timeout" | "aborted" | null = null;
    let kill: NodeJS.Timeout | undefined;
    const interrupt = (reason: "timeout" | "aborted") => {
      if (interrupted) return;
      interrupted = reason;
      void target.channel.call("proc.signal", { runId, signal: "SIGTERM" }).catch(() => {});
      kill = setTimeout(() => void target.channel.call("proc.signal", { runId, signal: "SIGKILL" }).catch(() => {}), KILL_GRACE_MS);
      kill.unref?.();
    };
    const timer = setTimeout(() => interrupt("timeout"), options.timeoutMs);
    const onAbort = () => interrupt("aborted");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    const drain = async (stream: AsyncIterable<Buffer>, into: Capture) => {
      try {
        for await (const chunk of stream) into.push(chunk);
      } catch {
        /* the result says why */
      }
    };
    let status: { code: number | null };
    try {
      const [, , r] = await Promise.all([drain(call.out, stdout), drain(call.err, stderr), call.result]);
      status = r;
    } catch (e) {
      throw new Error(`could not run ${command}: ${(asFsError(e) as Error).message}`);
    } finally {
      clearTimeout(timer);
      if (kill) clearTimeout(kill);
      options.signal?.removeEventListener("abort", onAbort);
    }
    const result: ExecResult = { stdout: stdout.text(), stderr: stderr.text(), exitCode: status.code ?? -1, truncated: stdout.truncated || stderr.truncated };
    if (interrupted === "timeout") throw new ExecInterruptedError("timeout", result, `${command} timed out after ${options.timeoutMs}ms`);
    if (interrupted === "aborted") throw new ExecInterruptedError("aborted", result, `${command} was cancelled`);
    return result;
  }

  async readFile(path: string, options: { maxBytes?: number } = {}): Promise<string> {
    if (!(await this.target())) return this.local.readFile(path, options);
    const absolute = await this.confined(path, true);
    const max = options.maxBytes ?? DEFAULT_MAX_READ_BYTES;
    const handle = await storage.open(absolute, "r");
    try {
      const buffer = Buffer.alloc(max);
      const { bytesRead } = await handle.read(buffer, 0, max, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  }

  async writeFile(path: string, content: string): Promise<void> {
    if (!(await this.target())) return this.local.writeFile(path, content);
    const absolute = await this.confined(path);
    await storage.mkdir(dirname(absolute), { recursive: true });
    await storage.writeFile(absolute, content, "utf8");
  }

  async removeFile(path: string): Promise<boolean> {
    if (!(await this.target())) return this.local.removeFile(path);
    const absolute = await this.confined(path);
    const info = await storage.stat(absolute).catch(() => null);
    if (info === null) return false;
    if (info.isDirectory()) throw new Error(`${path} is a directory; only files can be deleted`);
    await storage.rm(absolute, { force: true });
    return true;
  }
}
