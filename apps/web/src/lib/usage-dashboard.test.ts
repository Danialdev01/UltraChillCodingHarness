import { describe, expect, it } from "vitest"
import type { ServerResourcesView, UsageBucket, UsageContextRow, UsageModelRow } from "@ucch/protocol"
import { contextFigures } from "@ucch/protocol/plain"

import {
  aliasMap,
  bucketLabel,
  cacheHitRate,
  chartSeries,
  contextGroups,
  delta,
  forecast,
  formatDuration,
  memoryHeadroom,
  mergeModels,
  OTHER_KEY,
  usageAlerts,
} from "./usage-dashboard"

const row = (model: string | null, costUsd: number, requests: number, tokens: number): UsageModelRow => ({
  model,
  costUsd,
  requests,
  tokens,
  inputTokens: tokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
})

const GB = 1024 ** 3

function view(over: Partial<ServerResourcesView["live"]> = {}, enabled = true): ServerResourcesView {
  return {
    canEdit: true,
    settings: { enabled, cpuAdmission: true, cpuLimitPercent: 85, memoryLimitPercent: 85, memoryHardLimitPercent: 95, memoryPressurePercent: 20, resumeMarginPercent: 10, sustainSeconds: 30, dockerMemoryMb: 2048, dockerCpus: 2 },
    live: {
      cpuPercent: 9,
      cores: 16,
      memoryPercent: 77,
      memoryUsedBytes: 11.8 * GB,
      memoryLimitBytes: 15.3 * GB,
      pausedTurns: 0,
      holding: false,
      sampledAt: null,
      history: [],
      disk: null,
      consumers: null,
      ...over,
    },
  }
}

describe("aliases", () => {
  it("folds a CLI alias into the one full id naming it", () => {
    const aliases = aliasMap(["opus", "claude-opus-5-5", "sonnet"])
    expect(aliases.get("opus")).toBe("claude-opus-5-5")
    // No full id for it: left alone.
    expect(aliases.has("sonnet")).toBe(false)
  })

  it("leaves an alias two ids could mean alone", () => {
    expect(aliasMap(["opus", "claude-opus-5-5", "claude-opus-4-1"]).size).toBe(0)
  })

  it("merges the spec's fixture into one row of three requests", () => {
    const rows = [row("opus", 0.51, 1, 97_100), row("claude-opus-5-5", 0.26, 2, 56_200)]
    const merged = mergeModels(rows, aliasMap(rows.map((r) => r.model)))
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ model: "claude-opus-5-5", requests: 3, tokens: 153_300 })
    expect(merged[0]!.costUsd).toBeCloseTo(0.77)
  })
})

describe("chartSeries", () => {
  it("keeps the top models and bands the rest as Other", () => {
    const series: UsageBucket[] = [
      { t: "2026-11-28T00:00:00", byModel: { a: 5, b: 4, c: 3, d: 2, e: 1 }, requests: 5, tokens: 50 },
      { t: "2026-11-29T00:00:00", byModel: {}, requests: 0, tokens: 0 },
    ]
    const chart = chartSeries(series, new Map(), 4)
    expect(chart.keys).toEqual(["a", "b", "c", OTHER_KEY])
    expect(chart.bars[0]!.values).toEqual([5, 4, 3, 3])
    expect(chart.bars[1]!.total).toBe(0)
    expect(chart.peak).toBe(15)
  })

  it("stacks models that cost nothing by their tokens or requests", () => {
    const series: UsageBucket[] = [
      {
        t: "2026-11-28T00:00:00",
        byModel: { "claude-opus-5-5": 2, "gpt-5-codex": 0, "free/router": 0 },
        tokensByModel: { "claude-opus-5-5": 100, "gpt-5-codex": 300, "free/router": 50 },
        requestsByModel: { "claude-opus-5-5": 1, "gpt-5-codex": 4, "free/router": 2 },
        requests: 7,
        tokens: 450,
      },
    ]
    expect(chartSeries(series, new Map(), 6).keys).toEqual(["claude-opus-5-5"])
    expect(chartSeries(series, new Map(), 6, "tokens").keys).toEqual(["gpt-5-codex", "claude-opus-5-5", "free/router"])
    expect(chartSeries(series, new Map(), 6, "requests").bars[0]!.total).toBe(7)
  })
})

describe("figures", () => {
  it("deltas need a previous period", () => {
    expect(delta(1.2, 1)).toBeCloseTo(0.2)
    expect(delta(1, 0)).toBeNull()
  })

  it("cache hit rate is reads over all input", () => {
    expect(cacheHitRate({ inputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 10 })).toBeCloseTo(0.6)
    expect(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeNull()
  })

  it("headroom is the pause line less what is used", () => {
    const headroom = memoryHeadroom(view())!
    expect(headroom.bytes / GB).toBeCloseTo(15.3 * 0.85 - 11.8)
    expect(headroom.limitPercent).toBe(85)
  })

  it("forecasts only with a week of data", () => {
    expect(forecast({ costUsd: 10, last7DaysUsd: 7, daysOfData: 6, daysLeft: 10 })).toBeNull()
    expect(forecast({ costUsd: 10, last7DaysUsd: 7, daysOfData: 7, daysLeft: 10 })).toBe(20)
  })

  it("writes durations and day labels", () => {
    expect(formatDuration(42_000)).toBe("42 s")
    expect(formatDuration(11 * 60_000)).toBe("11 min")
    expect(formatDuration(150 * 60_000)).toBe("2.5 h")
    expect(bucketLabel("2026-11-16T00:00:00", "day", "2026-11-29")).toBe("16 Nov")
    expect(bucketLabel("2026-11-29T00:00:00", "day", "2026-11-29")).toBe("Today")
    expect(bucketLabel("2026-11-29T14:00:00", "hour", "2026-11-29")).toBe("14:00")
  })
})

describe("usageAlerts", () => {
  it("raises the spec's memory headroom banner", () => {
    const alerts = usageAlerts(view(), null)
    expect(alerts[0]).toMatchObject({ id: "mem_headroom", severity: "warn", title: "Memory headroom is 1.2 GB." })
  })

  it("is quiet with room to spare", () => {
    expect(usageAlerts(view({ memoryUsedBytes: 4 * GB, memoryPercent: 26 }), null)).toEqual([])
  })

  it("puts danger first", () => {
    const alerts = usageAlerts(
      view({ memoryUsedBytes: 4 * GB, pausedTurns: 2, disk: { usedBytes: 96, totalBytes: 100 } }),
      null,
    )
    expect(alerts.map((a) => a.id)).toEqual(["disk_high", "agents_paused"])
  })
})

describe("contextGroups", () => {
  const ctx = (provider: string, model: string | null, turns: number, more: Partial<UsageContextRow> = {}): UsageContextRow => ({
    provider,
    model,
    turns,
    inputTokens: 100 * turns,
    cacheReadTokens: 300 * turns,
    cacheWriteTokens: 0,
    outputTokens: 10 * turns,
    costUsd: 0.01 * turns,
    toolResultBytes: 1_000 * turns,
    toolRawBytes: 1_000 * turns,
    capturedOutputs: 0,
    capturedBytes: 0,
    ...more,
  })

  it("puts the busiest harness first, each with its models by turns, and sums them", () => {
    const groups = contextGroups([
      ctx("native", "gpt-5", 1),
      ctx("claude", "opus", 2, { toolRawBytes: 50_000 }),
      ctx("claude", "sonnet", 5),
    ])
    expect(groups.map((g) => [g.provider, g.models.map((m) => m.model)])).toEqual([
      ["claude", ["sonnet", "opus"]],
      ["native", ["gpt-5"]],
    ])
    expect(groups[0]!.total).toMatchObject({ turns: 7, toolResultBytes: 7_000, toolRawBytes: 55_000 })
  })

  it("reads per turn, cache-read share and bytes kept out from a group's sum", () => {
    const figures = contextFigures(contextGroups([ctx("claude", "opus", 2, { toolRawBytes: 50_000, cacheWriteTokens: 200 })])[0]!.total)
    expect(figures).toEqual({ turns: 2, inputPerTurn: 500, cacheReadShare: 0.75, toolBytesPerTurn: 1_000, keptOutBytes: 48_000 })
    expect(contextFigures({ ...ctx("x", null, 0), inputTokens: 0, cacheReadTokens: 0 })).toMatchObject({
      inputPerTurn: null,
      cacheReadShare: null,
      toolBytesPerTurn: null,
      keptOutBytes: 0,
    })
  })
})

