import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

/**
 * The shell agents and terminals use on a native node (plan14 D9, §5).
 *
 * Windows, in order:
 *   1. Git Bash: `git.exe` on PATH (its `..\bin\bash.exe`), then the standard
 *      install folders (`%ProgramFiles%\Git`, `%LocalAppData%\Programs\Git`).
 *   2. A portable Git under `<toolsDir>/git`, installed by
 *      `installPortableGit` on first use.
 *   3. PowerShell 7 (`pwsh.exe`).
 *   4. Windows PowerShell, which every Windows has.
 * Linux and macOS: `$SHELL`, then `/bin/bash`, then `/bin/sh`.
 *
 * Detection reads the filesystem and environment through `ShellProbe`, so
 * tests describe a Windows machine on Linux. A container never calls this:
 * it runs what main asked for, as before.
 *
 * WSL2 (plan14 Phase 6): `wslCommand` builds `wsl.exe -d <distro> --cd
 * <path> -- argv...` as an argument array, never a shell line, and
 * `toWslPath` / `fromWslPath` translate paths between the two sides.
 */

export type ShellKind = "git-bash" | "pwsh" | "powershell" | "posix";

export interface ShellInfo {
  /** The executable, absolute. */
  path: string;
  /** Arguments for an interactive terminal. */
  args: string[];
  kind: ShellKind;
  /** Environment the shell (and agent CLIs using it) needs on top of the run's own. */
  env: Record<string, string>;
}

export interface ShellProbe {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  /** True when a regular file exists at the path. */
  exists(path: string): boolean;
  /** `<dataDir>/tools`, for the portable Git. */
  toolsDir?: string | null;
}

export function hostProbe(toolsDir?: string | null): ShellProbe {
  return {
    platform: process.platform,
    env: process.env,
    exists: (path) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    },
    toolsDir: toolsDir ?? null,
  };
}

/** Reads an environment variable case-insensitively on Windows, where `Path` and `PATH` are one. */
export function envValue(env: Record<string, string | undefined>, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Finds a command on PATH. On Windows only names with an executable
 * extension count (`PATHEXT`, `.exe` before `.cmd`): npm drops an
 * extensionless POSIX script beside every shim, which Windows cannot run.
 */
export function whichIn(name: string, probe: Pick<ShellProbe, "platform" | "env" | "exists">): string | null {
  const win = probe.platform === "win32";
  const p = win ? win32 : posix;
  const path = envValue(probe.env, "PATH", probe.platform) ?? "";
  const dirs = path.split(win ? ";" : ":").map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter((d) => d && p.isAbsolute(d));
  const exts = win
    ? (envValue(probe.env, "PATHEXT", probe.platform) ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => [".com", ".exe", ".bat", ".cmd"].includes(e))
    : [""];
  const hasExt = win && exts.some((e) => name.toLowerCase().endsWith(e));
  for (const dir of dirs) {
    for (const ext of hasExt ? [""] : exts) {
      const candidate = p.join(dir, name + ext);
      if (probe.exists(candidate)) return candidate;
    }
  }
  return null;
}

/** Environment Git Bash needs: real symlinks (or a clear failure), and start in the folder given rather than `$HOME`. */
const GIT_BASH_ENV = { MSYS: "winsymlinks:nativestrict", CHERE_INVOKING: "1" };

function gitBash(path: string): ShellInfo {
  return { path, args: ["--login", "-i"], kind: "git-bash", env: { ...GIT_BASH_ENV } };
}

/** Where `bash.exe` sits relative to a `git.exe`: `cmd\git.exe`, `bin\git.exe` or `mingw64\bin\git.exe`. */
export function bashBesideGit(gitExe: string): string[] {
  const dir = win32.dirname(gitExe);
  return [win32.join(dir, "..", "bin", "bash.exe"), win32.join(dir, "bash.exe"), win32.join(dir, "..", "..", "bin", "bash.exe")];
}

export function portableGitDir(toolsDir: string): string {
  return win32.join(toolsDir, "git");
}

function findWindowsShell(probe: ShellProbe): ShellInfo | null {
  const env = (name: string) => envValue(probe.env, name, "win32");
  const git = whichIn("git.exe", probe);
  if (git) {
    for (const bash of bashBesideGit(git)) if (probe.exists(bash)) return gitBash(win32.normalize(bash));
  }
  const installs = [env("ProgramFiles"), env("ProgramW6432"), env("ProgramFiles(x86)")].filter((d): d is string => !!d).map((d) => win32.join(d, "Git"));
  const local = env("LOCALAPPDATA");
  if (local) installs.push(win32.join(local, "Programs", "Git"));
  for (const dir of installs) {
    const bash = win32.join(dir, "bin", "bash.exe");
    if (probe.exists(bash)) return gitBash(bash);
  }
  if (probe.toolsDir) {
    const bash = win32.join(portableGitDir(probe.toolsDir), "bin", "bash.exe");
    if (probe.exists(bash)) return gitBash(bash);
  }
  const pwsh =
    whichIn("pwsh.exe", probe) ??
    [env("ProgramFiles"), env("ProgramW6432")]
      .filter((d): d is string => !!d)
      .map((d) => win32.join(d, "PowerShell", "7", "pwsh.exe"))
      .find((p) => probe.exists(p)) ??
    null;
  if (pwsh) return { path: pwsh, args: ["-NoLogo"], kind: "pwsh", env: {} };
  const root = env("SystemRoot") ?? env("windir") ?? "C:\\Windows";
  const builtIn = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const powershell = probe.exists(builtIn) ? builtIn : whichIn("powershell.exe", probe);
  if (powershell) return { path: powershell, args: ["-NoLogo"], kind: "powershell", env: {} };
  return null;
}

function findPosixShell(probe: ShellProbe): ShellInfo | null {
  const fromEnv = probe.env.SHELL;
  const candidates = [...(fromEnv && posix.isAbsolute(fromEnv) ? [fromEnv] : []), "/bin/bash", "/bin/sh"];
  const path = candidates.find((c) => probe.exists(c));
  return path ? { path, args: ["-l"], kind: "posix", env: {} } : null;
}

/** The shell for this machine, or null when there is none (a broken Windows without PowerShell). */
export function findShell(probe: ShellProbe = hostProbe()): ShellInfo | null {
  return probe.platform === "win32" ? findWindowsShell(probe) : findPosixShell(probe);
}

/**
 * What an agent CLI is given on top of its run's env (plan14 §5): the shell
 * it should run its tools in. Claude Code on Windows looks for Git Bash
 * through `CLAUDE_CODE_GIT_BASH_PATH`.
 */
export function agentShellEnv(shell: ShellInfo | null): Record<string, string> {
  if (!shell) return {};
  if (shell.kind === "git-bash") return { ...shell.env, SHELL: shell.path, CLAUDE_CODE_GIT_BASH_PATH: shell.path };
  return { ...shell.env, SHELL: shell.path };
}

/**
 * Variables a Windows process cannot do without. Main sends a run's whole
 * environment, but a run built elsewhere may lack them, and without
 * `SystemRoot` even name resolution fails. Only filled in when missing.
 */
const WINDOWS_ESSENTIAL_ENV = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "PATH", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "HOMEDRIVE", "HOMEPATH"];

export function withWindowsEssentials(env: Record<string, string>, host: Record<string, string | undefined> = process.env): Record<string, string> {
  const out = { ...env };
  const have = new Set(Object.keys(out).map((k) => k.toUpperCase()));
  for (const name of WINDOWS_ESSENTIAL_ENV) {
    if (have.has(name.toUpperCase())) continue;
    const value = envValue(host, name, "win32");
    if (value !== undefined) out[name] = value;
  }
  return out;
}

const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

/** `/bin/sh`, `bash`, `C:\Git\bin\bash.exe`: the name of a POSIX shell, or null. */
function posixShellName(file: string): string | null {
  const base = win32.basename(file).toLowerCase().replace(/\.exe$/, "");
  return POSIX_SHELLS.has(base) ? base : null;
}

/**
 * The argv a terminal really starts on a native node.
 *
 * Main writes terminals for Linux (`/bin/bash -l`, or the console's
 * `/bin/sh -c "...exec bash -l"`). On Windows a POSIX shell becomes the
 * detected one: Git Bash takes the same arguments; PowerShell gets its own
 * interactive arguments, or `-Command` for a `-c` line. A console always
 * opens the detected shell. On Linux and macOS argv is kept unless it names
 * an absolute shell that does not exist here (`/bin/bash` on NixOS).
 */
export function nativeTerminalArgv(argv: readonly string[], shell: ShellInfo | null, options: { platform: NodeJS.Platform; console?: boolean; exists?: (path: string) => boolean }): string[] {
  const [file, ...args] = argv;
  if (!shell) return [...argv];
  if (options.console || !file) return [shell.path, ...shell.args];
  if (!posixShellName(file)) return [...argv];
  if (options.platform !== "win32") {
    const exists = options.exists ?? hostProbe().exists;
    return posix.isAbsolute(file) && !exists(file) ? [shell.path, ...args] : [...argv];
  }
  if (shell.kind === "git-bash" || shell.kind === "posix") return [shell.path, ...args];
  const c = args.indexOf("-c");
  if (c !== -1 && args[c + 1] !== undefined) return [shell.path, "-NoLogo", "-Command", args[c + 1]!];
  return [shell.path, ...shell.args];
}

// --- WSL ----------------------------------------------------------------

/** A distro name as `wsl -l` shows it; refuses anything that could read as an option. */
export function checkDistro(distro: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(distro)) throw new Error(`not a WSL distro name: ${JSON.stringify(distro)}`);
  return distro;
}

const WSL_UNC = /^(?:\\\\|\/\/)(?:wsl\$|wsl\.localhost)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;

/**
 * A Windows path as WSL sees it:
 *   `C:\x\y` → `/mnt/c/x/y`;  `\\wsl$\Ubuntu\home\a` → `/home/a`.
 * Pass `distro` to refuse a `\\wsl$` path into another distro. Other UNC
 * shares, `\\?\` and drive-relative paths are refused. A path already
 * POSIX (`/home/a`) is returned normalised.
 */
export function toWslPath(path: string, distro?: string): string {
  if (path.startsWith("/") && !path.startsWith("//")) return posix.normalize(path);
  const unc = WSL_UNC.exec(path);
  if (unc) {
    if (distro !== undefined && unc[1]!.toLowerCase() !== distro.toLowerCase()) throw new Error(`${path} is in WSL distro ${unc[1]}, not ${distro}`);
    const rest = (unc[2] ?? "").split(/[\\/]/).filter(Boolean);
    // Resolve `..` against the distro root, never above it.
    return posix.resolve("/", ...rest);
  }
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(path);
  if (!drive) throw new Error(`not an absolute Windows path WSL can reach: ${path}`);
  const rest = (drive[2] ?? "").split(/[\\/]/).filter(Boolean);
  const inside = posix.resolve("/", ...rest);
  return inside === "/" ? `/mnt/${drive[1]!.toLowerCase()}` : `/mnt/${drive[1]!.toLowerCase()}${inside}`;
}

/** The reverse: `/mnt/c/x/y` → `C:\x\y`; `/home/a` → `\\wsl$\<distro>\home\a`. */
export function fromWslPath(path: string, distro: string): string {
  if (!path.startsWith("/")) throw new Error(`not an absolute WSL path: ${path}`);
  const norm = posix.normalize(path);
  const mnt = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(norm);
  if (mnt) return `${mnt[1]!.toUpperCase()}:\\${(mnt[2] ?? "").split("/").filter(Boolean).join("\\")}`;
  const rest = norm.split("/").filter(Boolean).join("\\");
  return `\\\\wsl$\\${checkDistro(distro)}${rest ? `\\${rest}` : ""}`;
}

/** `wsl.exe -d <distro> --cd <path> -- argv...`: a file and an argument array to spawn as is. */
export function wslCommand(distro: string, cwd: string, argv: readonly string[]): { file: string; args: string[] } {
  if (argv.length === 0) throw new Error("wslCommand needs a command");
  return { file: "wsl.exe", args: ["-d", checkDistro(distro), "--cd", toWslPath(cwd, distro), "--", ...argv] };
}

// --- Portable Git ---------------------------------------------------------

/** git-for-windows' latest release, read once on first use (not on every start: the API is rate-limited). */
export const GIT_FOR_WINDOWS_LATEST = "https://api.github.com/repos/git-for-windows/git/releases/latest";
const ASSET_PREFIX = "https://github.com/git-for-windows/git/releases/download/";
const PORTABLE_ASSET = /^PortableGit-\d+\.\d+\.\d+(?:\.\d+)?-64-bit\.7z\.exe$/;

export interface PortableGitRelease {
  tag: string;
  asset: string;
  url: string;
  sha256: string;
}

/**
 * The hashes a git-for-windows release publishes: its notes end with a
 * `Filename | SHA-256` table.
 */
export function parseReleaseHashes(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*\|?\s*([A-Za-z0-9][\w.+-]*)\s*\|\s*([0-9a-fA-F]{64})\s*\|?\s*$/.exec(line);
    if (m) out.set(m[1]!, m[2]!.toLowerCase());
  }
  return out;
}

/**
 * Picks the 64-bit PortableGit asset of a release and its published hash.
 * When GitHub also reports the asset's digest, both must agree.
 */
export function pickPortableGit(release: { tag_name?: string; body?: string; assets?: { name?: string; browser_download_url?: string; digest?: string | null }[] }): PortableGitRelease {
  const asset = (release.assets ?? []).find((a) => a.name && PORTABLE_ASSET.test(a.name));
  if (!asset?.name || !asset.browser_download_url) throw new Error("the git-for-windows release has no 64-bit PortableGit");
  if (!asset.browser_download_url.startsWith(ASSET_PREFIX)) throw new Error(`unexpected PortableGit download address: ${asset.browser_download_url}`);
  const published = parseReleaseHashes(release.body ?? "").get(asset.name);
  if (!published) throw new Error(`the release notes publish no SHA-256 for ${asset.name}`);
  const digest = asset.digest?.startsWith("sha256:") ? asset.digest.slice(7).toLowerCase() : null;
  if (digest && digest !== published) throw new Error(`${asset.name}: GitHub's digest and the published SHA-256 disagree`);
  return { tag: release.tag_name ?? "", asset: asset.name, url: asset.browser_download_url, sha256: published };
}

export interface PortableGitInstall {
  toolsDir: string;
  fetch?: typeof fetch;
  /** Runs the self-extracting archive. Default: `execFile` with a 10-minute timeout. */
  run?: (file: string, args: string[]) => Promise<void>;
  /** A release already chosen (tests, or a pinned one); otherwise the latest is read. */
  release?: PortableGitRelease;
  log?: (message: string) => void;
}

function runFile(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 10 * 60_000, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Installs PortableGit into `<toolsDir>/git` (plan14 §5, the per-user
 * fallback when no Git Bash is installed):
 *
 *   1. read the latest git-for-windows release and its published SHA-256;
 *   2. download the asset to `<toolsDir>/.download/`, hashing as it streams;
 *   3. refuse it unless the hash matches; then
 *   4. run the 7-Zip self-extractor into a staging folder (`-o<dir> -y`)
 *      and rename that into place, so a half-extracted Git is never found.
 *
 * Returns the path of `bin\bash.exe`. No admin rights and no registry: it
 * is a folder under app data the app can delete.
 */
export async function installPortableGit(options: PortableGitInstall): Promise<string> {
  const doFetch = options.fetch ?? fetch;
  const run = options.run ?? runFile;
  const log = options.log ?? (() => {});
  let release = options.release;
  if (!release) {
    const res = await doFetch(GIT_FOR_WINDOWS_LATEST, { headers: { accept: "application/vnd.github+json", "user-agent": "ucch-native" } });
    if (!res.ok) throw new Error(`could not read the git-for-windows release: HTTP ${res.status}`);
    release = pickPortableGit((await res.json()) as Parameters<typeof pickPortableGit>[0]);
  }
  if (!release.url.startsWith(ASSET_PREFIX)) throw new Error(`unexpected PortableGit download address: ${release.url}`);
  const p = process.platform === "win32" ? win32 : posix;
  const downloads = p.join(options.toolsDir, ".download");
  await mkdir(downloads, { recursive: true });
  const archive = p.join(downloads, release.asset);
  log(`downloading ${release.asset}`);
  const res = await doFetch(release.url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`could not download ${release.asset}: HTTP ${res.status}`);
  const hash = createHash("sha256");
  const source = Readable.fromWeb(res.body as WebReadableStream<Uint8Array>);
  source.on("data", (chunk: Buffer) => hash.update(chunk));
  await pipeline(source, createWriteStream(archive, { mode: 0o700 }));
  const actual = hash.digest("hex");
  if (actual !== release.sha256) {
    await rm(archive, { force: true });
    throw new Error(`${release.asset}: SHA-256 ${actual} does not match the published ${release.sha256}`);
  }
  const target = portableGitDir(options.toolsDir);
  const staging = `${target}.staging`;
  await rm(staging, { recursive: true, force: true });
  log(`extracting ${release.asset}`);
  await run(archive, [`-o${staging}`, "-y"]);
  const bash = p.join(staging, "bin", "bash.exe");
  if (!existsSync(bash)) throw new Error(`${release.asset} did not contain bin\\bash.exe`);
  await rm(target, { recursive: true, force: true });
  await rename(staging, target);
  await rm(archive, { force: true });
  return p.join(target, "bin", "bash.exe");
}
