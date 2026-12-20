import { describe, expect, it } from "vitest"
import { connectionNotice, desktopBridge } from "./native-client"
import { usageDays } from "../components/usage/device-usage"
import { runnerName } from "../components/project-devices"

describe("Native web controls", () => {
  it("does not require a desktop preload while server rendering", () => {
    expect(desktopBridge()).toBeUndefined()
  })

  it("shows queue counts even when there are zero messages", () => {
    expect(connectionNotice({ device: null, online: false, queuedChanges: 3 })).toBe("Working offline · 3 changes and 0 messages queued")
    expect(connectionNotice({ device: null, online: true })).toBeNull()
  })

  it("prioritizes an expired login and waits for connectivity", () => {
    expect(connectionNotice({ device: null, online: false, loginExpired: true })).toContain("when you’re online")
    expect(connectionNotice({ device: null, online: true, loginExpired: true })).toContain("Sign in again to continue")
  })

  it("uses inclusive UTC days for Native rollups", () => {
    expect(usageDays("month", new Date("2026-11-30T23:30:00-02:00"))).toBe(1)
    expect(usageDays("month", new Date("2028-02-29T00:00Z"))).toBe(29)
    expect([usageDays("today"), usageDays("7d"), usageDays("30d")]).toEqual([1, 7, 30])
  })

  it("does not mistake an unknown device for the server", () => {
    const state = { mode: "sync" as const, devices: [{ nodeId: "a", name: "Work", state: "behind" }], conflicts: [] }
    expect(runnerName(state)).toBe("Server")
    expect(runnerName({ ...state, runnerNodeId: "a" })).toBe("Work")
    expect(runnerName({ ...state, runnerNodeId: "b" })).toBe("Remote device")
  })
})
