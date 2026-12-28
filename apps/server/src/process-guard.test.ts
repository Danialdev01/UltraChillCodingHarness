import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ProcessGuard, REJECTION_BURST, runSteps } from "./process-guard.js";

function guard(over: { log?: () => void } = {}) {
  const logged: string[] = [];
  const restarts: string[] = [];
  const exits: number[] = [];
  let now = 0;
  const target = new EventEmitter();
  const made = new ProcessGuard({
    log: over.log ?? (({ kind }) => void logged.push(kind)),
    restart: (reason) => void restarts.push(reason),
    exit: (code) => void exits.push(code),
    now: () => now,
  }).install(target as unknown as NodeJS.Process);
  return { made, target, logged, restarts, exits, wait: (ms: number) => (now += ms) };
}

describe("ProcessGuard", () => {
  it("goes on after an unhandled rejection", () => {
    const run = guard();
    run.made.ready();
    run.target.emit("unhandledRejection", new Error("a background task"));
    expect(run).toMatchObject({ logged: ["rejection"], restarts: [], exits: [] });
  });

  it("restarts once on a burst of them, not on as many over a longer time", () => {
    const slow = guard();
    slow.made.ready();
    for (let i = 0; i < 60; i++) {
      slow.target.emit("unhandledRejection", new Error("x"));
      slow.wait(5_000);
    }
    expect(slow.restarts).toEqual([]);
    const fast = guard();
    fast.made.ready();
    for (let i = 0; i < REJECTION_BURST; i++) fast.target.emit("unhandledRejection", new Error("x"));
    expect(fast.restarts).toEqual([]);
    for (let i = 0; i < 5; i++) fast.target.emit("unhandledRejection", new Error("x"));
    expect(fast.restarts).toHaveLength(1);
  });

  it("shuts down in order, once, on an uncaught exception, even when it cannot be logged", () => {
    const run = guard({ log: () => { throw new Error("the log is closed"); } });
    run.made.ready();
    run.target.emit("uncaughtException", new TypeError("x is\nundefined"));
    run.target.emit("uncaughtException", new Error("again"));
    expect(run.restarts).toEqual(["uncaught exception: TypeError: x is undefined"]);
    expect(run.exits).toEqual([]);
  });

  it("ends at once before the server is up", () => {
    const run = guard();
    run.target.emit("uncaughtException", new Error("port in use"));
    expect(run).toMatchObject({ exits: [1], restarts: [] });
  });
});

it("runs every shutdown step, whichever fails", async () => {
  const ran: string[] = [];
  const failed: string[] = [];
  await runSteps(
    [
      ["one", () => void ran.push("one")],
      ["two", async () => { throw new Error("stuck"); }],
      ["three", () => { throw new Error("stuck"); }],
      ["four", async () => void ran.push("four")],
    ],
    (name) => failed.push(name),
  );
  expect({ ran, failed }).toEqual({ ran: ["one", "four"], failed: ["two", "three"] });
});
