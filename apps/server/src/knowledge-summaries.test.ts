import { describe, expect, it } from "vitest";
import { cleanLine, firstSentence } from "./knowledge-summaries.js";
import { snippetOf, typeOfDocument } from "./resource-index.js";

describe("firstSentence", () => {
  it("leads with a heading, then the first sentence", () => {
    expect(firstSentence("# Budget 2026\n\nThe yearly revenue target is 12 million euros. Marketing gets 1.2M.")).toBe(
      "Budget 2026: The yearly revenue target is 12 million euros.",
    );
  });

  it("skips page markers and cuts long text at a word", () => {
    const line = firstSentence(`--- Page 1 ---\n${"word ".repeat(80)}`);
    expect(line.length).toBeLessThanOrEqual(160);
    expect(line.endsWith("…")).toBe(true);
    expect(line).not.toContain("Page 1");
  });
});

describe("cleanLine", () => {
  it("strips labels, quotes and Markdown", () => {
    expect(cleanLine('Description: "**Q3** board minutes"\n')).toBe("Q3 board minutes");
  });
});

describe("resource index helpers", () => {
  it("names document types the preview list does not", () => {
    expect(typeOfDocument("a/b/Report.DOCX")).toContain("wordprocessingml");
    expect(typeOfDocument("Makefile")).toBe("application/octet-stream");
  });

  it("finds the words around the first match", () => {
    expect(snippetOf("alpha beta gamma delta", ["gamma"], 6)).toBe("… beta gamma …");
  });
});
