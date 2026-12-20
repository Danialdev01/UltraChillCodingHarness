import { expect, it, vi } from "vitest";
import { TurnChecks } from "./turn-checks.js";

function fixture(...reports: (string | null)[]) {
  const controller = new AbortController();
  const run = vi.fn(async () => reports.shift() ?? null);
  const checks = new TurnChecks("thread", controller.signal, run, async () => "", vi.fn());
  return { checks, run, controller };
}

it("shares one repair budget across concurrent hooks and rechecks the second repair", async () => {
  const { checks, run } = fixture("first", "second", "still broken");
  expect(await Promise.all([checks.beforeDone(), checks.beforeDone()])).toEqual(["first", null]);
  expect(await checks.beforeDone()).toBe("second");
  expect(await checks.beforeDone()).toBeNull();
  expect(await checks.finish()).toEqual({ rounds: 2, passed: false, report: "still broken" });
  expect(run).toHaveBeenCalledTimes(3);
});

it("records a repair without running a passing check twice", async () => {
  const { checks, run } = fixture("failed", "");
  await checks.beforeDone();
  await checks.beforeDone();
  expect(await checks.finish()).toEqual({ rounds: 1, passed: true });
  expect(run).toHaveBeenCalledTimes(2);
});

it("checks a harness with no hook and skips cancelled runs", async () => {
  expect(await fixture("").checks.finish()).toEqual({ rounds: 0, passed: true });
  const { controller, checks, run } = fixture("failed");
  controller.abort();
  expect(await checks.finish()).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
});

it("takes on a subagent's changes until it ends, and checks again for them", async () => {
  const { checks, run } = fixture("", "", "");
  await checks.beforeDone();
  expect(checks.adopt("child-1", "Fix lint", ["a.ts"])).toBe(true);
  expect(checks.adopt("child-1", "Fix lint", ["a.ts", "b.ts"])).toBe(true);
  expect(checks.adopted).toEqual([{ label: "Fix lint", paths: ["a.ts", "b.ts"] }]);
  // The passing result no longer stands: the tree changed under it.
  expect(await checks.finish()).toEqual({ rounds: 0, passed: true });
  expect(run).toHaveBeenCalledTimes(2);
  expect(checks.open).toBe(false);
  // Ended: the subagent checks its own.
  expect(checks.adopt("child-2", "Late", ["c.ts"])).toBe(false);
  const stopped = fixture();
  stopped.controller.abort();
  expect(stopped.checks.adopt("child", "x", ["a"])).toBe(false);
});
