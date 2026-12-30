import { describe, expect, it } from "vitest";
import { commitMessagePrompt, parseCommitMessage } from "./git-routes.js";

describe("parseCommitMessage", () => {
  it("reads the labelled shape", () => {
    const parsed = parseCommitMessage("SUMMARY: Add a brain button to the commit form\nDESCRIPTION:\n- Drafts the message\n- Uses the summary agent");
    expect(parsed).toEqual({
      summary: "Add a brain button to the commit form",
      description: "- Drafts the message\n- Uses the summary agent",
    });
  });

  it("drops fences, quotes and a trailing period", () => {
    const parsed = parseCommitMessage('```\nSUMMARY: "Fix the sidebar."\nDESCRIPTION:\n```');
    expect(parsed).toEqual({ summary: "Fix the sidebar", description: "" });
  });

  it("falls back to first line and body without labels", () => {
    expect(parseCommitMessage("Fix login\n\nThe cookie was not sent.")).toEqual({
      summary: "Fix login",
      description: "The cookie was not sent.",
    });
  });
});

describe("commitMessagePrompt", () => {
  it("includes the stat, diff and untracked files", () => {
    const prompt = commitMessagePrompt(
      { staged: false, stat: "a.ts | 2 +-", patch: "diff --git a/a.ts b/a.ts", truncated: true, untracked: ["new.ts"] },
      "main",
    );
    expect(prompt).toContain("Branch: main");
    expect(prompt).toContain("Nothing is staged");
    expect(prompt).toContain("new.ts");
    expect(prompt).toContain("[diff cut short]");
  });

  it("says when only part of the change is shown, and only then", () => {
    const preview = { staged: true, stat: "a.ts | +1 -0", patch: "diff --git a/a.ts b/a.ts", untracked: [] };
    const partial = commitMessagePrompt({ ...preview, truncated: true }, "main");
    expect(partial).toContain("only part of the changes");
    expect(partial).toContain("whole commit");
    const whole = commitMessagePrompt({ ...preview, truncated: false }, "main");
    expect(whole).not.toContain("only part of the changes");
    expect(whole).not.toContain("[diff cut short]");
  });
});
