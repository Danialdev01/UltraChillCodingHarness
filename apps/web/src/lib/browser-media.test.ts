import { describe, expect, it } from "vitest"
import { browserMediaOf, isBrowserTool, isVideoPath } from "./browser-media"

describe("browserMediaOf", () => {
  it("finds a screenshot by any harness's name for the tool", () => {
    const result = "[session own · tab t1] http://localhost:5173/\nSaved .agent/session/shots/home-mobile.png, viewport 390x844."
    for (const name of ["browser_screenshot", "mcp__omp__browser_screenshot"]) {
      expect(browserMediaOf(name, result)).toEqual([{ path: ".agent/session/shots/home-mobile.png", kind: "image" }])
    }
  })

  it("finds a recording, and caps a motion capture's many frames", () => {
    expect(browserMediaOf("browser_record", "Saved .agent/session/videos/scroll.webm (12.0 s).")).toEqual([
      { path: ".agent/session/videos/scroll.webm", kind: "video" },
    ])
    const frames = Array.from({ length: 9 }, (_, i) => `.agent/session/motion/f${i}.png`).join(", ")
    expect(browserMediaOf("browser_motion", frames)).toHaveLength(4)
  })

  it("shows a watched video's frames", () => {
    for (const name of ["video_read", "mcp__omp__video_read"]) {
      expect(browserMediaOf(name, "Frames: .agent/session/videos/talk/sheet-1.jpg")).toEqual([
        { path: ".agent/session/videos/talk/sheet-1.jpg", kind: "image" },
      ])
    }
  })

  it("shows nothing for a failed call, another tool, or a path climbing out", () => {
    expect(browserMediaOf("browser_screenshot", "Saved .agent/session/shots/a.png", true)).toEqual([])
    expect(browserMediaOf("bash", "Saved .agent/session/shots/a.png")).toEqual([])
    expect(browserMediaOf("browser_screenshot", "Saved .agent/session/../../etc/a.png")).toEqual([])
    expect(browserMediaOf("browser_screenshot", null)).toEqual([])
  })

  it("knows its tools and videos", () => {
    expect(isBrowserTool("web_fetch")).toBe(false)
    expect(browserMediaOf("browser_screenshot", "Saved .agent/browser/shots/old.png")).toEqual([{ path: ".agent/browser/shots/old.png", kind: "image" }])
    expect(isVideoPath(".agent/session/videos/x.webm")).toBe(true)
    expect(isVideoPath("shot.png")).toBe(false)
  })
})
