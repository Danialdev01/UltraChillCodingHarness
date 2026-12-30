import { describe, expect, it } from "vitest";
import { readServerResources, type ServerResourceSettings } from "@ucch/protocol";
import { ResourceGovernor, type GovernedTurn } from "./resource-governor.js";

function setup(overrides: Partial<ServerResourceSettings> = {}) {
  let now = 0;
  let cpu: number | null = 10;
  let memory: number | null = 10;
  let pressure: number | null = null;
  let reclaims = 0;
  const settings = {
    ...readServerResources({}),
    enabled: true,
    cpuLimitPercent: 80,
    memoryLimitPercent: 80,
    memoryHardLimitPercent: 95,
    memoryPressurePercent: 20,
    resumeMarginPercent: 10,
    sustainSeconds: 30,
    ...overrides,
  };
  const log: string[] = [];
  const governor = new ResourceGovernor({
    readings: {
      cpu: () => (cpu === null ? null : { percent: cpu, at: now }),
      memory: () => (memory === null ? null : { usedBytes: memory, limitBytes: 100, pressureSome: pressure, at: now }),
    },
    settings: () => settings,
    now: () => now,
    reclaim: async () => {
      reclaims++;
      return 0;
    },
  });
  const turn = (threadId: string, startedAt: number, canFreeze = true) => {
    const t: GovernedTurn & { calls: string[]; tool: boolean } = {
      threadId,
      turnId: `${threadId}-turn`,
      kind: "cli",
      startedAt,
      calls: [],
      tool: false,
      toolCallRunning: () => t.tool,
      freeze(reason) {
        t.calls.push(`freeze:${reason}`);
        return canFreeze;
      },
      thaw() {
        t.calls.push("thaw");
      },
      checkpointStop(reason) {
        t.calls.push(`stop:${reason}`);
      },
    };
    log.push(threadId);
    return t;
  };
  return {
    governor,
    settings,
    turn,
    at: (ms: number) => (now = ms),
    cpu: (value: number | null) => (cpu = value),
    memory: (value: number | null) => (memory = value),
    pressure: (value: number | null) => (pressure = value),
    reclaims: () => reclaims,
  };
}

describe("ResourceGovernor", () => {
  it("freezes the newest turn once CPU stays over its limit, one per sample, and never the last", () => {
    const g = setup();
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    const c = g.turn("c", 3);
    for (const t of [a, b, c]) g.governor.register(t);
    g.cpu(95);
    g.governor.tick();
    g.at(20_000);
    g.governor.tick();
    expect(c.calls).toEqual([]);
    // Sustained for 30 s.
    g.at(30_000);
    g.governor.tick();
    expect(c.calls).toEqual(["freeze:cpu"]);
    expect(b.calls).toEqual([]);
    g.at(35_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:cpu"]);
    // Only `a` left running: it stays running.
    g.at(40_000);
    g.governor.tick();
    expect(a.calls).toEqual([]);
    expect(g.governor.frozenCount).toBe(2);
    expect(g.governor.holding).toBe(true);
  });

  it("a spike shorter than the sustain time freezes nothing", () => {
    const g = setup();
    g.governor.register(g.turn("a", 1));
    const b = g.turn("b", 2);
    g.governor.register(b);
    g.cpu(99);
    g.governor.tick();
    g.at(10_000);
    g.cpu(50);
    g.governor.tick();
    g.at(40_000);
    g.cpu(99);
    g.governor.tick();
    expect(b.calls).toEqual([]);
  });

  it("thaws oldest-frozen first, only below the resume line", () => {
    const g = setup({ sustainSeconds: 15 });
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    const c = g.turn("c", 3);
    for (const t of [a, b, c]) g.governor.register(t);
    g.cpu(95);
    g.governor.tick();
    g.at(15_000);
    g.governor.tick(); // c
    g.at(20_000);
    g.governor.tick(); // b
    // Between the limit and the resume line: held.
    g.cpu(75);
    g.at(25_000);
    g.governor.tick();
    expect(c.calls).toEqual(["freeze:cpu"]);
    g.cpu(60);
    g.at(30_000);
    g.governor.tick();
    expect(c.calls).toEqual(["freeze:cpu", "thaw"]);
    expect(b.calls).toEqual(["freeze:cpu"]);
    g.at(35_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:cpu", "thaw"]);
    expect(g.governor.frozenCount).toBe(0);
  });

  it.each([10, 30])("can recover at a 10%% limit with a %i-point margin", (margin) => {
    const g = setup({ cpuLimitPercent: 10, memoryLimitPercent: 10, resumeMarginPercent: margin });
    g.memory(0);
    g.governor.register(g.turn("a", 1));
    g.governor.register(g.turn("b", 2));
    g.governor.tick();
    g.at(30_000);
    g.governor.tick();
    expect(g.governor.isFrozen("b")).toBe(true);

    g.cpu(0);
    g.memory(10);
    g.governor.tick();
    expect(g.governor.isFrozen("b")).toBe(false);
    expect(g.governor.holding).toBe(true);
    g.memory(0);
    g.governor.tick();
    expect(g.governor.holding).toBe(false);
    expect(g.governor.roomToContinue()).toBe(true);
  });

  it("skips a turn that cannot be frozen and freezes the next newest", () => {
    const g = setup({ sustainSeconds: 15 });
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    const c = g.turn("c", 3, false);
    for (const t of [a, b, c]) g.governor.register(t);
    g.cpu(95);
    g.governor.tick();
    g.at(15_000);
    g.governor.tick();
    expect(c.calls).toEqual(["freeze:cpu"]);
    expect(b.calls).toEqual(["freeze:cpu"]);
    expect(g.governor.isFrozen("b")).toBe(true);
    expect(g.governor.isFrozen("c")).toBe(false);
  });

  it("over memory: holds and reclaims at once, then freezes the newest (never the last), and stops nothing under the hard limit", () => {
    const g = setup();
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    g.governor.register(b);
    g.memory(90);
    g.governor.tick();
    expect(g.governor.holding).toBe(true);
    expect(g.governor.roomToContinue()).toBe(false);
    expect(g.reclaims()).toBe(1);
    expect(b.calls).toEqual([]);
    g.at(10_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:memory"]);
    // Only `a` left running: it keeps running, and nothing is stopped below 95 %.
    g.at(30_000);
    g.governor.tick();
    g.at(60_000);
    g.governor.tick();
    expect(a.calls).toEqual([]);
    expect(b.calls).toEqual(["freeze:memory"]);
    // Between the limit and the resume line: still holding, still frozen.
    g.memory(75);
    g.at(65_000);
    g.governor.tick();
    expect(g.governor.holding).toBe(true);
    expect(b.calls).toEqual(["freeze:memory"]);
    g.memory(60);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:memory", "thaw"]);
    expect(g.governor.holding).toBe(false);
    expect(g.governor.roomToContinue()).toBe(true);
  });

  it("at the hard limit stops a turn between tool calls first, and waits (capped) when every turn has one open", () => {
    const g = setup();
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    g.governor.register(b);
    b.tool = true;
    g.memory(97);
    g.governor.tick();
    g.at(10_000);
    g.governor.tick();
    // `b` (newest) is in a tool call; `a` is not.
    expect(a.calls).toEqual(["stop:memory"]);
    expect(b.calls).toEqual([]);
    // Now only `b`, still in its call: wait up to 60 s, then stop anyway.
    g.at(25_000);
    g.governor.tick();
    expect(b.calls).toEqual([]);
    g.at(80_000);
    g.governor.tick();
    expect(b.calls).toEqual([]);
    g.at(85_000);
    g.governor.tick();
    expect(b.calls).toEqual(["stop:memory"]);
  });

  it("memory pressure alone counts as over the limit, and holds until it eases", () => {
    const g = setup();
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    g.governor.register(b);
    g.memory(40);
    g.pressure(35);
    g.governor.tick();
    expect(g.governor.holding).toBe(true);
    g.at(10_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:memory"]);
    // Under the threshold but not under half of it: no thaw yet.
    g.pressure(15);
    g.at(15_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:memory"]);
    expect(g.governor.roomToContinue()).toBe(false);
    g.pressure(2);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:memory", "thaw"]);
    expect(g.governor.holding).toBe(false);
  });

  it("does not hold the only agent for memory no agent uses, unless it is really short", () => {
    const h = setup({ memoryLimitPercent: 65, memoryHardLimitPercent: 95, resumeMarginPercent: 10 });
    h.memory(66);
    h.governor.tick();
    h.memory(60);
    h.governor.tick();
    // Between the lines: held for others, not for one that would run alone.
    expect(h.governor.holding).toBe(true);
    expect(h.governor.holdsStart(false)).toBe(true);
    expect(h.governor.holdsStart(true)).toBe(false);
    expect(h.governor.roomToContinue()).toBe(true);
    const end = h.governor.register(h.turn("a", 1));
    expect(h.governor.roomToContinue()).toBe(false);
    end();
    h.memory(86);
    expect(h.governor.holdsStart(true)).toBe(true);
    expect(h.governor.roomToContinue()).toBe(false);
    h.memory(60);
    h.pressure(50);
    expect(h.governor.holdsStart(true)).toBe(true);
  });

  it("thaws a frozen turn when the one left running ends", () => {
    const h = setup({ memoryLimitPercent: 65 });
    const old = h.turn("old", 1);
    const newer = h.turn("newer", 2);
    const end = h.governor.register(old);
    h.governor.register(newer);
    h.memory(70);
    h.at(0);
    h.governor.tick();
    h.at(20_000);
    h.governor.tick();
    expect(newer.calls).toEqual(["freeze:memory"]);
    end();
    h.at(25_000);
    h.governor.tick();
    expect(newer.calls).toEqual(["freeze:memory", "thaw"]);
    h.at(60_000);
    h.governor.tick();
    expect(newer.calls).toEqual(["freeze:memory", "thaw"]);
  });

  it("CPU going quiet does not thaw a turn frozen for memory", () => {
    const g = setup();
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    g.governor.register(b);
    g.memory(90);
    g.cpu(5);
    g.governor.tick();
    g.at(10_000);
    g.governor.tick();
    g.at(15_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:memory"]);
  });

  it("stops a turn that stays frozen too long, so it continues later", () => {
    const g = setup({ sustainSeconds: 15 });
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    g.governor.register(b);
    g.cpu(95);
    g.governor.tick();
    g.at(15_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:cpu"]);
    g.at(15_000 + 10 * 60_000);
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:cpu", "stop:cpu"]);
  });

  it("thaws everything when limits are switched off, and holds nothing", () => {
    const g = setup({ sustainSeconds: 15 });
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    g.governor.register(b);
    g.cpu(95);
    g.governor.tick();
    g.at(15_000);
    g.governor.tick();
    g.settings.enabled = false;
    g.governor.tick();
    expect(b.calls).toEqual(["freeze:cpu", "thaw"]);
    // CPU admission is its own setting (plan15 Phase 1): CPU still over, new turns still wait.
    expect(g.governor.holding).toBe(true);
    expect(g.governor.holdReason).toBe("cpu");
    g.settings.cpuAdmission = false;
    g.governor.tick();
    expect(g.governor.holding).toBe(false);
    expect(g.governor.roomToContinue()).toBe(true);
  });

  it("decides nothing on stale readings, and 'Resume now' thaws one turn", () => {
    const g = setup({ sustainSeconds: 15 });
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    const unregister = g.governor.register(b);
    g.cpu(95);
    g.governor.tick();
    g.at(15_000);
    g.governor.tick();
    expect(g.governor.thaw("b")).toBe(true);
    expect(b.calls).toEqual(["freeze:cpu", "thaw"]);
    expect(g.governor.thaw("b")).toBe(false);
    unregister();
    expect(g.governor.isFrozen("b")).toBe(false);
    g.cpu(null);
    g.memory(null);
    expect(g.governor.roomToContinue()).toBe(true);
  });

  it("a CPU freeze that lasts too long ends in a checkpoint stop for CPU (continued later), once, and memory keeps its own hard stop", () => {
    const g = setup({ sustainSeconds: 15 });
    const a = g.turn("a", 1);
    const b = g.turn("b", 2);
    g.governor.register(a);
    g.governor.register(b);
    g.cpu(95);
    g.governor.tick();
    g.at(15_000);
    g.governor.tick();
    g.at(15_000 + 10 * 60_000);
    g.governor.tick();
    g.at(15_000 + 11 * 60_000);
    g.governor.tick();
    // Stopped once, as a pause for CPU: `checkpointStop("cpu")` is what schedules `scheduleContinue(…, "cpu")`.
    expect(b.calls.filter((call) => call.startsWith("stop:"))).toEqual(["stop:cpu"]);
    expect(a.calls).toEqual([]);

    const m = setup({ sustainSeconds: 15 });
    const c = m.turn("c", 1);
    m.governor.register(c);
    m.memory(97);
    m.governor.tick();
    m.at(11_000);
    m.governor.tick();
    expect(c.calls).toEqual(["stop:memory"]);
  });

  describe("CPU admission (plan15 Phase 1)", () => {
    it("is on by default, even with the governor's pausing off, and holds new turns at a sustained 85 % while a turn runs", () => {
      const defaults = readServerResources({});
      expect(defaults.cpuAdmission).toBe(true);
      expect(defaults.cpuLimitPercent).toBe(85);
      const g = setup({ enabled: false, cpuLimitPercent: 85, sustainSeconds: 30 });
      const a = g.turn("a", 1);
      g.governor.register(a);
      g.cpu(90);
      g.governor.tick();
      expect(g.governor.holding).toBe(false);
      g.at(29_000);
      g.governor.tick();
      expect(g.governor.holding).toBe(false);
      g.at(30_000);
      g.governor.tick();
      expect(g.governor.holding).toBe(true);
      expect(g.governor.holdReason).toBe("cpu");
      // Pausing stays off: nothing running is frozen.
      expect(a.calls).toEqual([]);
      // Under the limit but over the resume line: still held, so it does not flap.
      g.cpu(80);
      g.at(31_000);
      g.governor.tick();
      expect(g.governor.holding).toBe(true);
      g.cpu(70);
      g.at(32_000);
      g.governor.tick();
      expect(g.governor.holding).toBe(false);
    });

    it("holds nothing with no agent turn running, on a stale reading, or when turned off", () => {
      const idle = setup({ sustainSeconds: 15 });
      idle.cpu(99);
      idle.governor.tick();
      idle.at(60_000);
      idle.governor.tick();
      expect(idle.governor.holding).toBe(false);

      const off = setup({ cpuAdmission: false, enabled: false, sustainSeconds: 15 });
      off.governor.register(off.turn("a", 1));
      off.cpu(99);
      off.governor.tick();
      off.at(60_000);
      off.governor.tick();
      expect(off.governor.holding).toBe(false);

      const stale = setup({ enabled: false, sustainSeconds: 15 });
      stale.governor.register(stale.turn("a", 1));
      stale.cpu(99);
      stale.governor.tick();
      stale.at(15_000);
      stale.governor.tick();
      expect(stale.governor.holding).toBe(true);
      stale.cpu(null);
      stale.at(16_000);
      stale.governor.tick();
      expect(stale.governor.holding).toBe(false);
    });

    it("says memory when memory is what holds, even while CPU is over too", () => {
      const g = setup({ sustainSeconds: 15 });
      g.governor.register(g.turn("a", 1));
      g.cpu(95);
      g.memory(90);
      g.governor.tick();
      g.at(15_000);
      g.governor.tick();
      expect(g.governor.holding).toBe(true);
      expect(g.governor.holdReason).toBe("memory");
    });
  });
});
