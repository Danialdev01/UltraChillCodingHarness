import { execFile } from "node:child_process";
import { chmod, mkdir, writeFile } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ArgvWrapper } from "../child-priority.js";

/**
 * The server's one client of codebase-memory-mcp (plan7 §1): a single MCP
 * session over stdio to `codebase-memory-mcp`, which attaches to one
 * coordination daemon under the server's account. Every CBM process runs
 * with the environment `cbmEnv` builds -- never the server's own -- so
 * all of them share one cache root and one rendezvous, and none of them
 * sees a credential, a real home or the agent CLIs' configs.
 *
 * Started on first use. A call has a deadline and honours an abort; when
 * the process dies, calls in flight fail with a retryable error and the
 * next start waits out an exponential backoff (1 s doubling to 60 s), so a
 * crash loop costs a start a minute, not a start per call.
 *
 * What CBM v0.12.1 actually does (read from its source, plan7 todo 1):
 *
 *  - `index_repository{async:true}` returns at once and is polled with
 *    `index_repository{status:true}` -- not `index_status` -- whose `state`
 *    is queued, running, cancelling, succeeded, failed or cancelled.
 *    `cross-repo-intelligence` refuses `async` and runs to the end.
 *  - The background watcher only follows the project of an open MCP
 *    session, which this server's session never has: freshness is the
 *    server's own HEAD check (`service.ts`), and the watcher is switched off.
 *  - After each MCP `initialize` the daemon starts one update check, which
 *    runs `curl` from PATH. The PATH given here starts with a directory
 *    holding a `curl` that exits at once, so the check fails quietly and
 *    nothing leaves the machine; git and everything else resolve as usual.
 *  - The keys `ignore_worktrees`, `install_hooks`, `index_max_rss_mb` and
 *    `index_max_duration_seconds` do not exist. Worktrees are never indexed
 *    because the server never asks for one; memory is `CBM_MEM_BUDGET_MB`,
 *    read when the daemon starts; a job's duration is bounded by the
 *    server's own poll.
 */

export class CodeIndexError extends Error {
  constructor(
    message: string,
    /** Worth trying again later: the process restarted, a call timed out. */
    readonly retryable: boolean,
    /** CBM's own error, as it came, when it gave one. */
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "CodeIndexError";
  }
}

export interface CbmPaths {
  root: string;
  /** `CBM_CACHE_DIR`: the indexes and `_config.db`. */
  cache: string;
  /** `CBM_RUNTIME_DIR`: where the daemon's rendezvous is made. */
  run: string;
  /** HOME, so nothing under a real home is read or written. */
  home: string;
  /** First on PATH: the `curl` that answers every update check with a failure. */
  shim: string;
}

export function cbmPaths(root: string): CbmPaths {
  return { root, cache: join(root, "cache"), run: join(root, "run"), home: join(root, "home"), shim: join(root, "bin") };
}

/** The directories, private to the server user, and the curl shim. */
export async function prepareCbmRoot(paths: CbmPaths): Promise<void> {
  for (const dir of [paths.root, paths.cache, paths.run, paths.home, paths.shim]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // mkdir leaves an existing directory's mode alone; CBM refuses a cache
    // or rendezvous another account could write to.
    await chmod(dir, 0o700);
  }
  const curl = join(paths.shim, "curl");
  await writeFile(curl, "#!/bin/sh\n# UCCH: CBM's update check stays on this machine (plan7 §1).\nexit 7\n", { mode: 0o755 });
  await chmod(curl, 0o755);
}

export interface CbmEnvInput {
  paths: CbmPaths;
  /** `CBM_ALLOWED_ROOT`: `index_repository` refuses any path outside it. */
  allowedRoot: string;
  workers?: number | undefined;
  memBudgetMb?: number | undefined;
}

/** The whole environment of every CBM process: nothing inherited, no credentials. */
export function cbmEnv(input: CbmEnvInput): Record<string, string> {
  return {
    HOME: input.paths.home,
    XDG_CONFIG_HOME: join(input.paths.home, ".config"),
    XDG_CACHE_HOME: join(input.paths.home, ".cache"),
    PATH: [input.paths.shim, "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    LANG: "C.UTF-8",
    TMPDIR: input.paths.run,
    CBM_CACHE_DIR: input.paths.cache,
    CBM_RUNTIME_DIR: input.paths.run,
    CBM_ALLOWED_ROOT: input.allowedRoot,
    CBM_LOG_LEVEL: "warn",
    ...(input.workers ? { CBM_WORKERS: String(input.workers) } : {}),
    ...(input.memBudgetMb ? { CBM_MEM_BUDGET_MB: String(input.memBudgetMb) } : {}),
  };
}

export interface CbmToolResult {
  text: string;
  isError: boolean;
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CbmClientOptions {
  bin: string;
  paths: CbmPaths;
  allowedRoot: string;
  workers?: number | undefined;
  /** Read at each start: the daemon captures it once. */
  memBudgetMb?: () => number | undefined;
  wrapArgv?: ArgvWrapper;
  log?: (message: string, details?: Record<string, unknown>) => void;
  /** A call's deadline. 20 s, which fits inside the bridge's 30 s. */
  timeoutMs?: number;
  backoff?: { initialMs: number; maxMs: number; stableMs: number };
  now?: () => number;
  /** Tests: the transport to a server, instead of spawning `bin`. */
  transport?: () => Transport;
  /** Tests: a one-shot command, instead of running `bin`. */
  runCommand?: (args: string[]) => Promise<CommandResult>;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_BACKOFF = { initialMs: 1_000, maxMs: 60_000, stableMs: 60_000 };
/** The stderr lines kept for the log when the process dies. */
const STDERR_TAIL = 20;

export class CbmClient {
  #client: Client | null = null;
  #connecting: Promise<Client> | null = null;
  #crashes = 0;
  #retryAt = 0;
  #upSince = 0;
  #disposed = false;
  /** Set while the server closes the session itself: not a crash. */
  #closing = new WeakSet<Client>();
  #stderr: string[] = [];
  #pid: number | null = null;

  constructor(private readonly options: CbmClientOptions) {}

  get #now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The MCP process's pid while it runs. */
  get pid(): number | null {
    return this.#client ? this.#pid : null;
  }

  get running(): boolean {
    return this.#client !== null;
  }

  env(): Record<string, string> {
    return cbmEnv({
      paths: this.options.paths,
      allowedRoot: this.options.allowedRoot,
      workers: this.options.workers,
      memBudgetMb: this.options.memBudgetMb?.(),
    });
  }

  /** One CBM tool call. Throws `CodeIndexError`; a tool's own error comes back as `isError`. */
  async call(
    name: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<CbmToolResult> {
    if (this.#disposed) throw new CodeIndexError("the code index is shutting down", false);
    if (options.signal?.aborted) throw new CodeIndexError(`${name} was cancelled`, false);
    const client = await this.#connect();
    const timeout = options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
      const result = await client.callTool({ name, arguments: args }, undefined, {
        timeout,
        maxTotalTimeout: timeout,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const content = Array.isArray(result.content) ? (result.content as { type?: unknown; text?: unknown }[]) : [];
      const text = content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("\n");
      return { text, isError: result.isError === true };
    } catch (error) {
      if (options.signal?.aborted) throw new CodeIndexError(`${name} was cancelled`, false);
      if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
        throw new CodeIndexError(`${name} took longer than ${Math.round(timeout / 1000)} s`, true);
      }
      if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) {
        throw new CodeIndexError("the code index stopped while answering; it restarts on its own", true);
      }
      throw new CodeIndexError(`${name} failed: ${firstLine(error)}`, true);
    }
  }

  /** A one-shot CBM command (`config set`, `daemon stop`) with the same environment. */
  command(args: string[], timeoutMs = 30_000): Promise<CommandResult> {
    if (this.options.runCommand) return this.options.runCommand(args);
    const env = this.env();
    const argv = (this.options.wrapArgv ?? ((a: readonly string[]) => [...a]))([this.options.bin, ...args], env, this.options.paths.home);
    return new Promise((resolve) => {
      execFile(
        argv[0]!,
        argv.slice(1),
        { env, cwd: this.options.paths.home, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => {
          // A non-zero exit carries its number; a spawn failure or a kill does not (null).
          const exit = (error as { code?: unknown } | null)?.code;
          resolve({
            code: error ? (typeof exit === "number" ? exit : null) : 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr || (error ? error.message : "")),
          });
        },
      );
    });
  }

  /**
   * Closes the session and stops the daemon, so the next call starts both
   * afresh: after a change the daemon reads only at its start (its memory
   * budget).
   */
  async restart(): Promise<void> {
    await this.#close();
    await this.command(["daemon", "stop"], 15_000).catch(() => undefined);
    this.#crashes = 0;
    this.#retryAt = 0;
  }

  /** At server shutdown: the session, then the daemon it started. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await this.#close();
    await this.command(["daemon", "stop"], 10_000).catch(() => undefined);
  }

  async #close(): Promise<void> {
    const pending = this.#connecting;
    if (pending) await pending.catch(() => undefined);
    const client = this.#client;
    this.#client = null;
    if (!client) return;
    this.#closing.add(client);
    await client.close().catch(() => undefined);
  }

  async #connect(): Promise<Client> {
    if (this.#client) return this.#client;
    if (this.#connecting) return this.#connecting;
    const wait = this.#retryAt - this.#now;
    if (wait > 0) {
      throw new CodeIndexError(`the code index is restarting (in ${Math.ceil(wait / 1000)} s)`, true);
    }
    this.#connecting = this.#start();
    try {
      return await this.#connecting;
    } catch (error) {
      this.#crashed("start", error);
      throw new CodeIndexError(`could not start the code index: ${firstLine(error)}`, true);
    } finally {
      this.#connecting = null;
    }
  }

  async #start(): Promise<Client> {
    let transport: Transport;
    if (this.options.transport) {
      transport = this.options.transport();
      this.#pid = null;
    } else {
      const env = this.env();
      const argv = (this.options.wrapArgv ?? ((a: readonly string[]) => [...a]))([this.options.bin], env, this.options.paths.home);
      const stdio = new StdioClientTransport({ command: argv[0]!, args: argv.slice(1), env, cwd: this.options.paths.home, stderr: "pipe" });
      this.#stderr = [];
      stdio.stderr?.on("data", (chunk: Buffer | string) => {
        for (const line of String(chunk).split("\n")) {
          if (!line.trim()) continue;
          this.#stderr.push(line.slice(0, 500));
          if (this.#stderr.length > STDERR_TAIL) this.#stderr.shift();
        }
      });
      transport = stdio;
    }
    const client = new Client({ name: "ucch-server", version: "1.0.0" });
    client.onclose = () => this.#onClose(client);
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    if (transport instanceof StdioClientTransport) this.#pid = transport.pid;
    if (this.#disposed) {
      this.#closing.add(client);
      await client.close().catch(() => undefined);
      throw new CodeIndexError("the code index is shutting down", false);
    }
    this.#client = client;
    this.#upSince = this.#now;
    return client;
  }

  #onClose(client: Client): void {
    if (this.#client === client) this.#client = null;
    if (this.#closing.has(client) || this.#disposed) return;
    this.#crashed("exit", null);
  }

  #crashed(when: "start" | "exit", error: unknown): void {
    const backoff = this.options.backoff ?? DEFAULT_BACKOFF;
    const stable = this.#upSince > 0 && this.#now - this.#upSince >= backoff.stableMs;
    this.#crashes = stable ? 1 : this.#crashes + 1;
    const delay = Math.min(backoff.maxMs, backoff.initialMs * 2 ** (this.#crashes - 1));
    this.#retryAt = this.#now + delay;
    this.#upSince = 0;
    this.options.log?.(when === "start" ? "code index failed to start" : "code index process exited", {
      retryInMs: delay,
      crashes: this.#crashes,
      ...(error ? { error: firstLine(error) } : {}),
      ...(this.#stderr.length ? { stderr: this.#stderr.slice(-5) } : {}),
    });
  }
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300);
}

/** `codebase-memory-mcp --version`: the version, or why it is unusable. */
export async function probeCodeIndex(
  bin: string,
  env: Record<string, string>,
  run: (bin: string, args: string[], env: Record<string, string>) => Promise<CommandResult> = (file, args, environment) =>
    new Promise((resolve) => {
      execFile(file, args, { env: environment, timeout: 15_000, encoding: "utf8" }, (error, stdout, stderr) =>
        resolve({ code: error ? 1 : 0, stdout: String(stdout ?? ""), stderr: String(stderr || (error ? error.message : "")) }),
      );
    }),
): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
  const result = await run(bin, ["--version"], env);
  const output = `${result.stdout}\n${result.stderr}`;
  const version = /\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/.exec(output)?.[1];
  if (result.code !== 0 || !version) {
    const why = (result.stderr || result.stdout).trim().split("\n")[0] || `exit ${result.code}`;
    return { ok: false, reason: `${bin} --version failed: ${why.slice(0, 200)}` };
  }
  return { ok: true, version };
}
