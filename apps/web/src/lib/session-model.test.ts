import { describe, expect, it } from "vitest";

import type { ChatMessage } from "./chat-messages.js";
import { lastRunModel, pickCliModel } from "./session-model.js";

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const LIST = [SONNET, OPUS];

const turn = (provider: string, model?: string) =>
  ({ role: "assistant", text: "", parts: [], streaming: false, startedAt: null, completedAt: null, provider, ...(model ? { model } : {}) }) as ChatMessage;

describe("pickCliModel", () => {
  it("prefers the session's model over the one another session left on the project", () => {
    expect(pickCliModel([OPUS, SONNET], LIST, true)).toBe(OPUS);
  });

  it("keeps the model when the list failed to load or is only a fallback", () => {
    expect(pickCliModel([OPUS], [], false)).toBe(OPUS);
    expect(pickCliModel([OPUS], ["claude-sonnet-5-5"], false)).toBe(OPUS);
  });

  it("moves on from a model the account's own list no longer has", () => {
    expect(pickCliModel(["claude-opus-4-1", OPUS], LIST, true)).toBe(OPUS);
    expect(pickCliModel(["claude-opus-4-1"], LIST, true)).toBe(SONNET);
  });

  it("matches aliases and context variants to the listed id", () => {
    expect(pickCliModel(["opus[1m]"], LIST, true)).toBe(OPUS);
    expect(pickCliModel([OPUS], [SONNET, `${OPUS}[1m]`], true)).toBe(`${OPUS}[1m]`);
  });

  it("names nothing only when nothing is known", () => {
    expect(pickCliModel([null, undefined], [], false)).toBe("");
  });
});

describe("lastRunModel", () => {
  it("is the harness's own last model, past turns that recorded none", () => {
    expect(lastRunModel([turn("claude", OPUS), turn("codex", "gpt-5"), turn("claude")], "claude")).toBe(OPUS);
    expect(lastRunModel([turn("codex", "gpt-5")], "claude")).toBeNull();
  });
});
