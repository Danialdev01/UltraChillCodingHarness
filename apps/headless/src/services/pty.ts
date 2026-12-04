import { NodeCallError, type Handlers } from "@ucch/node-link";
import { jail } from "@ucch/workspace-fs";
import { substituteAll, type NodePaths } from "../paths.js";
import { refuseForbiddenEnv, relativeCwd } from "./proc.js";

/**
 * Terminals on the node (plan10 B5, C5): `pty.open` is one call for the life
 * of the terminal, its output the call's `out` stream; `pty.input`,
 * `pty.resize` and `pty.close` address it by id.
 */

function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"));
}

export interface PtyLike {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void } | (() => void);
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): { dispose(): void } | (() => void);
}

export type PtySpawn = (file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }) => PtyLike;

async function defaultSpawn(): Promise<PtySpawn> {
  const pty = await import("@lydell/node-pty");
  return pty.spawn as unknown as PtySpawn;
}

export function ptyHandlers(options: {
  root: string;
  paths: Omit<NodePaths, "run" | "creds">;
  spawn?: PtySpawn;
  maxTerminals?: number;
  /** The server console's folder (plan10 C8): the node's `DATA_DIR`. Without it, consoles are refused. */
  consoleCwd?: string;
}): Handlers {
  const terminals = new Map<string, PtyLike>();
  /** Terminals still starting: input and a resize that arrive meanwhile wait here, in order. */
  const opening = new Map<string, { input: string[]; size: { cols: number; rows: number } | null; close: boolean }>();
  const max = options.maxTerminals ?? 64;
  return {
    "pty.open": async (p: { ptyId: string; argv: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; console?: boolean }, ctx) => {
      if (p.console && !options.consoleCwd) throw new NodeCallError("EUNSUPPORTED", "this node has no server console");
      if (terminals.size >= max) throw new NodeCallError("EBUSY", "too many terminals on this node");
      if (terminals.has(p.ptyId) || opening.has(p.ptyId)) throw new NodeCallError("EEXIST", `terminal ${p.ptyId} is open`);
      const early = { input: [] as string[], size: null as { cols: number; rows: number } | null, close: false };
      opening.set(p.ptyId, early);
      const paths: NodePaths = { ...options.paths, run: options.root, creds: null };
      const argv = substituteAll(p.argv, paths);
      // A console is the node's own shell: its (scrubbed) environment, plus what main asked for.
      const env = p.console ? { ...cleanEnv(process.env), ...substituteAll(p.env, paths) } : substituteAll(p.env, paths);
      refuseForbiddenEnv(env);
      let term: PtyLike;
      try {
        const cwd = p.console ? options.consoleCwd! : await jail(options.root, relativeCwd(p.cwd));
        const spawn = options.spawn ?? (await defaultSpawn());
        term = spawn(argv[0]!, argv.slice(1), { name: "xterm-256color", cols: early.size?.cols ?? p.cols, rows: early.size?.rows ?? p.rows, cwd, env });
      } finally {
        opening.delete(p.ptyId);
      }
      terminals.set(p.ptyId, term);
      for (const data of early.input) term.write(data);
      if (early.close) term.kill();
      try {
        return await new Promise<{ pid: number; code: number | null; signal: number | null }>((resolve) => {
          let writing: Promise<void> = Promise.resolve();
          term.onData((data) => {
            writing = writing.then(() => ctx.out.write(data)).catch(() => {});
          });
          term.onExit(({ exitCode, signal }) => {
            void writing.then(() => resolve({ pid: term.pid, code: exitCode, signal: signal ?? null }));
          });
          ctx.signal.addEventListener("abort", () => term.kill(), { once: true });
        });
      } finally {
        terminals.delete(p.ptyId);
      }
    },
    "pty.input": async (p: { ptyId: string; data: string }) => {
      const term = terminals.get(p.ptyId);
      const early = opening.get(p.ptyId);
      if (early) early.input.push(p.data);
      term?.write(p.data);
      return { found: !!term || !!early };
    },
    "pty.resize": async (p: { ptyId: string; cols: number; rows: number }) => {
      const term = terminals.get(p.ptyId);
      const early = opening.get(p.ptyId);
      if (early) early.size = { cols: p.cols, rows: p.rows };
      term?.resize(p.cols, p.rows);
      return { found: !!term || !!early };
    },
    "pty.close": async (p: { ptyId: string }) => {
      const term = terminals.get(p.ptyId);
      const early = opening.get(p.ptyId);
      if (early) early.close = true;
      term?.kill();
      return { found: !!term || !!early };
    },
  };
}
