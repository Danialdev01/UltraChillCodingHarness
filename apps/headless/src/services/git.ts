import { spawn } from "node:child_process";
import type { Handlers } from "@ucch/node-link";
import { jail } from "@ucch/workspace-fs";

/**
 * `git.exec` on the node (plan10 B4): git and nothing else, argv only, in a
 * jailed folder, with the same rebuilt environment main's `runGit` uses.
 *
 * Main decides the arguments (including any `-c credential...` it attaches for
 * one host). The node adds its own guard -- `core.fsmonitor` off, config files
 * pinned to /dev/null, no prompt -- and takes from main's env only the
 * variables git itself and main's credential helper read.
 */

const ENV_PREFIXES = ["GIT_", "UCCH_GIT_"];
const MAX_OUTPUT = 8 * 1024 * 1024;

export function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    LANG: process.env.LANG ?? "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oStrictHostKeyChecking=accept-new",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  for (const [k, v] of Object.entries(extra)) {
    if (ENV_PREFIXES.some((p) => k.startsWith(p)) && k !== "GIT_CONFIG_GLOBAL" && k !== "GIT_CONFIG_SYSTEM") env[k] = v;
  }
  // A token for the helper makes an empty askpass wrong: it would win over the helper.
  if (env.UCCH_GIT_TOKEN) delete env.GIT_ASKPASS;
  return env;
}

const ROOT_TOKEN = "@@UCCH_ROOT@@";

export function gitHandlers(root: string): Handlers {
  const fill = (v: string) => v.split(ROOT_TOKEN).join(root);
  return {
    "git.exec": async (p: { cwd: string; args: string[]; env?: Record<string, string>; timeoutMs?: number; input?: string }, ctx) => {
      const cwd = await jail(root, p.cwd);
      p = { ...p, args: p.args.map(fill), ...(p.env ? { env: Object.fromEntries(Object.entries(p.env).map(([k, v]) => [k, fill(v)])) } : {}) };
      // A path main wrote is the node's own root after filling: anything else absolute is refused.
      for (const a of p.args) if (a.startsWith("/") && a !== "/dev/null" && !a.startsWith(root)) throw Object.assign(new Error(`EJAIL: ${a}`), { code: "EJAIL" });
      return new Promise((resolve, reject) => {
        const child = spawn("git", ["-c", "core.fsmonitor=false", ...p.args], {
          cwd,
          env: gitEnv(p.env),
          stdio: ["pipe", "pipe", "pipe"],
          signal: ctx.signal,
          ...(p.timeoutMs ? { timeout: p.timeoutMs } : {}),
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let size = 0;
        const take = (into: Buffer[]) => (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_OUTPUT) {
            child.kill("SIGTERM");
            return;
          }
          into.push(chunk);
        };
        child.stdout.on("data", take(out));
        child.stderr.on("data", take(err));
        child.on("error", (e) => reject(e));
        child.on("close", (code, signal) => {
          if (size > MAX_OUTPUT) return reject(Object.assign(new Error("git output over 8 MiB"), { code: "EINVAL" }));
          resolve({
            code: code ?? (signal ? 128 + 15 : 1),
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        });
        child.stdin.on("error", () => {});
        if (p.input !== undefined) child.stdin.end(p.input);
        else child.stdin.end();
      });
    },
  };
}
