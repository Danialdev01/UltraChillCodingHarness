import { describe, expect, it } from "vitest"
import { lineChanges } from "./line-diff"

const text = (...lines: string[]) => lines.join("\n")

describe("lineChanges", () => {
  it("finds nothing in identical text", () => {
    expect(lineChanges("a\nb\n", "a\nb\n")).toEqual([])
  })

  it("marks inserted lines as added", () => {
    expect(lineChanges(text("a", "b", "c"), text("a", "x", "y", "b", "c"))).toEqual([
      { kind: "added", from: 2, to: 3 },
    ])
  })

  it("marks a rewritten line as modified", () => {
    expect(lineChanges(text("a", "b", "c"), text("a", "B", "c"))).toEqual([{ kind: "modified", from: 2, to: 2 }])
  })

  it("places a deletion below the line before it, or at 0 at the top", () => {
    expect(lineChanges(text("a", "b", "c"), text("a", "c"))).toEqual([{ kind: "deleted", from: 1, to: 1 }])
    expect(lineChanges(text("a", "b", "c"), text("b", "c"))).toEqual([{ kind: "deleted", from: 0, to: 0 }])
  })

  it("reports separate runs separately", () => {
    const base = text("1", "2", "3", "4", "5", "6", "7")
    const buffer = text("1", "two", "3", "4", "5", "new", "6")
    expect(lineChanges(base, buffer)).toEqual([
      { kind: "modified", from: 2, to: 2 },
      { kind: "added", from: 6, to: 6 },
      { kind: "deleted", from: 7, to: 7 },
    ])
  })

  it("treats a file with no base lines in common as one change", () => {
    expect(lineChanges("", text("a", "b"))).toEqual([{ kind: "modified", from: 1, to: 2 }])
  })

  it("gives up on fine detail past the edit limit rather than stalling", () => {
    const base = Array.from({ length: 3000 }, (_, i) => `a${i}`).join("\n")
    const buffer = Array.from({ length: 3000 }, (_, i) => `b${i}`).join("\n")
    expect(lineChanges(base, buffer)).toEqual([{ kind: "modified", from: 1, to: 3000 }])
  })
})
