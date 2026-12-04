import { describe, expect, it } from "vitest"
import { defaultModelAmong } from "./session-defaults"

describe("defaultModelAmong", () => {
  it("finds the model as listed, or under whichever key carries it", () => {
    const models = [{ id: "@0b9c2f1e-1111-4222-8333-444455556666/openai/gpt-5" }, { id: "anthropic/claude-x" }]
    expect(defaultModelAmong("anthropic/claude-x", models)).toBe("anthropic/claude-x")
    expect(defaultModelAmong("openai/gpt-5", models)).toBe("@0b9c2f1e-1111-4222-8333-444455556666/openai/gpt-5")
  })

  it("is null with nothing named, or a model the list does not carry", () => {
    expect(defaultModelAmong(null, [{ id: "a" }])).toBeNull()
    expect(defaultModelAmong("gone", [{ id: "a" }])).toBeNull()
  })
})
