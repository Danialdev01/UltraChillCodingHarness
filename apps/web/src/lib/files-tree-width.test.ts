import { describe, expect, it } from "vitest"

import {
  DEFAULT_FILES_TREE_WIDTH,
  FILES_TREE_SNAP,
  MAX_FILES_TREE_WIDTH,
  clampFilesTreeWidth,
} from "./files-tree-width"

describe("clampFilesTreeWidth", () => {
  it("allows up to 40% wider than the default", () => {
    expect(MAX_FILES_TREE_WIDTH).toBe(Math.round(DEFAULT_FILES_TREE_WIDTH * 1.4))
    expect(clampFilesTreeWidth(10_000)).toBe(MAX_FILES_TREE_WIDTH)
    expect(clampFilesTreeWidth(350)).toBe(350)
  })

  it("never goes narrower than the default", () => {
    expect(clampFilesTreeWidth(100)).toBe(DEFAULT_FILES_TREE_WIDTH)
  })

  it("snaps onto the default when dragged close to it", () => {
    expect(clampFilesTreeWidth(DEFAULT_FILES_TREE_WIDTH + FILES_TREE_SNAP - 1)).toBe(DEFAULT_FILES_TREE_WIDTH)
    expect(clampFilesTreeWidth(DEFAULT_FILES_TREE_WIDTH + FILES_TREE_SNAP)).toBe(
      DEFAULT_FILES_TREE_WIDTH + FILES_TREE_SNAP,
    )
  })

  it("falls back to the default for a value that is not a number", () => {
    expect(clampFilesTreeWidth(Number.NaN)).toBe(DEFAULT_FILES_TREE_WIDTH)
  })
})
