import { describe, expect, it } from "vitest"

import { flattenTree, visibleTreeRows } from "./file-tree"

describe("flattenTree", () => {
  it("lists files with their full path and leaves folders out", () => {
    expect(
      flattenTree([
        { name: "README.md" },
        { name: "src", children: [{ name: "index.ts" }, { name: "lib", children: [{ name: "a.ts" }] }] },
        { name: "empty", children: [] },
      ]),
    ).toEqual(["README.md", "src/index.ts", "src/lib/a.ts"])
  })

  it("is empty for an empty tree", () => {
    expect(flattenTree([])).toEqual([])
  })
})

describe("visibleTreeRows", () => {
  const tree = [
    { name: "src", children: [{ name: "lib", children: [{ name: "a.ts" }] }, { name: "index.ts" }] },
    { name: "README.md" },
  ]

  it("shows a shut folder as one row", () => {
    expect(visibleTreeRows(tree, new Set())).toEqual([
      { path: "src", name: "src", depth: 0, folder: true, open: false },
      { path: "README.md", name: "README.md", depth: 0, folder: false, open: false },
    ])
  })

  it("lists an open folder's contents under it, one level deeper", () => {
    expect(visibleTreeRows(tree, new Set(["src", "src/lib"])).map((r) => [r.path, r.depth, r.open])).toEqual([
      ["src", 0, true],
      ["src/lib", 1, true],
      ["src/lib/a.ts", 2, false],
      ["src/index.ts", 1, false],
      ["README.md", 0, false],
    ])
  })

  it("hides the contents of an open folder inside a shut one", () => {
    expect(visibleTreeRows(tree, new Set(["src/lib"])).map((r) => r.path)).toEqual(["src", "README.md"])
  })
})
