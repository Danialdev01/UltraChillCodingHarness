import { describe, expect, it } from "vitest";
import {
  bumpVector,
  compareVectors,
  conflictPath,
  conflictStamp,
  decideFileSync,
  isConflictCopy,
  mergeVectors,
  normalizeVector,
  planSync,
  recordChange,
  type FileIndex,
  type VersionVector,
} from "./version-vector.js";

/** A small seeded PRNG (mulberry32): the same cases on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NODES = ["local", "pc", "laptop", "win"];

function randomVector(next: () => number): VersionVector {
  const v: Record<string, number> = {};
  for (const n of NODES) if (next() < 0.7) v[n] = Math.floor(next() * 5);
  return v;
}

describe("compareVectors", () => {
  it("orders vectors, treating missing counters as zero", () => {
    expect(compareVectors({}, {})).toBe("equal");
    expect(compareVectors({ a: 1 }, { a: 1, b: 0 })).toBe("equal");
    expect(compareVectors({ a: 1 }, { a: 2 })).toBe("before");
    expect(compareVectors({ a: 2 }, { a: 1 })).toBe("after");
    expect(compareVectors({}, { a: 1 })).toBe("before");
    expect(compareVectors({ a: 1, b: 2 }, { a: 1, b: 1 })).toBe("after");
    expect(compareVectors({ a: 2, b: 1 }, { a: 1, b: 2 })).toBe("concurrent");
    expect(compareVectors({ a: 1 }, { b: 1 })).toBe("concurrent");
  });

  it("ignores negative and non-finite counters", () => {
    expect(compareVectors({ a: -3, b: Number.NaN }, {})).toBe("equal");
  });

  it("is antisymmetric on random vectors", () => {
    const next = rng(7);
    const flip = { equal: "equal", before: "after", after: "before", concurrent: "concurrent" } as const;
    for (let i = 0; i < 500; i++) {
      const a = randomVector(next);
      const b = randomVector(next);
      expect(compareVectors(b, a)).toBe(flip[compareVectors(a, b)]);
    }
  });
});

describe("mergeVectors", () => {
  it("takes the pointwise max and drops zeros", () => {
    expect(mergeVectors({ a: 1, b: 3 }, { a: 2, c: 0 })).toEqual({ a: 2, b: 3 });
  });

  it("is commutative, associative and idempotent, and dominates both inputs (seeded)", () => {
    const next = rng(42);
    for (let i = 0; i < 1000; i++) {
      const a = randomVector(next);
      const b = randomVector(next);
      const c = randomVector(next);
      expect(mergeVectors(a, b)).toEqual(mergeVectors(b, a));
      expect(mergeVectors(mergeVectors(a, b), c)).toEqual(mergeVectors(a, mergeVectors(b, c)));
      expect(mergeVectors(a, a)).toEqual(normalizeVector(a));
      const m = mergeVectors(a, b);
      expect(["after", "equal"]).toContain(compareVectors(m, a));
      expect(["after", "equal"]).toContain(compareVectors(m, b));
    }
  });
});

describe("bumpVector", () => {
  it("adds one to the node's counter and leaves others", () => {
    expect(bumpVector({}, "pc")).toEqual({ pc: 1 });
    expect(bumpVector({ pc: 2, local: 1 }, "pc")).toEqual({ local: 1, pc: 3 });
    expect(() => bumpVector({}, "")).toThrow();
  });

  it("always moves a vector strictly after itself (seeded)", () => {
    const next = rng(3);
    for (let i = 0; i < 300; i++) {
      const v = randomVector(next);
      expect(compareVectors(bumpVector(v, NODES[i % NODES.length]!), v)).toBe("after");
    }
  });
});

describe("recordChange", () => {
  it("bumps on new content, not on the same bytes", () => {
    const a = recordChange(undefined, "pc", "h1", { size: 3 });
    expect(a).toEqual({ vector: { pc: 1 }, sha256: "h1", size: 3 });
    expect(recordChange(a, "pc", "h1").vector).toEqual({ pc: 1 });
    expect(recordChange(a, "local", "h2").vector).toEqual({ local: 1, pc: 1 });
    expect(recordChange(a, "pc", null)).toEqual({ vector: { pc: 2 }, sha256: null });
    expect(() => recordChange(undefined, "pc", null)).toThrow();
  });
});

describe("decideFileSync: the merge table", () => {
  const v = (vector: VersionVector, sha256: string | null) => ({ vector, sha256 });
  const cases: [string, ReturnType<typeof v> | undefined, ReturnType<typeof v> | undefined, string, string][] = [
    ["neither side", undefined, undefined, "keep", "absent"],
    ["new here", v({ pc: 1 }, "a"), undefined, "push", "local-only"],
    ["new there", undefined, v({ local: 1 }, "a"), "pull", "remote-only"],
    ["tombstone only here", v({ pc: 2 }, null), undefined, "keep", "absent"],
    ["tombstone only there", undefined, v({ local: 2 }, null), "keep", "absent"],
    ["same", v({ pc: 1 }, "a"), v({ pc: 1 }, "a"), "keep", "same"],
    ["local newer", v({ pc: 2 }, "b"), v({ pc: 1 }, "a"), "push", "local-newer"],
    ["remote newer", v({ pc: 1 }, "a"), v({ pc: 1, local: 1 }, "b"), "pull", "remote-newer"],
    ["deleted here later", v({ pc: 2 }, null), v({ pc: 1 }, "a"), "push", "local-newer"],
    ["deleted there later", v({ pc: 1 }, "a"), v({ pc: 1, local: 1 }, null), "pull", "remote-newer"],
    ["concurrent, same bytes", v({ pc: 1 }, "a"), v({ local: 1 }, "a"), "keep", "same-content"],
    ["concurrent, both deleted", v({ pc: 2 }, null), v({ local: 2 }, null), "keep", "deleted-both"],
    ["newer but same bytes", v({ pc: 2 }, "a"), v({ pc: 1 }, "a"), "keep", "same-content"],
    ["concurrent edits", v({ pc: 1 }, "a"), v({ local: 1 }, "b"), "conflict", "concurrent"],
    ["equal vectors, different bytes", v({ pc: 1 }, "a"), v({ pc: 1 }, "b"), "conflict", "concurrent"],
    ["deleted here, edited on main", v({ pc: 1, x: 1 }, null), v({ pc: 1, local: 1 }, "b"), "pull", "concurrent-delete"],
    ["edited here, deleted on main", v({ pc: 2 }, "a"), v({ pc: 1, local: 1 }, null), "conflict", "concurrent"],
  ];
  for (const [name, local, remote, action, reason] of cases) {
    it(name, () => {
      const d = decideFileSync(local, remote);
      expect(d.action).toBe(action);
      expect(d.reason).toBe(reason);
    });
  }

  it("records the merged vector after concurrent same content", () => {
    expect(decideFileSync(v({ pc: 1 }, "a"), v({ local: 1 }, "a")).vector).toEqual({ local: 1, pc: 1 });
  });

  it("lets the main side win a conflict, with a vector after both", () => {
    const d = decideFileSync(v({ pc: 1 }, "a"), v({ local: 1 }, "b"));
    expect(d).toMatchObject({ action: "conflict", winner: "remote", loser: "local", vector: { local: 1, pc: 1 } });
    const onMain = decideFileSync(v({ local: 1 }, "b"), v({ pc: 1 }, "a"), "local");
    expect(onMain).toMatchObject({ action: "conflict", winner: "local", loser: "remote" });
  });

  it("is symmetric: swapping sides and the main side swaps the decision (seeded)", () => {
    const next = rng(99);
    const shas = ["a", "b", null];
    const swap = { pull: "push", push: "pull", keep: "keep", conflict: "conflict" } as const;
    for (let i = 0; i < 500; i++) {
      const a = next() < 0.1 ? undefined : v(randomVector(next), shas[Math.floor(next() * 3)]!);
      const b = next() < 0.1 ? undefined : v(randomVector(next), shas[Math.floor(next() * 3)]!);
      if (a && a.sha256 === null && !Object.values(a.vector).some((n) => n > 0)) continue;
      const one = decideFileSync(a, b, "remote");
      const two = decideFileSync(b, a, "local");
      expect(two.action).toBe(swap[one.action]);
      expect(two.vector).toEqual(one.vector);
    }
  });

  it("converges: applying the decision leaves nothing more to do (seeded)", () => {
    const next = rng(5);
    const shas = ["a", "b", null];
    for (let i = 0; i < 500; i++) {
      const a = v(randomVector(next), shas[Math.floor(next() * 3)]!);
      const b = v(randomVector(next), shas[Math.floor(next() * 3)]!);
      const d = decideFileSync(a, b);
      const sha = d.action === "push" ? a.sha256 : d.action === "pull" ? b.sha256 : d.action === "conflict" ? b.sha256 : a.sha256;
      const after = { vector: d.vector, sha256: sha };
      const again = decideFileSync(after, after);
      expect(again.action).toBe("keep");
    }
  });
});

describe("conflict naming", () => {
  it("matches replication's `.ucch-conflicts/<ISO with dashes>/<path>`", () => {
    const at = Date.parse("2026-12-18T10:20:30.456Z");
    expect(conflictStamp(at)).toBe("2026-12-18T10-20-30-456Z");
    expect(conflictPath(at, "src/a.ts")).toBe(".ucch-conflicts/2026-12-18T10-20-30-456Z/src/a.ts");
    expect(conflictPath(new Date(at), "/x")).toBe(".ucch-conflicts/2026-12-18T10-20-30-456Z/x");
    expect(isConflictCopy(conflictPath(at, "x"))).toBe(true);
    expect(isConflictCopy(".ucch-conflictsx/a")).toBe(false);
  });
});

describe("planSync", () => {
  const now = Date.parse("2026-12-18T00:00:00.000Z");
  const local: FileIndex = {
    "same.txt": { vector: { pc: 1 }, sha256: "s" },
    "mine.txt": { vector: { pc: 2 }, sha256: "m2" },
    "theirs.txt": { vector: { pc: 1 }, sha256: "t1" },
    "new-here.txt": { vector: { pc: 1 }, sha256: "n" },
    "clash.txt": { vector: { pc: 2 }, sha256: "mine" },
    "twin.txt": { vector: { pc: 1 }, sha256: "same" },
    "node_modules/x.js": { vector: { pc: 1 }, sha256: "x" },
  };
  const remote: FileIndex = {
    "same.txt": { vector: { pc: 1 }, sha256: "s" },
    "mine.txt": { vector: { pc: 1 }, sha256: "m1" },
    "theirs.txt": { vector: { pc: 1, local: 1 }, sha256: "t2" },
    "new-there.txt": { vector: { local: 1 }, sha256: "nt" },
    "clash.txt": { vector: { pc: 1, local: 1 }, sha256: "main" },
    "twin.txt": { vector: { local: 1 }, sha256: "same" },
    "gone.txt": { vector: { local: 3 }, sha256: null },
  };

  it("lists each path's action in path order, with conflict copies on the losing side", () => {
    const plan = planSync(local, remote, { now, ignore: (p) => p.startsWith("node_modules/") });
    expect(plan.actions.map((a) => [a.path, a.action])).toEqual([
      ["clash.txt", "conflict"],
      ["mine.txt", "push"],
      ["new-here.txt", "push"],
      ["new-there.txt", "pull"],
      ["theirs.txt", "pull"],
      ["twin.txt", "record"],
    ]);
    expect(plan).toMatchObject({ pulls: 2, pushes: 2, conflicts: 1 });
    expect(plan.actions[0]).toEqual({
      action: "conflict",
      path: "clash.txt",
      winner: "remote",
      vector: { local: 1, pc: 2 },
      sha256: "main",
      copy: { from: "local", path: ".ucch-conflicts/2026-12-18T00-00-00-000Z/clash.txt", sha256: "mine" },
    });
    expect(plan.actions[5]).toMatchObject({ vector: { local: 1, pc: 1 } });
  });

  it("is empty for two equal indexes", () => {
    expect(planSync(remote, remote).actions).toEqual([]);
  });

  it("makes main win in place when run on main", () => {
    const plan = planSync(remote, local, { now, mainSide: "local" });
    const clash = plan.actions.find((a) => a.path === "clash.txt");
    expect(clash).toMatchObject({ action: "conflict", winner: "local", sha256: "main", copy: { from: "remote", sha256: "mine" } });
  });
});
