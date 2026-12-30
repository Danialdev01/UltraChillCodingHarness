import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { NodeCallError, type HandlerContext, type Handlers, type StreamSink } from "@ucch/node-link";
import { FORBIDDEN_ENV, HostProcessHost, forbiddenEnvFor, isOmpCredentialEnv, type ChildHandle, type ChildSignal, isCliProviderId } from "@ucch/providers";
import type { CredentialFile, CredentialRef } from "@ucch/protocol";
import { jail } from "@ucch/workspace-fs";
import { NODE_PATH_TOKENS } from "@ucch/protocol";
import { substituteAll, unfilled, type NodePaths } from "../paths.js";
import { RunSpool } from "./run-spool.js";
import { killMarked, RUN_ENV, SCOPE_ENV, scopeMark } from "./run-tree.js";

/** `cwd` is relative to the root, or written `@@UCCH_ROOT@@/…`. */
export function relativeCwd(cwd: string): string {
  const rest = cwd.startsWith(NODE_PATH_TOKENS.root) ? cwd.slice(NODE_PATH_TOKENS.root.length) : cwd;
  return rest.replace(/^\/+/, "") || ".";
}

/**
 * `proc.spawn` and `proc.signal` on the node (plan10 B5).
 *
 * A spawn is one call for the whole life of the process: stdout and stderr
 * stream back as lines, later stdin lines arrive on the call's `in` stream,
 * and the call settles with the exit status. Cancelling the call (main's
 * turn was stopped) kills the process group.
 *
 * A run spawned with `detachMs` outlives the link (plan17 D3): its output is
 * kept in a spool, and `proc.attach` reads on from the byte main has. Without
 * main it goes on for `detachMs`; in a workspace that fails over, only for
 * what `proc.fence` allows. Without `detachMs` a lost link stops it.
 *
 * Before it starts, the node:
 * - refuses any env that would carry an API key past the subscription login
 *   (`FORBIDDEN_ENV`, plan10 E5), and any placeholder it cannot fill;
 * - writes the run's overlay files into its private folder;
 * - materialises the login main referenced (plan10 E2), through `credentials`.
 */

export interface CredentialMaterialiser {
  /** The folder the CLI should use for this login, ready to read. */
  acquire(ref: CredentialRef, runId: string): Promise<string>;
  /** The run is over: write rotated tokens back and wipe the folder when nobody else uses it. */
  release(ref: CredentialRef, runId: string): Promise<void>;
}

export interface ProcOptions {
  root: string;
  runRoot: string;
  bridgeSocket: string | null;
  maxRuns: number;
  credentials?: CredentialMaterialiser;
  /** For tests: the host that starts children. */
  host?: HostProcessHost;
  onRunsChanged?: (running: number) => void;
  /** Where output main has not taken goes once it is too much for memory; on a disk, unlike `runRoot`. */
  spoolRoot?: string;
  /** The terminals kept through a lost link, for `proc.list`. */
  terminals?: () => { ptyId: string; done: boolean }[];
  log?: (message: string) => void;
}

/**
 * The stray-key guard of plan10 E5, as main applies it: no API key may ride
 * along with a subscription login. For omp only the keys it is allowed
 * (`ALLOWED_CREDENTIAL_ENV`) pass; for any other process none do.
 */
export function refuseForbiddenEnv(env: Record<string, string>, provider?: string): void {
  const bad = provider && isCliProviderId(provider) ? forbiddenEnvFor(provider, env) : FORBIDDEN_ENV.find((name) => name in env);
  if (bad) throw new NodeCallError("EACCES", `refused: ${bad} must not reach a CLI that bills a subscription login`);
}

/** Clears API keys from the node's own environment at boot: nothing it starts can inherit them. */
export function scrubProcessEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = [];
  for (const name of Object.keys(env)) {
    if ((FORBIDDEN_ENV as readonly string[]).includes(name) || isOmpCredentialEnv(name)) {
      delete env[name];
      removed.push(name);
    }
  }
  return removed;
}

function overlayPath(runDir: string, file: string): string {
  const path = resolve(runDir, file);
  if (!path.startsWith(runDir + sep)) throw new NodeCallError("EJAIL", `overlay path outside the run folder: ${file}`);
  return path;
}

async function writeOverlay(runDir: string, files: CredentialFile[]): Promise<void> {
  for (const f of files) {
    const path = overlayPath(runDir, f.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, Buffer.from(f.data, "base64"), { mode: f.mode ?? 0o600 });
  }
}

interface Run {
  id: string;
  scope: string | undefined;
  child: ChildHandle;
  out: RunSpool;
  err: RunSpool;
  /** Bytes of input the child was given, or is about to be. */
  input: number;
  /** The rest of a line whose end has not come. */
  pending: string;
  decoder: StringDecoder;
  inputEnded: boolean;
  /** The reader of the current link's input, once it has handed over all it had. */
  reading: Promise<void>;
  /** The exit, after the login was written back and the run's folder removed. */
  finished: Promise<{ pid: number | null; code: number | null; signal: string | null }>;
  done: boolean;
  detachMs: number | null;
  /** Ends the current link's delivery when another takes over. */
  taken: AbortController | null;
  timer: NodeJS.Timeout | null;
}

export interface ProcService {
  /** Processes going now. */
  running(): number;
  /** Stops every run, with all it started: this node was revoked or disabled, or is stopping. */
  killAll(): Promise<void>;
  /** Placements that fail over, and how long after `provenAt` theirs must be gone. */
  fences(): ReadonlyMap<string, number>;
  /** Stops what a placement's runs and terminals started, wherever it is now. */
  killScope(scope: string): Promise<void>;
  /** Resolves once no `killScope` of the placement is at work: what starts sooner carries its mark and is stopped too. */
  scopeClear(scope: string | null | undefined): Promise<void>;
}

const linkLost = (signal: AbortSignal) => (signal.reason as { code?: string } | undefined)?.code === "ENODE_DOWN";

export function procHandlers(options: ProcOptions): Handlers & ProcService {
  // The spool holds back what main has not taken, so the host must hold the process back too.
  const host = options.host ?? new HostProcessHost({ maxQueuedBytes: 1024 * 1024 });
  const log = options.log ?? (() => {});
  const runs = new Map<string, Run>();
  /** Runs still being set up: they count, and their id is taken. */
  const starting = new Map<string, Promise<unknown>>();
  let fences = new Map<string, number>();
  /** Placements being stopped (`killScope`). */
  const stopping = new Map<string, Promise<void>>();
  const running = () => starting.size + [...runs.values()].filter((r) => !r.done).length;
  const changed = () => options.onRunsChanged?.(running());

  const killRun = async (run: Run): Promise<void> => {
    if (!run.done) run.child.signal("SIGTERM");
    const left = await killMarked(RUN_ENV, [run.id]);
    if (left.length) log(`could not stop ${left.length} process(es) of run ${run.id}`);
  };

  const forget = async (run: Run): Promise<void> => {
    if (runs.get(run.id) === run) runs.delete(run.id);
    if (run.timer) clearTimeout(run.timer);
    run.taken?.abort();
    await Promise.all([run.out.dispose(), run.err.dispose()]);
  };

  /** Nobody reads this run now: it has `detachMs` for main to come back. */
  const leave = (run: Run): void => {
    if (run.timer) clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      log(`run ${run.id}: main did not come back in time`);
      void killRun(run)
        .then(() => run.finished.catch(() => {}))
        .then(() => forget(run));
    }, run.detachMs!);
    run.timer.unref?.();
  };

  const feed = async (run: Run, input: AsyncIterable<Buffer>): Promise<void> => {
    try {
      for await (const chunk of input) {
        run.input += chunk.length;
        run.pending += run.decoder.write(chunk);
        let at: number;
        while ((at = run.pending.indexOf("\n")) !== -1) {
          run.child.write(run.pending.slice(0, at));
          run.pending = run.pending.slice(at + 1);
        }
      }
    } catch {
      // The call ended. A detached run's next link sends on from `run.input`.
      if (run.detachMs !== null) return;
    }
    run.inputEnded = true;
    if (run.pending) run.child.write(run.pending);
    run.pending = "";
    run.child.endStdin();
  };

  /** Streams a run to main from the given places until it ends, or the link does. */
  const deliver = async (run: Run, ctx: HandlerContext, from: { out: number; err: number }, input: boolean) => {
    run.taken?.abort();
    const taken = (run.taken = new AbortController());
    if (run.timer) clearTimeout(run.timer);
    run.timer = null;
    const cancelled = () => {
      if (!linkLost(ctx.signal) || run.detachMs === null) {
        run.child.signal("SIGTERM");
        if (run.detachMs !== null) void run.finished.catch(() => {}).then(() => forget(run));
      } else if (run.taken === taken) leave(run);
    };
    if (ctx.signal.aborted) cancelled();
    else ctx.signal.addEventListener("abort", cancelled, { once: true });
    const stop = AbortSignal.any([ctx.signal, taken.signal]);
    if (input && !run.inputEnded) run.reading = feed(run, ctx.input);
    const send = async (spool: RunSpool, sink: StreamSink, start: number) => {
      let at = start;
      spool.trim(start);
      for (;;) {
        const chunk = await spool.read(at, stop);
        if (!chunk) return;
        await sink.write(chunk);
        at += chunk.length;
        spool.trim(start + sink.acked);
      }
    };
    try {
      await Promise.all([send(run.out, ctx.out, from.out), send(run.err, ctx.err, from.err)]);
    } catch (error) {
      // A detached run whose link went keeps its output here. Anyone else's has nowhere to go: drain it.
      if (!stop.aborted) throw error;
    }
    if (run.detachMs === null) {
      const drain = async (spool: RunSpool) => {
        for (let at = spool.start; ; ) {
          const chunk = await spool.read(at);
          if (!chunk) return;
          at += chunk.length;
          spool.trim(at);
        }
      };
      await Promise.all([drain(run.out), drain(run.err)]);
    } else if (stop.aborted) throw ctx.signal.aborted ? ctx.signal.reason : new NodeCallError("ECANCELLED", "another link took this run over");
    const result = await run.finished;
    ctx.signal.removeEventListener("abort", cancelled);
    // Main drops it when it has the result; without that word it goes after a while.
    if (run.detachMs !== null) leave(run);
    return result;
  };

  const handlers: Handlers = {
    "proc.spawn": async (
      p: { argv: string[]; cwd: string; env: Record<string, string>; stdin?: string; holdStdin?: boolean; overlay?: CredentialFile[]; credential?: CredentialRef; runId: string; detachMs?: number },
      ctx,
    ) => {
      if (running() >= options.maxRuns) throw new NodeCallError("EBUSY", `this node is running its limit of ${options.maxRuns} processes`);
      if (runs.has(p.runId) || starting.has(p.runId)) throw new NodeCallError("EEXIST", `run ${p.runId} is already running`);
      let started!: () => void;
      starting.set(p.runId, new Promise<void>((resolve) => (started = resolve)));
      const name = p.runId.replace(/[^A-Za-z0-9_-]/g, "_");
      const runDir = join(options.runRoot, name);
      let creds: string | null = null;
      const cleanUp = async () => {
        if (p.credential && creds) await options.credentials?.release(p.credential, p.runId).catch(() => {});
        await rm(runDir, { recursive: true, force: true }).catch(() => {});
      };
      let run: Run;
      try {
        await mkdir(runDir, { recursive: true, mode: 0o700 });
        await chmod(runDir, 0o700).catch(() => {});
        if (p.overlay?.length) await writeOverlay(runDir, p.overlay);
        if (p.credential) {
          if (!options.credentials) throw new NodeCallError("EUNSUPPORTED", "this node cannot materialise logins");
          creds = await options.credentials.acquire(p.credential, p.runId);
        }
        const paths: NodePaths = { root: options.root, run: runDir, creds, bridge: options.bridgeSocket };
        const argv = substituteAll(p.argv, paths);
        const env = substituteAll(p.env, paths);
        refuseForbiddenEnv(env, p.credential?.provider);
        for (const v of [...argv, ...Object.values(env)]) {
          const token = unfilled(v);
          if (token) throw new NodeCallError("EINVAL", `nothing on this node fills ${token}`);
        }
        const cwd = await jail(options.root, relativeCwd(p.cwd));
        await service.scopeClear(ctx.workspaceId);
        // Stopped, or cut off with nobody to come back to, before it began.
        if (ctx.signal.aborted && (p.detachMs === undefined || !linkLost(ctx.signal))) throw new NodeCallError("ECANCELLED", "cancelled before it started");

        env[RUN_ENV] = p.runId;
        if (ctx.workspaceId) env[SCOPE_ENV] = scopeMark(options.root, ctx.workspaceId);
        const child = host.spawn({ argv, cwd, env, ...(p.stdin !== undefined ? { stdin: p.stdin } : {}), ...(p.holdStdin ? { holdStdin: true } : {}) });
        const spool = (stream: string) => new RunSpool({ path: join(options.spoolRoot ?? options.runRoot, `${name}.${stream}`) });
        const out = spool("out");
        const err = spool("err");
        run = {
          id: p.runId,
          scope: ctx.workspaceId,
          child,
          out,
          err,
          input: 0,
          pending: "",
          decoder: new StringDecoder("utf8"),
          inputEnded: !p.holdStdin,
          reading: Promise.resolve(),
          done: false,
          detachMs: p.detachMs ?? null,
          taken: null,
          timer: null,
          finished: Promise.resolve({ pid: null, code: null, signal: null }),
        };
        const current = run;
        current.finished = (async () => {
          try {
            for await (const { stream, line } of child.lines) await (stream === "stdout" ? out : err).append(Buffer.from(`${line}\n`));
            const status = await child.exited;
            return { pid: child.pid ?? null, code: status.code, signal: status.signal };
          } finally {
            await cleanUp();
            out.finish();
            err.finish();
            current.done = true;
            changed();
          }
        })();
        current.finished.catch(() => {});
        runs.set(p.runId, current);
      } catch (error) {
        await cleanUp();
        throw error;
      } finally {
        starting.delete(p.runId);
        started();
        changed();
      }
      try {
        return await deliver(run, ctx, { out: 0, err: 0 }, Boolean(p.holdStdin));
      } finally {
        if (run.detachMs === null) await forget(run);
      }
    },
    "proc.attach": async (p: { runId: string; out: number; err: number; input: number }, ctx) => {
      const run = runs.get(p.runId);
      if (!run) throw new NodeCallError("ENOENT", `run ${p.runId} is not on this node`);
      await run.reading;
      // Either would repeat or skip bytes, which is worse than starting again.
      if (p.input !== run.input) throw new NodeCallError("EINVAL", `run ${p.runId} has ${run.input} bytes of input, not ${p.input}`);
      if (p.out < run.out.start || p.out > run.out.end || p.err < run.err.start || p.err > run.err.end) throw new NodeCallError("EINVAL", `run ${p.runId} no longer has the output from there`);
      return deliver(run, ctx, p, true);
    },
    "proc.drop": async (p: { runIds: string[] }) => {
      await Promise.all(
        p.runIds.map(async (id) => {
          const run = runs.get(id);
          if (!run) return;
          if (!run.done) {
            run.taken?.abort();
            await killRun(run);
            await run.finished.catch(() => {});
          }
          await forget(run);
        }),
      );
      return {};
    },
    "proc.list": async () => {
      // One whose link went while it was being set up is a run too: main asks for it next.
      await Promise.all(starting.values());
      return {
      runs: await Promise.all(
        [...runs.values()]
          .filter((r) => r.detachMs !== null)
          .map(async (r) => {
            // What an ended link had already brought is counted first.
            if (r.taken?.signal.aborted || r.timer) await r.reading;
            return { runId: r.id, input: r.input, done: r.done };
          }),
      ),
      terminals: options.terminals?.() ?? [],
      };
    },
    "proc.fence": async (p: { fences: { workspaceId: string; ms: number }[] }) => {
      fences = new Map(p.fences.map((f) => [f.workspaceId, f.ms]));
      return {};
    },
    "proc.signal": async (p: { runId: string; signal: ChildSignal | "SIGHUP" }) => {
      const run = runs.get(p.runId);
      if (!run || run.done) return { found: false };
      run.child.signal(p.signal === "SIGHUP" ? "SIGTERM" : p.signal);
      return { found: true };
    },
  };
  const service: ProcService = {
    running,
    fences: () => fences,
    async killAll() {
      await Promise.all([...runs.values()].map(killRun));
    },
    killScope(scope) {
      const under = stopping.get(scope);
      if (under) return under;
      const stop = (async () => {
        for (const run of runs.values()) if (run.scope === scope && !run.done) run.child.signal("SIGTERM");
        const left = await killMarked(SCOPE_ENV, [scopeMark(options.root, scope)]);
        if (left.length) log(`could not stop ${left.length} process(es) of ${scope}`);
      })().finally(() => stopping.delete(scope));
      stopping.set(scope, stop);
      return stop;
    },
    async scopeClear(scope) {
      for (let stop; scope && (stop = stopping.get(scope)); ) await stop.catch(() => {});
    },
  };
  return Object.assign(handlers, service);
}
