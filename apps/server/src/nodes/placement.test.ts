import { describe, expect, it } from "vitest";
import type { NodeCapacity } from "@ucch/protocol";
import { blockedReason, chooseServer, diskThreshold, isFull, rank, scoreOf, type PlacementCandidate } from "./placement.js";

const GB = 1024 ** 3;
const cap = (over: Partial<NodeCapacity> = {}): NodeCapacity => ({ diskTotal: 100 * GB, diskFree: 60 * GB, memTotal: 8 * GB, memFree: 4 * GB, cpus: 4, load1: 1, runs: 0, ...over });
const node = (id: string, over: Partial<PlacementCandidate> = {}): PlacementCandidate => ({
  id,
  name: id,
  status: "active",
  availability: "always_on",
  labels: [],
  online: true,
  capacity: cap(),
  ...over,
});

describe("blocked (plan10 D1)", () => {
  const cases: [string, Partial<PlacementCandidate>, "primary" | "secondary", string | undefined][] = [
    ["an active, online, roomy node", {}, "primary", undefined],
    ["a draining node", { status: "draining" }, "primary", "the server is draining"],
    ["a disabled node", { status: "disabled" }, "primary", "the server is disabled"],
    ["a revoked node", { status: "revoked" }, "primary", "the server is revoked"],
    ["an offline node", { online: false }, "primary", "the server is offline"],
    ["disk under 10 %", { capacity: cap({ diskTotal: 200 * GB, diskFree: 19 * GB }) }, "primary", "only 19 GB of disk free"],
    ["disk under the 5 GB reserve on a small disk", { capacity: cap({ diskTotal: 20 * GB, diskFree: 4 * GB }) }, "primary", "only 4.0 GB of disk free"],
    ["an intermittent node as primary", { availability: "intermittent" }, "primary", undefined],
    ["an intermittent node as secondary", { availability: "intermittent" }, "secondary", "a computer that may be off cannot hold the backup copy"],
    ["no capacity reported yet", { capacity: null }, "primary", undefined],
  ];
  for (const [name, over, role, expected] of cases) {
    it(name, () => expect(blockedReason(node("n", over), { role })).toBe(expected));
  }

  it("the primary cannot also be the secondary", () => {
    expect(blockedReason(node("a"), { role: "secondary", exclude: "a" })).toBe("already holds this workspace");
  });

  it("honours a configured reserve", () => {
    expect(blockedReason(node("n", { capacity: cap({ diskTotal: 1000 * GB, diskFree: 150 * GB }) }), { role: "primary", diskReserveBytes: 200 * GB })).toMatch(/disk free/);
    expect(diskThreshold({ diskTotal: 1000 * GB }, 5 * GB)).toBe(100 * GB);
  });
});

describe("score (plan10 D1)", () => {
  it("weights disk 0.5, memory 0.2, load 0.2 and always-on 0.1", () => {
    // 60 % disk, 50 % memory, load 0.25 per CPU, always on.
    expect(scoreOf(node("n"), { role: "primary" }).score).toBeCloseTo(0.5 * 0.6 + 0.2 * 0.5 + 0.2 * 0.75 + 0.1, 3);
  });

  it("gives no always-on bonus to an intermittent node", () => {
    expect(scoreOf(node("n"), { role: "primary" }).score - scoreOf(node("n", { availability: "intermittent" }), { role: "primary" }).score).toBeCloseTo(0.1, 3);
  });

  it("does not go below zero for an overloaded CPU", () => {
    const busy = scoreOf(node("n", { capacity: cap({ load1: 40 }) }), { role: "primary" }).score;
    expect(busy).toBeCloseTo(0.5 * 0.6 + 0.2 * 0.5 + 0.1, 3);
  });

  it("adds a bonus for each matching label", () => {
    const plain = scoreOf(node("n", { labels: ["eu", "gpu"] }), { role: "primary" }).score;
    expect(scoreOf(node("n", { labels: ["eu", "gpu"] }), { role: "primary", labels: ["eu", "gpu", "x"] }).score - plain).toBeCloseTo(0.1, 3);
  });
});

describe("rank (plan10 D1)", () => {
  it("puts the best node first and blocked ones last with their reason", () => {
    const ranked = rank(
      [
        node("small", { capacity: cap({ diskFree: 20 * GB }) }),
        node("big", { capacity: cap({ diskFree: 90 * GB }) }),
        node("off", { online: false, capacity: cap({ diskFree: 99 * GB }) }),
        node("desk", { availability: "intermittent", capacity: cap({ diskFree: 90 * GB }) }),
      ],
      { role: "primary" },
    );
    expect(ranked.map((r) => r.nodeId)).toEqual(["big", "desk", "small", "off"]);
    expect(ranked[3]!.blocked).toBe("the server is offline");
    expect(ranked[0]!.reasons).toContain("always on");
  });

  it("ranks a secondary without the primary or intermittent nodes", () => {
    const ranked = rank([node("a"), node("b"), node("desk", { availability: "intermittent" })], { role: "secondary", exclude: "a" });
    expect(ranked.filter((r) => !r.blocked).map((r) => r.nodeId)).toEqual(["b"]);
  });
});

describe("full (plan10 D1, G4)", () => {
  const now = 10_000_000;
  it("is full when disk is under the threshold", () => {
    expect(isFull(cap({ diskFree: 5 * GB }), [], now).full).toBe(true);
  });
  it("is full when memory stayed under 5 % for five minutes", () => {
    const low = Array.from({ length: 31 }, (_, i) => ({ at: now - 300_000 + i * 10_000, memFree: 0.1 * GB }));
    expect(isFull(cap({ memFree: 0.1 * GB }), low, now)).toEqual({ full: true, why: "memory under 5 % for five minutes" });
  });
  it("is not full after a short memory dip, or with too little history", () => {
    const dip = Array.from({ length: 31 }, (_, i) => ({ at: now - 300_000 + i * 10_000, memFree: i === 10 ? 4 * GB : 0.1 * GB }));
    expect(isFull(cap(), dip, now).full).toBe(false);
    expect(isFull(cap(), [{ at: now - 20_000, memFree: 0.1 * GB }], now).full).toBe(false);
  });
  it("is not full without capacity", () => {
    expect(isFull(null, [], now).full).toBe(false);
  });
});

describe("choosing a server by itself (plan17 D7)", () => {
  const now = 1_000_000;
  const at = (id: string, over: Partial<PlacementCandidate> = {}, c: Partial<NodeCapacity> = {}) =>
    node(id, { measuredAt: now, busy: 0, capabilities: ["project-placement"], capacity: cap({ cpuPercent: 25, ...c }), ...over });
  const busy = { cpuPercent: 95 };
  const cases: [string, PlacementCandidate[], string, RegExp][] = [
    ["stays home when another is only as good", [at("home"), at("b")], "home", /no other server has clearly more room/],
    ["stays home when another is a little better", [at("home"), at("b", {}, { cpuPercent: 10 })], "home", /clearly more room/],
    ["goes to one with clearly more room", [at("home", {}, { cpuPercent: 60 }), at("b", {}, { cpuPercent: 5 })], "b", /3\.8 idle cores/],
    ["leaves a home at 95 % CPU, and says so", [at("home", {}, busy), at("b")], "b", /where the session is: CPU at 95 %/],
    ["counts idle cores, not shares: 64 idle beat 2", [at("a", {}, { cpus: 2, cpuPercent: 0 }), at("b", {}, { cpus: 64, cpuPercent: 0 }), at("home", {}, busy)], "b", /64 idle cores/],
    ["skips 5 % of memory", [at("home", {}, busy), at("b", {}, { memFree: 0.4 * GB }), at("c", {}, { cpuPercent: 80 })], "c", /./],
    ["skips figures over 30 s old", [at("home", {}, busy), at("b", { measuredAt: now - 30_001 }), at("c", {}, { cpuPercent: 80 })], "c", /./],
    ["skips one that never sent any", [at("home", {}, busy), at("b", { capacity: null })], "home", /waits its turn/],
    ["skips one at its limit of agents", [at("home", {}, busy), at("b", { busy: 4 }), at("c", {}, { cpuPercent: 80 })], "c", /./],
    ["reads the load of a node that sends no CPU figure", [at("home", {}, busy), at("b", { capacity: cap({ load1: 4 }) }), at("c", {}, { cpuPercent: 80 })], "c", /./],
    ["skips a personal device", [at("home", {}, busy), at("b", { kind: "personal" })], "home", /waits its turn/],
    ["skips an old release", [at("home", {}, busy), at("b", { capabilities: [] })], "home", /waits its turn/],
    ["skips what is drained or offline", [at("home", {}, busy), at("b", { status: "draining" }), at("c", { online: false })], "home", /waits its turn/],
    ["never picks a manual one", [at("home", {}, busy), at("b", { weight: "manual" })], "home", /waits its turn/],
    ["leaves a manual home as soon as another can", [at("home", { weight: "manual" }), at("b", {}, { cpuPercent: 90 })], "b", /./],
    ["prefers the preferred", [at("home", {}, busy), at("b"), at("c", { weight: "prefer" })], "c", /./],
    ["takes a less liked one last", [at("home", {}, busy), at("b", { weight: "less" }), at("c")], "c", /./],
    ["uses a computer that may be off only when no other can", [at("home", {}, busy), at("b", { availability: "intermittent" }, { cpus: 64 }), at("c", {}, { cpuPercent: 90 })], "c", /./],
    ["and then does", [at("home", {}, busy), at("b", { availability: "intermittent" })], "b", /./],
    ["waits at home when nothing has room", [at("home", {}, busy), at("b", {}, busy)], "home", /no server has room now/],
  ];
  for (const [name, nodes, expected, why] of cases) {
    it(name, () => {
      const chosen = chooseServer(nodes, { home: "home", now });
      expect(chosen.nodeId).toBe(expected);
      expect(chosen.reason).toMatch(why);
    });
  }

  it("spreads five at once over two equal servers, as each choice counts", () => {
    const taken: Record<string, number> = { b: 0, c: 0 };
    for (let i = 0; i < 5; i++) {
      const { nodeId } = chooseServer([at("home", {}, busy), at("b", { busy: taken.b! }), at("c", { busy: taken.c! })], { home: "home", now });
      taken[nodeId]!++;
    }
    expect([taken.b, taken.c].sort()).toEqual([2, 3]);
  });

  it("is quick: 20 servers, 95 % within 50 ms", () => {
    const nodes = Array.from({ length: 20 }, (_, i) => at(`n${i}`, {}, { cpuPercent: i }));
    const took = Array.from({ length: 200 }, () => {
      const start = performance.now();
      chooseServer(nodes, { home: "n0", now });
      return performance.now() - start;
    }).sort((x, y) => x - y);
    expect(took[189]).toBeLessThan(50);
  });
});
