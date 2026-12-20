import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { hostProbe, whichIn, type ShellProbe } from "./native-shell.js";

/**
 * The agent CLIs on a native node (plan14 §5): Claude Code and Codex.
 *
 * - `findCli` uses the copy already on PATH (on Windows the `.exe`, or the
 *   `.cmd` shim npm writes), else the one installed under
 *   `<toolsDir>` by `installCli`.
 * - `cliVersion` asks it `--version`, spawned with an argument array and a
 *   timeout, never through a shell.
 * - `launchArgv` turns a found path into something `spawn` can start without
 *   `shell: true`: node refuses to spawn `.cmd` files directly, and running
 *   them through `cmd.exe` would mean quoting every argument for cmd. For an
 *   npm shim it runs node on the script the shim points at instead.
 *
 * Installing (`installCli`) runs `npm install --global --prefix <toolsDir>
 * <package>`, as the server image installs them globally. npm puts the
 * commands in `<toolsDir>/bin` on Linux and macOS and in `<toolsDir>` itself
 * on Windows; `findCli` looks in both. The runner is injectable: the desktop
 * passes one that uses its bundled node and npm, tests pass a fake.
 */

export type AgentCli = "claude" | "codex";

export const CLI_PACKAGES: Record<AgentCli, string> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
};

export interface CliProbe extends ShellProbe {
  /** Reads a text file (a `.cmd` shim); null when it cannot. */
  readText?: (path: string) => string | null;
}

export interface FoundCli {
  name: AgentCli;
  path: string;
  source: "path" | "tools";
}

function api(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/** Folders `installCli` puts commands in. */
export function toolsBinDirs(toolsDir: string, platform: NodeJS.Platform): string[] {
  const p = api(platform);
  return platform === "win32" ? [p.join(toolsDir, "bin"), toolsDir] : [p.join(toolsDir, "bin")];
}

/** The env with PATH replaced, whatever case its key had (`Path` on Windows). */
function withPath(env: Record<string, string | undefined>, path: string): Record<string, string | undefined> {
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== "PATH")), PATH: path };
}

export function findCli(name: AgentCli, probe: CliProbe = hostProbe()): FoundCli | null {
  const onPath = whichIn(name, probe);
  if (onPath) return { name, path: onPath, source: "path" };
  if (!probe.toolsDir) return null;
  const found = whichIn(name, { ...probe, env: withPath(probe.env, toolsBinDirs(probe.toolsDir, probe.platform).join(probe.platform === "win32" ? ";" : ":")) });
  return found ? { name, path: found, source: "tools" } : null;
}

/**
 * The script an npm `.cmd` shim runs: cmd-shim writes
 * `"%_prog%" "%dp0%\node_modules\pkg\cli.js" %*`, newer npm versions
 * `"%~dp0\node_modules\...js"`.
 */
export function shimTarget(shimPath: string, text: string): string | null {
  const m = /%~?dp0%?\\?((?:[^"%\r\n*]+?)\.[cm]?js)"/i.exec(text);
  if (!m) return null;
  const target = win32.normalize(win32.join(win32.dirname(shimPath), m[1]!));
  // The script must sit beside the shim, not anywhere a crafted shim points.
  return target.toLowerCase().startsWith(win32.dirname(shimPath).toLowerCase() + "\\") ? target : null;
}

/**
 * An argv `spawn` starts as is. POSIX and `.exe`: the path itself. A `.cmd`
 * or `.bat` npm shim: node (the shim's own `node.exe`, else node on PATH)
 * and the script. Any other batch file is refused rather than run through
 * cmd.exe with arguments it would reinterpret.
 */
export function launchArgv(path: string, args: readonly string[], probe: CliProbe = hostProbe()): string[] {
  if (probe.platform !== "win32" || !/\.(cmd|bat)$/i.test(path)) return [path, ...args];
  const readText = probe.readText ?? readTextFile;
  const text = readText(path);
  const script = text === null ? null : shimTarget(path, text);
  if (!script) throw new Error(`${path} is a batch file that is not an npm shim; it cannot be started without cmd.exe`);
  const beside = win32.join(win32.dirname(path), "node.exe");
  const node = probe.exists(beside) ? beside : whichIn("node.exe", probe);
  if (!node) throw new Error(`${path} needs node.exe, which is not on PATH`);
  return [node, script, ...args];
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export type CliRunner = (file: string, args: string[], options: { timeoutMs: number; env?: Record<string, string | undefined>; cwd?: string }) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const execRunner: CliRunner = (file, args, options) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: options.timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...(options.env ? { env: options.env } : {}), ...(options.cwd ? { cwd: options.cwd } : {}) }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

/** The CLI's version from `--version` (`2.1.3 (Claude Code)`, `codex-cli 0.98.0`), or null when it does not answer in time. */
export async function cliVersion(path: string, options: { run?: CliRunner; timeoutMs?: number; probe?: CliProbe } = {}): Promise<string | null> {
  const run = options.run ?? execRunner;
  let argv: string[];
  try {
    argv = launchArgv(path, ["--version"], options.probe ?? hostProbe());
  } catch {
    return null;
  }
  const out = await run(argv[0]!, argv.slice(1), { timeoutMs: options.timeoutMs ?? 10_000 }).catch(() => null);
  if (!out || out.code !== 0) return null;
  return /\d+\.\d+\.\d+(?:[-+][\w.]+)?/.exec(out.stdout)?.[0] ?? null;
}

/** Each agent CLI found, with its version: what the node reports and the desktop shows. */
export async function discoverClis(probe: CliProbe = hostProbe(), options: { run?: CliRunner; timeoutMs?: number } = {}): Promise<(FoundCli & { version: string | null })[]> {
  const out: (FoundCli & { version: string | null })[] = [];
  for (const name of Object.keys(CLI_PACKAGES) as AgentCli[]) {
    const found = findCli(name, probe);
    if (found) out.push({ ...found, version: await cliVersion(found.path, { ...options, probe }) });
  }
  return out;
}

/**
 * Installs an agent CLI into `<toolsDir>` with npm (plan14 §5: "install them
 * into `<appData>/tools` on first use"). `npm` is the npm command to run:
 * on Windows give its `npm-cli.js` through `launchArgv`, or a runner that
 * knows the bundled node. Returns the installed command.
 */
export async function installCli(
  name: AgentCli,
  options: { toolsDir: string; run?: CliRunner; npm?: readonly string[]; probe?: CliProbe; timeoutMs?: number; version?: string },
): Promise<FoundCli> {
  const probe = { ...(options.probe ?? hostProbe()), toolsDir: options.toolsDir };
  const run = options.run ?? execRunner;
  const npm = options.npm ?? (() => {
    const found = whichIn("npm", probe);
    if (!found) throw new Error("npm is not installed: cannot install the agent CLIs");
    return launchArgv(found, [], probe);
  })();
  const spec = `${CLI_PACKAGES[name]}@${options.version ?? "latest"}`;
  const args = [...npm.slice(1), "install", "--global", "--prefix", options.toolsDir, "--no-fund", "--no-audit", spec];
  const result = await run(npm[0]!, args, { timeoutMs: options.timeoutMs ?? 10 * 60_000 });
  if (result.code !== 0) throw new Error(`npm could not install ${spec}: ${(result.stderr || result.stdout).trim().slice(-500)}`);
  const found = findCli(name, { ...probe, env: withPath(probe.env, "") });
  if (!found) throw new Error(`npm installed ${spec} but ${name} is not in ${options.toolsDir}`);
  return found;
}
