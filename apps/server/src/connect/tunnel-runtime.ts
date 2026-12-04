import { spawn as nodeSpawn, execFile, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, constants } from "@ucch/workspace-fs/fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import type { TunnelStatus } from "@ucch/protocol";

/**
 * UCCH Connect's tunnel (plan9 §B): one owner for the `cloudflared` child
 * process, which starts it, watches it, restarts it and stops it.
 *
 * Its ingress is always this server's own loopback listener, so the tunnel
 * can reach nothing else on the machine. Cloudflare's edge terminates TLS;
 * from there the tunnel is an outbound connection, so no port is opened.
 *
 *   off → starting → connected ⇄ reconnecting → stopping → off
 *                 ↘ error (gave up restarting)   binary_missing
 */

export type TunnelConfig =
  | { mode: "quick" }
  | { mode: "named"; token: string; hostname: string };

export interface TunnelBinary {
  path: string;
  version: string | null;
}

type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface TunnelRuntimeOptions {
  /** Where ingress goes: this server's own listener, `http://127.0.0.1:$PORT`. */
  originUrl: string;
  /** Finds `cloudflared`; null when it is not installed. */
  findBinary: () => Promise<TunnelBinary | null>;
  /** Called once QUIC kept failing and HTTP/2 worked instead, so the next start begins there. */
  onForceHttp2?: () => void;
  log?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void; debug?(obj: object, msg: string): void };
  // Seams for tests.
  spawn?: Spawn;
  fetch?: (url: string) => Promise<{ ok: boolean }>;
  freePort?: () => Promise<number>;
  now?: () => number;
  random?: () => number;
  /** How often the metrics `/ready` endpoint is asked. */
  healthEveryMs?: number;
  /** How long a stopping child gets after SIGTERM before SIGKILL. */
  killGraceMs?: number;
}

const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** This many crashes inside the window and it stops trying. */
const CRASH_LIMIT = 10;
const CRASH_WINDOW_MS = 10 * 60_000;
/** QUIC dial failures in a row before falling back to HTTP/2. */
const QUIC_FAILURES_BEFORE_HTTP2 = 3;

const QUICK_URL = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;
const QUIC_FAILURE = /failed to dial (to edge with )?quic|quic.*(timeout|no recent network activity)|Failed to dial a quic connection/i;
const ERROR_LINE = /\b(ERR|error)\b/;

export class TunnelRuntime extends EventEmitter {
  readonly #options: Required<Pick<TunnelRuntimeOptions, "spawn" | "fetch" | "freePort" | "now" | "random" | "healthEveryMs" | "killGraceMs">> &
    TunnelRuntimeOptions;
  #status: TunnelStatus;
  #config: TunnelConfig | null = null;
  #http2 = false;
  #child: ChildProcess | null = null;
  #metricsPort = 0;
  #healthTimer: NodeJS.Timeout | null = null;
  #restartTimer: NodeJS.Timeout | null = null;
  #crashes: number[] = [];
  #attempt = 0;
  #quicFailures = 0;
  /** Bumped by every start and stop, so a late callback from an old child changes nothing. */
  #generation = 0;
  #binary: TunnelBinary | null = null;

  constructor(options: TunnelRuntimeOptions) {
    super();
    this.#options = {
      spawn: nodeSpawn as Spawn,
      fetch: async (url) => {
        const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
        await response.body?.cancel().catch(() => {});
        return { ok: response.ok };
      },
      freePort,
      now: Date.now,
      random: Math.random,
      healthEveryMs: 5_000,
      killGraceMs: 5_000,
      ...options,
    };
    this.#status = { state: "off", mode: "off", url: null, since: this.#iso(), lastError: null, protocol: "auto" };
  }

  get status(): TunnelStatus {
    return { ...this.#status };
  }

  /** The tunnel's hostname while one is up, for telling its requests apart. */
  get hostname(): string | null {
    if (this.#status.state !== "connected" && this.#status.state !== "reconnecting") return null;
    return this.#status.url ? new URL(this.#status.url).hostname : null;
  }

  /** The tunnel's public URL while it is connected. */
  get publicUrl(): string | null {
    return this.#status.state === "connected" ? this.#status.url : null;
  }

  get binary(): TunnelBinary | null {
    return this.#binary;
  }

  /** Looks for `cloudflared` without starting anything, for the settings page. Cached once found. */
  async probeBinary(): Promise<TunnelBinary | null> {
    if (!this.#binary) this.#binary = await this.#options.findBinary();
    return this.#binary;
  }

  /** Starts (or restarts with new settings) the tunnel. Resolves once the child is spawned, not when it connects. */
  async start(config: TunnelConfig, options: { forceHttp2?: boolean } = {}): Promise<TunnelStatus> {
    await this.stop();
    const generation = ++this.#generation;
    this.#config = config;
    this.#http2 = Boolean(options.forceHttp2);
    this.#crashes = [];
    this.#attempt = 0;
    this.#quicFailures = 0;
    this.#binary = await this.#options.findBinary();
    if (generation !== this.#generation) return this.status;
    if (!this.#binary) {
      this.#set({ state: "binary_missing", mode: config.mode, url: null, lastError: "cloudflared is not installed on this server" });
      return this.status;
    }
    this.#set({ state: "starting", mode: config.mode, url: config.mode === "named" ? `https://${config.hostname}` : null, lastError: null });
    await this.#launch(generation);
    return this.status;
  }

  /** Stops the tunnel; resolves once the child has exited. */
  async stop(): Promise<void> {
    this.#generation++;
    this.#clearTimers();
    const child = this.#child;
    this.#child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      this.#set({ state: "stopping" });
      await new Promise<void>((resolve) => {
        const kill = setTimeout(() => child.kill("SIGKILL"), this.#options.killGraceMs);
        kill.unref?.();
        child.once("exit", () => {
          clearTimeout(kill);
          resolve();
        });
        child.kill("SIGTERM");
      });
    }
    if (this.#status.state !== "off") this.#set({ state: "off", mode: "off", url: null });
    this.#config = null;
  }

  async #launch(generation: number): Promise<void> {
    const config = this.#config;
    const binary = this.#binary;
    if (!config || !binary) return;
    this.#metricsPort = await this.#options.freePort();
    if (generation !== this.#generation) return;

    const args = ["tunnel", "--no-autoupdate", "--metrics", `127.0.0.1:${this.#metricsPort}`];
    if (this.#http2) args.push("--protocol", "http2");
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Post-quantum key agreement between cloudflared and the edge, unless
    // the operator decided otherwise.
    if (env.TUNNEL_POST_QUANTUM === undefined) env.TUNNEL_POST_QUANTUM = "true";
    if (config.mode === "quick") {
      args.push("--url", this.#options.originUrl);
    } else {
      // In the environment, never in argv, where `ps` shows it to anyone on the machine.
      env.TUNNEL_TOKEN = config.token;
      args.push("run");
    }

    const child = this.#options.spawn(binary.path, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    this.#child = child;
    this.#status.protocol = this.#http2 ? "http2" : "auto";

    const onLine = (line: string) => this.#onLine(generation, line);
    for (const stream of [child.stdout, child.stderr]) {
      let buffered = "";
      stream?.setEncoding?.("utf8");
      stream?.on("data", (chunk: string | Buffer) => {
        buffered += chunk.toString();
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) onLine(line);
      });
    }
    // A spawn failure can report both an error and an exit: one crash, not two.
    let ended = false;
    const end = (code: number | null, reason: string | null) => {
      if (ended) return;
      ended = true;
      this.#onExit(generation, code, reason);
    };
    child.once("error", (error) => end(null, error.message));
    child.once("exit", (code, signal) => end(code, signal ? `killed by ${signal}` : null));

    this.#healthTimer = setInterval(() => void this.#checkHealth(generation), this.#options.healthEveryMs);
    this.#healthTimer.unref?.();
  }

  #onLine(generation: number, raw: string): void {
    if (generation !== this.#generation) return;
    const line = this.#redact(raw.trim());
    if (!line) return;
    this.#options.log?.debug?.({ line }, "cloudflared");

    if (this.#config?.mode === "quick" && !this.#status.url) {
      const match = QUICK_URL.exec(line);
      if (match) this.#set({ url: match[0] });
    }
    if (QUIC_FAILURE.test(line)) {
      this.#quicFailures++;
      if (!this.#http2 && this.#quicFailures >= QUIC_FAILURES_BEFORE_HTTP2) {
        this.#options.log?.warn({}, "cloudflared could not reach the edge over QUIC; retrying over HTTP/2");
        this.#http2 = true;
        this.#options.onForceHttp2?.();
        this.#restartNow(generation);
        return;
      }
    }
    if (ERROR_LINE.test(line)) this.#status.lastError = line.slice(0, 500);
  }

  async #checkHealth(generation: number): Promise<void> {
    if (generation !== this.#generation || !this.#child) return;
    let ready = false;
    try {
      ready = (await this.#options.fetch(`http://127.0.0.1:${this.#metricsPort}/ready`)).ok;
    } catch {
      ready = false;
    }
    if (generation !== this.#generation) return;
    const { state, url } = this.#status;
    if (ready && url) {
      if (state !== "connected") {
        this.#attempt = 0;
        this.#quicFailures = 0;
        this.#set({ state: "connected", lastError: null });
        this.#options.log?.info({ url }, "UCCH Connect tunnel is up");
      }
    } else if (state === "connected") {
      this.#set({ state: "reconnecting" });
    }
  }

  #onExit(generation: number, code: number | null, reason: string | null): void {
    if (generation !== this.#generation) return;
    this.#clearTimers();
    this.#child = null;
    const now = this.#options.now();
    this.#crashes = [...this.#crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
    const why = reason ?? `cloudflared exited with code ${code}`;
    if (this.#crashes.length >= CRASH_LIMIT) {
      this.#set({ state: "error", url: null, lastError: this.#status.lastError ?? why });
      this.#options.log?.warn({ reason: why }, "UCCH Connect tunnel kept failing; gave up");
      return;
    }
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.#attempt) * (0.5 + this.#options.random() * 0.5);
    this.#attempt++;
    // A quick tunnel gets a new address each time; a named one keeps its own.
    this.#set({
      state: "reconnecting",
      url: this.#config?.mode === "named" ? this.#status.url : null,
      lastError: this.#status.lastError ?? why,
    });
    this.#options.log?.warn({ reason: why, retryInMs: Math.round(delay) }, "UCCH Connect tunnel exited; restarting");
    this.#restartTimer = setTimeout(() => void this.#launch(generation), delay);
    this.#restartTimer.unref?.();
  }

  /** Restarts the child at once (the HTTP/2 fallback), without counting a crash. */
  #restartNow(generation: number): void {
    if (generation !== this.#generation) return;
    const child = this.#child;
    this.#clearTimers();
    this.#child = null;
    // A new generation: the old child's exit is not a crash.
    const next = ++this.#generation;
    const relaunch = () => void this.#launch(next);
    if (child && child.exitCode === null) {
      child.once("exit", relaunch);
      child.kill("SIGTERM");
    } else {
      relaunch();
    }
  }

  #clearTimers(): void {
    if (this.#healthTimer) clearInterval(this.#healthTimer);
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#healthTimer = null;
    this.#restartTimer = null;
  }

  /** Nothing that looks like a credential reaches the log or the UI. */
  #redact(line: string): string {
    let out = line;
    if (this.#config?.mode === "named" && this.#config.token) out = out.split(this.#config.token).join("[redacted]");
    return out.replace(/[A-Za-z0-9+/_=-]{60,}/g, "[redacted]");
  }

  #set(patch: Partial<TunnelStatus>): void {
    const before = this.#status;
    const next = { ...before, ...patch };
    if (patch.state && patch.state !== before.state) next.since = this.#iso();
    this.#status = next;
    if (next.state !== before.state || next.url !== before.url || next.lastError !== before.lastError) {
      this.emit("status", this.status);
    }
  }

  #iso(): string {
    return new Date((this.#options?.now ?? Date.now)()).toISOString();
  }
}

/** A port nothing is listening on, for `cloudflared`'s metrics server. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * `CLOUDFLARED_PATH`, else the first `cloudflared` on `PATH`. The version is
 * asked of the binary itself, and a binary that will not say is still used.
 */
export async function findCloudflared(explicit: string | undefined, path = process.env.PATH ?? ""): Promise<TunnelBinary | null> {
  const candidates = explicit ? [explicit] : path.split(delimiter).filter(Boolean).map((dir) => join(dir, "cloudflared"));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
    } catch {
      continue;
    }
    return { path: candidate, version: await cloudflaredVersion(candidate) };
  }
  return null;
}

function cloudflaredVersion(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(path, ["--version"], { timeout: 5_000 }, (error, stdout) => {
      if (error) return resolve(null);
      const match = /version\s+([\w.+-]+)/i.exec(stdout);
      resolve(match?.[1] ?? (stdout.trim().split("\n")[0]?.slice(0, 80) || null));
    });
  });
}
