import { describe, expect, it } from "vitest"

import { describePlace, serverOf, workPlace, type WorkspaceServers } from "./project-server"

const main = { id: "local", name: "Main", local: true, online: true }
const worker = { id: "w", name: "worker-2", local: false, online: false }
const servers: WorkspaceServers = { home: "local", servers: [main, worker], projects: { p2: "w" }, sessions: { s1: "w" } }

describe("serverOf", () => {
  it("reads a session's own server, then its project's, then the workspace's", () => {
    expect(serverOf(servers, "p1", "s1")).toBe(worker)
    expect(serverOf(servers, "p2", "s9")).toBe(worker)
    expect(serverOf(servers, "p1", "s9")).toBe(main)
  })
  it("says that an agent goes on there, for the placement it belongs to only", () => {
    expect(serverOf({ ...servers, waiting: ["s1"] }, "p1", "s1")).toMatchObject({ name: "worker-2", reconnecting: true })
    expect(serverOf({ ...servers, waiting: ["s1"] }, "p2", "s9")).toBe(worker)
    expect(serverOf({ ...servers, waiting: ["p2"] }, "p2", "s9")).toMatchObject({ reconnecting: true })
    const alone: WorkspaceServers = { home: "w", servers: [worker], projects: {}, sessions: {}, waiting: ["ws"] }
    expect(serverOf(alone, "p1", "s1")).toMatchObject({ name: "worker-2", reconnecting: true })
    expect(serverOf({ ...alone, waiting: [] }, "p1", "s1")).toBeNull()
  })
  it("names nothing while there is one server", () => {
    expect(serverOf({ ...servers, servers: [main] }, "p1")).toBeNull()
    expect(serverOf(undefined, "p1")).toBeNull()
  })
})

describe("workPlace", () => {
  const laptop = { id: "pc", name: "archlinux", local: false, online: true }
  const all: WorkspaceServers = { ...servers, computers: [laptop], onComputers: { p3: "pc", s3: "pc" } }

  it("names the computer of a project or of one session on it", () => {
    expect(workPlace(all, { id: "p3", mode: "native" }, "s9", true)).toEqual({ kind: "computer", label: "archlinux", online: true, reconnecting: false, synced: false })
    expect(workPlace(all, { id: "p1", mode: "sync" }, "s3", true)).toMatchObject({ kind: "computer", label: "archlinux", synced: true })
    expect(workPlace({ ...all, computers: [{ ...laptop, online: false }] }, { id: "p3" }, undefined, true).online).toBe(false)
  })
  it("knows a computer's project before the server has answered, and does not guess whether it is online", () => {
    expect(workPlace(undefined, { id: "p3", mode: "native", homeNodeName: "archlinux" }, undefined, true)).toMatchObject({ kind: "computer", label: "archlinux", online: null })
  })
  it("names the server, the only one too, and says Cloud until it is known", () => {
    expect(workPlace({ ...servers, servers: [main] }, { id: "p1" }, undefined, true)).toMatchObject({ kind: "cloud", label: "Main", online: true })
    expect(workPlace(undefined, { id: "p1" }, undefined, true)).toMatchObject({ kind: "cloud", label: "Cloud", online: null })
    expect(workPlace(servers, { id: "p1" }, "s1", true)).toMatchObject({ label: "worker-2" })
    expect(workPlace(servers, { id: "p2" }, undefined, true)).toMatchObject({ label: "worker-2", online: false })
  })
  it("is offline while this window cannot reach the lead server", () => {
    const lost = workPlace(all, { id: "p1" }, undefined, false)
    expect(lost.online).toBe(false)
    expect(workPlace(all, { id: "p3" }, undefined, false).online).toBe(false)
    expect(describePlace(lost)).toContain("cannot reach the lead server")
  })
})
