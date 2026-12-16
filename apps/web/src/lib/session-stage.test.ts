import { afterEach, describe, expect, it, vi } from "vitest"

import { keptSessions, openOnStage, park, registerStage, setKeptSessions, stageAddress, trimStage, unpark } from "./session-stage"

const W = "aaaaaaaaaaaa"
const P = "bbbbbbbbbbbb"
const S = "cccccccccccc"

afterEach(() => setKeptSessions([]))

describe("stageAddress", () => {
  it("is a session's page and nothing else", () => {
    expect(stageAddress(`/${W}/p/${P}/${S}`)).toEqual({ key: `${P}/${S}`, workspaceHash: W, projectHash: P, sessionHash: S })
    expect(stageAddress(`/${W}/s/${P}`)).toMatchObject({ key: `${P}/`, projectHash: P, sessionHash: null })
    for (const path of ["/", `/${W}`, `/${W}/p/${P}`, `/${W}/p/${P}/documentation`, `/${W}/p/${P}/${S}/x`]) {
      expect(stageAddress(path)).toBeNull()
    }
  })
})

describe("trimStage", () => {
  const pane = (key: string, seen: number) => ({ key, seen })

  it("drops the least recently seen, never the one on screen, and keeps the order", () => {
    const panes = [pane("a", 1), pane("b", 4), pane("c", 2), pane("d", 3)]
    expect(trimStage(panes, "a", 2).map((p) => p.key)).toEqual(["a", "b", "d"])
    expect(trimStage(panes, null, 1).map((p) => p.key)).toEqual(["b"])
  })

  it("returns the same list when nothing goes", () => {
    const panes = [pane("a", 1), pane("b", 2)]
    expect(trimStage(panes, "b", 3)).toBe(panes)
  })

  it("keeps fewer on a phone or with little memory", () => {
    expect(keptSessions({ width: 1440 })).toBe(3)
    expect(keptSessions({ width: 390 })).toBe(1)
    expect(keptSessions({ width: 1440, memory: 4 })).toBe(1)
  })
})

describe("openOnStage", () => {
  it("asks the stage only about sessions, and only while there is one", () => {
    const open = vi.fn(() => "kept" as const)
    const off = registerStage(open)
    expect(openOnStage(`/${W}`)).toBeNull()
    expect(open).not.toHaveBeenCalled()
    expect(openOnStage(`/${W}/p/${P}/${S}`)).toBe("kept")
    off()
    expect(openOnStage(`/${W}/p/${P}/${S}`)).toBeNull()
  })
})

describe("parking", () => {
  it("gives a kept session its things back", () => {
    setKeptSessions(["a"])
    const release = vi.fn()
    park("a", "replay", 1, release)
    expect(unpark<number>("a", "replay", (v) => v === 1)).toBe(1)
    expect(unpark("a", "replay", () => true)).toBeNull()
    expect(release).not.toHaveBeenCalled()
  })

  it("lets go when the session is dropped, before or after it parked", () => {
    const before = vi.fn()
    const after = vi.fn()
    setKeptSessions(["a"])
    park("a", "replay", 1, before)
    setKeptSessions(["b"])
    park("a", "replay", 1, after)
    park(undefined, "replay", 1, after)
    expect(before).toHaveBeenCalledOnce()
    expect(after).toHaveBeenCalledTimes(2)
  })

  it("lets go of what no longer fits, such as a replaced connection's", () => {
    setKeptSessions(["a"])
    const release = vi.fn()
    park("a", "replay", "old client", release)
    expect(unpark("a", "replay", (v) => v === "new client")).toBeNull()
    expect(release).toHaveBeenCalledOnce()
  })
})
