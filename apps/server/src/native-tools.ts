import { delimiter, dirname, join, win32 } from "node:path";
import { findCli, installCli, launchArgv, type AgentCli } from "@ucch/providers/cli-tools";
import { agentShellEnv, findShell, hostProbe, installPortableGit, nativeTerminalArgv, withWindowsEssentials, wslCommand, toWslPath } from "@ucch/providers/native-shell";
import { nativeFolder, projectIdOfPath } from "./trees.js";

const pending = new Map<AgentCli, Promise<unknown>>();

export function ensureCli(name: AgentCli, root: string, cwd: string) {
  const id = projectIdOfPath(root, cwd);
  if (id && nativeFolder(root, id)?.distro) return;
  const toolsDir = join(dirname(root), "tools");
  if (findCli(name, hostProbe(toolsDir))) return;
  const existing = pending.get(name);
  if (existing) return existing;
  const installing = installCli(name, { toolsDir }).finally(() => pending.delete(name));
  pending.set(name, installing);
  return installing;
}

let installingGit: Promise<void> | undefined;
export function prepareGit(root: string) {
  if (process.platform !== "win32") return;
  const toolsDir = join(dirname(root), "tools");
  return installingGit ??= (async () => {
    const shell = findShell(hostProbe(toolsDir));
    const bash = shell?.kind === "git-bash" ? shell.path : await installPortableGit({ toolsDir });
    const bin = win32.resolve(win32.dirname(bash), "..", "cmd");
    process.env.PATH = [bin, process.env.PATH].filter(Boolean).join(delimiter);
  })().catch((error: unknown) => {
    console.warn("Portable Git unavailable, using the system shell", error);
  });
}

export function linuxCommand(distro: string, cwd: string, argv: readonly string[], env?: NodeJS.ProcessEnv) {
  const args = argv.map((arg) => /^[a-z]:[\\/]|^\\\\wsl/i.test(arg) ? toWslPath(arg, distro) : arg);
  if (env) {
    const paths = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "UCCH_ROOT"];
    const pass = [...paths.filter((key) => env[key]).map((key) => key + "/p"),
      ...["UCCH_PREVIEW_HOST", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"].filter((key) => env[key])];
    env.WSLENV = [env.WSLENV, ...pass].filter(Boolean).join(":");
  }
  const launch = wslCommand(distro, cwd, args);
  return [launch.file, ...launch.args];
}

export function nativeLaunch(root: string, argv: readonly string[], env?: NodeJS.ProcessEnv, cwd?: string) {
  const id = cwd && projectIdOfPath(root, cwd);
  const distro = id && nativeFolder(root, id)?.distro;
  if (distro && cwd) return linuxCommand(distro, cwd, argv, env);
  const probe = hostProbe(join(dirname(root), "tools"));
  const shell = findShell(probe);
  if (env) {
    Object.assign(env, agentShellEnv(shell));
    if (process.platform === "win32") Object.assign(env, withWindowsEssentials(env as Record<string, string>));
  }
  const name = argv[0];
  if (name === "codex" || name === "claude") {
    const cli = findCli(name, probe);
    if (cli) return launchArgv(cli.path, argv.slice(1), probe);
  }
  return nativeTerminalArgv(argv, shell, { platform: process.platform });
}
