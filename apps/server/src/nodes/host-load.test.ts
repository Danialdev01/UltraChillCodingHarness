import { describe, expect, it } from "vitest";
import { loadFromCapacity } from "./host-load.js";

const GB = 1024 ** 3;

describe("loadFromCapacity", () => {
  it("turns a heartbeat into used-of-total readings", () => {
    expect(
      loadFromCapacity({ diskTotal: 100 * GB, diskFree: 40 * GB, memTotal: 16 * GB, memFree: 4 * GB, cpus: 4, load1: 1, runs: 0 }),
    ).toEqual({
      cpuPercent: 25,
      cpuCores: 4,
      cpuEstimated: true,
      memory: { usedBytes: 12 * GB, totalBytes: 16 * GB },
      disk: { usedBytes: 60 * GB, totalBytes: 100 * GB },
    });
  });

  it("caps an overloaded node at full, and knows nothing without a heartbeat", () => {
    expect(loadFromCapacity({ diskTotal: 0, diskFree: 0, memTotal: 0, memFree: 0, cpus: 2, load1: 7, runs: 0 })).toEqual({
      cpuPercent: 100,
      cpuCores: 2,
      cpuEstimated: true,
      memory: null,
      disk: null,
    });
    expect(loadFromCapacity(null)).toEqual({ cpuPercent: null, cpuCores: null, cpuEstimated: false, memory: null, disk: null });
  });

  it("uses measured utilization, including zero, when the node provides it", () => {
    expect(loadFromCapacity({ diskTotal: 0, diskFree: 0, memTotal: 0, memFree: 0, cpus: 4, load1: 7, runs: 0, cpuPercent: 0 }))
      .toMatchObject({ cpuPercent: 0, cpuCores: 4, cpuEstimated: false });
  });
});
