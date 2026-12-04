import { describe, expect, it } from "vitest"

import { insertPullMention, pullMentionAt, rankPulls, splitPullRefs } from "./pull-mention"
import type { PullSummary } from "./pulls-api"

const pull = (number: number, title: string, state: PullSummary["state"] = "open", updatedAt = "2026-01-01"): PullSummary => ({
  number, title, state, draft: false, author: null, head: `branch-${number}`, base: "main", url: "", createdAt: null, updatedAt,
})

describe("pullMentionAt", () => {
  it("opens on a # that starts a word", () => {
    expect(pullMentionAt("fix #12", 7)).toEqual({ start: 4, query: "12" })
    expect(pullMentionAt("#", 1)).toEqual({ start: 0, query: "" })
    expect(pullMentionAt("see #login", 10)).toEqual({ start: 4, query: "login" })
  })

  it("stays shut for colours, C#, headings and finished words", () => {
    expect(pullMentionAt("C#", 2)).toBeNull()
    expect(pullMentionAt("color:#fff", 10)).toBeNull()
    expect(pullMentionAt("## ", 2)).toBeNull()
    expect(pullMentionAt("# Title", 7)).toBeNull()
  })
})

describe("rankPulls", () => {
  const pulls = [pull(12, "Fix login"), pull(120, "Add billing", "closed"), pull(3, "Login page", "merged", "2026-02-01")]
  it("puts an exact number first, then prefixes, then titles", () => {
    expect(rankPulls(pulls, "12").map((p) => p.number)).toEqual([12, 120])
    expect(rankPulls(pulls, "login").map((p) => p.number)).toEqual([12, 3])
  })
  it("lists open ones first with nothing typed", () => {
    expect(rankPulls(pulls, "")[0]!.number).toBe(12)
  })
})

describe("insertPullMention", () => {
  it("replaces the word with the number and a space", () => {
    expect(insertPullMention("review #lo please", { start: 7, query: "lo" }, 10, 12)).toEqual({ text: "review #12 please", caret: 11 })
    expect(insertPullMention("#", { start: 0, query: "" }, 1, 4)).toEqual({ text: "#4 ", caret: 3 })
  })
})

describe("splitPullRefs", () => {
  it("finds the references the server would read", () => {
    expect(splitPullRefs("close #12, not page#3 or #12a")).toEqual(["close ", { number: 12, text: "#12" }, ", not page#3 or #12a"])
  })
})
