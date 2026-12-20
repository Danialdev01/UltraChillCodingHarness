import { describe, expect, it } from "vitest"
import { desktopAssetUrl, detectDesktopOs, linuxInstallScript } from "./desktop-release"
import { needsSession } from "./auth-gate"

describe("desktop downloads", () => {
  it("detects Windows and Linux, nothing else", () => {
    expect(detectDesktopOs("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows")
    expect(detectDesktopOs("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux")
    expect(detectDesktopOs("Mozilla/5.0 (Linux; Android 14)")).toBeNull()
    expect(detectDesktopOs("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)")).toBeNull()
  })

  it("links to fixed asset names on desktop-latest, not the API", () => {
    expect(desktopAssetUrl("linux", "o/r")).toBe("https://github.com/o/r/releases/download/desktop-latest/UCCH-linux-x64.AppImage")
    expect(desktopAssetUrl("windows", "o/r")).toBe("https://github.com/o/r/releases/download/desktop-latest/UCCH-windows-x64-setup.exe")
  })

  it("writes an install script for ~/.local/bin", () => {
    const script = linuxInstallScript("o/r")
    expect(script.startsWith("#!/bin/sh\n")).toBe(true)
    expect(script).toContain("UCCH-linux-x64.AppImage")
    expect(script).toContain("ucch.desktop")
  })

  it("needs no session", () => {
    expect(needsSession("/download")).toBe(false)
    expect(needsSession("/download/linux.sh")).toBe(false)
  })
})
