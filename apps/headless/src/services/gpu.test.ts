import { expect, it } from "vitest";
import { createGpuSampler, parseNvidia, parseRocm } from "./gpu.js";

it("normalizes MiB and skips unavailable counters", () => {
  expect(parseNvidia("A, 45, 1, 2\r\nB, N/A, 0, 8")).toEqual([
    { name: "A", utilization: 45, usedBytes: 1048576, totalBytes: 2097152 },
  ]);
  expect(parseRocm(JSON.stringify({ card0: { "GPU use (%)": "8", "VRAM Total Used Memory (B)": "4", "VRAM Total Memory (B)": "16" } })))
    .toEqual([{ name: "card0", utilization: 8, usedBytes: 4, totalBytes: 16 }]);
});

it("does not block a heartbeat or run overlapping probes", async () => {
  let calls = 0;
  const sample = createGpuSampler(async file => {
    calls++;
    if (file === "rocm-smi") throw new Error("missing");
    return "A, 3, 1, 2";
  });
  expect(sample(0)).toEqual([]);
  expect(sample(1)).toEqual([]);
  await new Promise(resolve => setImmediate(resolve));
  expect(sample(2)[0]?.name).toBe("A");
  expect(calls).toBe(2);
});
