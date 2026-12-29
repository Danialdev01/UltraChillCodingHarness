import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { asFsError } from "@ucch/node-link";
import { routeOf, rootOfRoute, toNodePaths } from "@ucch/workspace-fs";
import type { TerminalProcess } from "../terminals.js";
import { remoteRuns } from "./remote-runs.js";

/**
 * Terminals on a workspace's node (plan10 C5): `pty.open` for the life of the
 * terminal, its output streamed back, input, resize and close by id. Built
 * synchronously like a local pty -- what the reactor expects -- and bound to
 * the node or to a local pty once the route is known; anything typed or
 * resized before that is replayed in order.
 *
 * Only shells and command buttons come here. Sign-in terminals stay on main
 * (plan10 E1): the login folder they write is main's.
 */

export interface PtySpawnOptions {
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}

export function nodeTerminal(file: string, args: string[], options: PtySpawnOptions, local: () => TerminalProcess): TerminalProcess {
  const dataListeners: ((data: string) => void)[] = [];
  const exitListeners: ((e: { exitCode: number; signal?: number | string }) => void)[] = [];
  const pending: ((t: TerminalProcess) => void)[] = [];
  let bound: TerminalProcess | null = null;
  let exited = false;
  const exit = (e: { exitCode: number; signal?: number | string }) => {
    if (exited) return;
    exited = true;
    for (const l of exitListeners) l(e);
  };
  const say = (text: string) => {
    for (const l of dataListeners) l(text);
  };
  const bind = (t: TerminalProcess) => {
    bound = t;
    t.onData((d) => say(d));
    t.onExit((e) => exit(e));
    for (const f of pending.splice(0)) f(t);
  };

  void (async () => {
    let target;
    try {
      target = await routeOf(options.cwd);
    } catch (error) {
      say(`\r\n${(asFsError(error) as Error).message}\r\n`);
      exit({ exitCode: 1 });
      return;
    }
    if (!target) return bind(local());
    const mainRoot = rootOfRoute(options.cwd, target);
    const ptyId = randomUUID();
    let channel = target.channel;
    const closed = new AbortController();
    const decoder = new StringDecoder("utf8");
    const remote: TerminalProcess = {
      write: (data) => void channel.call("pty.input", { ptyId, data }).catch(() => {}),
      resize: (cols, rows) => {
        size = { cols, rows };
        void channel.call("pty.resize", { ptyId, cols, rows }).catch(() => {});
      },
      kill: () => {
        if (channel.isOpen) void channel.call("pty.close", { ptyId }).catch(() => {});
        else closed.abort();
      },
      onData: () => undefined,
      onExit: () => undefined,
    };
    let size: { cols: number; rows: number } | null = null;
    const result = remoteRuns().terminal(
      target,
      {
        ptyId,
        argv: [file, ...args].map((a) => toNodePaths(a, mainRoot)),
        cwd: toNodePaths(options.cwd, mainRoot),
        env: Object.fromEntries(Object.entries(options.env).map(([k, v]) => [k, toNodePaths(v, mainRoot)])),
        cols: options.cols,
        rows: options.rows,
      },
      (chunk) => say(decoder.write(chunk)),
      (state, next) => {
        channel = next;
        if (state === "lost") return say("\r\n\x1b[2m[The server is away. The terminal is still running there; what you type now is not sent.]\x1b[0m\r\n");
        say("\x1b[2m[Connected again.]\x1b[0m\r\n");
        if (size) void next.call("pty.resize", { ptyId, ...size }).catch(() => {});
      },
      closed.signal,
    );
    bind(remote);
    result.then(
      (r) => exit({ exitCode: r.code ?? 1, ...(r.signal !== null ? { signal: r.signal } : {}) }),
      (error: unknown) => {
        say(`\r\nThe server's terminal ended: ${(asFsError(error) as Error).message}\r\n`);
        exit({ exitCode: 1 });
      },
    );
  })();

  const later = (f: (t: TerminalProcess) => void) => (bound ? f(bound) : pending.push(f));
  return {
    write: (data) => later((t) => t.write(data)),
    resize: (cols, rows) => later((t) => t.resize(cols, rows)),
    kill: () => later((t) => t.kill()),
    onData: (l) => dataListeners.push(l),
    onExit: (l) => exitListeners.push(l),
  };
}
