import { describe, expect, it } from "vitest"
import { DelegationState } from "@ucch/protocol"

import { movePlaces } from "./move-places"
import { leaveStatus, sessionAt } from "./session-leave"

const base = { machine: "thinkpad", nodeId: "n1", online: true, waitsForTurn: false, message: null, can: [], lost: false }

describe("a session that moves, in words", () => {
  it("says what it waits for", () => {
    expect(leaveStatus({ ...base, state: "requested", waitsForTurn: true })?.text).toBe("Moves to thinkpad when this turn ends.")
    expect(leaveStatus({ ...base, state: "sending", online: false })?.text).toBe("Goes on sending to thinkpad when thinkpad is back online.")
    expect(leaveStatus({ ...base, state: "sending", online: false, machine: "the cloud server", nodeId: null })?.text).toBe("Goes on sending to the cloud server when this computer is connected again.")
    expect(leaveStatus({ ...base, state: "waiting_consent" })?.text).toContain("Allow the move in UCCH on thinkpad")
  })
  it("has a message box only while the other side cannot have it", () => {
    const readOnly = DelegationState.options.filter((state) => leaveStatus({ ...base, state })?.readOnly)
    expect(readOnly.toSorted()).toEqual(["active", "committing", "source_sealed"])
    expect(leaveStatus({ ...base, state: "failed", lost: true })).toMatchObject({ readOnly: true, open: false })
  })
  it("tells an answer that is late from a handover that is on its way", () => {
    expect(leaveStatus({ ...base, state: "committing" })?.text).toBe("Handing over to thinkpad.")
    expect(leaveStatus({ ...base, state: "committing", can: ["copy"] })?.text).toContain("may have taken over")
  })
  it("says why it did not go, and nothing when it was stopped", () => {
    expect(leaveStatus({ ...base, state: "refused", message: "the disk there is full" })).toEqual({ text: "This session was not moved. The disk there is full.", tone: "bad", open: false, readOnly: false })
    expect(leaveStatus({ ...base, state: "cancelled" })).toBeNull()
    expect(leaveStatus({ ...base, state: "expired" })?.text).toBe("This session was not moved. thinkpad did not take it.")
  })
})

it("reads a session's address, and nothing else", () => {
  expect(sessionAt("/ws1/p/pr1/se1")).toEqual({ project: "pr1", session: "se1" })
  for (const bad of [null, "/", "/ws1/p/pr1", "https://x.example/ws1/p/pr1/se1", "/ws1/p/pr1/se1?x"]) expect(sessionAt(bad)).toBeNull()
})

describe("where a session can go", () => {
  const machines = [{ id: "n1", name: "thinkpad", online: false, blocked: null }]
  const servers = [{ id: "local", name: "main", online: true, blocked: null }, { id: "vps", name: "vps", online: true, blocked: "it is full" }]
  const leave = { machines, refusal: null, move: null }
  const move = { server: { id: "local", name: "main" } as never, canMove: true, refusal: null, progress: null }
  it("lists computers and servers together, without the one it is on", () => {
    expect(movePlaces(leave, move, servers)).toMatchObject({ places: [{ key: "computer:n1", kind: "computer" }, { key: "server:vps", kind: "server", blocked: "it is full" }], stopped: null })
    expect(movePlaces({ ...leave, machines: [{ id: "cloud", name: "The cloud", online: true, blocked: null }] }, null, [])).toMatchObject({ places: [{ kind: "cloud" }] })
  })
  it("keeps one kind when the other is refused, and says why when nothing is left", () => {
    expect(movePlaces({ ...leave, refusal: "Not yours." }, move, servers).places).toHaveLength(1)
    expect(movePlaces({ ...leave, refusal: "Not yours." }, null, [])).toEqual({ places: [], stopped: "Not yours." })
    expect(movePlaces({ ...leave, machines: [] }, null, []).stopped).toContain("nowhere to move it")
  })
  it("starts no second move, and none from a copy that is left behind", () => {
    const on = (state: string, more = {}) => movePlaces({ ...leave, move: { ...base, id: "m", path: null, copiedTo: null, state, ...more } as never }, move, servers)
    expect(on("sending").stopped).toContain("already being moved")
    expect(on("active").stopped).toContain("on thinkpad now")
    expect(on("failed", { lost: true }).stopped).toContain("Make a copy")
    expect(on("cancelled").places).toHaveLength(2)
    expect(movePlaces(leave, { ...move, progress: { phase: "copy", message: "", targetNodeId: "vps" } }, servers).stopped).toContain("already being moved")
  })
})
