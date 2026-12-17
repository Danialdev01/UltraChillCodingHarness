import { createHash } from "node:crypto";
import { mkdirSync, readlinkSync, symlinkSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { endianness } from "node:os";
import { join } from "node:path";
import { projectIdOfPath } from "./trees.js";

/** Linux routes 127/8 locally. Reserve one address per project across restarts and worktrees. */
export class PreviewBindings {
  readonly #hosts = new Map<string, string>();
  readonly #owners = new Map<string, { projectId: string; expires: number }>();
  #pending?: Promise<Map<number, Map<string, string[]>>>;

  constructor(private readonly directory: string, private readonly workspaceRoot: string) {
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
    const table = await (this.#pending ??= listeners().finally(() => { this.#pending = undefined; }));
    const sockets = table.get(port);
    if (!sockets) return { hosts: [], port };
    const address = Buffer.from(host.split(".").map(Number));
    if (endianness() === "LE") address.reverse();
    if (sockets.has(address.toString("hex").toUpperCase())) return { hosts: [host], port };
    const local = endianness() === "LE" ? "0100007F" : "7F000001";
    const local6 = "0".repeat(24) + (endianness() === "LE" ? "01000000" : "00000001");
    const v4 = sockets.get(local) ?? sockets.get("00000000");
    const v6 = sockets.get(local6) ?? sockets.get("0".repeat(32));
    for (const [name, inodes] of [["127.0.0.1", v4], ["::1", v6]] as const) {
      if (!inodes?.length) continue;
      const owners = await Promise.all(inodes.map((inode) => this.#owner(inode)));
      if (owners.every((id) => id === projectId)) return { hosts: [name], port };
    }
    return { hosts: [], port };
  }

  async #owner(inode: string): Promise<string | null> {
    const cached = this.#owners.get(inode);
    if (cached && cached.expires > Date.now()) return cached.projectId;
    for (const pid of await readdir("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
      const projectId = cwd && projectIdOfPath(this.workspaceRoot, cwd);
      if (!projectId) continue;
      const dir = `/proc/${pid}/fd`;
      for (const fd of await readdir(dir).catch(() => [])) {
        if (await readlink(join(dir, fd)).catch(() => "") !== `socket:[${inode}]`) continue;
        if (this.#owners.size >= 1024) this.#owners.clear();
        this.#owners.set(inode, { projectId, expires: Date.now() + 5000 });
        return projectId;
      }
    }
    return null;
  }
}

/** Share concurrent reads across tabs and the port watcher, never a stale port mapping. */
async function listeners(): Promise<Map<number, Map<string, string[]>>> {
  const table = new Map<number, Map<string, string[]>>();
  const files = await Promise.all(["tcp", "tcp6"].map((name) => readFile(`/proc/net/${name}`, "utf8").catch(() => "")));
  for (const file of files) {
    for (const line of file.split("\n")) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] !== "0A" || !fields[9]) continue;
      const [host, hex] = fields[1]!.split(":");
      const port = parseInt(hex!, 16);
      const addresses = table.get(port) ?? new Map<string, string[]>();
      addresses.set(host!, [...(addresses.get(host!) ?? []), fields[9]]);
      table.set(port, addresses);
    }
  }
  return table;
}

/** Older saved framework buttons explicitly bind every interface, overriding SERVER_HOST. */
export function previewCommand(command: string, host: string | undefined): string {
  if (!host || !/^127(?:\.\d{1,3}){3}$/.test(host)) return command;
  if (!/^(?:php artisan (?:serve|octane:start)|(?:(?:pnpm|npm|yarn|bun|npx|bunx) (?:exec )?)?(?:vite|next|rsbuild))\s/.test(command)) return command;
  return command.replace(/^([\w.:/@= -]+?\s(?:--host[= ]|-H ))(?:0\.0\.0\.0|127\.0\.0\.1|localhost)(?=\s|$)/, `$1${host}`);
}
