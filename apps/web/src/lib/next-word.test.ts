import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWordModel, guessWord, learnable, readRecentPrompts, rememberPrompt, withRecentPrompt } from "./next-word";

const model = buildWordModel(["Run the tests and fix it", "run the tests again", "please run the tests now", "fix the composer", "tolong betulkan butang itu", "tolong betulkan butang ini"]);

describe("guessWord", () => {
  it("says what usually follows", () => {
    expect(guessWord(model, "run the ")).toBe("tests");
    expect(guessWord(model, "Tolong betulkan ")).toBe("butang");
  });
  it("adds the space when the word is whole", () => expect(guessWord(model, "run the")).toBe(" tests"));
  it("finishes a word begun", () => {
    expect(guessWord(model, "run the te")).toBe("sts");
    expect(guessWord(model, "but")).toBe("ang");
  });
  it("is silent when unsure, at a new sentence and after code", () => {
    expect(guessWord(model, "tolong betulkan butang ")).toBe("");
    expect(guessWord(model, "zebra ")).toBe("");
    expect(guessWord(model, "run the. ")).toBe("");
    expect(guessWord(model, "src/the")).toBe("");
    expect(guessWord(model, "")).toBe("");
  });
});

describe("what is kept", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("cuts out code, links and tokens", () => {
    expect(learnable("use sk-or-v1-abc123 at https://x.dev and `secret` please")).toBe("use\nat\nand\nplease");
  });
  it("keeps the newest 500, each once", () => {
    let all: string[] = [];
    for (let i = 0; i < 510; i++) all = withRecentPrompt(all, `ask ${"a".repeat(i + 1)}`);
    expect(all).toHaveLength(500);
    expect(withRecentPrompt(all, all[0]!)).toHaveLength(500);
  });
  it("is kept per person", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    rememberPrompt("a", "hello there");
    expect(readRecentPrompts("a")).toEqual(["hello there"]);
    expect(readRecentPrompts("b")).toEqual([]);
  });
});
