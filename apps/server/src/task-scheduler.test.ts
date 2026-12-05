import { describe, expect, it, vi } from "vitest";
import type { ProjectTask, TaskRunSchedule } from "@ucch/protocol";
import { RECHECK_MS, TaskScheduler, localClock, scheduleBlock, usageBlock, windowOpen } from "./task-scheduler.js";
import type { SessionQuota } from "./quotas.js";

// Wednesday 2026-10-07.
const at = (iso: string) => new Date(iso);

describe("localClock", () => {
  it("reads the day and minute in the zone, not the server's", () => {
    const clock = localClock(at("2026-10-07T23:30:00Z"), "Asia/Tokyo");
    expect(clock).toEqual({ date: "2026-10-08", weekday: 4, minutes: 8 * 60 + 30 });
  });

  it("falls back to UTC for a zone it does not know", () => {
    expect(localClock(at("2026-10-07T01:00:00Z"), "Nowhere/Else").minutes).toBe(60);
  });
});

type Window = Extract<TaskRunSchedule, { kind: "window" }>;
const nights: Window = { kind: "window", days: [1, 2, 3, 4, 5], from: "22:00", to: "06:00", timezone: "UTC" };
const office: Window = { kind: "window", days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00", timezone: "UTC" };

describe("windowOpen", () => {
  it("is open inside a same-day window on an enabled day", () => {
    expect(windowOpen(at("2026-10-07T09:00:00Z"), office)).toBe(true);
    expect(windowOpen(at("2026-10-07T16:59:00Z"), office)).toBe(true);
    expect(windowOpen(at("2026-10-07T17:00:00Z"), office)).toBe(false);
    // Sunday.
    expect(windowOpen(at("2026-10-04T10:00:00Z"), office)).toBe(false);
  });

  it("runs an overnight window into the next morning", () => {
    // Wednesday evening, and Thursday morning after it.
    expect(windowOpen(at("2026-10-07T23:00:00Z"), nights)).toBe(true);
    expect(windowOpen(at("2026-10-08T05:59:00Z"), nights)).toBe(true);
    expect(windowOpen(at("2026-10-08T12:00:00Z"), nights)).toBe(false);
    // Sunday morning belongs to Saturday night, which is off.
    expect(windowOpen(at("2026-10-04T03:00:00Z"), nights)).toBe(false);
    // Saturday morning belongs to Friday night, which is on.
    expect(windowOpen(at("2026-10-10T03:00:00Z"), nights)).toBe(true);
  });
});

describe("scheduleBlock", () => {
  const now = at("2026-10-07T12:00:00Z");

  it("never holds Now or When usage allows", () => {
    expect(scheduleBlock(now, { kind: "now" })).toBeNull();
    expect(scheduleBlock(now, { kind: "when_available" })).toBeNull();
  });

  it("holds a timed task until its time, and looks again then", () => {
    const later = { kind: "at", at: "2026-10-07T15:00:00.000Z" } as const;
    expect(scheduleBlock(now, later)?.next).toEqual(at("2026-10-07T15:00:00Z"));
    expect(scheduleBlock(at("2026-10-07T15:00:00Z"), later)).toBeNull();
  });

  it("holds a window task outside its window", () => {
    expect(scheduleBlock(now, nights)?.reason).toMatch(/22:00–06:00/);
    expect(scheduleBlock(now, office)).toBeNull();
  });
});

const ok = (provider: SessionQuota["provider"], ...used: number[]): SessionQuota => ({
  provider,
  status: "ok",
  checkedAt: "2026-10-07T00:00:00Z",
  windows: used.map((usedPercent, i) => ({
    id: i === 0 ? "session" : "weekly",
    label: i === 0 ? "5-hour" : "Weekly",
    usedPercent,
    resetsAt: i === 0 ? "2026-10-07T14:00:00.000Z" : null,
  })),
});

describe("usageBlock", () => {
  const now = at("2026-10-07T12:00:00Z");

  it("allows a run under the limit in every window", () => {
    expect(usageBlock(ok("claude", 79.9, 40), now)).toBeNull();
  });

  it("holds at 80% in any window, until that window resets", () => {
    expect(usageBlock(ok("claude", 10, 80), now)?.reason).toMatch(/Weekly usage at 80%/);
    const session = usageBlock(ok("claude", 95, 10), now);
    expect(session?.reason).toMatch(/5-hour usage at 95%/);
    expect(session?.next).toEqual(at("2026-10-07T14:00:00Z"));
    // No reset time known: looked at again in a few minutes.
    expect(usageBlock(ok("claude", 10, 90), now)?.next).toEqual(new Date(now.getTime() + RECHECK_MS));
  });

  it("holds when usage cannot be read, but not Claude's before its first turn", () => {
    expect(usageBlock({ provider: "codex", status: "no_auth" }, now)?.reason).toMatch(/not signed in/);
    expect(usageBlock({ provider: "codex", status: "unavailable", error: "x" }, now)?.reason).toMatch(/could not be read/);
    expect(usageBlock({ provider: "claude", status: "unavailable", error: "x" }, now)).toBeNull();
  });
});

describe("TaskScheduler", () => {
  function agentTask(schedule: TaskRunSchedule, over: Partial<ProjectTask> = {}): ProjectTask {
    return {
      id: "t1",
      stage: "planned",
      status: "idle",
      waitingReason: null,
      createdBy: "u1",
      assignedBy: "u2",
      assignee: { kind: "agent", provider: "codex", model: null },
      runSchedule: schedule,
      project: { id: "p1", hash: "pppppppppppp", name: "App" },
      ...over,
    } as ProjectTask;
  }

  function scheduler(task: ProjectTask, quota: SessionQuota) {
    const deps = {
      tasks: {
        dueAgentTasks: vi.fn(async () => [task]),
        progress: vi.fn(async (_id: string, progress: object) => ({ ...task, ...progress }) as ProjectTask),
      },
      quotaFor: vi.fn(async () => quota),
      enqueue: vi.fn(),
      announce: vi.fn(async () => {}),
      onError: vi.fn(),
    };
    return { deps, scheduler: new TaskScheduler(deps) };
  }

  it("starts a Now task at once, as whoever assigned the agent", async () => {
    const { deps, scheduler: s } = scheduler(agentTask({ kind: "now" }), ok("codex", 20, 20));
    await s.tick(at("2026-10-07T12:00:00Z"));
    expect(deps.quotaFor).toHaveBeenCalledWith("u2", "codex");
    expect(deps.tasks.progress).toHaveBeenCalledWith("t1", expect.objectContaining({ stage: "in_progress" }));
    expect(deps.enqueue).toHaveBeenCalledWith("p1", "t1", "u2");
  });

  it("holds the task at 80% usage, says why, and looks again at the reset", async () => {
    const { deps, scheduler: s } = scheduler(agentTask({ kind: "when_available" }), ok("codex", 85, 20));
    await s.tick(at("2026-10-07T12:00:00Z"));
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.tasks.progress).toHaveBeenCalledWith("t1", {
      status: "waiting",
      waitingReason: expect.stringMatching(/85%/),
      nextCheckAt: at("2026-10-07T14:00:00Z"),
    });
    expect(deps.announce).toHaveBeenCalledTimes(1);
  });

  it("does not ask about usage before a timed task's time", async () => {
    const { deps, scheduler: s } = scheduler(
      agentTask({ kind: "at", at: "2026-10-07T15:00:00.000Z" }),
      ok("codex", 0),
    );
    await s.tick(at("2026-10-07T12:00:00Z"));
    expect(deps.quotaFor).not.toHaveBeenCalled();
    expect(deps.tasks.progress).toHaveBeenCalledWith("t1", expect.objectContaining({ status: "waiting" }));
  });

  it("stays quiet when a waiting task waits for the same reason", async () => {
    const reason = "Waits for its window, 22:00–06:00 (UTC)";
    const { deps, scheduler: s } = scheduler(
      agentTask(nights, { status: "waiting", waitingReason: reason }),
      ok("codex", 0),
    );
    await s.tick(at("2026-10-07T12:00:00Z"));
    expect(deps.tasks.progress).toHaveBeenCalled();
    expect(deps.announce).not.toHaveBeenCalled();
  });
});
