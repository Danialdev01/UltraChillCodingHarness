import { beforeEach, describe, expect, it, vi } from "vitest"

type Holder = { __ucchEditorTimings?: { path: string; kind: string; moment: string; ms: number }[] }

async function fresh() {
  vi.resetModules()
  ;(globalThis as Holder).__ucchEditorTimings = []
  return import("./editor-timing")
}

describe("editor timing", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // No requestAnimationFrame under node: samples are recorded at once.
    vi.stubGlobal("requestAnimationFrame", undefined)
  })

  it("names the first open, a switch and a reopen", async () => {
    const { startFileTiming, markFileTiming } = await fresh()
    startFileTiming("a.ts", false)
    markFileTiming("a.ts", "live")
    startFileTiming("a.ts", true)
    markFileTiming("a.ts", "live")
    startFileTiming("a.ts", false)
    markFileTiming("a.ts", "live")
    const kinds = (globalThis as Holder).__ucchEditorTimings!.filter((s) => s.moment === "live").map((s) => s.kind)
    expect(kinds).toEqual(["open", "switch", "reopen"])
  })

  it("counts live as visible too, and each moment once", async () => {
    const { startFileTiming, markFileTiming } = await fresh()
    startFileTiming("b.ts", false)
    markFileTiming("b.ts", "live")
    markFileTiming("b.ts", "live")
    markFileTiming("b.ts", "visible")
    const moments = (globalThis as Holder).__ucchEditorTimings!.map((s) => s.moment)
    expect(moments).toEqual(["visible", "live"])
  })

  it("records nothing for an editor nobody clicked", async () => {
    const { markFileTiming } = await fresh()
    markFileTiming("c.ts", "visible")
    expect((globalThis as Holder).__ucchEditorTimings).toEqual([])
  })
})
