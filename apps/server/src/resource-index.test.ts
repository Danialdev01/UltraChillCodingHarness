import { describe, expect, it } from "vitest";
import { snippetOf, typeOfDocument } from "./resource-index.js";

describe("typeOfDocument", () => {
  it("names the Office and text types the preview allow-list leaves out", () => {
    expect(typeOfDocument("Finance/budget.XLSX")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(typeOfDocument("notes.md")).toBe("text/markdown");
    expect(typeOfDocument("a.pdf")).toBe("application/pdf");
  });

  it("falls back to octet-stream for unknown and extensionless files", () => {
    expect(typeOfDocument("Makefile")).toBe("application/octet-stream");
    expect(typeOfDocument("image.raw")).toBe("application/octet-stream");
  });
});

describe("snippetOf", () => {
  const text = `${"lorem ".repeat(80)}The 2026 revenue target is 4.2M.\n\n${"ipsum ".repeat(80)}`;

  it("centres on the earliest match, on one line, marking what is cut", () => {
    const snippet = snippetOf(text, ["target", "revenue"], 40);
    expect(snippet).toContain("2026 revenue target");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).not.toContain("\n");
    expect(snippet.length).toBeLessThanOrEqual(82);
  });

  it("matches without regard to case", () => {
    expect(snippetOf("Quarterly REVENUE grew", ["revenue"])).toBe("Quarterly REVENUE grew");
  });

  it("gives the start of the text when nothing matches", () => {
    expect(snippetOf(text, ["absent"], 10)).toBe("lorem lorem lorem lo…");
  });
});
