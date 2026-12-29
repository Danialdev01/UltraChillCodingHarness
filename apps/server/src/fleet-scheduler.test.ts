import { describe, expect, it, vi } from "vitest";
import { FleetScheduler, type ServerReading } from "./fleet-scheduler.js";
import { TurnScheduler } from "./turn-scheduler.js";

const tick = () => new Promise((r) => setTimeout(r, 5));
function fleet(reading: Partial<ServerReading> = {}) {
  const state: ServerReading = { online: true, maxRuns: 2, memFree: 8, memTotal: 16, ...reading };
  const local = new TurnScheduler({ cliPerUser: 1, cliTotal: 1, nativeTotal: 1 } as ConstructorParameters<typeof TurnScheduler>[0]);
  return { state, fleet: new FleetScheduler({ local, read: () => state, cliPerUser: 5 }) };
}
const ask = (f: FleetScheduler, threadId: string, nodeId?: string, kind: "cli" | "native" = "cli") => {
  let free: (() => void) | null = null;
  void f.acquire({ kind, ownerId: "u", threadId, nodeId }).then((r) => (free = r));
  return { get running() { return free !== null; }, done: () => free!() };
};

describe("FleetScheduler", () => {
  it("adds a worker's room to main's", async () => {
    const { fleet: f } = fleet();
    const [m1, m2, w1, w2, w3] = [ask(f, "m1"), ask(f, "m2"), ask(f, "w1", "w"), ask(f, "w2", "w"), ask(f, "w3", "w")];
    await tick();
    expect([m1, m2, w1, w2, w3].map((r) => r.running)).toEqual([true, false, true, true, false]);
    w1.done();
    await tick();
    expect(w3.running).toBe(true);
    expect(m2.running).toBe(false);
    expect(f.stats().running.cli).toBe(3);
  });

  it("holds turns for an offline worker and starts them when it is back", async () => {
    const { fleet: f, state } = fleet({ online: false });
    const cli = ask(f, "a", "w");
    const native = ask(f, "b", "w", "native");
    await tick();
    expect([cli.running, native.running]).toEqual([false, false]);
    expect(f.waitOf("a")?.reason).toBe("offline");
    state.online = true;
    f.recheck("w");
    await tick();
    expect([cli.running, native.running]).toEqual([true, true]);
  });

  it("starts nothing on a worker once the process is ending", async () => {
    const { fleet: f } = fleet();
    f.hold();
    const turn = ask(f, "a", "w");
    await tick();
    expect(turn.running).toBe(false);
  });

  it("starts nothing more on a worker nearly out of memory", async () => {
    const { fleet: f } = fleet({ memFree: 0.1 });
    const turn = ask(f, "a", "w");
    await tick();
    expect(turn.running).toBe(false);
    expect(f.waitOf("a")?.reason).toBe("memory");
  });

  it("counts a promised place until its turn asks for a slot, it is let go, or time is up", async () => {
    vi.useFakeTimers();
    try {
      const { fleet: f } = fleet();
      const first = f.promise("w");
      const second = f.promise("w");
      f.promise("w", 1_000);
      expect(f.busyOn("w")).toBe(3);
      vi.advanceTimersByTime(1_000);
      expect(f.busyOn("w")).toBe(2);
      second.release();
      expect(f.busyOn("w")).toBe(1);
      first.threadId = "a";
      ask(f, "a", "w");
      await vi.advanceTimersByTimeAsync(0);
      // The turn itself counts now, once.
      expect(f.busyOn("w")).toBe(1);
      expect(f.busyOn("another")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
