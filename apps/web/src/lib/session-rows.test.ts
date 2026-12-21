import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"

import { qk } from "./query-keys"
import { dropRow, patchSessions, settleRow } from "./session-rows"

const is = (id: string) => (row: { id: string }) => row.id === id
const settled = { state: "settled" as const, baseBranch: "main", mergeCommitSha: null }

describe("settled and deleted sessions in the cached lists", () => {
  it("settles the row in the sidebar's list and the project's, keeping when they were read", () => {
    const client = new QueryClient()
    const workspace = qk.sessions.workspace("w", true)
    client.setQueryData(workspace, { workspaceName: "W", sessions: [{ id: "a" }, { id: "b" }], projects: [] }, { updatedAt: 1000 })
    client.setQueryData(qk.sessions.list("p"), [{ id: "a" }], { updatedAt: 2000 })

    patchSessions(client, settleRow(is("a"), settled))

    expect(client.getQueryData(workspace)).toMatchObject({
      workspaceName: "W",
      sessions: [{ id: "a", settleState: "settled", settleBaseBranch: "main" }, { id: "b" }],
    })
    expect(client.getQueryState(workspace)?.dataUpdatedAt).toBe(1000)
    expect(client.getQueryData(qk.sessions.list("p"))).toMatchObject([{ id: "a", settleState: "settled" }])
  })

  it("marks a failed settle with its conflicts and no settled time", () => {
    const update = settleRow(is("a"), { ...settled, state: "failed", conflicts: ["x.ts"], error: "conflict" })
    expect(update([{ id: "a" }])).toMatchObject([
      { settleState: "failed", settleConflicts: ["x.ts"], settleError: "conflict", settledAt: null },
    ])
  })

  it("drops a deleted row and leaves lists without it untouched", () => {
    const data = { sessions: [{ id: "a" }, { id: "b" }] }
    expect(dropRow(is("a"))(data)).toEqual({ sessions: [{ id: "b" }] })
    expect(dropRow(is("z"))(data)).toBe(data)
    expect(dropRow(is("a"))(undefined)).toBeUndefined()
  })
})
