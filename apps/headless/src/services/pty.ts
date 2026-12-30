import { NodeCallError, type HandlerContext, type Handlers } from "@ucch/node-link";
import { jail } from "@ucch/workspace-fs";
import { substituteAll, type NodePaths } from "../paths.js";
import { refuseForbiddenEnv, relativeCwd } from "./proc.js";
import { SCOPE_ENV, scopeMark } from "./run-tree.js";

/**
 * Terminals on the node (plan10 B5, C5): `pty.open` is one call for the life
 * of the terminal, its output the call's `out` stream; `pty.input`,
 * `pty.resize` and `pty.close` address it by id. One opened with `detachMs`
 * outlives a lost link; `pty.attach` reads it on, from the last 256 KiB.
 */

const TAIL_BYTES = 256 * 1024;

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
  /** Waits while a placement's work is being stopped (`ProcService.scopeClear`). */
  scopeClear?: (scope: string) => Promise<void>;
}): Handlers & PtyService {
  interface Terminal {
    term: PtyLike;
    /** What was said since `start`, for a link that comes back. */
    tail: Buffer[];
    tailSize: number;
    end: number;
    deliver: ((chunk: Buffer) => void) | null;
    exit: Promise<{ pid: number; code: number | null; signal: number | null }>;
    done: boolean;
    detachMs: number | null;
    timer: NodeJS.Timeout | null;
  }
  const terminals = new Map<string, Terminal>();
  /** Terminals still starting: input and a resize that arrive meanwhile wait here, in order. */
  const opening = new Map<string, { input: string[]; size: { cols: number; rows: number } | null; close: boolean }>();
  const max = options.maxTerminals ?? 64;
  const forget = (id: string, t: Terminal) => {
    if (t.timer) clearTimeout(t.timer);
    if (terminals.get(id) === t) terminals.delete(id);
  };
  const leave = (id: string, t: Terminal) => {
    if (t.timer) clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      if (!t.done) t.term.kill();
      forget(id, t);
    }, t.detachMs!);
    t.timer.unref?.();
  };

  /** Sends a terminal's output on from `from` until it exits, or the link does. */
  const follow = async (id: string, t: Terminal, ctx: HandlerContext, from: number) => {
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
    let writing: Promise<void> = Promise.resolve();
    const send = (chunk: Buffer) => {
      writing = writing.then(() => ctx.out.write(chunk)).catch(() => {});
    };
    const start = t.end - t.tailSize;
    const missed = Buffer.concat(t.tail).subarray(Math.max(0, from - start));
    if (missed.length) send(missed);
    t.deliver = send;
    const lost = new Promise<never>((_, reject) => {
      const stop = () => {
        const reason = ctx.signal.reason as { code?: string } | undefined;
        if (t.deliver === send) {
          t.deliver = null;
          if (t.detachMs !== null && reason?.code === "ENODE_DOWN") leave(id, t);
          else {
            if (!t.done) t.term.kill();
            if (t.detachMs !== null) void t.exit.then(() => forget(id, t));
          }
        }
        if (t.detachMs !== null) reject(reason instanceof Error ? reason : new NodeCallError("ECANCELLED", "the link ended"));
      };
      if (ctx.signal.aborted) stop();
      else ctx.signal.addEventListener("abort", stop, { once: true });
    });
    lost.catch(() => {});
    const result = await Promise.race([t.exit, lost]);
    await writing;
    if (t.detachMs === null) forget(id, t);
    else leave(id, t);
    return result;
  };

  const handlers: Handlers = {
    "pty.open": async (p: { ptyId: string; detachMs?: number; argv: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; console?: boolean }, ctx) => {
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
      if (ctx.workspaceId && !p.console) env[SCOPE_ENV] = scopeMark(options.root, ctx.workspaceId);
      let term: PtyLike;
      try {
        const cwd = p.console ? options.consoleCwd! : await jail(options.root, relativeCwd(p.cwd));
        const spawn = options.spawn ?? (await defaultSpawn());
        if (ctx.workspaceId && !p.console) await options.scopeClear?.(ctx.workspaceId);
        term = spawn(argv[0]!, argv.slice(1), { name: "xterm-256color", cols: early.size?.cols ?? p.cols, rows: early.size?.rows ?? p.rows, cwd, env });
      } finally {
        opening.delete(p.ptyId);
      }
      let settle!: (value: { pid: number; code: number | null; signal: number | null }) => void;
      const t: Terminal = {
        term,
        tail: [],
        tailSize: 0,
        end: 0,
        deliver: null,
        exit: new Promise((resolve) => (settle = resolve)),
        done: false,
        detachMs: p.detachMs ?? null,
        timer: null,
      };
      terminals.set(p.ptyId, t);
      term.onData((data) => {
        const chunk = Buffer.from(data);
        t.end += chunk.length;
        if (t.detachMs !== null) {
          t.tail.push(chunk);
          t.tailSize += chunk.length;
          // A shell must never wait because nobody watches: the oldest goes.
          while (t.tailSize - t.tail[0]!.length >= TAIL_BYTES) t.tailSize -= t.tail.shift()!.length;
        }
        t.deliver?.(chunk);
      });
      term.onExit(({ exitCode, signal }) => {
        t.done = true;
        settle({ pid: term.pid, code: exitCode, signal: signal ?? null });
      });
      for (const data of early.input) term.write(data);
      if (early.close) term.kill();
      return follow(p.ptyId, t, ctx, 0);
    },
    "pty.attach": async (p: { ptyId: string; out: number }, ctx) => {
      const t = terminals.get(p.ptyId);
      if (!t) throw new NodeCallError("ENOENT", `terminal ${p.ptyId} is not on this node`);
      return follow(p.ptyId, t, ctx, p.out);
    },
    "pty.input": async (p: { ptyId: string; data: string }) => {
      const term = terminals.get(p.ptyId)?.term;
      const early = opening.get(p.ptyId);
      if (early) early.input.push(p.data);
      term?.write(p.data);
      return { found: !!term || !!early };
    },
    "pty.resize": async (p: { ptyId: string; cols: number; rows: number }) => {
      const term = terminals.get(p.ptyId)?.term;
      const early = opening.get(p.ptyId);
      if (early) early.size = { cols: p.cols, rows: p.rows };
      term?.resize(p.cols, p.rows);
      return { found: !!term || !!early };
    },
    "pty.close": async (p: { ptyId: string }) => {
      const term = terminals.get(p.ptyId)?.term;
      const early = opening.get(p.ptyId);
      if (early) early.close = true;
      term?.kill();
      return { found: !!term || !!early };
    },
  };
  return Object.assign(handlers, {
    list: () => [...terminals].filter(([, t]) => t.detachMs !== null).map(([ptyId, t]) => ({ ptyId, done: t.done })),
    drop: (ids: readonly string[]) => {
      for (const id of ids) {
        const t = terminals.get(id);
        if (!t) continue;
        if (!t.done) t.term.kill();
        forget(id, t);
      }
    },
    killAll: () => {
      for (const t of terminals.values()) if (!t.done) t.term.kill();
    },
  });
}

export interface PtyService {
  /** Terminals kept through a lost link. */
  list(): { ptyId: string; done: boolean }[];
  drop(ids: readonly string[]): void;
  killAll(): void;
}
