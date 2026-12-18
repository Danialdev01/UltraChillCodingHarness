import { describe, expect, it } from "vitest";
import {
  acquire,
  checkWrite,
  currentRunner,
  initialLease,
  LEASE_MS,
  needsRenewal,
  renew,
  RENEW_EVERY_MS,
  requestHandover,
  resolveInterrupted,
  settle,
  turnEnded,
  turnStarted,
  type LeaseResult,
  type LeaseState,
} from "./lease.js";

const T0 = 1_000_000;

function ok(r: LeaseResult): LeaseState {
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.state;
}

describe("acquire", () => {
  it("starts on main at epoch 0, and a device takes it under epoch 1", () => {
    const s0 = initialLease();
    expect(currentRunner(s0, T0)).toEqual({ holder: null, epoch: 0 });
    const r = acquire(s0, "pc", T0);
    expect(r.ok).toBe(true);
    expect(r.state).toMatchObject({ holder: "pc", epoch: 1, leaseUntil: T0 + LEASE_MS });
    expect(r.events).toEqual([{ type: "owner-changed", from: null, to: "pc", epoch: 1, why: "acquire" }]);
  });

  it("refuses a second device while the first's lease is live", () => {
    const s = ok(acquire(initialLease(), "pc", T0));
    const r = acquire(s, "laptop", T0 + 5_000);
    expect(r).toMatchObject({ ok: false, reason: "held" });
  });

  it("re-acquiring by the holder extends without a new epoch", () => {
    const s = ok(acquire(initialLease(), "pc", T0));
    const again = ok(acquire(s, "pc", T0 + 20_000));
    expect(again).toMatchObject({ epoch: 1, leaseUntil: T0 + 20_000 + LEASE_MS });
  });

  it("refuses while main is running a turn: the move waits for a turn boundary", () => {
    const s = ok(turnStarted(initialLease(), { nodeId: null, epoch: 0 }, "t1", T0));
    expect(acquire(s, "pc", T0)).toMatchObject({ ok: false, reason: "turn-running" });
  });
});

describe("renew and expire", () => {
  it("renews every 10 s and keeps the epoch", () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    expect(needsRenewal(s, T0 + RENEW_EVERY_MS - 1)).toBe(false);
    expect(needsRenewal(s, T0 + RENEW_EVERY_MS)).toBe(true);
    for (let t = T0 + RENEW_EVERY_MS; t < T0 + 10 * RENEW_EVERY_MS; t += RENEW_EVERY_MS) s = ok(renew(s, "pc", 1, t));
    expect(s).toMatchObject({ holder: "pc", epoch: 1 });
    expect(needsRenewal(initialLease(), T0)).toBe(false);
  });

  it("lapses after 30 s without renewal: main holds it under a new epoch", () => {
    const s = ok(acquire(initialLease(), "pc", T0));
    expect(currentRunner(s, T0 + LEASE_MS - 1)).toEqual({ holder: "pc", epoch: 1 });
    const settled = settle(s, T0 + LEASE_MS);
    expect(settled.state).toMatchObject({ holder: null, epoch: 2, leaseUntil: null });
    expect(settled.events).toEqual([{ type: "owner-changed", from: "pc", to: null, epoch: 2, why: "expired" }]);
  });

  it("refuses a late renewal and a renewal with an old epoch or by another node", () => {
    const s = ok(acquire(initialLease(), "pc", T0));
    expect(renew(s, "pc", 1, T0 + LEASE_MS)).toMatchObject({ ok: false, reason: "expired", state: { holder: null, epoch: 2 } });
    expect(renew(s, "pc", 0, T0 + 1)).toMatchObject({ ok: false, reason: "stale-epoch" });
    expect(renew(s, "laptop", 1, T0 + 1)).toMatchObject({ ok: false, reason: "not-holder" });
  });

  it("lets another device acquire once the lease lapsed, two epochs on", () => {
    const s = ok(acquire(initialLease(), "pc", T0));
    const r = acquire(s, "laptop", T0 + LEASE_MS + 1);
    expect(r.state).toMatchObject({ holder: "laptop", epoch: 3 });
    expect(r.events.map((e) => e.type)).toEqual(["owner-changed", "owner-changed"]);
  });
});

describe("writes", () => {
  it("are accepted only from the live holder with the current epoch", () => {
    const s = ok(acquire(initialLease(), "pc", T0));
    expect(checkWrite(s, { nodeId: "pc", epoch: 1 }, T0 + 1)).toEqual({ ok: true });
    expect(checkWrite(s, { nodeId: "pc", epoch: 0 }, T0 + 1)).toEqual({ ok: false, reason: "stale-epoch" });
    expect(checkWrite(s, { nodeId: null, epoch: 1 }, T0 + 1)).toEqual({ ok: false, reason: "not-holder" });
    expect(checkWrite(s, { nodeId: "pc", epoch: 1 }, T0 + LEASE_MS)).toEqual({ ok: false, reason: "expired" });
    expect(checkWrite(s, { nodeId: null, epoch: 2 }, T0 + LEASE_MS)).toEqual({ ok: true });
  });

  it("refuse the old holder after it re-acquires under a new epoch", () => {
    const first = ok(acquire(initialLease(), "pc", T0));
    const back = ok(acquire(first, "pc", T0 + LEASE_MS + 5));
    expect(back.epoch).toBe(3);
    expect(checkWrite(back, { nodeId: "pc", epoch: 1 }, T0 + LEASE_MS + 6)).toEqual({ ok: false, reason: "stale-epoch" });
    expect(checkWrite(back, { nodeId: "pc", epoch: 3 }, T0 + LEASE_MS + 6)).toEqual({ ok: true });
  });
});

describe("turns and handover", () => {
  const pc = { nodeId: "pc", epoch: 1 };

  it("moves at once when no turn is running", () => {
    const s = ok(acquire(initialLease(), "pc", T0));
    const r = requestHandover(s, null, T0 + 1);
    expect(r.state).toMatchObject({ holder: null, epoch: 2, leaseUntil: null });
    expect(r.events).toEqual([{ type: "owner-changed", from: "pc", to: null, epoch: 2, why: "handover" }]);
  });

  it("waits for the running turn to end, then moves at the turn boundary", () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    s = ok(turnStarted(s, pc, "t1", T0 + 1));
    const asked = requestHandover(s, null, T0 + 2);
    expect(asked.events).toEqual([{ type: "handover-pending", to: null }]);
    s = asked.state;
    expect(s).toMatchObject({ holder: "pc", epoch: 1, runningTurn: "t1", pending: { to: null } });
    // No new turn while the handover waits.
    expect(turnStarted(s, pc, "t2", T0 + 3)).toMatchObject({ ok: false, reason: "turn-running" });
    const ended = turnEnded(s, pc, "t1", T0 + 4);
    expect(ended.state).toMatchObject({ holder: null, epoch: 2, runningTurn: null, pending: null });
    expect(turnStarted(ended.state, pc, "t2", T0 + 5)).toMatchObject({ ok: false, reason: "not-holder" });
    expect(ok(turnStarted(ended.state, { nodeId: null, epoch: 2 }, "t2", T0 + 5)).runningTurn).toBe("t2");
  });

  it("moves at once when forced, asking the old runner to cancel its turn", () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    s = ok(turnStarted(s, pc, "t1", T0 + 1));
    const r = requestHandover(s, "laptop", T0 + 2, { force: true });
    expect(r.events).toEqual([
      { type: "cancel-turn", turnId: "t1", nodeId: "pc" },
      { type: "owner-changed", from: "pc", to: "laptop", epoch: 2, why: "handover" },
    ]);
    expect(r.state).toMatchObject({ holder: "laptop", epoch: 2, runningTurn: null });
    expect(turnEnded(r.state, pc, "t1", T0 + 3)).toMatchObject({ ok: false, reason: "not-holder" });
  });

  it("is a no-op handover to the current holder, which also cancels a pending one", () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    s = ok(turnStarted(s, pc, "t1", T0 + 1));
    s = requestHandover(s, null, T0 + 2).state;
    const back = requestHandover(s, "pc", T0 + 3);
    expect(back.state).toMatchObject({ holder: "pc", epoch: 1, pending: null });
  });

  it("refuses ending a turn that is not running, and two turns at once", () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    expect(turnEnded(s, pc, "nope", T0 + 1)).toMatchObject({ ok: false, reason: "no-such-turn" });
    s = ok(turnStarted(s, pc, "t1", T0 + 1));
    expect(turnStarted(s, pc, "t2", T0 + 2)).toMatchObject({ ok: false, reason: "turn-running" });
  });

  it("keeps a renewing device's turn running through many renewals", () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    s = ok(turnStarted(s, pc, "t1", T0));
    for (let t = T0 + RENEW_EVERY_MS; t <= T0 + 120_000; t += RENEW_EVERY_MS) s = ok(renew(s, "pc", 1, t));
    expect(ok(turnEnded(s, pc, "t1", T0 + 120_001)).runningTurn).toBeNull();
  });
});

describe("interrupted turns", () => {
  const pc = { nodeId: "pc", epoch: 1 };
  const lapsed = () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    s = ok(turnStarted(s, pc, "t1", T0 + 1));
    return s;
  };

  it("marks the turn interrupted on the device when its lease lapses mid-turn", () => {
    const r = settle(lapsed(), T0 + LEASE_MS + 1);
    expect(r.state).toMatchObject({ holder: null, epoch: 2, runningTurn: null, interrupted: { turnId: "t1", nodeId: "pc" } });
    expect(r.events).toContainEqual({ type: "interrupted", turnId: "t1", nodeId: "pc" });
    expect(turnEnded(lapsed(), pc, "t1", T0 + LEASE_MS + 1)).toMatchObject({ ok: false, reason: "expired" });
  });

  it("reruns on the server when chosen", () => {
    const s = settle(lapsed(), T0 + LEASE_MS + 1).state;
    expect(resolveInterrupted(s, "wait", T0 + LEASE_MS + 2)).toMatchObject({ rerun: null, state: { interrupted: { turnId: "t1" } } });
    const r = resolveInterrupted(s, "server", T0 + LEASE_MS + 2);
    expect(r.rerun).toBe("t1");
    expect(r.state.interrupted).toBeNull();
  });

  it("resumes on the device when it comes back and reclaims the lease", () => {
    const s = settle(lapsed(), T0 + LEASE_MS + 1).state;
    const r = acquire(s, "pc", T0 + 60_000);
    expect(r.events).toContainEqual({ type: "resumed", turnId: "t1", nodeId: "pc" });
    expect(r.state).toMatchObject({ holder: "pc", epoch: 3, interrupted: null });
  });

  it("is cleared when main starts the next turn", () => {
    const s = settle(lapsed(), T0 + LEASE_MS + 1).state;
    expect(ok(turnStarted(s, { nodeId: null, epoch: 2 }, "t2", T0 + LEASE_MS + 2)).interrupted).toBeNull();
  });

  it("does not interrupt anything when the lease lapses between turns", () => {
    let s = ok(acquire(initialLease(), "pc", T0));
    s = ok(turnStarted(s, pc, "t1", T0 + 1));
    s = ok(turnEnded(s, pc, "t1", T0 + 2));
    expect(settle(s, T0 + LEASE_MS + 5).state.interrupted).toBeNull();
  });
});

describe("epoch", () => {
  it("increases by one on every change of holder, and never otherwise", () => {
    let s = initialLease();
    let changes = 0;
    let t = T0;
    const nodes = ["pc", null, "laptop", "pc", null];
    for (const to of nodes) {
      t += 1_000;
      const r = to === null ? requestHandover(s, null, t) : acquire(s.holder === null ? s : requestHandover(s, null, t).state, to, t);
      changes += r.events.filter((e) => e.type === "owner-changed").length + (to !== null && s.holder !== null ? 1 : 0);
      s = r.state;
    }
    expect(s.epoch).toBe(changes);
  });
});
