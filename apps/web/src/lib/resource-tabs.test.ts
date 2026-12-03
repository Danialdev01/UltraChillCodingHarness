import { describe, expect, it } from "vitest"

import { displayPath, isResourceTab, parseResourceTab, resourceTabPath } from "./resource-tabs"

describe("resource tabs", () => {
  it("round-trips a key with folders and odd characters", () => {
    const tab = { workspaceId: "ws/1", storeId: "local", key: "docs/a b/notes.md" }
    const path = resourceTabPath(tab)
    expect(isResourceTab(path)).toBe(true)
    expect(parseResourceTab(path)).toEqual(tab)
    expect(displayPath(path)).toBe("Resources / docs/a b/notes.md")
  })

  it("leaves project paths alone", () => {
    expect(isResourceTab("src/index.ts")).toBe(false)
    expect(parseResourceTab("src/index.ts")).toBeNull()
    expect(displayPath("src/index.ts")).toBe("src/index.ts")
  })

  it("refuses a tab path with no key", () => {
    expect(parseResourceTab("resource://ws/store/")).toBeNull()
    expect(parseResourceTab("resource://ws")).toBeNull()
  })
})
