import { describe, expect, it } from "vitest";
import { markdownToNote, wikiLinks } from "./note-markdown.js";
import { noteToMarkdown } from "./agent-notes.js";

describe("wiki links in Markdown", () => {
  it("reads [[links]] into link nodes, keeping the text around them", () => {
    expect(wikiLinks("See [[Yearly targets]] and [[Board|the board]].")).toEqual([
      { type: "text", text: "See " },
      { type: "wikiLink", attrs: { noteId: null, title: "Yearly targets" } },
      { type: "text", text: " and " },
      { type: "wikiLink", attrs: { noteId: null, title: "Board" } },
      { type: "text", text: "." },
    ]);
  });

  it("round-trips through the agents' Markdown", () => {
    const doc = markdownToNote("Goal is in [[Targets]], **bold** stays.");
    expect(noteToMarkdown(doc)).toBe("Goal is in [[Targets]], **bold** stays.");
  });

  it("uses the target's current title when it is known", () => {
    const doc = {
      type: "doc" as const,
      content: [{ type: "paragraph", content: [{ type: "wikiLink", attrs: { noteId: "n1", title: "Old" } }] }],
    };
    expect(noteToMarkdown(doc, (id) => (id === "n1" ? { href: "x.md", title: "New" } : null))).toBe("[[New]]");
  });
});
