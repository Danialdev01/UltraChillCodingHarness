import { describe, expect, it } from "vitest"

import {
  branchLine,
  deviceChip,
  compareSessions,
  dateBucket,
  filterReducer,
  filtersActive,
  groupByProject,
  highlightRanges,
  matchSession,
  NO_FILTERS,
  passesFilters,
  activeFor,
  relativeTime,
  sortSessions,
  describePause,
  describeRetry,
  freshLive,
  statusOf,
  type SidebarProject,
  type SidebarSession,
} from "./session-sidebar"

const BAKERY: SidebarProject = { id: "p1", hash: "bakery000001", name: "BakeryShop", stack: "laravel" }
const DBOT: SidebarProject = { id: "p2", hash: "dbot00000002", name: "dbot", stack: "node" }
const EMPTY: SidebarProject = { id: "p3", hash: "empty0000003", name: "Empty", stack: null, lastActiveAt: "2026-11-01T00:00:00Z" }

let n = 0
function session(over: Partial<SidebarSession> = {}): SidebarSession {
  n++
  return {
    id: `s${n}`,
    hash: `hash${n}`,
    title: `Session ${n}`,
    status: "idle",
    provider: "claude",
    model: "claude-opus-5-5",
    lastTurn: null,
    branch: "main",
    baseBranch: null,
    worktreeState: null,
    pinned: false,
    archivedAt: null,
    lastActivityAt: "2026-11-07T10:00:00Z",
    createdAt: "2026-11-07T09:00:00Z",
    createdByUserId: "me",
    project: BAKERY,
    ...over,
  }
}

describe("freshLive", () => {
  it("gives the socket a second's grace, but never holds a pause over a newer list", () => {
    expect(freshLive(undefined, 5_000)).toBeUndefined()
    expect(freshLive({ state: "done", at: 4_500 }, 5_000)).toBe("done")
    expect(freshLive({ state: "done", at: 3_000 }, 5_000)).toBeUndefined()
    expect(freshLive({ state: "paused", at: 4_900 }, 5_000)).toBeUndefined()
    expect(freshLive({ state: "paused", at: 5_100 }, 5_000)).toBe("paused")
  })
})

describe("describePause", () => {
  it("says why", () => {
    expect(describePause("memory", true)).toContain("is at its memory limit")
    expect(describePause("cpu")).toContain("was at its CPU limit")
    expect(describePause("restart")).toContain("restarted")
    expect(describePause(null)).toContain("waiting for room")
    expect(describePause("provider")).toContain("not responding")
    expect(describeRetry({ at: "", attempts: 3, maxAttempts: 9 }, "Claude Code", "14:05")).toBe("Claude Code is not responding. Trying again at 14:05 (try 3 of 9).")
    expect(describeRetry({ at: "", attempts: 0 }, "Codex", "14:05")).toBe("Codex is not responding. Trying again at 14:05.")
  })
})

describe("statusOf", () => {
  it("stays running while subagents outlive the turn, however it ended", () => {
    const out = session({ lastTurn: "done", activeAgents: 2 })
    expect(statusOf(out)).toBe("running")
    for (const live of ["done", "failed", "idle"] as const) expect(statusOf(out, live)).toBe("running")
    expect(statusOf(out, "waiting")).toBe("waiting_input")
    expect(statusOf(session({ status: "paused", activeAgents: 1 }))).toBe("paused")
    expect(statusOf(session({ lastTurn: "done", activeAgents: 0 }), "done")).toBe("settled")
  })

  it("reads the row until the socket says otherwise", () => {
    expect(statusOf(session())).toBe("idle")
    expect(statusOf(session({ lastTurn: "done" }))).toBe("settled")
    expect(statusOf(session({ lastTurn: "stopped" }))).toBe("idle")
    expect(statusOf(session({ lastTurn: "failed" }))).toBe("error")
    expect(statusOf(session({ status: "error" }))).toBe("error")
    // Sent but not started (waiting for a slot): queued, not running.
    expect(statusOf(session({ status: "queued" }))).toBe("queued")
    expect(statusOf(session({ status: "running", lastTurn: "done" }))).toBe("running")
    expect(statusOf(session({ archivedAt: "2026-11-01T00:00:00Z", status: "running" }))).toBe("archived")
  })

  it("reads paused from a frozen turn, a pending continue, or the socket", () => {
    expect(statusOf(session({ status: "paused" }))).toBe("paused")
    expect(statusOf(session({ status: "idle", pausedFor: "memory" }))).toBe("paused")
    expect(statusOf(session({ status: "idle", pausedFor: "restart", lastTurn: "stopped" }))).toBe("paused")
    expect(statusOf(session({ status: "running" }), "paused")).toBe("paused")
    // Thawed: running again, whatever the row said.
    expect(statusOf(session({ status: "paused" }), "running")).toBe("running")
  })

  it("waits for a person when the list says so, in a turn or after one, but not over a pause", () => {
    expect(statusOf(session({ status: "running", awaiting: true }))).toBe("waiting_input")
    expect(statusOf(session({ lastTurn: "done", awaiting: true }))).toBe("waiting_input")
    expect(statusOf(session({ status: "paused", awaiting: true }))).toBe("paused")
    expect(statusOf(session({ status: "running", awaiting: true }), "running")).toBe("running")
  })

  it("prefers what it heard live", () => {
    const s = session({ lastTurn: "done" })
    expect(statusOf(s, "running")).toBe("running")
    expect(statusOf(s, "queued")).toBe("queued")
    expect(statusOf(session({ status: "queued" }), "running")).toBe("running")
    expect(statusOf(s, "waiting")).toBe("waiting_input")
    expect(statusOf(s, "failed")).toBe("error")
    expect(statusOf(session(), "done")).toBe("settled")
    expect(statusOf(s, "idle")).toBe("idle")
  })
})

describe("ordering", () => {
  it("puts pinned first, then the newest activity", () => {
    const old = session({ title: "old", lastActivityAt: "2026-11-01T00:00:00Z" })
    const recent = session({ title: "recent", lastActivityAt: "2026-11-07T11:00:00Z" })
    const pinned = session({ title: "pinned", pinned: true, lastActivityAt: "2026-10-01T00:00:00Z" })
    expect(sortSessions([old, recent, pinned]).map((s) => s.title)).toEqual(["pinned", "recent", "old"])
    expect(compareSessions(recent, recent)).toBe(0)
  })

  it("buckets by local day", () => {
    const now = new Date(2026, 10, 7, 15, 0)
    const at = (d: Date) => session({ lastActivityAt: d.toISOString() })
    expect(dateBucket(at(new Date(2026, 10, 7, 1, 0)), now)).toBe("Today")
    expect(dateBucket(at(new Date(2026, 10, 6, 23, 0)), now)).toBe("Yesterday")
    expect(dateBucket(at(new Date(2026, 10, 3, 12, 0)), now)).toBe("This week")
    expect(dateBucket(at(new Date(2026, 9, 1)), now)).toBe("Older")
    expect(dateBucket(session({ pinned: true }), now)).toBe("Pinned")
  })
})

describe("groupByProject", () => {
  it("groups under every project, empty ones too, busiest first", () => {
    const a = session({ project: BAKERY, lastActivityAt: "2026-11-05T00:00:00Z" })
    const b = session({ project: DBOT, lastActivityAt: "2026-11-07T00:00:00Z" })
    const c = session({ project: DBOT, lastActivityAt: "2026-11-06T00:00:00Z", pinned: true })
    const groups = groupByProject([a, b, c], [BAKERY, DBOT, EMPTY])
    expect(groups.map((g) => g.project.name)).toEqual(["dbot", "BakeryShop", "Empty"])
    // Inside a group, sessions sort as in the flat list.
    expect(groups[0]!.sessions.map((s) => s.id)).toEqual([c.id, b.id])
    expect(groups[2]!.sessions).toEqual([])
  })

  it("keeps a session whose project is not in the list", () => {
    const stray = session({ project: { id: "p9", hash: "stray0000009", name: "Stray", stack: null } })
    expect(groupByProject([stray], []).map((g) => g.project.name)).toEqual(["Stray"])
  })
})

describe("search", () => {
  const s = session({ title: "Identify project purpose", branch: "feature/login", provider: "codex", model: "gpt-5-codex" })

  it("matches title, project, branch and model, every word somewhere", () => {
    expect(matchSession(s, "")).toBe(true)
    expect(matchSession(s, "identify")).toBe(true)
    expect(matchSession(s, "bakery")).toBe(true)
    expect(matchSession(s, "LOGIN")).toBe(true)
    expect(matchSession(s, "gpt-5 codex")).toBe(true)
    expect(matchSession(s, "purpose bakery")).toBe(true)
    expect(matchSession(s, "purpose opus")).toBe(false)
  })

  it("marks each match once, merged where they overlap", () => {
    expect(highlightRanges("Identify project purpose", "pro")).toEqual([[9, 12]])
    expect(highlightRanges("Identify project purpose", "pur j")).toEqual([[12, 13], [17, 20]])
    expect(highlightRanges("aaaa", "aa a")).toEqual([[0, 4]])
    expect(highlightRanges("anything", "  ")).toEqual([])
  })
})

describe("filters", () => {
  it("toggles, sets and clears", () => {
    let f = filterReducer(NO_FILTERS, { type: "toggleHarness", harness: "codex" })
    expect(f.harnesses).toEqual(["codex"])
    expect(filtersActive(f)).toBe(true)
    f = filterReducer(f, { type: "toggleHarness", harness: "codex" })
    expect(f.harnesses).toEqual([])
    f = filterReducer(f, { type: "toggleStatus", status: "error" })
    f = filterReducer(f, { type: "toggleProject", projectId: "p1" })
    f = filterReducer(f, { type: "createdBy", value: "me" })
    f = filterReducer(f, { type: "showArchived", value: true })
    expect(f).toEqual({ harnesses: [], statuses: ["error"], projects: ["p1"], createdBy: "me", showArchived: true })
    // Setting what is already set is the same object: no re-render.
    expect(filterReducer(f, { type: "createdBy", value: "me" })).toBe(f)
    expect(filterReducer(f, { type: "clear" })).toBe(NO_FILTERS)
    expect(filtersActive(NO_FILTERS)).toBe(false)
  })

  it("keeps what every filter allows", () => {
    const mine = session({ provider: "omp", createdByUserId: "me" })
    const theirs = session({ provider: "codex", createdByUserId: "them", project: DBOT })
    const unknown = session({ provider: "gemini" })
    const ctx = (status: "idle" | "archived" | "error" = "idle") => ({ userId: "me", status })
    const keep = (f: typeof NO_FILTERS, s: SidebarSession, status?: "idle" | "archived" | "error") =>
      passesFilters(s, f, ctx(status))

    expect(keep(NO_FILTERS, mine)).toBe(true)
    expect(keep({ ...NO_FILTERS, harnesses: ["ucch"] }, mine)).toBe(true)
    expect(keep({ ...NO_FILTERS, harnesses: ["ucch"] }, theirs)).toBe(false)
    expect(keep({ ...NO_FILTERS, harnesses: ["unknown"] }, unknown)).toBe(true)
    expect(keep({ ...NO_FILTERS, projects: ["p2"] }, theirs)).toBe(true)
    expect(keep({ ...NO_FILTERS, projects: ["p2"] }, mine)).toBe(false)
    expect(keep({ ...NO_FILTERS, createdBy: "me" }, theirs)).toBe(false)
    expect(keep({ ...NO_FILTERS, statuses: ["error"] }, mine, "error")).toBe(true)
    expect(keep({ ...NO_FILTERS, statuses: ["error"] }, mine)).toBe(false)
    // Archived only when asked for, whatever the status filter says.
    expect(keep(NO_FILTERS, mine, "archived")).toBe(false)
    expect(keep({ ...NO_FILTERS, showArchived: true }, mine, "archived")).toBe(true)
    expect(keep({ ...NO_FILTERS, showArchived: true, statuses: ["error"] }, mine, "archived")).toBe(true)
  })
})

describe("relativeTime", () => {
  const now = Date.parse("2026-11-07T12:00:00Z")
  it("reads in the coarsest unit", () => {
    expect(relativeTime("2026-11-07T11:59:40Z", now)).toBe("now")
    expect(relativeTime("2026-11-07T11:55:00Z", now)).toBe("5m")
    expect(relativeTime("2026-11-07T06:00:00Z", now)).toBe("6h")
    expect(relativeTime("2026-11-04T12:00:00Z", now)).toBe("3d")
    expect(relativeTime("2026-10-24T12:00:00Z", now)).toBe("2w")
    expect(relativeTime("2024-11-07T12:00:00Z", now)).toBe("2y")
    expect(relativeTime("2026-11-07T11:00:00Z", null)).toBe("")
    expect(relativeTime("garbage", now)).toBe("")
  })
})

describe("branchLine", () => {
  const prod = { ...BAKERY, baseBranch: "production" }

  it("shows the session's branch and where settling takes it", () => {
    expect(branchLine(session({ branch: "ucch/abc", baseBranch: "main", project: prod }))).toEqual({
      text: "ucch/abc → production",
      tone: "normal",
    })
  })

  it("falls back to the base it was created from, and drops the arrow when there is no other branch", () => {
    expect(branchLine(session({ branch: "ucch/abc", baseBranch: "develop" })).text).toBe("ucch/abc → develop")
    expect(branchLine(session({ branch: "main", baseBranch: null })).text).toBe("main")
    expect(branchLine(session({ branch: null, baseBranch: null, project: prod })).text).toBe("production")
  })

  it("says where a settled session was merged, and flags a failed one", () => {
    expect(
      branchLine(
        session({ branch: "ucch/abc", settleState: "settled", settleBaseBranch: "production", mergeCommitSha: "abcdef1234567" }),
      ),
    ).toEqual({ text: "merged into production @ abcdef1", tone: "merged" })
    expect(branchLine(session({ branch: "ucch/abc", settleState: "failed", project: prod }))).toEqual({
      text: "ucch/abc → production · settle failed",
      tone: "failed",
    })
  })
})

describe("settled sessions", () => {
  it("sort after the others under a Settled divider, unless pinned", () => {
    const now = new Date("2026-11-07T12:00:00Z")
    const merged = session({ settleState: "settled", lastActivityAt: "2026-11-07T11:59:00Z" })
    const older = session({ lastActivityAt: "2026-10-01T00:00:00Z" })
    expect(sortSessions([merged, older]).map((s) => s.id)).toEqual([older.id, merged.id])
    expect(dateBucket(merged, now)).toBe("Settled")
    expect(dateBucket({ ...merged, pinned: true }, now)).toBe("Pinned")
  })
})

describe("deviceChip", () => {
  it("names where the project runs: Cloud, Hybrid, or its device", () => {
    expect(deviceChip({ mode: "cloud" })).toEqual({ kind: "cloud", label: "Cloud" })
    expect(deviceChip({})).toEqual({ kind: "cloud", label: "Cloud" })
    expect(deviceChip({ mode: "sync", homeNodeName: null })).toEqual({ kind: "hybrid", label: "Hybrid" })
    expect(deviceChip({ mode: "native", homeNodeName: "dbot" })).toEqual({ kind: "native", label: "dbot" })
    expect(deviceChip({ mode: "native", homeNodeName: null })).toEqual({ kind: "native", label: "Device" })
  })
})

describe("activeFor", () => {
  const now = Date.parse("2026-11-10T13:00:00Z")
  const at = (createdAt: string, over: Partial<SidebarSession> = {}) => session({ createdAt, ...over })

  it("counts from the session's creation", () => {
    expect(activeFor(at("2026-11-10T12:59:40Z"), "idle", now)).toBe("less than a minute")
    expect(activeFor(at("2026-11-10T12:55:00Z"), "idle", now)).toBe("5m")
    expect(activeFor(at("2026-11-10T10:45:00Z"), "idle", now)).toBe("2h 15m")
    expect(activeFor(at("2026-11-07T09:00:00Z"), "idle", now)).toBe("3d 4h")
    expect(activeFor(at("2026-11-07T09:00:00Z"), "idle", null)).toBe("")
  })

  it("stops at the settle or archive, unless it is working again", () => {
    const settled = at("2026-11-07T09:00:00Z", { settleState: "settled", settledAt: "2026-11-07T10:00:00Z" })
    expect(activeFor(settled, "settled", now)).toBe("1h")
    expect(activeFor(settled, "running", now)).toBe("3d 4h")
    expect(activeFor(at("2026-11-07T09:00:00Z", { archivedAt: "2026-11-07T09:30:00Z" }), "archived", now)).toBe("30m")
  })
})
