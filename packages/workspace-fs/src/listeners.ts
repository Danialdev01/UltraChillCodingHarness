import { readdir, readFile, readlink } from "node:fs/promises";
import { endianness } from "node:os";
import { join } from "node:path";
import { projectIdOfPath } from "./layout.js";

/**
 * Which address a project's dev server answers on, on the server this runs
 * on (Linux only). A socket bound to the project's own address is its own; a
 * shared or wildcard one counts only when the process holding it works in
 * the project's checkout or a worktree of it, so a preview never reaches
 * another project's server.
 */
export class ProjectListeners {
  readonly #owners = new Map<string, { projectId: string; expires: number }>();
  #pending?: Promise<Map<number, Map<string, string[]>>> | undefined;

  constructor(private readonly workspaceRoot: string) {}

  /** `host` is the project's own loopback address. Empty: nothing of the project's listens on the port. */
  async hostsOf(projectId: string, host: string, port: number): Promise<string[]> {
    const table = await (this.#pending ??= listeners().finally(() => { this.#pending = undefined; }));
    const sockets = table.get(port);
    if (!sockets) return [];
    const address = Buffer.from(host.split(".").map(Number));
    if (endianness() === "LE") address.reverse();
    if (sockets.has(address.toString("hex").toUpperCase())) return [host];
    const local = endianness() === "LE" ? "0100007F" : "7F000001";
    const local6 = "0".repeat(24) + (endianness() === "LE" ? "01000000" : "00000001");
    const v4 = sockets.get(local) ?? sockets.get("00000000");
    const v6 = sockets.get(local6) ?? sockets.get("0".repeat(32));
    for (const [name, inodes] of [["127.0.0.1", v4], ["::1", v6]] as const) {
      if (!inodes?.length) continue;
      const owners = await Promise.all(inodes.map((inode) => this.#owner(inode)));
      if (owners.every((id) => id === projectId)) return [name];
    }
    return [];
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
