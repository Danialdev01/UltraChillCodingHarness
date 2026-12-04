import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DESIGN_RULES } from "@ucch/protocol";
import { designInstructions, designPrompt, listDesigns } from "./design.js";

let dir: string | null = null;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

describe("design turns", () => {
  it("lists the designs at the top of designs/ and one folder down", async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-design-"));
    await mkdir(join(dir, "designs/campaign/deep"), { recursive: true });
    await writeFile(join(dir, "designs/b.design.json"), "{}");
    await writeFile(join(dir, "designs/a.design.json"), "{}");
    await writeFile(join(dir, "designs/notes.json"), "{}");
    await writeFile(join(dir, "designs/campaign/c.design.json"), "{}");
    await writeFile(join(dir, "designs/campaign/deep/d.design.json"), "{}");
    expect(await listDesigns(dir)).toEqual(["designs/a.design.json", "designs/b.design.json", "designs/campaign/c.design.json"]);
  });

  it("finds none in a worktree without designs/", async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-design-"));
    expect(await listDesigns(dir)).toEqual([]);
  });

  it("puts the message first, then the rules and the designs", () => {
    const prompt = designPrompt("  make a poster  ", ["designs/a.design.json"]);
    expect(prompt.startsWith("make a poster\n\n---\n\n")).toBe(true);
    expect(prompt).toContain(DESIGN_RULES);
    expect(prompt).toContain("- designs/a.design.json");
    expect(designInstructions([])).toContain("There are no designs yet");
  });
});
