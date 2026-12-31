import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Command, DomainEvent } from "@ucch/protocol";
import type { Principal } from "./auth.js";
import { EventBus } from "./bus.js";
import type { EngineResult } from "./engine.js";
import { followupOf, SessionQueue, type FollowupRequest, type SessionQueueView } from "./session-queue.js";

const PROJECT = randomUUID();
const THREAD = randomUUID();
const USER = randomUUID();

type Outcome = "end_turn" | "cancelled" | "failed" | "busy" | "retried" | "paused" | "retry_cancelled" | "limit" | "supervised" | "gave_up" | "supervised_dropped";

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
      const turnId = randomUUID();
      const supervised = (action: string) => {
        emit({ type: "agent.supervised", turnId, problem: "quiet", action, detail: "" });
        emit({ type: "agent.turn_completed", turnId, stopReason: "cancelled", usage: {}, costUsd: 0 });
      };
      if (outcome === "failed") emit({ type: "agent.turn_failed", error: "boom" });
      else if (outcome === "limit") emit({ type: "agent.turn_failed", error: "You've hit your limit", limit: true });
      else if (outcome === "gave_up") supervised("gave_up");
      else if (outcome === "supervised_dropped") {
        supervised("stopped");
        emit({ type: "steer.delivered", messageIds: [randomUUID()], mode: "dropped" });
      } else if (outcome === "supervised") {
        supervised("stopped");
        setTimeout(() => {
          emit({ type: "user.message", text: "Automatic follow-up" });
          emit({ type: "agent.turn_completed", stopReason: "end_turn", usage: {}, costUsd: 0 });
        }, 5);
      }
      else if (outcome === "retried" || outcome === "retry_cancelled") {
        emit({ type: "agent.turn_failed", error: "529", willRetry: true });
        setTimeout(() => emit(outcome === "retried" ? { type: "agent.turn_completed", stopReason: "end_turn", usage: {}, costUsd: 0 } : { type: "thread.resume_cancelled", resumeId: randomUUID() }), 5);
      } else if (outcome === "paused") {
        emit({ type: "agent.turn_completed", stopReason: "paused", usage: {}, costUsd: 0 });
        setTimeout(() => emit({ type: "agent.turn_completed", stopReason: "end_turn", usage: {}, costUsd: 0 }), 5);
      }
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

  it("waits for a turn that is tried again or paused, and stops when that is cancelled", async () => {
    const { queue, sent } = harness(["retried", "paused", "end_turn"]);
    queue.start(THREAD, USER, [task(1), task(2), task(3)], { provider: "claude" });
    expect((await settled(queue)).items.map((i) => i.state)).toEqual(["done", "done", "done"]);
    expect(sent).toHaveLength(3);
    const cancelled = harness(["retry_cancelled"]);
    cancelled.queue.start(THREAD, USER, [task(1), task(2)], { provider: "claude" });
    expect((await settled(cancelled.queue)).status).toBe("stopped");
    expect(cancelled.sent).toEqual(["Plan 1"]);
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

  it("stops at a cancelled turn; the rest are skipped and never started", async () => {
    const { queue, started } = harness(["end_turn", "cancelled"]);
    queue.start(THREAD, USER, [task(1), task(2), task(3)], { provider: "claude" });
    const view = await settled(queue);
    expect(view.status).toBe("stopped");
    expect(view.items.map((i) => i.state)).toEqual(["done", "cancelled", "skipped"]);
    expect(started).toEqual(["t1", "t2"]);
  });

  it("goes on past a failed task, and counts afresh after one that works", async () => {
    const { queue, sent } = harness(["failed", "end_turn", "failed", "end_turn"]);
    queue.start(THREAD, USER, [task(1), task(2), task(3), task(4)], { provider: "claude" });
    const view = await settled(queue);
    expect(view.status).toBe("done");
    expect(view.items.map((i) => i.state)).toEqual(["failed", "done", "failed", "done"]);
    expect(view.items[0]!.error).toBe("boom");
    expect(sent).toHaveLength(4);
  });

  it("stops after two failures in a row, and says so", async () => {
    const { queue, sent } = harness(["end_turn", "failed", "failed"]);
    queue.start(THREAD, USER, [task(1), task(2), task(3), task(4)], { provider: "claude" });
    const view = await settled(queue);
    expect(view).toMatchObject({ status: "failed", reason: "2 tasks failed in a row" });
    expect(view.items.map((i) => i.state)).toEqual(["done", "failed", "failed", "skipped"]);
    expect(sent).toHaveLength(3);
  });

  it("stops at once on a usage limit", async () => {
    const { queue, sent } = harness(["limit"]);
    queue.start(THREAD, USER, [task(1), task(2)], { provider: "claude" });
    expect(await settled(queue)).toMatchObject({ status: "failed", reason: "the usage limit was reached", items: [{ state: "failed" }, { state: "skipped" }] });
    expect(sent).toHaveLength(1);
  });

  it("waits for the follow-up to a turn the supervisor stopped, and fails the task when there is none", async () => {
    const followed = harness(["supervised", "end_turn"]);
    followed.queue.start(THREAD, USER, [task(1), task(2)], { provider: "claude" });
    expect((await settled(followed.queue)).items.map((i) => i.state)).toEqual(["done", "done"]);
    for (const outcome of ["gave_up", "supervised_dropped"] as const) {
      const lost = harness([outcome, "end_turn"]);
      lost.queue.start(THREAD, USER, [task(1), task(2)], { provider: "claude" });
      const view = await settled(lost.queue);
      expect(view.items).toMatchObject([{ state: "failed", error: expect.stringContaining("stuck") }, { state: "done" }]);
    }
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

describe("SessionQueue.followUp", () => {
  /** A session whose turns the test opens and ends by hand. */
  function session() {
    const bus = new EventBus();
    const sends: { principal: Principal; command: Extract<Command, { type: "thread.send" }> }[] = [];
    const errors: string[] = [];
    let refuse: EngineResult | null = null;
    const emit = (event: Record<string, unknown>) =>
      bus.publish({ seq: null, projectId: PROJECT, threadId: THREAD, event: { threadId: THREAD, ...event } as unknown as DomainEvent });
    let wake = () => {};
    const queue = new SessionQueue({
      dispatch: async (principal, command) => {
        if (refuse) return refuse;
        if (command.type === "thread.send") sends.push({ principal, command });
        emit({ type: "user.message", text: "" });
        return { ok: true, events: [] };
      },
      bus,
      startTask: async () => null,
      onError: (error) => void errors.push(String(error)),
      sleep: () => new Promise<void>((resolve) => { wake = resolve; }),
    });
    return {
      queue, sends, errors, emit,
      end: (turnId: string, stopReason = "end_turn") => emit({ type: "agent.turn_completed", turnId, stopReason, usage: {}, costUsd: 0 }),
      refuse: (result: EngineResult | null) => { refuse = result; },
      /** Lets the grace period pass. */
      grace: async () => { wake(); await tick(); },
    };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const start = { tree: "abc1234", base: null };
  const request = (turnId: string, more: Partial<FollowupRequest> = {}): FollowupRequest => ({
    threadId: THREAD, turnId, userId: USER, report: "lint failed, says @reviewer", followups: 0, start,
    agent: { provider: "omp", model: "m", effort: "high" }, ...more,
  });

  it("sends the report once the turn has ended, and tells its turn which follow-up it is", async () => {
    const s = session();
    expect(s.queue.followUp(request("a"))).toBe(true);
    await s.grace();
    expect(s.sends).toEqual([]);
    s.end("a");
    expect(s.sends).toEqual([]);
    await s.grace();
    expect(s.sends).toHaveLength(1);
    const { principal, command } = s.sends[0]!;
    expect(command).toMatchObject({ threadId: THREAD, provider: "omp", model: "m", effort: "high" });
    expect(command.text).toMatch(/^Automatic follow-up 1 of 2: [^]*lint failed/);
    expect(principal).toMatchObject({ userId: USER, internal: true });
    expect(followupOf(principal)).toEqual({ round: 1, start });
    // Only that very principal: not one that looks like it.
    expect(followupOf({ ...principal })).toBeUndefined();
    expect(followupOf(undefined)).toBeUndefined();
  });

  it("stops after two, and sends no empty report", () => {
    const { queue } = session();
    expect(queue.followUp(request("a", { followups: 1 }))).toBe(true);
    expect(queue.followUp(request("a", { followups: 2 }))).toBe(false);
    expect(queue.followUp(request("a", { report: " " }))).toBe(false);
  });

  describe("a report still to come, from checks running after the turn", () => {
    const later = () => {
      let answer!: (report: string | null) => void;
      return { report: new Promise<string | null>((resolve) => (answer = resolve)), answer: (report: string | null) => answer(report) };
    };

    it("is waited for, then sent", async () => {
      const s = session();
      const checks = later();
      expect(s.queue.followUp(request("a", { report: checks.report }))).toBe(true);
      s.end("a");
      await s.grace();
      expect(s.sends).toEqual([]);
      checks.answer("lint failed");
      await tick();
      await s.grace();
      expect(s.sends[0]!.command.text).toMatch(/lint failed$/);
    });

    it("is dropped for a person's message, and when there is nothing to fix", async () => {
      const s = session();
      const overtaken = later();
      s.queue.followUp(request("a", { report: overtaken.report }));
      s.end("a");
      s.emit({ type: "user.message", text: "mine" });
      overtaken.answer("lint failed");
      await tick();
      await s.grace();
      s.queue.followUp(request("b", { report: Promise.resolve(null) }));
      s.end("b");
      await tick();
      await s.grace();
      expect(s.sends).toEqual([]);
    });

    it("holds a queue's next task until it is in, the last round's too", async () => {
      const s = session();
      s.queue.start(THREAD, USER, [task(1), task(2)], { provider: "claude" });
      await tick();
      const checks = later();
      s.queue.followUp(request("a", { followups: 2, report: checks.report }));
      s.end("a");
      await tick();
      expect(s.sends).toHaveLength(1);
      checks.answer("still failing");
      await tick();
      expect(s.sends.map(({ command }) => command.text)).toEqual(["Plan 1", "Plan 2"]);
    });

    it("tries again while the session is busy, until a person's message", async () => {
      const s = session();
      s.refuse({ ok: false, code: "conflict", message: "compacting" });
      s.queue.followUp(request("a", { report: Promise.resolve("lint failed") }));
      s.end("a");
      await tick();
      await s.grace();
      s.refuse(null);
      await s.grace();
      expect(s.sends).toHaveLength(1);
      expect(s.errors).toEqual([]);
    });
  });

  it("gives way to a message sent before it, and to a busy session", async () => {
    const before = session();
    before.queue.followUp(request("a"));
    before.end("a");
    before.emit({ type: "user.message", text: "mine" });
    await before.grace();
    // Not kept for later either.
    before.end("b");
    await before.grace();
    expect(before.sends).toEqual([]);

    const busy = session();
    busy.refuse({ ok: false, code: "conflict", message: "this thread already has a turn in progress" });
    busy.queue.followUp(request("a"));
    busy.end("a");
    await busy.grace();
    expect(busy.errors).toEqual([]);

    const refused = session();
    refused.refuse({ ok: false, code: "forbidden", message: "no access" });
    refused.queue.followUp(request("a"));
    refused.end("a");
    await refused.grace();
    expect(refused.errors).toEqual(["Error: no access"]);
  });

  it.each(["cancelled", "paused", "failed", "another turn"])("drops it when the turn did not finish: %s", async (how) => {
    const s = session();
    s.queue.followUp(request("a"));
    if (how === "failed") s.emit({ type: "agent.turn_failed", turnId: "a", error: "boom" });
    else if (how === "another turn") s.end("b");
    else s.end("a", how);
    s.end("a");
    await s.grace();
    expect(s.sends).toEqual([]);
  });

  it("holds a queue's next task until the follow-ups have ended", async () => {
    const s = session();
    s.queue.start(THREAD, USER, [task(1), task(2)], { provider: "omp" });
    await tick();
    const texts = () => s.sends.map(({ command }) => command.text.split(":")[0]);
    s.queue.followUp(request("a"));
    s.end("a");
    await tick();
    expect(texts()).toEqual(["Plan 1"]);
    await s.grace();
    s.queue.followUp(request("b", { followups: 1 }));
    s.end("b");
    await tick();
    await s.grace();
    expect(texts()).toEqual(["Plan 1", "Automatic follow-up 1 of 2", "Automatic follow-up 2 of 2"]);
    expect(s.queue.get(THREAD)!.items[0]!.state).toBe("running");
    s.end("c");
    await tick();
    expect(texts().at(-1)).toBe("Plan 2");
    s.end("d");
    expect((await settled(s.queue)).status).toBe("done");
  });

  it("stops the queue when a follow-up is stopped", async () => {
    const s = session();
    s.queue.start(THREAD, USER, [task(1), task(2)], { provider: "omp" });
    await tick();
    s.queue.followUp(request("a"));
    s.end("a");
    await s.grace();
    s.end("b", "cancelled");
    const view = await settled(s.queue);
    expect(view.items.map((i) => i.state)).toEqual(["cancelled", "skipped"]);
  });
});
