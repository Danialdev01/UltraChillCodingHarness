import { describe, expect, it } from "vitest"

import { serverOf, type WorkspaceServers } from "./project-server"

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
