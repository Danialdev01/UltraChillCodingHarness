import { describe, expect, it } from "vitest";

import { ResourceHistory } from "./resource-history.js";

describe("ResourceHistory", () => {
  it("keeps the last window, oldest first", () => {
    const history = new ResourceHistory(1000);
    for (const t of [0, 400, 800, 1200, 1600]) history.record({ t, cpuPercent: t / 100, memoryPercent: null });
    expect(history.list().map((s) => s.t)).toEqual([800, 1200, 1600]);
  });

  it("ignores a repeated instant", () => {
    const history = new ResourceHistory();
    history.record({ t: 5, cpuPercent: 1, memoryPercent: 1 });
    history.record({ t: 5, cpuPercent: 9, memoryPercent: 9 });
    expect(history.list()).toHaveLength(1);
  });

  it("thins to the points asked for and keeps the newest", () => {
    const history = new ResourceHistory(10_000);
    for (let t = 0; t < 100; t++) history.record({ t, cpuPercent: t, memoryPercent: t });
    const thinned = history.list(10);
    expect(thinned).toHaveLength(10);
    expect(thinned.at(-1)!.t).toBe(99);
    expect(thinned[0]!.t).toBe(0);
  });
});
