import { describe, expect, it } from "vitest"

import { isMoving, leftBehind } from "./session-move"

describe("what a move leaves behind", () => {
  const ignored = { files: [".env", "out/"], rebuilt: ["node_modules/"], more: 0 }

  it("names what was not ticked, and says what is made again", () => {
    expect(leftBehind(ignored, [".env"])).toBe("Not copied: out/, node_modules/. Dependencies and build output have to be made again there.")
  })
  it("counts what it does not name", () => {
    expect(leftBehind({ files: ["a", "b", "c", "d", "e", "f"], rebuilt: [], more: 3 }, [])).toBe("Not copied: a, b, c, d, e and 4 more.")
  })
  it("says nothing when nothing stays", () => {
    expect(leftBehind({ files: [".env"], rebuilt: [], more: 0 }, [".env"])).toBeNull()
    expect(leftBehind(null, [])).toBeNull()
  })
})

it("a move is over once it is done, failed or stopped", () => {
  expect(isMoving(null)).toBe(false)
  for (const phase of ["wait", "copy", "final", "swap"] as const) expect(isMoving({ phase, message: "", targetNodeId: "x" })).toBe(true)
  for (const phase of ["done", "failed", "cancelled"] as const) expect(isMoving({ phase, message: "", targetNodeId: "x" })).toBe(false)
})
