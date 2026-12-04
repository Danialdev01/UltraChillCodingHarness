import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCpuSampler, nodeHandlers, readMetrics } from "./metrics.js";

const ctx = {} as never;

describe("node.update (plan10 B8)", () => {
  it("asks the updater sidecar through its trigger file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-update-"));
    try {
      const trigger = join(dir, "update-requested");
      const h = nodeHandlers({ version: "0.1.0", updateCommand: null, updateTrigger: trigger, restart: () => {} });
      const result = (await h["node.update"]!({}, ctx)) as { started: boolean };
      expect(result.started).toBe(true);
      expect(await readFile(trigger, "utf8")).toMatch(/^\d{4}-/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("hands back the manual command without a sidecar or command", async () => {
    const h = nodeHandlers({ version: "0.1.0", updateCommand: null, restart: () => {} });
    expect(await h["node.update"]!({}, ctx)).toEqual({ started: false, command: "docker compose pull && docker compose up -d" });
  });
});

describe("heartbeat metrics (plan10 B7)", () => {
  it("reports disk, memory, load and work in flight", async () => {
    const m = await readMetrics(tmpdir(), { runs: 2, inflight: 3, journalLag: { w: 5 } });
    expect(m.diskTotal).toBeGreaterThan(0);
    expect(m.diskFree).toBeGreaterThan(0);
    expect(m.memTotal).toBeGreaterThan(m.memFree * 0);
    expect(m).toMatchObject({ runs: 2, inflight: 3, journalLag: { w: 5 } });
  });

  it("measures CPU utilization across cores between samples", () => {
    const core = (user: number, idle: number) => ({ model: "test", speed: 1000, times: { user, idle, nice: 0, sys: 0, irq: 0 } });
    let cores = [core(0, 100), core(0, 100)];
    const sample = createCpuSampler(() => cores);
    expect(sample()).toBeUndefined();
    cores = [core(40, 160), core(60, 140)];
    expect(sample()).toBe(50);
    cores = [core(40, 260), core(60, 240)];
    expect(sample()).toBe(0);
  });
});
