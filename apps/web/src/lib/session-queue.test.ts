import { describe, expect, it } from "vitest"

import { moveItem, queueActive, queueSummary, type QueueItemState, type QueueStatus } from "./session-queue"

describe("moveItem", () => {
  it("moves an item up or down and clamps at the ends", () => {
    expect(moveItem(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"])
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"])
    expect(moveItem(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"])
    expect(moveItem(["a", "b", "c"], 1, 5)).toEqual(["a", "c", "b"])
    expect(moveItem(["a"], 3, 1)).toEqual(["a"])
  })
})

describe("queueActive", () => {
  it("is true while running or stopping", () => {
    const view = (status: "running" | "stopping" | "done") => ({ threadId: "t", status, items: [], startedBy: "u", startedAt: "", endedAt: null })
    expect(queueActive(view("running"))).toBe(true)
    expect(queueActive(view("stopping"))).toBe(true)
    expect(queueActive(view("done"))).toBe(false)
    expect(queueActive(null)).toBe(false)
  })
})

describe("queueSummary", () => {
  const summary = (status: QueueStatus, states: QueueItemState[], reason?: string) =>
    queueSummary({
      threadId: "t", status, startedBy: "u", startedAt: "", endedAt: null, ...(reason ? { reason } : {}),
      items: states.map((state, i) => ({ taskId: `${i}`, title: `Task ${i}`, state })),
    })

  it("counts what is done, and what failed only when something did", () => {
    expect(summary("running", ["done", "running", "waiting"])).toBe("1 of 3 done")
    expect(summary("running", ["done", "failed", "running"])).toBe("1 of 3 done · 1 failed")
    expect(summary("done", ["done", "done"])).toBe("all 2 done")
    expect(summary("done", ["done", "failed", "done", "done"])).toBe("finished · 3 of 4 done · 1 failed")
  })

  it("says why it stopped", () => {
    expect(summary("failed", ["failed", "failed", "skipped"], "2 tasks failed in a row")).toBe("stopped: 2 tasks failed in a row · 0 of 3 done · 2 failed")
    expect(summary("stopped", ["done", "cancelled"])).toBe("stopped · 1 of 2 done")
  })
})
