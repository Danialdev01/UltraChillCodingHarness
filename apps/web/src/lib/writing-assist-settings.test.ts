import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_WRITING_ASSIST, ignoreWord, parseWritingAssist, readIgnoredWords } from "./writing-assist-settings";

afterEach(() => vi.unstubAllGlobals());

it("is all on until switched off, and survives a broken value", () => {
  expect(parseWritingAssist(null)).toEqual(DEFAULT_WRITING_ASSIST);
  expect(parseWritingAssist("{oops")).toEqual(DEFAULT_WRITING_ASSIST);
  expect(parseWritingAssist('{"grammar":false}')).toEqual({ grammar: false, nextWord: true, nextPrompt: true });
});

it("remembers ignored words in lower case, once", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
  ignoreWord("Ucch");
  ignoreWord("ucch");
  expect(readIgnoredWords()).toEqual(["ucch"]);
});
