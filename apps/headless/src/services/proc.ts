import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { NodeCallError, type Handlers } from "@ucch/node-link";
import { FORBIDDEN_ENV, HostProcessHost, forbiddenEnvFor, isOmpCredentialEnv, type ChildHandle, type ChildSignal, isCliProviderId } from "@ucch/providers";
import type { CredentialFile, CredentialRef } from "@ucch/protocol";
import { jail } from "@ucch/workspace-fs";
import { NODE_PATH_TOKENS } from "@ucch/protocol";
import { substituteAll, unfilled, type NodePaths } from "../paths.js";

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
 * turn was stopped, or the link dropped) kills the process group.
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

export function procHandlers(options: ProcOptions): Handlers & { running(): number } {
  const host = options.host ?? new HostProcessHost();
  const children = new Map<string, ChildHandle>();
  const changed = () => options.onRunsChanged?.(children.size);

  const handlers: Handlers = {
    "proc.spawn": async (
      p: { argv: string[]; cwd: string; env: Record<string, string>; stdin?: string; holdStdin?: boolean; overlay?: CredentialFile[]; credential?: CredentialRef; runId: string },
      ctx,
    ) => {
      if (children.size >= options.maxRuns) throw new NodeCallError("EBUSY", `this node is running its limit of ${options.maxRuns} processes`);
      if (children.has(p.runId)) throw new NodeCallError("EEXIST", `run ${p.runId} is already running`);
      const runDir = join(options.runRoot, p.runId.replace(/[^A-Za-z0-9_-]/g, "_"));
      await mkdir(runDir, { recursive: true, mode: 0o700 });
      await chmod(runDir, 0o700).catch(() => {});
      let creds: string | null = null;
      try {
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

        const child = host.spawn({ argv, cwd, env, ...(p.stdin !== undefined ? { stdin: p.stdin } : {}), ...(p.holdStdin ? { holdStdin: true } : {}) });
        children.set(p.runId, child);
        changed();
        const stop = () => child.signal("SIGTERM");
        ctx.signal.addEventListener("abort", stop, { once: true });

        if (p.holdStdin) {
          void (async () => {
            let pending = "";
            try {
              for await (const chunk of ctx.input) {
                pending += chunk.toString("utf8");
                let at: number;
                while ((at = pending.indexOf("\n")) !== -1) {
                  child.write(pending.slice(0, at));
                  pending = pending.slice(at + 1);
                }
              }
            } catch {
              /* the call ended */
            }
            if (pending) child.write(pending);
            child.endStdin();
          })();
        }

        for await (const { stream, line } of child.lines) {
          await (stream === "stdout" ? ctx.out : ctx.err).write(`${line}\n`).catch(() => {});
        }
        const status = await child.exited;
        ctx.signal.removeEventListener("abort", stop);
        return { pid: child.pid ?? null, code: status.code, signal: status.signal };
      } finally {
        children.delete(p.runId);
        changed();
        if (p.credential && creds) await options.credentials?.release(p.credential, p.runId).catch(() => {});
        await rm(runDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    "proc.signal": async (p: { runId: string; signal: ChildSignal | "SIGHUP" }) => {
      const child = children.get(p.runId);
      if (!child) return { found: false };
      child.signal(p.signal === "SIGHUP" ? "SIGTERM" : p.signal);
      return { found: true };
    },
  };
  return Object.assign(handlers, { running: () => children.size });
}
