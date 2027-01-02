import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DomainEvent } from "@ucch/protocol"

import { BURST_MS, HERD_JITTER_MS, HERD_MS, cacheEffect, cacheSink, isOldNews, prefixOf } from "./realtime-cache"

const P = "33333333-3333-3333-3333-333333333333"
const ev = (e: object) => e as DomainEvent

describe("cacheEffect", () => {
  it("refreshes the shell's lists when a workspace's projects change", () => {
    const effect = cacheEffect(ev({ type: "resource.changed", projectId: null, resource: "projects" }))
    expect(effect.invalidate.map(prefixOf)).toContainEqual(["bootstrap"])
    // A rename: the open project page shows the new name.
    expect(effect.invalidate).toContainEqual(["project"])
    // Removing a session workspace's project also removes its sidebar sessions.
    expect(effect.invalidate).toContainEqual(["sessions"])
  })

  it("turns settings changes into invalidations, not page renders", () => {
    const account = cacheEffect(ev({ type: "resource.changed", projectId: null, resource: "account_settings" }))
    expect(account).toEqual({ invalidate: [["bootstrap", null]] })
    const project = cacheEffect(ev({ type: "resource.changed", projectId: P, resource: "project_settings" }))
    expect(project.invalidate.map(prefixOf)).toEqual([["bootstrap"], ["project"]])
  })

  it("maps each domain's events to its own cache family", () => {
    expect(cacheEffect(ev({ type: "task.changed", projectId: P, change: "created" })).invalidate).toEqual([["tasks"]])
    expect(cacheEffect(ev({ type: "note.changed", projectId: P })).invalidate).toEqual([["notes"]])
    expect(cacheEffect(ev({ type: "file.changed", projectId: P })).invalidate).toEqual([["files"]])
    expect(cacheEffect(ev({ type: "resource.changed", projectId: P, resource: "files" })).invalidate).toEqual([["files"]])
    expect(cacheEffect(ev({ type: "resource.changed", projectId: P, resource: "git" })).invalidate).toEqual([["git"]])
    expect(cacheEffect(ev({ type: "resource.changed", projectId: P, resource: "terminals" })).invalidate).toEqual([["terminals"]])
    expect(cacheEffect(ev({ type: "git.committed", projectId: P })).invalidate).toEqual([["git"]])
    expect(cacheEffect(ev({ type: "git.pushed", projectId: P })).invalidate).toEqual([["git"]])
    expect(cacheEffect(ev({ type: "thread.created", projectId: P })).invalidate).toEqual([["sessions"]])
    expect(cacheEffect(ev({ type: "turn.started", threadId: P })).invalidate).toEqual([["sessions", "list"]])
    // A session titled by its first message: every sidebar list at once.
    expect(cacheEffect(ev({ type: "resource.changed", projectId: P, resource: "sessions" }))).toEqual({
      invalidate: [["sessions"]],
      deferred: [["bootstrap", null]],
    })
    expect(cacheEffect(ev({ type: "resource.changed", projectId: null, resource: "workspace_members" })).invalidate).toContainEqual(["members"])
  })

  it("puts a saved row in place, and has the lists read themselves again", () => {
    const mine = { id: "a", title: "Mine", updatedAt: "2026-10-26T10:00:00.000Z" }
    const theirs = { id: "b", title: "Old", updatedAt: "2026-10-26T10:00:00.000Z" }
    const saved = { id: "b", title: "Renamed", updatedAt: "2026-10-26T10:00:05.000Z" }
    const effect = cacheEffect(ev({ type: "task.changed", projectId: P, taskId: "b", change: "updated", task: saved }))
    // A task's stage decides which lists hold it.
    expect(effect.invalidate).toEqual([["tasks"]])
    expect(effect.patch?.[0]?.key).toEqual(["tasks"])
    const update = effect.patch![0]!.update
    expect(update([mine, theirs])).toEqual([mine, saved])
    // A copy already newer than the event is kept; a list without the row, and settings, are untouched.
    const newer = { ...saved, title: "Newer", updatedAt: "2026-10-26T10:00:09.000Z" }
    expect(update([newer])).toEqual([newer])
    const settings = { autoRun: null }
    expect(update(settings)).toBe(settings)
    expect(update([mine])).toEqual([mine])
  })

  it("takes a deleted row out of its list", () => {
    const effect = cacheEffect(ev({ type: "task.changed", projectId: P, taskId: "b", change: "deleted" }))
    expect(effect.invalidate).toEqual([["tasks"]])
    expect(effect.patch![0]!.update([{ id: "a" }, { id: "b" }])).toEqual([{ id: "a" }])
  })

  it("refetches an update that does not carry its row", () => {
    expect(cacheEffect(ev({ type: "task.changed", projectId: P, change: "updated" })).invalidate).toEqual([["tasks"]])
  })

  it("leaves the nudges their views read themselves", () => {
    // The attached file has its own `file.changed`; a port is read off the event.
    expect(cacheEffect(ev({ type: "upload.changed", projectId: P, change: "attached" }))).toEqual({ invalidate: [] })
    expect(cacheEffect(ev({ type: "port.opened", projectId: P, port: 5173 }))).toEqual({ invalidate: [] })
    expect(cacheEffect(ev({ type: "port.closed", projectId: P, port: 5173 }))).toEqual({ invalidate: [] })
  })

  it("leaves streams alone", () => {
    expect(cacheEffect(ev({ type: "agent.text_delta", projectId: P })).invalidate).toEqual([])
  })
})

describe("the realtime bridge", () => {
  it("never renders the page again: no router.refresh in lib/realtime*", () => {
    const files = readdirSync(__dirname).filter((f) => /^realtime.*\.tsx?$/.test(f) && !f.includes(".test."))
    expect(files).toContain("realtime.tsx")
    for (const file of files) expect(readFileSync(join(__dirname, file), "utf8")).not.toMatch(/\.refresh\(/)
  })
})

describe("turn edges", () => {
  it("defer the bootstrap refetch and refresh the sessions lists at once", () => {
    for (const type of ["thread.created", "agent.turn_completed", "agent.turn_failed"]) {
      const effect = cacheEffect(ev({ type, projectId: P }))
      expect(effect.invalidate).toEqual([["sessions"]])
      expect(effect.deferred?.map(prefixOf)).toEqual(type === "thread.created" ? [["bootstrap"]] : [["bootstrap"], ["quotas"]])
    }
  })

  it("read the usage meters again when the CLI reports the plan's usage", () => {
    expect(cacheEffect(ev({ type: "agent.rate_limit", projectId: P }))).toEqual({ invalidate: [], deferred: [["quotas"]] })
  })

  it("reach the sidebar from the workspace's activity, ends only", () => {
    for (const state of ["done", "failed", "idle"]) {
      const effect = cacheEffect(ev({ type: "project.activity", projectId: P, threadId: P, state }))
      expect(effect.invalidate).toEqual([["sessions"]])
      expect(effect.deferred?.map(prefixOf)).toEqual([["bootstrap"]])
    }
    for (const state of ["queued", "running"]) {
      expect(cacheEffect(ev({ type: "project.activity", projectId: P, threadId: P, state })).invalidate).toEqual([["sessions", "enquiries"], ["sessions", "orchestrators"]])
    }
  })

  it("refresh the sessions lists when a queued message is dequeued", () => {
    expect(cacheEffect(ev({ type: "turn.dequeued", reason: "cancelled" }))).toEqual({ invalidate: [["sessions"]] })
  })
})

describe("isOldNews", () => {
  it("is what a copy read well after the event already holds, and never a live event", () => {
    const read = 10 * 60_000
    expect(isOldNews(read, read - 5 * 60_000)).toBe(true)
    // Within the slack between two clocks, or after the read: read it again.
    expect(isOldNews(read, read - 30_000)).toBe(false)
    expect(isOldNews(read, read + 1)).toBe(false)
    expect(isOldNews(read, undefined)).toBe(false)
    // Never read.
    expect(isOldNews(0, read)).toBe(false)
  })
})

describe("cacheSink", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const completed = cacheEffect(ev({ type: "agent.turn_completed", projectId: P }))
  const bootstrapCalls = (invalidate: ReturnType<typeof vi.fn>) =>
    invalidate.mock.calls.filter(([key]) => (key as string[])[0] === "bootstrap").length

  it("invalidates a burst's keys once, after it goes quiet", () => {
    const invalidate = vi.fn()
    const sink = cacheSink(invalidate)
    sink.push(cacheEffect(ev({ type: "task.changed", projectId: P })))
    vi.advanceTimersByTime(BURST_MS - 50)
    sink.push(cacheEffect(ev({ type: "task.changed", projectId: P })))
    vi.advanceTimersByTime(BURST_MS - 50)
    expect(invalidate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(50)
    expect(invalidate.mock.calls).toEqual([[["tasks"]]])
    sink.dispose()
  })

  it("says when a past event happened, unless a live one is behind the same key", () => {
    const invalidate = vi.fn()
    const sink = cacheSink(invalidate)
    sink.push({ invalidate: [["sessions"], ["git"]] }, 1_000)
    sink.push({ invalidate: [["sessions"]] }, 3_000)
    sink.push({ invalidate: [["git"]] })
    vi.advanceTimersByTime(BURST_MS)
    expect(invalidate.mock.calls).toEqual([[["sessions"], 3_000], [["git"]]])
    sink.dispose()
  })

  it("keeps a live event's deferred refetch when only a past one was flushed", () => {
    const invalidate = vi.fn()
    const sink = cacheSink(invalidate, () => 0)
    sink.push({ invalidate: [], deferred: [["quotas"]] })
    sink.push({ invalidate: [["quotas"]] }, 1_000)
    vi.advanceTimersByTime(HERD_MS)
    expect(invalidate.mock.calls).toEqual([[["quotas"], 1_000], [["quotas"]]])
    sink.dispose()
  })

  it("refetches the bootstrap once per window under a steady stream of turn ends", () => {
    const invalidate = vi.fn()
    const sink = cacheSink(invalidate, () => 0.5)
    const window = HERD_MS + 0.5 * HERD_JITTER_MS
    // 50 turns ending 200 ms apart: ten seconds of them.
    for (let i = 0; i < 50; i++) {
      sink.push(completed)
      vi.advanceTimersByTime(200)
    }
    vi.advanceTimersByTime(window)
    // Never more often than once per window; the stream does not starve it.
    expect(bootstrapCalls(invalidate)).toBeGreaterThanOrEqual(2)
    expect(bootstrapCalls(invalidate)).toBeLessThanOrEqual(Math.ceil((50 * 200 + window) / HERD_MS))
    sink.dispose()
  })

  it("waits at least HERD_MS and at most HERD_MS + HERD_JITTER_MS", () => {
    for (const r of [0, 0.999]) {
      const invalidate = vi.fn()
      const sink = cacheSink(invalidate, () => r)
      sink.push(completed)
      vi.advanceTimersByTime(HERD_MS - 1)
      expect(bootstrapCalls(invalidate)).toBe(0)
      vi.advanceTimersByTime(HERD_JITTER_MS + 1)
      expect(bootstrapCalls(invalidate)).toBe(1)
      sink.dispose()
    }
  })

  it("drops a deferred key that a burst already refetched", () => {
    const invalidate = vi.fn()
    const sink = cacheSink(invalidate)
    sink.push(completed)
    sink.push(cacheEffect(ev({ type: "resource.changed", projectId: null, resource: "projects" })))
    vi.advanceTimersByTime(HERD_MS + HERD_JITTER_MS)
    expect(bootstrapCalls(invalidate)).toBe(1)
    sink.dispose()
  })
})
