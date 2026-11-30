import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeWebGuidanceRules, loadWebGuidance, rewriteSkill, webGuidanceFor } from "./web-guidance.js";

describe("Modern Web Guidance", () => {
  const guidance = webGuidanceFor({});

  it("is found in the server's own pinned dependency", () => {
    expect(guidance).not.toBeNull();
    expect(guidance!.command).toMatch(/^node \/.+\/skills\/modern-web-guidance\/modern-web\.mjs$/);
  });

  // Upstream fetches `@latest` from the registry on every call; the skill each CLI gets runs the pinned copy.
  it("points the skill at the local CLI and never at npx", () => {
    const skill = guidance!.skill;
    expect(skill).toMatch(/^---\nname: modern-web-guidance\n/);
    expect(skill).not.toMatch(/(?:npx|pnpx)(?: -y)? modern-web-guidance|@latest|allowlist/);
    expect(skill).toContain(`${guidance!.command} search "<query>"`);
    expect(skill).toContain(`${guidance!.command} retrieve "<id>"`);
    expect(skill).toContain("## Running the CLI");
    expect(skill).toContain("## Guidelines");
  });

  it("answers a search offline, as the agents will run it", () => {
    const [node, script] = guidance!.command.split(" ");
    const out = execFileSync(node!, [script!, "search", "light dismiss dialog"], {
      encoding: "utf8",
      env: { ...process.env, npm_config_offline: "true" },
    });
    const results = JSON.parse(out) as { id: string; description: string }[];
    expect(results.map((result) => result.id)).toContain("light-dismiss-a-dialog");
  });

  it("is null, not an error, where the skill is missing", () => {
    expect(loadWebGuidance(mkdtempSync(join(tmpdir(), "mwg-")))).toBeNull();
  });

  it("takes a moved skill folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "mwg-"));
    writeFileSync(join(dir, "modern-web.mjs"), "");
    writeFileSync(join(dir, "SKILL.md"), "Run `npx -y modern-web-guidance@latest search`\n");
    expect(loadWebGuidance(dir)).toEqual({
      dir,
      command: `node ${join(dir, "modern-web.mjs")}`,
      skill: `Run \`node ${join(dir, "modern-web.mjs")} search\`\n`,
    });
  });

  it("lets Claude Code run the CLI and read the guides it saves, and nothing without it", () => {
    const rules = claudeWebGuidanceRules(guidance);
    expect(rules[0]).toBe(`Bash(${guidance!.command}:*)`);
    expect(rules).toContain("Read(//tmp/mwg-guide-*.md)");
    expect(claudeWebGuidanceRules(null)).toEqual([]);
  });

  it("rewrites pnpx and bare npx too", () => {
    expect(rewriteSkill("pnpx modern-web-guidance@latest list; npx modern-web-guidance@latest list", "mwg")).toBe("mwg list; mwg list");
  });
});
