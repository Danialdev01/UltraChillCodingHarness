import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, sep } from "node:path";
import { asFsError, type LinkChannel } from "@ucch/node-link";
import { NODE_PATH_TOKENS, type CredentialFile, type CredentialRef } from "@ucch/protocol";
import type { RunGate } from "./run-gate.js";
import type { ChildHandle, ChildSignal, ExitStatus, OutputLine, ProcessHost, RunResult, SpawnSpec } from "@ucch/providers";
import { splitLines } from "@ucch/providers";
import { routeOf, rootOfRoute, type RemoteTarget } from "@ucch/workspace-fs";

/**
 * `ProcessHost` for every workspace, local or not (plan10 C3, C7).
 *
 * A spawn whose `cwd` is in a workspace on `local` goes to the host process
 * host as before. One on a headless node becomes a `proc.spawn` there:
 *
 * - main's workspace root, the CLI's login folder, the turn's run folder and
 *   the scheduler socket are written as the node's placeholders;
 * - files main wrote for this turn (the MCP config, Codex's bridge env) are
 *   read, translated the same way, and shipped as the run's overlay;
 * - the login folder becomes a credential reference the node materialises
 *   from its cache (plan10 E), after `credentials` has made sure the node
 *   holds the current version.
 *
 * The returned `ChildHandle` is the same surface the providers read: lines
 * in arrival order, `exited`, signals, held stdin.
 */

/** Which env var names a CLI's login folder, and the provider it is. */
const CRED_VARS: { envVar: string; provider: string; suffix: string }[] = [
  { envVar: "CLAUDE_CONFIG_DIR", provider: "claude", suffix: "" },
  { envVar: "CODEX_HOME", provider: "codex", suffix: "" },
  { envVar: "PI_CODING_AGENT_DIR", provider: "omp", suffix: `${sep}agent` },
];

/** No deadline: a `proc.spawn` call lasts as long as the process (0 is "none" to the channel). */
const SPAWN_DEADLINE_MS = 0;
/** The largest per-run file shipped with a spawn. */
const OVERLAY_MAX = 4 * 1024 * 1024;

export interface RemoteHostOptions {
  local: ProcessHost;
  credsRoot: string;
  bridgeSocket: string | null;
  /** Makes sure the node holds the login at its current version; returns the reference with that version. */
  credentials?: (nodeId: string, ref: Omit<CredentialRef, "version">, channel: LinkChannel) => Promise<CredentialRef>;
  /** A run that used a login ended on a node: the refresh lease is free (plan10 E3). */
  credentialsDone?: (nodeId: string, ref: CredentialRef) => void;
  /** Counts runs per workspace and holds new ones during a move (plan10 D3); with `workspaceOf`. */
  gate?: RunGate;
  /** What can hold a run in this folder: its placement key, and its project while on the project's own server. */
  workspaceOf?: (path: string) => Promise<string | readonly string[] | null>;
}

export interface TranslatedSpawn {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  overlay: CredentialFile[];
  credential: Omit<CredentialRef, "version"> | null;
}

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + sep);
}

/**
 * Rewrites a spawn for a node: pure apart from reading the overlay files.
 * Exported for tests.
 */
export async function translateSpawn(spec: SpawnSpec, mainRoot: string, options: Pick<RemoteHostOptions, "credsRoot" | "bridgeSocket">): Promise<TranslatedSpawn> {
  let credential: TranslatedSpawn["credential"] = null;
  let credsDir: string | null = null;
  for (const v of CRED_VARS) {
    const value = spec.env[v.envVar];
    if (!value || !under(value, options.credsRoot)) continue;
    const dir = v.suffix && value.endsWith(v.suffix) ? value.slice(0, -v.suffix.length) : value;
    const parts = dir.slice(options.credsRoot.length + 1).split(sep);
    if (parts.length !== 2) continue;
    credsDir = dir;
    credential = { subject: parts[0]!, provider: v.provider, dirName: parts[1]!, envVar: v.envVar };
    break;
  }

  const overlay = new Map<string, CredentialFile>();
  const runDir = credsDir ? `${credsDir}${sep}run` : null;
  const runFile = runDir ? new RegExp(`${runDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[A-Za-z0-9._-]+`, "g") : null;

  const plain = (value: string): string => {
    let out = value;
    if (options.bridgeSocket) out = out.split(options.bridgeSocket).join(NODE_PATH_TOKENS.bridge);
    if (credsDir) out = out.split(credsDir).join(NODE_PATH_TOKENS.creds);
    out = out.split(mainRoot + "/").join(`${NODE_PATH_TOKENS.root}/`);
    if (out === mainRoot) out = NODE_PATH_TOKENS.root;
    return out;
  };

  const ship = async (path: string): Promise<string> => {
    const name = basename(path);
    if (!overlay.has(name)) {
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.size > OVERLAY_MAX) return plain(path);
      // The file's own paths are main's too: translated like argv.
      const body = await readFile(path, "utf8");
      overlay.set(name, { path: name, data: Buffer.from(await translate(body)).toString("base64"), mode: info.mode & 0o777 });
    }
    return `${NODE_PATH_TOKENS.run}/${name}`;
  };

  const translate = async (value: string): Promise<string> => {
    if (!runFile) return plain(value);
    let out = "";
    let last = 0;
    for (const m of value.matchAll(runFile)) {
      out += plain(value.slice(last, m.index)) + (await ship(m[0]));
      last = m.index! + m[0].length;
    }
    return out + plain(value.slice(last));
  };

  const argv: string[] = [];
  for (const a of spec.argv) argv.push(await translate(a));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec.env)) env[k] = await translate(v);
  return { argv, env, cwd: plain(spec.cwd), overlay: [...overlay.values()], credential };
}

/** A queue of lines fed by two streams, read in arrival order. */
function lineQueue() {
  const queue: OutputLine[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  let failure: Error | null = null;
  return {
    push(line: OutputLine) {
      queue.push(line);
      wake?.();
      wake = null;
    },
    end(error?: Error) {
      done = true;
      if (error) failure = error;
      wake?.();
      wake = null;
    },
    lines: {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<OutputLine>> {
            for (;;) {
              const line = queue.shift();
              if (line) return { value: line, done: false };
              if (done) {
                if (failure) throw failure;
                return { value: undefined, done: true };
              }
              await new Promise<void>((r) => (wake = r));
            }
          },
        };
      },
    } as AsyncIterable<OutputLine>,
  };
}

export function remoteChild(channel: LinkChannel, target: Pick<RemoteTarget, "nodeId" | "workspaceId">, t: TranslatedSpawn, spec: SpawnSpec, credential: CredentialRef | null): ChildHandle {
  const runId = randomUUID();
  const call = channel.open(
    "proc.spawn",
    {
      argv: t.argv,
      cwd: t.cwd,
      env: t.env,
      runId,
      ...(spec.stdin !== undefined ? { stdin: spec.stdin } : {}),
      ...(spec.holdStdin ? { holdStdin: true } : {}),
      ...(t.overlay.length ? { overlay: t.overlay } : {}),
      ...(credential ? { credential } : {}),
    },
    { deadlineMs: SPAWN_DEADLINE_MS },
  );
  const q = lineQueue();
  const pump = async (stream: AsyncIterable<Buffer>, name: "stdout" | "stderr") => {
    const split = splitLines();
    try {
      for await (const chunk of stream) for (const line of split.push(chunk.toString("utf8"))) q.push({ stream: name, line });
    } catch {
      /* the call's result says why */
    }
    const tail = split.flush();
    if (tail !== null) q.push({ stream: name, line: tail });
  };
  const pumps = Promise.all([pump(call.out, "stdout"), pump(call.err, "stderr")]);
  let spawnError: Error | null = null;
  const exited: Promise<ExitStatus> = call.result.then(
    (r) => ({ code: r.code, signal: r.signal }),
    (e: unknown) => {
      spawnError = asFsError(e) as Error;
      return { code: null, signal: null };
    },
  );
  void Promise.all([pumps, exited]).then(() => q.end(spawnError ? new Error(`could not run ${spec.argv[0]} on the server: ${spawnError.message}`) : undefined));
  if (!spec.holdStdin) call.input.end();
  let stdinOpen = Boolean(spec.holdStdin);
  const endStdin = () => {
    if (!stdinOpen) return;
    stdinOpen = false;
    call.input.end();
  };
  void exited.then(endStdin);
  return {
    lines: q.lines,
    exited,
    write(line) {
      if (!stdinOpen) return;
      void call.input.write(line.endsWith("\n") ? line : `${line}\n`).catch(() => {});
    },
    endStdin,
    signal(sig: ChildSignal) {
      void channel.call("proc.signal", { runId, signal: sig }).catch(() => {});
    },
  };
}

export class RoutedProcessHost implements ProcessHost {
  constructor(private readonly options: RemoteHostOptions) {}

  spawn(spec: SpawnSpec): ChildHandle {
    return this.start(spec, true);
  }

  /** A run's process, or (ungated) a short command's: `run` is not held by a move. */
  private start(spec: SpawnSpec, gated: boolean): ChildHandle {
    // `spawn` is synchronous; the route is not. A handle that forwards to
    // whichever child the route decides on.
    const q = lineQueue();
    let child: ChildHandle | null = null;
    const early: (() => void)[] = [];
    let leave: (() => void) | null = null;
    const ready = (async () => {
      const { gate, workspaceOf } = this.options;
      if (gated && gate && workspaceOf) {
        const held = await workspaceOf(spec.cwd).catch(() => null);
        if (held) leave = gate.enterAll(typeof held === "string" ? [held] : held);
      }
      const target = await routeOf(spec.cwd);
      if (!target) return this.options.local.spawn(spec);
      const t = await translateSpawn(spec, rootOfRoute(spec.cwd, target), this.options);
      const credential = t.credential
        ? this.options.credentials
          ? await this.options.credentials(target.nodeId, t.credential, target.channel)
          : { ...t.credential, version: 0 }
        : null;
      const c = remoteChild(target.channel, target, t, spec, credential);
      if (credential && this.options.credentialsDone) {
        const done = this.options.credentialsDone;
        void c.exited.finally(() => done(target.nodeId, credential));
      }
      return c;
    })();
    const exited = ready.then(
      async (c) => {
        child = c;
        if (leave) {
          const end = leave;
          void c.exited.finally(end);
        }
        for (const f of early.splice(0)) f();
        void (async () => {
          try {
            for await (const line of c.lines) q.push(line);
            q.end();
          } catch (e) {
            q.end(e as Error);
          }
        })();
        return c.exited;
      },
      (e: unknown) => {
        leave?.();
        q.end(new Error(`could not run ${spec.argv[0]}: ${(asFsError(e) as Error).message}`));
        return { code: null, signal: null } as ExitStatus;
      },
    );
    const later = (f: () => void) => (child ? f() : early.push(f));
    return {
      lines: q.lines,
      exited,
      write: (line) => later(() => child!.write(line)),
      endStdin: () => later(() => child!.endStdin()),
      signal: (sig) => later(() => child!.signal(sig)),
    };
  }

  async run(spec: SpawnSpec, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
    const target = await routeOf(spec.cwd).catch((e: unknown) => {
      throw new Error(`could not run ${spec.argv[0]}: ${(asFsError(e) as Error).message}`);
    });
    if (!target) return this.options.local.run(spec, options);
    const child = this.start(spec, false);
    const timer = options.timeoutMs ? setTimeout(() => child.signal("SIGTERM"), options.timeoutMs) : undefined;
    const stop = () => child.signal("SIGTERM");
    options.signal?.addEventListener("abort", stop, { once: true });
    const out: string[] = [];
    const err: string[] = [];
    try {
      for await (const { stream, line } of child.lines) (stream === "stdout" ? out : err).push(line);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
    }
    return { ...(await child.exited), stdout: out.join("\n"), stderr: err.join("\n") };
  }
}
