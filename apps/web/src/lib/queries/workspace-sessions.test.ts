import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { qk } from "../query-keys"
import type { SidebarSession } from "../session-sidebar"
import { fetchWorkspaceSessions, heardTurn, resumeOrRefresh, savedMode, SESSIONS_POLL_MS } from "./workspace-sessions"

const WS = "w"
const list = (over: Partial<SidebarSession> = {}) => ({ workspaceName: null, sessions: [{ id: "t", status: "idle", ...over }], projects: [] })
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** A request that is never answered, and ends only when it is given up on. */
const never = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("the session list", () => {
  it("gets past a request that is never answered", async () => {
    const fetched = vi.fn((_url: string, init?: RequestInit) => (fetched.mock.calls.length <= 1 ? never(init) : Promise.resolve(reply(list()))))
    vi.stubGlobal("fetch", fetched)
    const client = new QueryClient({ defaultOptions: { queries: { retry: 1 } } })
    const observer = new QueryObserver(client, {
      queryKey: qk.sessions.workspace(WS, true),
      queryFn: () => fetchWorkspaceSessions(WS, true),
      refetchInterval: SESSIONS_POLL_MS,
      refetchIntervalInBackground: true,
    })
    const stop = observer.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS + 5_000)
    expect(observer.getCurrentResult().data?.sessions).toHaveLength(1)
    stop()
    client.clear()
  })
})

describe("heardTurn", () => {
  it("dates what the socket said by this computer's clock, as the list's reading is", () => {
    vi.setSystemTime(10_000)
    const event = { type: "project.activity", projectId: "p", threadId: "t", state: "paused" } as const
    // The server's clock runs five minutes ahead.
    expect(heardTurn({ seq: null, event, receivedAt: 310_000 })).toEqual({ threadId: "t", state: "paused", at: 10_000 })
    expect(heardTurn({ seq: null, event: { type: "resource.changed", projectId: "p", resource: "sessions" }, receivedAt: 1 })).toBeNull()
  })
})

describe("resumeOrRefresh", () => {
  const target = { projectHash: "h", threadId: "t", workspaceId: WS }
  const stub = (resume: Response, sessions: unknown) =>
    vi.stubGlobal("fetch", async (url: string) => (url.endsWith("/resume-now") ? resume : reply(sessions)))

  it("resumes what is paused", async () => {
    stub(reply({ ok: true }), list())
    expect(await resumeOrRefresh(new QueryClient(), target)).toBe("resumed")
  })

  it("reads the list again when nothing is paused any more, and says so without an error", async () => {
    stub(reply({ error: "you have no paused turn in this session" }, 409), list())
    const client = new QueryClient()
    client.setQueryData(qk.sessions.workspace(WS, true), list({ status: "paused" }))
    expect(await resumeOrRefresh(client, target)).toBe("over")
    expect(client.getQueryData(qk.sessions.workspace(WS, true))).toMatchObject({ sessions: [{ status: "idle" }] })
    client.clear()
  })

  it("still explains a pause that is there but not this person's to end", async () => {
    stub(reply({ error: "you have no paused turn in this session" }, 409), list({ status: "paused" }))
    await expect(resumeOrRefresh(new QueryClient(), target)).rejects.toThrow("Only the person who started this turn")
  })

  it("passes any other failure on", async () => {
    stub(reply({ error: "you cannot resume this session" }, 403), list())
    await expect(resumeOrRefresh(new QueryClient(), target)).rejects.toThrow("you cannot resume this session")
  })
})

describe("savedMode", () => {
  it("reads the old Projects tab as Sessions, and nothing it does not know", () => {
    expect(["projects", "sessions", "orchestrator"].map(savedMode)).toEqual(["sessions", "sessions", "orchestrator"])
    expect([null, undefined, "", "tasks", 1].map(savedMode)).toEqual([null, null, null, null, null])
  })
})
