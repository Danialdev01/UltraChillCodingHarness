import { describe, expect, it } from "vitest"

import { pruneSelected, selectRange, setSelected, toggleSelected } from "./task-selection"

const order = ["a", "b", "c", "d", "e"]

describe("toggleSelected", () => {
  it("flips one id, or sets it as asked", () => {
    expect([...toggleSelected(new Set(), "a")]).toEqual(["a"])
    expect([...toggleSelected(new Set(["a"]), "a")]).toEqual([])
    expect([...toggleSelected(new Set(["a"]), "a", true)]).toEqual(["a"])
  })
})

describe("selectRange", () => {
  it("adds every row between the anchor and the target, either way", () => {
    expect([...selectRange(new Set(), order, "b", "d")].sort()).toEqual(["b", "c", "d"])
    expect([...selectRange(new Set(), order, "d", "b")].sort()).toEqual(["b", "c", "d"])
  })

  it("keeps what was already picked", () => {
    expect([...selectRange(new Set(["e"]), order, "a", "b")].sort()).toEqual(["a", "b", "e"])
  })

  it("picks only the target without an anchor still in the list", () => {
    expect([...selectRange(new Set(), order, null, "c")]).toEqual(["c"])
    expect([...selectRange(new Set(), order, "gone", "c")]).toEqual(["c"])
  })
})

describe("pruneSelected", () => {
  it("drops ids no longer listed, and keeps the same set when none went", () => {
    const set = new Set(["a", "z"])
    expect([...pruneSelected(set, order)]).toEqual(["a"])
    const same = new Set(["a"])
    expect(pruneSelected(same, order)).toBe(same)
  })
})

describe("setSelected", () => {
  it("turns a whole group on, keeping what else was picked", () => {
    expect([...setSelected(new Set(["x"]), ["a", "b"], true)].sort()).toEqual(["a", "b", "x"])
  })
  it("turns a whole group off, leaving other rows", () => {
    expect([...setSelected(new Set(["a", "b", "x"]), ["a", "b"], false)]).toEqual(["x"])
  })
})
