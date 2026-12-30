import { describe, expect, it } from "vitest"
import type { EnvVar } from "@/lib/env-api"
import { envQueryOf, envVarProblem, insertEnvMention, matchEnvVars, matchesEnvEntry, openEnvList } from "@/lib/env-mention"
import { mentionAt } from "@/lib/file-mention"

const variable = (name: string, tags: string[] = []): EnvVar => ({ id: name, name, tags, url: null, createdAt: "", updatedAt: "" })
const vars = [variable("STRIPE_KEY", ["billing"]), variable("ELEVENTLABS-KEY"), variable("KEY_ID")]

describe("environment variables in the @ menu", () => {
  it("opens the list and completes the reference", () => {
    const at = mentionAt("use @env", 8)!
    expect(matchesEnvEntry(at.query)).toBe(true)
    const opened = openEnvList("use @env", at, 8)
    expect(opened).toEqual({ text: "use @{ENV-", caret: 10 })
    const inside = mentionAt(opened.text, opened.caret)!
    expect(envQueryOf(inside)).toBe("")
    expect(insertEnvMention(opened.text, inside, opened.caret, "STRIPE_KEY")).toEqual({ text: "use @{ENV-STRIPE_KEY} ", caret: 22 })
  })

  it("keeps what follows, without a second brace", () => {
    const text = "@{ENV-STR} now"
    const mention = mentionAt(text, 9)!
    expect(insertEnvMention(text, mention, 9, "STRIPE_KEY").text).toBe("@{ENV-STRIPE_KEY} now")
  })

  it("closes once the reference is whole, and leaves files alone", () => {
    expect(mentionAt("@{ENV-A}", 8)).toBeNull()
    expect(envQueryOf({ start: 0, query: "src/env" })).toBeNull()
    expect(matchesEnvEntry("src")).toBe(false)
  })

  it("finds by name first, then tag", () => {
    expect(matchEnvVars(vars, "key").map((v) => v.name)).toEqual(["KEY_ID", "STRIPE_KEY", "ELEVENTLABS-KEY"])
    expect(matchEnvVars(vars, "bill").map((v) => v.name)).toEqual(["STRIPE_KEY"])
  })

  it("says why a name cannot be used", () => {
    expect(envVarProblem(vars[1]!, vars)).toBeNull()
    expect(envVarProblem(variable("My key"), vars)).toContain("Rename")
    expect(envVarProblem(vars[0]!, [...vars, variable("STRIPE_KEY")])).toContain("two")
  })
})
