import { describe, expect, it } from "vitest";
import { planForAgent } from "./tasks.js";

describe("planForAgent", () => {
  it("gives @tags as the paths they are, and leaves the rest of the Markdown alone", () => {
    expect(planForAgent("See @src/my\\_file.ts and @app/\\[id\\]/\\_\\_init\\_\\_.py, not a \\*star\\*")).toBe(
      "See @src/my_file.ts and @app/[id]/__init__.py, not a \\*star\\*",
    );
    expect(planForAgent("mail me@a\\_b.com \n")).toBe("mail me@a\\_b.com");
  });
});
