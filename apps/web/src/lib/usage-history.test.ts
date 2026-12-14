import { describe, expect, it } from "vitest"
import type { UsageDay } from "@ucch/protocol"
import { formatDay, formatDuration, summarizeHistory, topModel, usageHistoryExportUrl } from "./usage-history.js"

const figures = (requests: number, tokens: number, costUsd: number, timeSpentMs: number) => ({
  requests,
  tokens,
  costUsd,
  timeSpentMs,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  failed: 0,
  toolCalls: 0,
  toolErrors: 0,
  toolResultBytes: 0,
  toolRawBytes: 0,
  capturedOutputs: 0,
  capturedBytes: 0,
})

const record = (day: string, sessions: string[], models: [string | null, number, number][]): UsageDay => ({
  userId: "u1",
  day,
  complete: true,
  totals: { ...figures(2, 300, 1.5, 90_000), sessions: sessions.length, projects: 1 },
  breakdown: {
    models: models.map(([model, tokens, cost]) => ({ model, ...figures(1, tokens, cost, 0) })),
    projects: [],
    sessions: sessions.map((id) => ({
      id,
      title: id,
      projectId: "p1",
      provider: "claude",
      models: [],
      firstAt: `${day}T08:00:00.000Z`,
      lastAt: `${day}T09:00:00.000Z`,
      ...figures(1, 150, 0.75, 45_000),
    })),
  },
  meta: { version: 1, userEmail: null, userName: null, timeZone: "UTC", generatedAt: `${day}T10:00:00.000Z` },
  updatedAt: `${day}T10:00:00.000Z`,
})

describe("usage history helpers", () => {
  it("formats durations", () => {
    expect(formatDuration(0)).toBe("0s")
    expect(formatDuration(12_400)).toBe("12s")
    expect(formatDuration(250_000)).toBe("4m 10s")
    expect(formatDuration(7_500_000)).toBe("2h 05m")
  })

  it("reads a record's day as that UTC calendar day", () => {
    expect(formatDay("2026-12-09")).toBe("Wed 9 Dec")
  })

  it("adds the records up, counting a session seen on two days once", () => {
    const summary = summarizeHistory([record("2026-12-09", ["s1", "s2"], []), record("2026-12-08", ["s2"], [])])
    expect(summary).toEqual({ requests: 4, tokens: 600, costUsd: 3, timeSpentMs: 180_000, sessions: 2, activeDays: 2 })
  })

  it("names the model with the most spend, then tokens", () => {
    expect(topModel(record("2026-12-09", [], [["a", 10, 0], ["b", 5, 1]]))).toBe("b")
    expect(topModel(record("2026-12-09", [], [["a", 10, 0], [null, 50, 0]]))).toBe("Unknown")
    expect(topModel(record("2026-12-09", [], []))).toBeNull()
  })

  it("has one file per person, and none for everyone", () => {
    expect(usageHistoryExportUrl({ kind: "me" }, 30)).toBe("/api/me/usage-history/export?days=30")
    expect(usageHistoryExportUrl({ kind: "admin", userId: "u1" }, 7)).toBe("/api/usage-history/export?days=7&userId=u1")
    expect(usageHistoryExportUrl({ kind: "admin", userId: null }, 7)).toBeNull()
  })
})
