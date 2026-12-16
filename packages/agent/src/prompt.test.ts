import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WEB_GUIDANCE_RULES } from "@ucch/protocol/plain";
import { HostExecutor } from "./executors/host.js";
import { DOCUMENTATION_RULES } from "./documents.js";
import { buildPrompt, HARNESS_RULES, MAX_KNOWLEDGE_ENTRIES, renderKnowledge } from "./prompt.js";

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

describe("the scratch folders of .agent", () => {
  it("are one line each, with no count, and never file by file", () => {
    const files = [".agent/notes/index.md", ".agent/references/todo/t1/shot.png", ...Array.from({ length: 40 }, (_, i) => `.agent/session/shots/${i}.png`), ".agent/cache/notes-sync.json"];
    const text = renderKnowledge("hello", files)!;
    expect(text).not.toContain("shots/");
    expect(text).not.toContain("notes-sync");
    expect(text).toContain(".agent/session/: screenshots, recordings and attachments");
    expect(text).toContain(".agent/cache/:");
    expect(text).toContain(".agent/notes/index.md");
    expect(text).toContain(".agent/references/todo/t1/shot.png");
    expect(text).toContain("ls .agent/session");
    // One more screenshot changes nothing, so the cached prefix holds.
    expect(renderKnowledge("hello", [...files, ".agent/session/shots/new.png"])).toBe(text);
  });

  it("do not count against the cap, and a project of scratch alone still says so", () => {
    const real = Array.from({ length: MAX_KNOWLEDGE_ENTRIES }, (_, i) => `.agent/notes/n${String(i).padStart(3, "0")}.md`);
    const scratch = Array.from({ length: 300 }, (_, i) => `.agent/session/${i}.png`);
    const text = renderKnowledge("hello", [...scratch, ...real])!;
    expect(text).toContain(".agent/notes/n199.md");
    expect(text).not.toContain("more)");
    expect(renderKnowledge(null, scratch)).toContain(".agent/session/:");
  });
});

describe("the cached prefix", () => {
  it("is the same in two sessions of one project, up to this session's own progress file", async () => {
    await mkdir(join(root, ".agent"));
    await writeFile(join(root, ".agent", "index.md"), "# Shop\n");
    await writeFile(join(root, "AGENTS.md"), "Use tabs.\n");
    const signal = new AbortController().signal;
    const render = async (threadId: string, preview: string) => {
      const { parts, segments } = await buildPrompt({ executor: new HostExecutor(root), stack: "vite", threadId, preview, webGuidance: "node modern-web.mjs", signal });
      return { parts, segments };
    };
    const a = await render("11111111-1111-4111-8111-111111111111", "preview at :5173 branch main since 10:00");
    const b = await render("22222222-2222-4222-8222-222222222222", "preview at :5174 branch feature since 11:00");
    const stable = (r: typeof a) => r.parts.filter((p) => !p.volatile && p.source !== "file_tree");
    expect(stable(a)).toEqual(stable(b));
    expect(a.segments.filter((x) => x.cacheable)).toEqual(b.segments.filter((x) => x.cacheable));
    // What differs is after every cache mark.
    const last = (r: typeof a) => r.segments.map((x) => x.cacheable === true).lastIndexOf(true);
    expect(a.parts.slice(last(a) + 1).some((p) => p.content.includes("11111111"))).toBe(true);
    expect(a.parts.slice(0, last(a) + 1).some((p) => p.content.includes("11111111"))).toBe(false);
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
