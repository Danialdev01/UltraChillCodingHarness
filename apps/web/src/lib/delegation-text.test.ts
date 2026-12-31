import { describe, expect, it } from "vitest"

import { sessionStatus } from "./delegation-text"

const base = { kind: "session" as const, machine: "thinkpad", online: true, message: null, files: 0, branch: null }

describe("a session on a person's computer, in words", () => {
  it("tells waiting for the person from waiting for the computer", () => {
    expect(sessionStatus({ ...base, state: "waiting_consent" })).toMatchObject({ tone: "wait", open: true })
    expect(sessionStatus({ ...base, state: "waiting_consent" }).text).toContain("allow it on thinkpad")
    expect(sessionStatus({ ...base, state: "requested", online: false }).text).toBe("Starts when thinkpad is back online.")
    expect(sessionStatus({ ...base, state: "running", online: false }).text).toContain("may still be working")
  })
  it("says where the changes are, and why it did not run", () => {
    expect(sessionStatus({ ...base, state: "done", files: 2, branch: "ucch/abc" }).text).toBe("Finished on thinkpad. 2 changed files are on the branch ucch/abc.")
    expect(sessionStatus({ ...base, state: "done" }).text).toBe("Finished on thinkpad. It changed no files.")
    expect(sessionStatus({ ...base, state: "refused", message: "that computer does not take work." })).toEqual({ text: "thinkpad did not run this: that computer does not take work.", tone: "bad", open: false })
  })
  it("in the project's own folder, brings nothing back and says that messages wait", () => {
    const place = { ...base, kind: "place" as const }
    expect(sessionStatus({ ...place, state: "running" })).toEqual({ text: "Runs on thinkpad.", tone: "quiet", open: true })
    expect(sessionStatus({ ...place, state: "running", online: false }).text).toBe("thinkpad is offline. Messages you send wait until it is back.")
    expect(sessionStatus({ ...place, state: "done" }).text).toBe("Runs on thinkpad.")
  })
})
