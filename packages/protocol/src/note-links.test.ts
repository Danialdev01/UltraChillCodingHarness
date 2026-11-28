import { describe, expect, it } from "vitest";
import { noteOutline, tagsIn } from "./note-links.js";
import { noteText } from "./note-text.js";

const p = (...content: unknown[]) => ({ type: "paragraph", content });
const t = (text: string, marks?: { type: string }[]) => ({ type: "text", text, ...(marks ? { marks } : {}) });
const wiki = (title: string, noteId: string | null = null) => ({ type: "wikiLink", attrs: { title, noteId } });

describe("noteOutline", () => {
  it("reads wiki links, page blocks and tags, each once", () => {
    const doc = {
      type: "doc" as const,
      content: [
        p(t("See "), wiki("Yearly targets"), t(" and "), wiki("yearly targets"), t(" #Finance #finance/2026")),
        { type: "pageLink", attrs: { noteId: "11111111-1111-1111-1111-111111111111" } },
        p(wiki("Board", "22222222-2222-2222-2222-222222222222")),
      ],
    };
    const outline = noteOutline(doc);
    expect(outline.links).toEqual([
      { kind: "wiki", targetId: null, targetTitle: "Yearly targets" },
      { kind: "page", targetId: "11111111-1111-1111-1111-111111111111", targetTitle: "" },
      { kind: "wiki", targetId: "22222222-2222-2222-2222-222222222222", targetTitle: "Board" },
    ]);
    expect(outline.tags).toEqual(["finance", "finance/2026"]);
  });

  it("ignores tags in code, links and code blocks", () => {
    const doc = {
      type: "doc" as const,
      content: [
        p(t("#include", [{ type: "code" }]), t(" see #ok")),
        { type: "codeBlock", content: [t("#notatag")] },
        p(t("#anchor", [{ type: "link" }])),
      ],
    };
    expect(noteOutline(doc).tags).toEqual(["ok"]);
  });
});

describe("tagsIn", () => {
  it("needs a space or line start before the #, and a letter after it", () => {
    expect(tagsIn("a#b #1 #q3-plan (#meeting) end#x #trail/")).toEqual(["q3-plan", "meeting", "trail"]);
  });
});

describe("noteText with wiki links", () => {
  it("keeps a link's title in the sentence", () => {
    expect(noteText({ type: "doc", content: [p(t("See "), wiki("Targets"), t(" now"))] })).toBe("See Targets now");
  });
});
