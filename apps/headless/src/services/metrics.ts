import { createGpuSampler } from "./gpu.js";
import { execFile } from "node:child_process";
import { statfs, writeFile } from "node:fs/promises";
import { arch, cpus, freemem, loadavg, platform, release, totalmem, uptime } from "node:os";
import type { Handlers } from "@ucch/node-link";
import type { NodeMetrics } from "@ucch/protocol";

/**
 * What the node reports about itself (plan10 B7, B8, C8): capacity every
 * heartbeat, system details on request, and the update command.
 */

/** Measure CPU utilization from the change in OS counters between heartbeats. */
export function createCpuSampler(readCpus = cpus): () => number | undefined {
  let previous: { count: number; total: number; idle: number } | undefined;
  return () => {
    const cores = readCpus();
    const sample = { count: cores.length, total: 0, idle: 0 };
    for (const { times } of cores) {
      sample.total += times.user + times.nice + times.sys + times.idle + times.irq;
      sample.idle += times.idle;
    }
    const last = previous;
    previous = sample;
    if (!last || last.count !== sample.count) return undefined;
    const total = sample.total - last.total;
    const idle = sample.idle - last.idle;
    if (total <= 0 || idle < 0 || idle > total) return undefined;
    return (1 - idle / total) * 100;
  };
}

const sampleGpus = createGpuSampler();

export async function readMetrics(dataDir: string, extra: { runs: number; maxRuns?: number; inflight: number; journalLag?: Record<string, number>; cpuPercent?: number }): Promise<NodeMetrics> {
  const fs = await statfs(dataDir).catch(() => null);
  const gpus = sampleGpus();
  return {
    ...(gpus.length ? { gpus } : {}),
    diskTotal: fs ? Number(fs.blocks) * Number(fs.bsize) : 0,
    diskFree: fs ? Number(fs.bavail) * Number(fs.bsize) : 0,
    memTotal: totalmem(),
    memFree: freemem(),
    cpus: cpus().length,
    load1: loadavg()[0] ?? 0,
    ...(extra.cpuPercent === undefined ? {} : { cpuPercent: extra.cpuPercent }),
    runs: extra.runs,
    ...(extra.maxRuns === undefined ? {} : { maxRuns: extra.maxRuns }),
    inflight: extra.inflight,
    journalLag: extra.journalLag ?? {},
  };
}

function dockerVersion(): Promise<string | null> {
  return new Promise((resolve) =>
    execFile("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 3000 }, (error, stdout) => resolve(error ? null : stdout.trim() || null)),
  );
}

/** The file the updater sidecar watches (plan10 B8): `run/update-requested` under `DATA_DIR`. */
export const UPDATE_TRIGGER = "update-requested";

export function nodeHandlers(options: { version: string; updateCommand: string | null; restart: () => void; updateTrigger?: string | null }): Handlers {
  return {
    "node.info": async () => ({
      os: platform(),
      release: release(),
      arch: arch(),
      cpus: cpus().length,
      memTotal: totalmem(),
      uptime: uptime(),
      version: options.version,
      docker: await dockerVersion(),
    }),
    "node.update": async () => {
      // Without a configured command (no Docker socket mounted), the admin runs the shown one by hand.
      const manual = "docker compose pull && docker compose up -d";
      if (!options.updateCommand && options.updateTrigger) {
        // The sidecar pulls or rebuilds the image and recreates this container.
        await writeFile(options.updateTrigger, `${new Date().toISOString()}\n`);
        return { started: true, command: "updater sidecar: docker compose pull && docker compose up -d node" };
      }
      if (!options.updateCommand) return { started: false, command: manual };
      const child = execFile("sh", ["-c", options.updateCommand], { timeout: 15 * 60 * 1000 });
      child.unref();
      return { started: true, command: options.updateCommand };
    },
    "node.restart": async () => {
      // Answer first; the container's restart policy brings the node back.
      setTimeout(() => options.restart(), 200);
      return {};
    },
  };
}
