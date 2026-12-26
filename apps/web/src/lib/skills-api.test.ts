import { afterEach, describe, expect, it, vi } from "vitest"

import { approveSkill, auditPending, createSkill, openSkillsChat, setSkillUsageMode } from "./skills-api"

const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }))

const sent = (fetcher: ReturnType<typeof answer>) => {
  const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
  return { url, method: init.method, body: JSON.parse(init.body as string) as unknown }
}

afterEach(() => vi.unstubAllGlobals())

describe("skills api", () => {
  it("approves the content that was read, and passes the server's refusal on", async () => {
    const fetcher = answer({ error: "The skill changed. Read it again." }, 409)
    vi.stubGlobal("fetch", fetcher)
    await expect(approveSkill("a b", "h1")).rejects.toThrow("The skill changed. Read it again.")
    expect(sent(fetcher)).toEqual({ url: "/api/account/skills/a%20b/approve", method: "POST", body: { contentHash: "h1" } })
  })

  it("leaves an unset trigger and mode out of a new skill", async () => {
    const fetcher = answer({ id: "1", name: "x" }, 201)
    vi.stubGlobal("fetch", fetcher)
    await createSkill({ name: "x", description: "d", body: "b", trigger: null, usageMode: null })
    expect(sent(fetcher).body).toEqual({ name: "x", description: "d", body: "b" })
  })

  it("saves the account's usage mode and opens the skills chat", async () => {
    const mode = answer({ usageMode: "permission" })
    vi.stubGlobal("fetch", mode)
    await expect(setSkillUsageMode("permission")).resolves.toEqual({ usageMode: "permission" })
    expect(sent(mode)).toEqual({ url: "/api/account/skill-usage", method: "PUT", body: { mode: "permission" } })

    const chat = { workspaceHash: "w", projectHash: "p", sessionHash: "s" }
    vi.stubGlobal("fetch", answer(chat))
    await expect(openSkillsChat()).resolves.toEqual(chat)
  })

  it("asks again only while a skill is being audited", () => {
    expect(auditPending([{ auditStatus: "passed" }, { auditStatus: "pending" }])).toBe(true)
    expect(auditPending([{ auditStatus: "flagged" }])).toBe(false)
    expect(auditPending(undefined)).toBe(false)
  })
})
