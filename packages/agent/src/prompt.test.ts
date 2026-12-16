import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WEB_GUIDANCE_RULES } from "@ucch/protocol/plain";
import { HostExecutor } from "./executors/host.js";
import { DOCUMENTATION_RULES } from "./documents.js";
import { buildPrompt, HARNESS_RULES, renderKnowledge } from "./prompt.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-prompt-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function prompt() {
  const { parts } = await buildPrompt({
    executor: new HostExecutor(root),
    stack: null,
    signal: new AbortController().signal,
  });
  return parts;
}

describe("the .agent knowledge", () => {
  it("is index.md in full and the path of everything else in the folder", async () => {
    await mkdir(join(root, ".agent", "diagrams"), { recursive: true });
    await writeFile(join(root, ".agent", "index.md"), "# Shop\n\nSells hats.\n");
    await writeFile(join(root, ".agent", "diagrams", "database.mmd"), "erDiagram\n");
    await writeFile(join(root, "AGENTS.md"), "Use tabs.\n");

    const parts = await prompt();
    const knowledge = parts.find((p) => p.content.includes("--- .agent/index.md ---"));
    expect(knowledge?.source).toBe("project_context");
    expect(knowledge?.content).toContain("Sells hats.");
    expect(knowledge?.content).toContain(".agent/diagrams/database.mmd");
    // Ahead of the project's own instructions, and the tree stays last.
    const sources = parts.map((p) => p.source);
    expect(sources.indexOf("project_context")).toBeLessThan(sources.indexOf("agents_md"));
    expect(sources.at(-1)).toBe("file_tree");
  });

  it("falls back to the older context.md", async () => {
    await mkdir(join(root, ".agent"));
    await writeFile(join(root, ".agent", "context.md"), "Mode: Development\n");
    const parts = await prompt();
    expect(parts.some((p) => p.content.includes("Mode: Development"))).toBe(true);
    expect(parts.filter((p) => p.content.includes("Mode: Development"))).toHaveLength(1);
  });

  it("is left out of a project that has no .agent", async () => {
    await writeFile(join(root, "index.ts"), "");
    const parts = await prompt();
    expect(parts.some((p) => p.content.includes(".agent"))).toBe(false);
  });
});

describe("renderKnowledge", () => {
  it("does not list index.md twice, and caps the listing", () => {
    const files = [".agent/index.md", ...Array.from({ length: 205 }, (_, i) => `.agent/n/${String(i).padStart(3, "0")}.md`)];
    const text = renderKnowledge("hello", files)!;
    expect(text.match(/\.agent\/index\.md/g)).toHaveLength(1);
    expect(text).toContain("(5 more)");
  });

  it("says nothing when there is nothing", () => {
    expect(renderKnowledge(null, [])).toBeNull();
  });
});

describe("a documentation turn's prompt", () => {
  const build = (mode?: "documentation") =>
    buildPrompt({
      executor: new HostExecutor(root),
      stack: null,
      ...(mode ? { mode } : {}),
      signal: new AbortController().signal,
    });

  it("adds the document rules straight after the harness's own", async () => {
    const { parts } = await build("documentation");
    expect(parts[1]).toEqual({ source: "system_prompt", content: DOCUMENTATION_RULES });
  });

  it("leaves an ordinary turn's prompt as it was", async () => {
    const { parts } = await build();
    expect(parts.some((part) => part.content === DOCUMENTATION_RULES)).toBe(false);
  });
});

describe("Modern Web Guidance", () => {
  it("is taught, with its CLI, only when the turn is handed one", async () => {
    const cli = "node /srv/mwg/modern-web.mjs";
    const { parts } = await buildPrompt({ executor: new HostExecutor(root), stack: null, webGuidance: cli, signal: new AbortController().signal });
    const part = parts.find((p) => p.content.startsWith(WEB_GUIDANCE_RULES));
    expect(part?.source).toBe("system_prompt");
    expect(part?.content).toContain(`<runtime_info>\nModern Web Guidance CLI: ${cli}\n</runtime_info>`);
    const without = await buildPrompt({ executor: new HostExecutor(root), stack: null, signal: new AbortController().signal });
    expect(without.parts.some((p) => p.content.includes("Modern Web Guidance"))).toBe(false);
  });
});

describe("the live preview", () => {
  it("goes last, uncached, and moves no cache mark", async () => {
    const note = "<preview>\nThe project's dev server is running at http://localhost:5173.\n</preview>";
    const signal = new AbortController().signal;
    const without = await buildPrompt({ executor: new HostExecutor(root), stack: "vite", signal });
    const { parts, segments } = await buildPrompt({ executor: new HostExecutor(root), stack: "vite", preview: note, signal });
    expect(parts.at(-1)?.content).toBe(`<runtime_info>\n${note}\n</runtime_info>`);
    expect(segments.at(-1)?.cacheable).toBeUndefined();
    expect(segments.slice(0, -1)).toEqual(without.segments);
  });
});

describe("the harness rules", () => {
  it("come first, and teach UCCH's citation format and honest failure reports", async () => {
    const { parts } = await buildPrompt({ executor: new HostExecutor(root), stack: null, signal: new AbortController().signal });
    expect(parts[0]).toEqual({ source: "system_prompt", content: HARNESS_RULES });
    expect(HARNESS_RULES).toContain("[agent.ts:42](apps/server/src/agent.ts:42)");
    expect(HARNESS_RULES).toContain("never report a success you have not seen");
  });

  it("interpolate nothing, so their bytes are the same on every turn", () => {
    expect(HARNESS_RULES).not.toMatch(/\$\{|\d{4}-\d{2}-\d{2}/);
  });
});
