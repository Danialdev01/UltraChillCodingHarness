import type { GitFileStatus } from "@ucch/protocol"
import { describe, expect, it } from "vitest"

import { newlyChanged } from "./changes-list"

const file = (path: string, extra: Partial<GitFileStatus> = {}): GitFileStatus => ({
  path,
  index: ".",
  worktree: "M",
  untracked: false,
  conflicted: false,
  ...extra,
} as GitFileStatus)

describe("changes start selected", () => {
  it("stages every unstaged change the first time it shows", () => {
    const seen = new Set<string>()
    expect(newlyChanged([file("a.ts"), file("b.ts", { untracked: true, worktree: "?" as never })], seen)).toEqual(["a.ts", "b.ts"])
  })

  it("leaves alone what is staged already and what is in conflict", () => {
    const seen = new Set<string>()
    expect(newlyChanged([file("a.ts", { index: "M" }), file("c.ts", { conflicted: true })], seen)).toEqual([])
  })

  it("keeps a file someone unticked unticked", () => {
    const seen = new Set<string>()
    newlyChanged([file("a.ts")], seen)
    // Unstaged by hand: the same file, still changed, is not staged again.
    expect(newlyChanged([file("a.ts")], seen)).toEqual([])
  })

  it("ticks a file again once it changes after being committed", () => {
    const seen = new Set<string>()
    newlyChanged([file("a.ts")], seen)
    newlyChanged([], seen)
    expect(newlyChanged([file("a.ts")], seen)).toEqual(["a.ts"])
  })
})
