import { createHash } from "node:crypto";
import { mkdirSync, readlinkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { ProjectListeners } from "@ucch/workspace-fs";

/** Linux routes 127/8 locally. Reserve one address per project across restarts and worktrees. */
export class PreviewBindings {
  readonly #hosts = new Map<string, string>();
  readonly #listeners: ProjectListeners;

  constructor(private readonly directory: string, workspaceRoot: string) {
    this.#listeners = new ProjectListeners(workspaceRoot);
    if (process.platform === "linux") mkdirSync(directory, { recursive: true });
  }

  host(projectId: string): string {
    if (process.platform !== "linux") return "127.0.0.1";
    const cached = this.#hosts.get(projectId);
    if (cached) return cached;
    // Atomic claims avoid truncating two UUIDs to the same address. Skip
    // 127.0/16 (localhost and Docker DNS) and never recycle a deleted project's address.
    const start = createHash("sha256").update(projectId).digest().readUIntBE(0, 3);
    const count = 254 * 65536;
    for (let i = 0; i < count; i++) {
      const slot = (start + i) % count;
      const host = `127.${1 + (slot >>> 16)}.${(slot >>> 8) & 255}.${slot & 255}`;
      const claim = join(this.directory, host);
      try {
        symlinkSync(projectId, claim);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (readlinkSync(claim) !== projectId) continue;
      }
      this.#hosts.set(projectId, host);
      return host;
    }
    throw new Error("No project preview address available");
  }

  /** A wildcard listener also answers on every project's address. Only use
   * a shared listener when its socket belongs to this checkout or a worktree. */
  async target(projectId: string, port: number): Promise<{ hosts: string[]; port: number }> {
    if (process.platform !== "linux") return { hosts: ["127.0.0.1", "::1"], port };
    const host = this.host(projectId);
    return { hosts: await this.#listeners.hostsOf(projectId, host, port), port };
  }
}

/** Older saved framework buttons explicitly bind every interface, overriding SERVER_HOST. */
export function previewCommand(command: string, host: string | undefined): string {
  if (!host || !/^127(?:\.\d{1,3}){3}$/.test(host)) return command;
  if (!/^(?:php artisan (?:serve|octane:start)|(?:(?:pnpm|npm|yarn|bun|npx|bunx) (?:exec )?)?(?:vite|next|rsbuild))\s/.test(command)) return command;
  return command.replace(/^([\w.:/@= -]+?\s(?:--host[= ]|-H ))(?:0\.0\.0\.0|127\.0\.0\.1|localhost)(?=\s|$)/, `$1${host}`);
}
