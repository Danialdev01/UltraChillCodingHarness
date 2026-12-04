import type { NodeCapacity, WorkspaceHostLoad } from "@ucch/protocol";

type Readings = Omit<WorkspaceHostLoad, "server" | "sampledAt">;

/** Older headless nodes report only the 1-minute load average. */
export function loadFromCapacity(capacity: NodeCapacity | null | undefined): Readings {
  if (!capacity) return { cpuPercent: null, cpuCores: null, cpuEstimated: false, memory: null, disk: null };
  const cpuCores = capacity.cpus > 0 ? capacity.cpus : null;
  const estimated = cpuCores === null ? null : Math.min(100, (capacity.load1 / cpuCores) * 100);
  return {
    cpuPercent: capacity.cpuPercent ?? estimated,
    cpuCores,
    cpuEstimated: capacity.cpuPercent === undefined && estimated !== null,
    memory:
      capacity.memTotal > 0
        ? { usedBytes: Math.max(0, capacity.memTotal - capacity.memFree), totalBytes: capacity.memTotal }
        : null,
    disk:
      capacity.diskTotal > 0
        ? { usedBytes: Math.max(0, capacity.diskTotal - capacity.diskFree), totalBytes: capacity.diskTotal }
        : null,
  };
}
