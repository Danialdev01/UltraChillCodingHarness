import { describe, expect, it } from "vitest";
import {
  locateFix,
  looksMalay,
  moveMarks,
  resolveMarks,
  sentencesOf,
  skippedRanges,
  wordCount,
  type WritingMark,
} from "./writing-ranges";

const mark = (text: string, wrong: string, fix: string, source: WritingMark["source"] = "browser"): WritingMark => {
  const from = text.indexOf(wrong);
  return { from, to: from + wrong.length, wrong, suggestions: [fix], reason: "", source };
};
const none = new Set<string>();

describe("sentencesOf", () => {
  it("splits at full stops and lines, keeping where each stands", () => {
    const text = "Fix it.  Then run!\n\n  next one";
    const found = sentencesOf(text);
    expect(found.map((s) => s.text)).toEqual(["Fix it.", "Then run!", "next one"]);
    for (const s of found) expect(text.slice(s.from, s.to)).toBe(s.text);
  });

  it("does not split inside a file name", () => {
    expect(sentencesOf("open src/app.ts now")).toHaveLength(1);
  });
});

describe("skippedRanges", () => {
  const skipped = (text: string) => skippedRanges(text).map((r) => text.slice(r.from, r.to));
  it("skips code, links, paths, mentions and names spelled as code", () => {
    expect(skipped("see `teh` at https://x.dev/teh in src/teh.ts @teh $skill #12 myTeh teh_x API v2 --flg")).toEqual([
      "`teh`", "https://x.dev/teh", "src/teh.ts", "@teh", "$skill", "#12", "myTeh", "teh_x", "API", "v2", "--flg",
    ]);
  });
  it("skips a code block that is still open", () => {
    expect(skipped("look\n```\nteh")).toContain("```\nteh");
  });
  it("leaves ordinary words, hyphens and apostrophes", () => {
    expect(skipped("Don't re-run (the well-known) tests, I said.")).toEqual([]);
  });
  it("does not count skipped words", () => {
    expect(wordCount("fix src/a.ts and `b c` now")).toBe(3);
  });
});

describe("looksMalay", () => {
  it.each(["Tolong betulkan butang muat naik", "fix butang ni please", "can you paparkan the list", "menyelesaikan masalah"])("%s", (text) =>
    expect(looksMalay(text)).toBe(true),
  );
  it.each(["Fix the main air conditioning page", "please fix teh upload buton", "rename `yang` to x", "take the persistent token", "different terms permit"])("not %s", (text) =>
    expect(looksMalay(text)).toBe(false),
  );
});

describe("moveMarks", () => {
  const before = "fix teh thing and recieve it";
  const marks = [mark(before, "teh", "the"), mark(before, "recieve", "receive")];
  const left = (after: string) => moveMarks(marks, before, after).map((m) => [after.slice(m.from, m.to), m.wrong]);
  it("shifts what follows an edit", () => {
    expect(left("fix teh big thing and recieve it")).toEqual([["teh", "teh"], ["recieve", "recieve"]]);
  });
  it("drops the mark that was edited", () => {
    expect(left("fix the thing and recieve it")).toEqual([["recieve", "recieve"]]);
    expect(left("fix tehy thing and recieve it")).toEqual([["recieve", "recieve"]]);
  });
});

describe("resolveMarks", () => {
  it("prefers the model where both mark the same words", () => {
    const text = "it have teh bug";
    const known = (source: string) => (source === "ai" ? [mark(text, "have teh", "has the", "ai")] : [mark(text, "teh", "tea")]);
    expect(resolveMarks(text, known, [], none).map((m) => m.suggestions[0])).toEqual(["has the"]);
  });
  it("keeps what stood until the sentence is answered again", () => {
    const text = "Done. fix teh x";
    const standing = [mark(text, "teh", "the")];
    expect(resolveMarks(text, () => undefined, standing, none)).toHaveLength(1);
    expect(resolveMarks(text, () => [], standing, none)).toEqual([]);
  });
  it("leaves out ignored words and code", () => {
    const text = "fix ucchy in `teh`";
    const known = () => [mark(text, "ucchy", "itchy"), mark(text, "teh", "the")];
    expect(resolveMarks(text, known, [], new Set(["ucchy"]))).toEqual([]);
  });
});

it("finds a fix as whole words only", () => {
  expect(locateFix("a cat has a hat", { wrong: "a", suggestion: "the", reason: "" }).map((m) => m.from)).toEqual([0, 10]);
});
