import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { promisify } from "node:util";
import { InstallError, outsideEnv } from "./source.js";

/** What `SourceUpdater` runs on the computer: git, and `scripts/arch.sh` from the app's resources. */

const INSTALL_TIMEOUT_MS = 60 * 60_000;
const TAIL = 4000;

/** The published release's version, or null when there is none. */
export async function releaseVersion(repo: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const response = await fetcher(`https://github.com/${repo}/releases/download/desktop-latest/latest-linux.yml`, { signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return /^version: *['"]?([^'"\s]+)/m.exec(await response.text())?.[1] ?? "the released version";
}

export async function newestCommit(repo: string): Promise<string> {
  const { stdout } = await promisify(execFile)("git", ["ls-remote", `https://github.com/${repo}.git`, "refs/heads/main"], {
    env: { ...outsideEnv(process.env), GIT_TERMINAL_PROMPT: "0" },
    timeout: 30_000,
  });
  const sha = /^[0-9a-f]{40}/.exec(stdout)?.[0];
  if (!sha) throw new Error("main was not found");
  return sha;
}

/** One run of the install script at a time, with its output in `logFile`. */
export class InstallScript {
  #child: ChildProcess | null = null;

  constructor(private readonly o: { script: string; repo: string; logFile: string }) {}

  run(): Promise<void> {
    return new Promise((resolve, reject) => {
      let tail = "";
      const file = createWriteStream(this.o.logFile);
      file.on("error", () => {});
      // Low priority: the person goes on working. Its own process group, so stopping it stops the build.
      const child = spawn("nice", ["-n", "10", "bash", this.o.script, "install"], {
        // CI: pnpm replaces its packages without asking.
        env: { ...outsideEnv(process.env), UCCH_RELEASE_REPO: this.o.repo, GIT_TERMINAL_PROMPT: "0", CI: "true" },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      this.#child = child;
      const timer = setTimeout(() => this.stop(), INSTALL_TIMEOUT_MS);
      const heard = (chunk: Buffer) => {
        file.write(chunk);
        tail = (tail + chunk.toString()).slice(-TAIL);
      };
      child.stdout.on("data", heard);
      child.stderr.on("data", heard);
      const end = (error?: Error) => {
        clearTimeout(timer);
        this.#child = null;
        file.end();
        if (error) reject(error);
        else resolve();
      };
      child.on("error", (error) => end(new InstallError(error.message)));
      child.on("close", (code) => end(code === 0 ? undefined : new InstallError(tail)));
    });
  }

  stop(): void {
    const pid = this.#child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // It has just ended.
    }
  }
}
