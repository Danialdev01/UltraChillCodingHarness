import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NODE_PROTOCOL, NODE_RELEASE, NODE_STATUS_STALE_MS, NodeStatusFile } from "@ucch/protocol";
import type { NodeConfig } from "./config.js";

/**
 * `run/status.json` (plan17 Phase 4): what this node is doing, for somebody
 * at the machine. Written on every change and heartbeat, one write at a time,
 * by replacing the file so a reader never sees half of it. Failing to write it
 * never stops the node.
 */

export function statusPath(config: Pick<NodeConfig, "runDir">): string {
  return join(config.runDir, "status.json");
}

export type NodeState = NodeStatusFile["state"];

export class StatusReporter {
  private now: NodeStatusFile;
  private opened = false;
  private writing: Promise<void> = Promise.resolve();
  private queued = false;

  constructor(
    private readonly config: Pick<NodeConfig, "runDir" | "name" | "mainUrl" | "maxRuns">,
    private readonly log: (message: string) => void = () => {},
  ) {
    const at = new Date().toISOString();
    this.now = {
      v: 1,
      state: "starting",
      since: at,
      updatedAt: at,
      name: config.name,
      nodeId: null,
      mainUrl: config.mainUrl,
      version: NODE_RELEASE,
      protocol: NODE_PROTOCOL,
      latencyMs: null,
      lastError: null,
      runs: 0,
      maxRuns: config.maxRuns,
      approval: null,
    };
  }

  get state(): NodeState {
    return this.now.state;
  }

  /** Starts writing, once `run/` exists. The last error of the run before is kept: a node that restarts in a loop still says why. */
  async open(): Promise<void> {
    this.now.lastError = (await readStatus(statusPath(this.config)))?.lastError ?? null;
    this.opened = true;
    this.write();
  }

  set(patch: Partial<Pick<NodeStatusFile, "state" | "nodeId" | "name" | "approval">>): void {
    if (patch.state && patch.state !== this.now.state) {
      this.now.since = new Date().toISOString();
      if (patch.state !== "connected") this.now.latencyMs = null;
      if (patch.state !== "waiting_approval") this.now.approval = null;
    }
    Object.assign(this.now, patch);
    this.write();
  }

  problem(message: string): void {
    this.now.lastError = { at: new Date().toISOString(), message: message.slice(0, 500) };
    this.write();
  }

  beat(live: Pick<NodeStatusFile, "latencyMs" | "runs">): void {
    this.now.latencyMs = live.latencyMs === null ? null : Math.round(live.latencyMs);
    this.now.runs = live.runs;
    this.write();
  }

  flush(): Promise<void> {
    return this.writing;
  }

  private write(): void {
    if (!this.opened || this.queued) return;
    this.queued = true;
    this.writing = this.writing.then(async () => {
      this.queued = false;
      this.now.updatedAt = new Date().toISOString();
      const path = statusPath(this.config);
      try {
        await writeFile(`${path}.tmp`, `${JSON.stringify(this.now, null, 2)}\n`, { mode: 0o600 });
        await rename(`${path}.tmp`, path);
      } catch (error) {
        this.log(`could not write status.json: ${(error as Error).message}`);
      }
    });
  }
}

/** The status file, or null when there is none or it is not one. */
export async function readStatus(path: string): Promise<NodeStatusFile | null> {
  try {
    return NodeStatusFile.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return null;
  }
}

/** What the file says now: a node that no longer updates it is stopped, whatever it last wrote. */
export function currentStatus(file: NodeStatusFile, now = Date.now()): NodeStatusFile {
  const at = Date.parse(file.updatedAt);
  if (now - at <= NODE_STATUS_STALE_MS || ["stopped", "revoked", "denied"].includes(file.state)) return file;
  return { ...file, state: "stopped", since: file.updatedAt, latencyMs: null, runs: 0, approval: null };
}
