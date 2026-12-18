import { describe, expect, test } from "vitest"

import { cronFor, startersOf } from "./session-timer"

describe("session starter times", () => {
  test("expressions with the same time and days on any account are one starter", () => {
    const { starters, custom } = startersOf([
      { id: "a", cron: "0 6 * * 1-5; 30 8 * * 0,6" },
      { id: "b", cron: "0 6 * * 1,2,3,4,5" },
      { id: "c", cron: null },
    ])
    expect(custom).toEqual([])
    expect(starters).toEqual([
      { time: "06:00", days: [1, 2, 3, 4, 5], accounts: ["a", "b"] },
      { time: "08:30", days: [0, 6], accounts: ["a"] },
    ])
  })

  test("an account's cron is one expression per starter that includes it", () => {
    const starters = [
      { time: "06:00", days: [1, 2, 3, 4, 5], accounts: ["a", "b"] },
      { time: "11:00", days: [1, 2, 3, 4, 5], accounts: ["a"] },
      { time: "08:30", days: [0, 1, 2, 3, 4, 5, 6], accounts: ["b"] },
    ]
    expect(cronFor(starters, "a")).toBe("0 6 * * 1-5; 0 11 * * 1-5")
    expect(cronFor(starters, "b")).toBe("0 6 * * 1-5; 30 8 * * *")
    expect(cronFor(starters, "c")).toBeNull()
    expect(startersOf([{ id: "a", cron: cronFor(starters, "a") }]).starters.map((s) => s.time)).toEqual(["06:00", "11:00"])
  })

  test("a starter with no days writes nothing", () => {
    expect(cronFor([{ time: "06:00", days: [], accounts: ["a"] }], "a")).toBeNull()
  })

  test("a cron starters cannot say is kept as custom", () => {
    const { starters, custom } = startersOf([
      { id: "a", cron: "*/30 6 * * *" },
      { id: "b", cron: "0 6 1 * *; 0 7 * * 1" },
      { id: "c", cron: "0 7 * * 7" },
    ])
    expect(custom).toEqual(["a", "b"])
    expect(starters).toEqual([{ time: "07:00", days: [0], accounts: ["c"] }])
  })
})
