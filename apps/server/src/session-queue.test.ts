import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Command, DomainEvent } from "@ucch/protocol";
import { EventBus } from "./bus.js";
import type { EngineResult } from "./engine.js";
import { SessionQueue, type SessionQueueView } from "./session-queue.js";

const PROJECT = randomUUID();
const THREAD = randomUUID();
const USER = randomUUID();

type Outcome = "end_turn" | "cancelled" | "failed" | "busy";

/**
 * A session whose turns end as `outcomes` says, one per send, on the next
 * tick: like the engine, which answers the send before the turn's events.
 */
function harness(outcomes: Outcome[]) {
  const bus = new EventBus();
  const sent: string[] = [];
  const started: string[] = [];
  const emit = (event: Record<string, unknown>) =>
    bus.publish({ seq: null, projectId: PROJECT, threadId: THREAD, event: { threadId: THREAD, turnId: randomUUID(), ...event } as unknown as DomainEvent });
  const dispatch = vi.fn(async (_p: unknown, command: Command): Promise<EngineResult> => {
    if (command.type !== "thread.send") return { ok: true, events: [] };
    const outcome = outcomes.shift() ?? "end_turn";
    if (outcome === "busy") return { ok: false, code: "conflict", message: "this thread already has a turn in progress" };
    sent.push(command.text);
    setTimeout(() => {
      if (outcome === "failed") emit({ type: "agent.turn_failed", error: "boom" });
      else emit({ type: "agent.turn_completed", stopReason: outcome, usage: {}, costUsd: 0 });
    }, 0);
    return { ok: true, events: [] };
  });
  const queue = new SessionQueue({
    dispatch,
    bus,
    startTask: async (taskId) => {
      started.push(taskId);
      return null;
    },
    onError: () => {},
    sleep: async () => {},
  });
  return { queue, sent, started, dispatch };
}

const task = (n: number) => ({ taskId: `t${n}`, title: `Task ${n}`, text: `Plan ${n}` });

async function settled(queue: SessionQueue): Promise<SessionQueueView> {
  for (let i = 0; i < 200; i++) {
    const view = queue.get(THREAD)!;
    if (view.status !== "running" && view.status !== "stopping") return view;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("the queue never settled");
}

describe("SessionQueue", () => {
  it("sends each task once the turn before it has ended, in order", async () => {
    const { queue, sent, started } = harness([]);
    queue.start(THREAD, USER, [task(1), task(2), task(3)], { provider: "claude" });
    const view = await settled(queue);
    expect(view.status).toBe("done");
    expect(sent).toEqual(["Plan 1", "Plan 2", "Plan 3"]);
    expect(started).toEqual(["t1", "t2", "t3"]);
    expect(view.items.map((i) => i.state)).toEqual(["done", "done", "done"]);
  });

  it("sends each task's pictures with its own message only", async () => {
    const { queue, dispatch } = harness([]);
    const image = { uploadId: "u1", name: "shot.png", type: "image/png" };
    queue.start(THREAD, USER, [{ ...task(1), images: [image] }, task(2)], { provider: "claude" });
    await settled(queue);
    const sends = dispatch.mock.calls.map(([, command]) => command).filter((c) => c.type === "thread.send");
    expect(sends[0]).toMatchObject({ text: "Plan 1", images: [image] });
    expect(sends[1]).not.toHaveProperty("images");
  });

  it("waits while the session is busy, then sends", async () => {
    const { queue, sent } = harness(["busy", "busy", "end_turn"]);
    queue.start(THREAD, USER, [task(1)], { provider: "codex", model: "gpt-5" });
    expect((await settled(queue)).status).toBe("done");
    expect(sent).toEqual(["Plan 1"]);
  });

  it("gives up at once on a refusal waiting cannot fix", async () => {
    const { queue, dispatch } = harness([]);
    dispatch.mockResolvedValueOnce({ ok: false, code: "conflict", message: "this session was settled and its worktree removed; start a new session" });
    queue.start(THREAD, USER, [task(1)], { provider: "claude" });
    const view = await settled(queue);
    expect(view.status).toBe("failed");
    expect(view.items[0]!.error).toMatch(/settled/);
  });

  it("stops at a cancelled turn and a failed one; the rest are skipped and never started", async () => {
    const cancelled = harness(["end_turn", "cancelled"]);
    cancelled.queue.start(THREAD, USER, [task(1), task(2), task(3)], { provider: "claude" });
    const a = await settled(cancelled.queue);
    expect(a.status).toBe("stopped");
    expect(a.items.map((i) => i.state)).toEqual(["done", "cancelled", "skipped"]);
    expect(cancelled.started).toEqual(["t1", "t2"]);

    const failed = harness(["failed"]);
    failed.queue.start(THREAD, USER, [task(1), task(2)], { provider: "claude" });
    const b = await settled(failed.queue);
    expect(b.status).toBe("failed");
    expect(b.items[0]).toMatchObject({ state: "failed", error: "boom" });
    expect(b.items[1]!.state).toBe("skipped");
  });

  it("reorders and drops waiting tasks, and refuses to move settled ones", async () => {
    const { queue, sent } = harness([]);
    queue.start(THREAD, USER, [task(1), task(2), task(3)], { provider: "claude" });
    // t1 is running by now; t2 and t3 wait.
    expect(queue.reorder(THREAD, ["t1", "t3"])).toBe("only tasks still waiting can be moved");
    const view = queue.reorder(THREAD, ["t3"]);
    expect(typeof view === "string" ? view : view.items.map((i) => i.taskId)).toEqual(["t1", "t3"]);
    await settled(queue);
    expect(sent).toEqual(["Plan 1", "Plan 3"]);
  });

  it("stops after the running task, and refuses a second queue while one runs", async () => {
    const { queue, sent } = harness([]);
    queue.start(THREAD, USER, [task(1), task(2)], { provider: "claude" });
    expect(queue.start(THREAD, USER, [task(3)], { provider: "claude" })).toBe("this session is already running a queue");
    expect(queue.stop(THREAD)?.status).toBe("stopping");
    const view = await settled(queue);
    expect(view.status).toBe("stopped");
    expect(view.items.map((i) => i.state)).toEqual(["done", "skipped"]);
    expect(sent).toEqual(["Plan 1"]);
    // A finished queue is cleared by the next stop.
    expect(queue.stop(THREAD)).toBeNull();
    expect(queue.get(THREAD)).toBeNull();
  });

  it("refuses an empty queue and a task twice", () => {
    const { queue } = harness([]);
    expect(queue.start(THREAD, USER, [], { provider: "claude" })).toBe("pick at least one task");
    expect(queue.start(THREAD, USER, [task(1), task(1)], { provider: "claude" })).toBe("a task is in the queue twice");
  });
});
