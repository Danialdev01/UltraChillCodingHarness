import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NodeMetrics } from "@ucch/protocol";

type Reading = NonNullable<NodeMetrics["gpus"]>[number];
const run = promisify(execFile);

function reading(name: string, load: unknown, used: unknown, total: unknown, scale = 1): Reading[] {
  const utilization = Number(load);
  const usedBytes = Number(used) * scale;
  const totalBytes = Number(total) * scale;
  if (!name.trim() || !String(load).trim() || !String(used).trim() ||
      !Number.isFinite(utilization) || utilization < 0 || utilization > 100 ||
      !Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(totalBytes) ||
      usedBytes < 0 || totalBytes <= 0 || usedBytes > totalBytes) return [];
  return [{ name: name.trim().slice(0, 160), utilization, usedBytes, totalBytes }];
}

export function parseNvidia(csv: string): Reading[] {
  return csv.trim().split(/\r?\n/).flatMap(line => {
    const [name, load, used, total] = line.split(",");
    return reading(name ?? "", load, used, total, 1024 ** 2);
  });
}

export function parseRocm(json: string): Reading[] {
  const cards: Record<string, Record<string, string>> = JSON.parse(json);
  return Object.entries(cards).flatMap(([id, card]) =>
    reading(card["Card series"] || id, card["GPU use (%)"], card["VRAM Total Used Memory (B)"], card["VRAM Total Memory (B)"]));
}

// Keep the heartbeat independent of stalled drivers. Missing utilities are retried infrequently.
export function createGpuSampler(probe = async (file: string, args: string[]) =>
  (await run(file, args, { timeout: 1500, windowsHide: true, maxBuffer: 65536 })).stdout) {
  let cached: Reading[] = [];
  let next = 0;
  return (now = Date.now()) => {
    if (now >= next) {
      next = Infinity;
      void Promise.all([
        probe("nvidia-smi", ["--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]).then(parseNvidia).catch(() => []),
        probe("rocm-smi", ["--showuse", "--showmeminfo", "vram", "--showproductname", "--json"]).then(parseRocm).catch(() => []),
      ]).then(results => {
        cached = results.flat().slice(0, 32);
        next = now + (cached.length ? 5000 : 300000);
      });
    }
    return cached;
  };
}
