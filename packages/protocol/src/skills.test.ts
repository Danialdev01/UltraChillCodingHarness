import { describe, expect, it } from "vitest";
import { parseSkillMd, skillCatalog, skillCatalogUpdate, skillSlug, USE_SKILL_TOOL } from "./skills.js";

describe("skillCatalog", () => {
  it("is null when nothing is enabled, so the turn carries nothing", () => {
    expect(skillCatalog([])).toBeNull();
  });

  it("lists one line per skill, by name, whatever order they came in", () => {
    const a = skillCatalog([
      { name: "review", description: "Use when reviewing a diff" },
      { name: "commit", description: "Use when writing\na commit message" },
    ]);
    const b = skillCatalog([
      { name: "commit", description: "Use when writing\na commit message" },
      { name: "review", description: "Use when reviewing a diff" },
    ]);
    expect(a).toBe(b);
    expect(a).toContain(USE_SKILL_TOOL);
    const lines = a!.split("\n").filter((line) => line.startsWith("- "));
    // A newline in a description cannot forge a second line.
    expect(lines).toEqual(["- commit: Use when writing a commit message", "- review: Use when reviewing a diff"]);
  });
});

describe("skillCatalogUpdate", () => {
  const one = skillCatalog([{ name: "commit", description: "Use for commits" }]);
  const two = skillCatalog([
    { name: "commit", description: "Use for commits" },
    { name: "review", description: "Use for reviews" },
  ]);

  it("says nothing when nothing changed", () => {
    expect(skillCatalogUpdate(one, one)).toBeNull();
    expect(skillCatalogUpdate(null, null)).toBeNull();
  });

  it("names the skills added and removed", () => {
    const added = skillCatalogUpdate(one, two)!;
    expect(added).toContain("+ review: Use for reviews");
    expect(added).not.toContain("commit");
    const removed = skillCatalogUpdate(two, null)!;
    expect(removed).toContain("- commit: Use for commits");
    expect(removed).toContain("- review: Use for reviews");
  });
});

describe("parseSkillMd", () => {
  it("reads name and description from the frontmatter and keeps the rest as the body", () => {
    const parsed = parseSkillMd('---\nname: "pdf-tools"\ndescription: Use when working with PDFs\nlicense: MIT\n---\n\n# PDFs\n\nDo it well.\n');
    expect(parsed).toEqual({ name: "pdf-tools", description: "Use when working with PDFs", body: "# PDFs\n\nDo it well." });
  });

  it("reads a file with no frontmatter as all body", () => {
    expect(parseSkillMd("# Just text\r\n")).toEqual({ name: null, description: null, body: "# Just text" });
  });
});

describe("skillSlug", () => {
  it("makes a valid name from free text", () => {
    expect(skillSlug("  Commit Messages!! ")).toBe("commit-messages");
    expect(skillSlug("x".repeat(80))).toHaveLength(48);
  });
});
