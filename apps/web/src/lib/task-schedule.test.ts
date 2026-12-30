import { describe, expect, it } from "vitest"
import type { Task } from "@ucch/protocol"

import { canSchedule, defaultStart, oneSessionProblem, schedulePatch, toLocalInput } from "./task-schedule"

const place = (id: string) => ({ id, hash: id, name: id })
const mine = { kind: "user", userId: "me" } as const
const agent = { kind: "agent", provider: "codex", model: null } as const
const task = (over: Partial<Task> = {}) =>
  ({ stage: "planned", status: "idle", project: place("p1"), assignee: mine, ...over }) as Task

describe("canSchedule", () => {
  it("takes my planned tasks and agents' ones, waiting or not", () => {
    expect(canSchedule(task(), "me")).toBe(true)
    expect(canSchedule(task({ assignee: agent, status: "waiting" }), "me")).toBe(true)
  })
  it("leaves out someone else's, running ones and those past Planned", () => {
    expect(canSchedule(task({ assignee: { kind: "user", userId: "other" } }), "me")).toBe(false)
    expect(canSchedule(task({ status: "running" }), "me")).toBe(false)
    expect(canSchedule(task({ stage: "in_progress" }), "me")).toBe(false)
    expect(canSchedule(task({ project: null }), "me")).toBe(false)
  })
})

describe("oneSessionProblem", () => {
  it("allows a person's tasks of one project only", () => {
    expect(oneSessionProblem([task(), task()])).toBeNull()
    expect(oneSessionProblem([task(), task({ project: place("p2") })])).toMatch(/same project/)
    expect(oneSessionProblem([task(), task({ assignee: agent })])).toMatch(/agent/)
  })
})

describe("schedulePatch", () => {
  const at = { kind: "at", at: "2027-01-01T10:00:00.000Z" } as const
  it("hands a person's task to the agent, and keeps an agent already on it", () => {
    expect(schedulePatch(task(), agent, at)).toEqual({ assignee: agent, runSchedule: at })
    expect(schedulePatch(task({ assignee: { ...agent, provider: "claude" } }), agent, at)).toEqual({ runSchedule: at })
  })
})

describe("start times", () => {
  it("offers a full hour, 30 to 90 minutes away", () => {
    const now = new Date(2027, 0, 1, 9, 40)
    expect(new Date(defaultStart(now))).toEqual(new Date(2027, 0, 1, 11, 0))
    expect(new Date(defaultStart(new Date(2027, 0, 1, 9, 30)))).toEqual(new Date(2027, 0, 1, 10, 0))
  })
  it("round-trips through the input's local value", () => {
    const iso = new Date(2027, 0, 1, 9, 40).toISOString()
    expect(new Date(toLocalInput(iso)).toISOString()).toBe(iso)
    expect(toLocalInput("nope")).toBe("")
  })
})
