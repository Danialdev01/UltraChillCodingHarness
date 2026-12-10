import { describe, expect, test } from "vitest"

import { cronOfWeek, describeTimer, weekOf } from "./session-timer"

const timer = (cron: string | null) => ({ cron, timezone: "UTC", nextRunAt: null, lastRunAt: null, lastOk: null, lastError: null })

describe("session starter week", () => {
  test("a time per day becomes one cron expression per distinct time", () => {
    const week = [null, "06:00", "06:00", "07:15", "06:00", "06:00", "08:30"]
    expect(cronOfWeek(week)).toBe("0 6 * * 1,2,4,5; 15 7 * * 3; 30 8 * * 6")
    expect(weekOf(cronOfWeek(week))).toEqual(week)
  })

  test("every day the same is a star, and every day off is empty", () => {
    expect(cronOfWeek(Array(7).fill("06:00"))).toBe("0 6 * * *")
    expect(cronOfWeek(Array(7).fill(null))).toBe("")
  })

  test("schedules a week cannot say open as cron", () => {
    expect(weekOf("*/30 6 * * *")).toBeNull()
    expect(weekOf("0 6 1 * *")).toBeNull()
    expect(weekOf("0 6 * * 1; 0 7 * * 1")).toBeNull() // two times on Monday
  })

  test("describes the week in words", () => {
    expect(describeTimer(timer("0 6 * * 1-5; 30 8 * * 0,6"))).toBe("Mon–Fri 06:00 · Sat, Sun 08:30")
    expect(describeTimer(timer(null))).toBeNull()
  })
})
