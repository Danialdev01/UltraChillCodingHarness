import { describe, expect, it } from "vitest"

import { moveItem, queueActive } from "./session-queue"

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
