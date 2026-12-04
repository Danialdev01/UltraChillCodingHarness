import { NodeCallError, type Handlers } from "@ucch/node-link";
import { jail } from "@ucch/workspace-fs";
import { substituteAll, type NodePaths } from "../paths.js";
import { refuseForbiddenEnv, relativeCwd } from "./proc.js";

/**
 * Terminals on the node (plan10 B5, C5): `pty.open` is one call for the life
 * of the terminal, its output the call's `out` stream; `pty.input`,
 * `pty.resize` and `pty.close` address it by id.
 */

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

export function ptyHandlers(options: { root: string; paths: Omit<NodePaths, "run" | "creds">; spawn?: PtySpawn; maxTerminals?: number }): Handlers {
  const terminals = new Map<string, PtyLike>();
  const max = options.maxTerminals ?? 64;
  return {
    "pty.open": async (p: { ptyId: string; argv: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number }, ctx) => {
      if (terminals.size >= max) throw new NodeCallError("EBUSY", "too many terminals on this node");
      if (terminals.has(p.ptyId)) throw new NodeCallError("EEXIST", `terminal ${p.ptyId} is open`);
      const paths: NodePaths = { ...options.paths, run: options.root, creds: null };
      const argv = substituteAll(p.argv, paths);
      const env = substituteAll(p.env, paths);
      refuseForbiddenEnv(env);
      const cwd = await jail(options.root, relativeCwd(p.cwd));
      const spawn = options.spawn ?? (await defaultSpawn());
      const term = spawn(argv[0]!, argv.slice(1), { name: "xterm-256color", cols: p.cols, rows: p.rows, cwd, env });
      terminals.set(p.ptyId, term);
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
      term?.write(p.data);
      return { found: !!term };
    },
    "pty.resize": async (p: { ptyId: string; cols: number; rows: number }) => {
      const term = terminals.get(p.ptyId);
      term?.resize(p.cols, p.rows);
      return { found: !!term };
    },
    "pty.close": async (p: { ptyId: string }) => {
      const term = terminals.get(p.ptyId);
      term?.kill();
      return { found: !!term };
    },
  };
}
