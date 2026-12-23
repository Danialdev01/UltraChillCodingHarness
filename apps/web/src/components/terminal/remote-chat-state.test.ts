import { describe, expect, it } from "vitest"
import type { DomainEvent } from "@ucch/protocol"

import {
  contextShown,
  NO_CHOICE,
  parseChoice,
  pickModel,
  splitTerminalQuote,
  suggestedCommands,
} from "./remote-chat-state"

describe("parseChoice", () => {
  it("reads a stored choice and drops what it does not know", () => {
    expect(parseChoice(JSON.stringify({ provider: "codex", model: "gpt-5", effort: "high" }))).toEqual({
      provider: "codex",
      model: "gpt-5",
      effort: "high",
    })
    expect(parseChoice(JSON.stringify({ provider: "nope", model: 3, effort: "huge" }))).toEqual(NO_CHOICE)
  })

  it("falls back to the model kept before the provider was", () => {
    expect(parseChoice(null, "openai/gpt-4o")).toEqual({ provider: "native", model: "openai/gpt-4o", effort: "off" })
    expect(parseChoice("{broken", null)).toEqual(NO_CHOICE)
  })
})

describe("pickModel", () => {
  it("keeps the pick while the list offers it or has not arrived", () => {
    expect(pickModel("a", ["a", "b"], "b")).toBe("a")
    expect(pickModel("a", [], "b")).toBe("a")
  })

  it("falls back when the pick is gone", () => {
    expect(pickModel("x", ["a", "b"], "b")).toBe("b")
    expect(pickModel(null, ["a", "b"], null)).toBe("a")
    expect(pickModel(null, [], null)).toBe("")
  })
})

describe("splitTerminalQuote", () => {
  it("separates the words from the quoted terminal text", () => {
    expect(splitTerminalQuote("why?\n\nFrom my terminal:\n```\nerror: disk full\n```")).toEqual({
      said: "why?",
      quoted: "error: disk full",
    })
  })

  it("leaves a message without a quote alone", () => {
    expect(splitTerminalQuote("hello")).toEqual({ said: "hello", quoted: null })
  })
})

describe("suggestedCommands", () => {
  it("finds shell blocks, without prompts, at most three", () => {
    const text = "Try:\n```bash\n$ df -h\n```\nor\n```\nls\n```\n```sh\na\n```\n```sh\nb\n```\n```python\nprint(1)\n```"
    expect(suggestedCommands(text)).toEqual(["df -h", "ls", "a"])
  })
})

describe("contextShown", () => {
  const usage = (used: number | null, window: number | null) =>
    ({
      event: {
        type: "context.usage",
        threadId: "00000000-0000-4000-8000-000000000000",
        usedTokens: used,
        windowTokens: window,
        thresholdTokens: null,
        ...(used === null ? { status: "unavailable" } : {}),
      } as unknown as DomainEvent,
    })

  it("prefers the newest reading in the stream", () => {
    expect(contextShown([usage(10, 100), usage(20, null)], { tokens: 5, limit: 200 }, 300)).toEqual({
      tokens: 20,
      limit: 200,
      live: true,
      unknown: false,
      cacheExpiresAt: null,
    })
    expect(contextShown([usage(null, 100)], null, null).unknown).toBe(true)
  })

  it("falls back to the stored reading, then to the model's window", () => {
    expect(contextShown([], { tokens: 5, limit: null }, 300)).toMatchObject({ tokens: 5, limit: 300, live: false })
    expect(contextShown([], null, null)).toMatchObject({ tokens: null, limit: null })
  })
})
