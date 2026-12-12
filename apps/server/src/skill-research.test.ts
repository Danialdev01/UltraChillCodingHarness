import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ResearchRequest, inScratchDir, researchPrompt } from "./skill-research.js";

describe("skill scout", () => {
  it("carries the conversation, the skills already kept, and whether it may browse", () => {
    const prompt = researchPrompt(
      [{ role: "user", text: "skills for Laravel?" }, { role: "assistant", text: "Two ideas." }, { role: "user", text: "draft the first" }],
      [{ name: "pr-writer", description: "Use when writing a PR." }],
      true,
    );
    expect(prompt).toContain("- pr-writer: Use when writing a PR.");
    expect(prompt).toContain("<person>\nskills for Laravel?\n</person>");
    expect(prompt).toContain("<you>\nTwo ideas.\n</you>");
    expect(prompt).toContain("Research on the web");
    expect(researchPrompt([{ role: "user", text: "hi" }], [], false)).toContain("cannot browse the web");
  });

  it("refuses a conversation that does not end with the person", () => {
    expect(ResearchRequest.safeParse({ messages: [{ role: "assistant", text: "hello" }] }).success).toBe(false);
    expect(ResearchRequest.safeParse({ messages: [] }).success).toBe(false);
    expect(ResearchRequest.safeParse({ messages: [{ role: "user", text: "find skills" }] }).success).toBe(true);
  });

  it("answers in an empty directory that is gone afterwards, even on failure", async () => {
    let seen = "";
    await expect(inScratchDir(async (cwd) => {
      seen = cwd;
      expect(existsSync(cwd)).toBe(true);
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(existsSync(seen)).toBe(false);
  });
});
