import { describe, expect, it } from "vitest";
import {
  buildWorkspaceMap,
  CODE_INDEX_RULES,
  DEFAULT_MODE_RULES,
  DESIGN_QUALITY_RULES,
  LONG_TASK_RULES,
  UCCH_AGENT_GUIDE,
  UCCH_AGENT_UNAVAILABLE_NOTE,
  UCCH_SUBAGENT_RULES,
  TOKEN_RULES,
  UCCH_WORKING_RULES,
  VISUAL_CHECK_RULES,
  WEB_GUIDANCE_RULES,
  WIDGET_PROMPT,
  type CliProviderId,
} from "@ucch/protocol";
import { ompBridgeGuide } from "@ucch/providers";
import { COLLABORATION_GUIDE } from "./agent-messaging.js";
import { assembleCliInstructions, planSessionPrefix, sessionTools, type CliInstructionsInput } from "./cli-instructions.js";

/** A fixed turn: every test varies one thing from here. */
const BASE: CliInstructionsInput = {
  provider: "claude",
  workspace: "/srv/ucch/workspaces/p1",
  threadId: "55555555-5555-4555-8555-555555555555",
  model: "claude-opus-5-5",
  effort: "high",
  knowledge: "# Project\nUses pnpm.\n",
  planDraft: false,
  subagent: false,
  fresh: true,
  bridge: null,
  offersSubagents: false,
  messaging: false,
  widgets: false,
};

const assemble = (over: Partial<CliInstructionsInput> = {}) => assembleCliInstructions({ ...BASE, ...over });

describe("assembleCliInstructions", () => {
  it("hands Claude Code and a new Codex session the knowledge, UCCH's rules, then the runtime info, in that order", () => {
    for (const provider of ["claude", "codex"] as const) {
      const { instructions, injected } = assemble({ provider });
      expect(instructions).toBe(
        [
          "<project-knowledge>\n# Project\nUses pnpm.\n</project-knowledge>",
          `${UCCH_WORKING_RULES}\n\n${DEFAULT_MODE_RULES}\n\n${LONG_TASK_RULES}\n\n${TOKEN_RULES}\n\n${DESIGN_QUALITY_RULES}`,
          injected.at(-1)!.content,
        ].join("\n\n"),
      );
      expect(injected.map((part) => part.source)).toEqual(["project_context", "system_prompt", "system_prompt"]);
      expect(injected.at(-1)!.content).toMatch(/^<runtime_info>\n[\s\S]*<\/runtime_info>$/);
      // The log holds the same bytes the CLI was handed, part by part.
      expect(injected.every((part) => instructions!.includes(part.content))).toBe(true);
    }
  });

  it("names the harness, the model, the effort and the working directory in the runtime info", () => {
    const runtime = assemble({ provider: "codex", model: "gpt-6", effort: "xhigh" }).injected.at(-1)!.content;
    expect(runtime).toContain("through the Codex harness as gpt-6 with xhigh effort.");
    expect(runtime).toContain("Working directory: /srv/ucch/workspaces/p1");
    const bare = assemble({ model: undefined, effort: undefined }).injected.at(-1)!.content;
    expect(bare).toContain("through the Claude Code harness. No need");
  });

  it("names the session's progress file and keeps the long-task rule, except on a plan draft or without a thread", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      const { instructions } = assemble({ provider });
      expect(instructions).toContain(LONG_TASK_RULES);
      expect(instructions).toContain("Progress file for long tasks: .agent/progress/55555555.md");
      expect(assemble({ provider, planDraft: true }).instructions).not.toContain(LONG_TASK_RULES);
      expect(assemble({ provider, planDraft: true }).instructions).not.toContain("Progress file");
      expect(assemble({ provider, threadId: undefined }).instructions).not.toContain(LONG_TASK_RULES);
    }
  });

  it("gives every harness the design and token rules, and the visual check only with a browser to look through", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      const plain = assemble({ provider }).instructions!;
      expect(plain).toContain(DESIGN_QUALITY_RULES);
      expect(plain).toContain(TOKEN_RULES);
      expect(plain).not.toContain(VISUAL_CHECK_RULES);
      expect(assemble({ provider, browserTools: true }).instructions).toContain(VISUAL_CHECK_RULES);
      // A plan draft builds nothing to look at.
      expect(assemble({ provider, browserTools: true, planDraft: true }).instructions).not.toContain(VISUAL_CHECK_RULES);
    }
  });

  it("leaves the default-mode rules off a plan draft", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      expect(assemble({ provider, planDraft: true }).instructions).not.toContain(DEFAULT_MODE_RULES);
      expect(assemble({ provider }).instructions).toContain(DEFAULT_MODE_RULES);
    }
  });

  it("adds the subagent's rules to a subagent's own session only", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      expect(assemble({ provider, subagent: true }).instructions).toContain(UCCH_SUBAGENT_RULES);
      expect(assemble({ provider }).instructions).not.toContain(UCCH_SUBAGENT_RULES);
    }
  });

  it("caps the project's knowledge", () => {
    const { instructions, injected } = assemble({ knowledge: "x".repeat(40_000) });
    expect(injected[0]!.content).toMatch(/\[… \d+ more bytes left out\]$/);
    expect(instructions!.length).toBeLessThan(30_000);
  });

  it("hands a resumed Codex session nothing again, not even the coordination guides (plan2 §2.5)", () => {
    const resumed = { provider: "codex" as const, fresh: false };
    expect(assemble(resumed)).toEqual({ instructions: null, injected: [] });
    expect(assemble({ ...resumed, bridge: { omp: true }, offersSubagents: true, widgets: true })).toEqual({ instructions: null, injected: [] });
    expect(assemble({ ...resumed, messaging: true, offersSubagents: true, bridge: { omp: false } })).toEqual({ instructions: null, injected: [] });
    expect(assemble({ ...resumed, messaging: true, offersSubagents: true })).toEqual({ instructions: null, injected: [] });
  });

  it("logs an OMP turn's appended prompt as one row, byte for byte", () => {
    const { instructions, injected } = assemble({ provider: "omp", offersSubagents: true, messaging: true, widgets: true });
    expect(injected).toEqual([{ source: "system_prompt", content: instructions }]);
    expect(instructions!.startsWith(`# Project\nUses pnpm.\n\n${UCCH_WORKING_RULES}`)).toBe(true);
    expect(instructions!.endsWith("</runtime_info>\n")).toBe(true);
  });
});

/**
 * Plan1 §2.3: a guide is in a turn's instructions exactly when its tool is
 * on the turn, for every harness and every combination.
 */
describe("each guide only with its tool", () => {
  const providers: CliProviderId[] = ["claude", "codex", "omp"];
  const flags = [false, true];
  for (const provider of providers) {
    for (const bridged of flags) {
      for (const ompTools of flags) {
        for (const offersSubagents of flags) {
          for (const messaging of flags) {
            for (const widgets of flags) {
              // OMP never opens the bridge: its host tools carry UCCH's tools.
              if (provider === "omp" && (bridged || ompTools)) continue;
              if (!bridged && ompTools) continue;
              const name = `${provider} bridge=${bridged} omp=${ompTools} subagents=${offersSubagents} messaging=${messaging} widgets=${widgets}`;
              it(name, () => {
                const text = assemble({
                  provider,
                  bridge: bridged ? { omp: ompTools } : null,
                  offersSubagents,
                  messaging,
                  widgets,
                }).instructions!;
                const hasAgentTool = offersSubagents && (provider === "omp" || bridged);
                const hasMessaging = messaging && (provider === "omp" || bridged);
                expect(text.includes(ompBridgeGuide())).toBe(bridged && ompTools);
                expect(text.includes(UCCH_AGENT_GUIDE)).toBe(hasAgentTool);
                expect(text.includes(UCCH_AGENT_UNAVAILABLE_NOTE)).toBe(offersSubagents && !hasAgentTool);
                expect(text.includes(COLLABORATION_GUIDE)).toBe(hasMessaging);
                expect(text.includes(WIDGET_PROMPT)).toBe(widgets);
              });
            }
          }
        }
      }
    }
  }
});

const MAP = buildWorkspaceMap([
  { name: "api", stack: "laravel", repo: "github.com/acme/api", self: true },
  { name: "mobile", stack: "expo", repo: null, self: false },
]);

/**
 * The code index (plan7 §6): its rules ride with its tools, the workspace
 * map beside them, and a session whose tools differ keeps a different text.
 */
describe("Modern Web Guidance", () => {
  const cli = "node /srv/mwg/skills/modern-web-guidance/modern-web.mjs";

  it("is in every harness's instructions, the CLI in the runtime info after the fixed text", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      for (const planDraft of [false, true]) {
        const text = assemble({ provider, planDraft, webGuidance: cli }).instructions ?? "";
        expect(text, provider).toContain(WEB_GUIDANCE_RULES);
        expect(text.indexOf(`Modern Web Guidance CLI: ${cli}`), provider).toBeGreaterThan(text.lastIndexOf("\n<runtime_info>\n"));
      }
    }
  });

  it("is left out where the CLI is not installed", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      for (const webGuidance of [undefined, null]) {
        const text = assemble({ provider, webGuidance }).instructions ?? "";
        expect(text, provider).not.toContain("Modern Web Guidance");
      }
    }
  });
});

describe("the code index's instructions", () => {
  it("are handed only with the tools", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      const without = assemble({ provider, bridge: { omp: false } }).instructions ?? "";
      expect(without).not.toContain(CODE_INDEX_RULES);
      expect(without).not.toContain("<workspace_projects>");
      const withTools = assemble({ provider, bridge: { omp: false }, codeIndexTools: true, codeIndexMap: MAP }).instructions ?? "";
      expect(withTools).toContain(CODE_INDEX_RULES);
      expect(withTools).toContain(MAP!);
    }
  });

  it("need the bridge on Claude Code and Codex, where the tools are", () => {
    const text = assemble({ provider: "claude", bridge: null, codeIndexTools: true, codeIndexMap: MAP }).instructions ?? "";
    expect(text).not.toContain(CODE_INDEX_RULES);
    expect(text).not.toContain("<workspace_projects>");
  });

  it("leave the map out for a workspace of one", () => {
    expect(buildWorkspaceMap([{ name: "api", stack: "laravel", repo: null, self: true }])).toBeNull();
    const text = assemble({ provider: "claude", bridge: { omp: false }, codeIndexTools: true, codeIndexMap: null }).instructions ?? "";
    expect(text).toContain(CODE_INDEX_RULES);
    expect(text).not.toContain("<workspace_projects>");
  });

  it("keep their rules under 600 bytes", () => {
    expect(Buffer.byteLength(CODE_INDEX_RULES)).toBeLessThanOrEqual(600);
  });

  it("mark the session's tools, so a session that gains them starts a new prefix", () => {
    const base = { omp: false, subagents: false, messaging: false, widgets: false };
    expect(sessionTools({ ...base, codeIndex: true })).not.toBe(sessionTools(base));
    // A row stored before the code index existed reads the same as one without it.
    expect(sessionTools({ ...base, codeIndex: false })).toBe(sessionTools(base));
  });
});

/**
 * Plan1 §5.2: the whole assembled text per harness and mode, so a change to
 * any wording shows up in review as a snapshot diff.
 */
describe("the assembled instructions", () => {
  const cases: [string, Partial<CliInstructionsInput>][] = [
    ["claude default", {}],
    ["claude plan draft", { planDraft: true }],
    ["claude subagent", { subagent: true }],
    ["claude with every tool", { bridge: { omp: true }, offersSubagents: true, messaging: true, widgets: true }],
    ["claude with the code index", { bridge: { omp: false }, codeIndexTools: true, codeIndexMap: MAP }],
    ["omp with the code index", { provider: "omp", model: "openai/gpt-5", codeIndexTools: true, codeIndexMap: MAP }],
    ["codex new session", { provider: "codex", model: "gpt-6", effort: "medium" }],
    ["omp default", { provider: "omp", model: "openai/gpt-5", effort: undefined }],
    ["omp research", { provider: "omp", model: "openai/gpt-5", mode: "research" }],
    ["omp plan draft", { provider: "omp", model: "openai/gpt-5", planDraft: true }],
  ];
  for (const [name, over] of cases) {
    it(name, () => {
      expect(assemble(over).instructions).toMatchSnapshot();
    });
  }
});

describe("the skills catalog", () => {
  const CATALOG = "<skills>\nSkills the user enabled.\n- commit: Use for commits\n</skills>";

  it("is handed beside use_skill on every harness, and only with it", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      expect(assemble({ provider, bridge: { omp: false }, skills: CATALOG }).instructions ?? "").not.toContain(CATALOG);
      expect(assemble({ provider, bridge: { omp: false }, skillTools: true, skills: CATALOG }).instructions ?? "").toContain(CATALOG);
    }
  });

  it("needs the bridge on Claude Code and Codex, where the tool is", () => {
    expect(assemble({ provider: "claude", bridge: null, skillTools: true, skills: CATALOG }).instructions ?? "").not.toContain(CATALOG);
  });

  it("marks the session's tools, so a session that gains them starts a new prefix", () => {
    const base = { omp: false, subagents: false, messaging: false, widgets: false };
    expect(sessionTools({ ...base, skills: true })).not.toBe(sessionTools(base));
  });
});


describe("the hidden-output section (plan12)", () => {
  const bridge = { bridge: { omp: false } };

  it("is handed only with the output tools, in at most five lines", () => {
    expect(assemble(bridge).instructions).not.toContain("output_search");
    const text = assemble({ ...bridge, outputTools: true }).instructions!;
    const section = text.slice(text.indexOf("## Hidden tool output"), text.lastIndexOf("\n<runtime_info>\n")).trimEnd();
    expect(section).toContain("output_search");
    expect(section).toContain("output_read");
    expect(section.split("\n").length).toBeLessThanOrEqual(5);
    // Before the runtime info, so the cached prefix holds it.
    expect(text.indexOf("## Hidden tool output")).toBeLessThan(text.lastIndexOf("\n<runtime_info>\n"));
  });

  it("names ucch-capture only when the wrapper is on the PATH", () => {
    expect(assemble({ ...bridge, outputTools: true }).instructions).not.toContain("ucch-capture");
    expect(assemble({ ...bridge, outputTools: true, captureWrapper: true }).instructions).toContain("ucch-capture -- <cmd>");
    // The wrapper alone, without the tools, says nothing.
    expect(assemble({ ...bridge, captureWrapper: true }).instructions).not.toContain("ucch-capture");
  });

  it("needs the bridge on Claude Code and Codex, where the tools are", () => {
    expect(assemble({ outputTools: true }).instructions).not.toContain("output_search");
  });

  it("marks the session's tools, and leaves a session stored before it as it was", () => {
    const tools = { omp: false, subagents: false, messaging: false, widgets: false };
    expect(sessionTools({ ...tools, outputs: true })).not.toBe(sessionTools(tools));
    expect(sessionTools({ ...tools, outputs: true, captureWrapper: true })).not.toBe(sessionTools({ ...tools, outputs: true }));
    expect(sessionTools({ ...tools, outputs: false })).toBe(sessionTools(tools));
  });

  it("keeps a resumed session's text, with or without the section", () => {
    const tools = { omp: false, subagents: false, messaging: false, widgets: false };
    const build = { ...BASE, ...bridge, provider: "claude" as const };
    const old = planSessionPrefix({ stored: null, resumeToken: "s1", build, tools });
    const resumed = planSessionPrefix({ stored: old.prefix, resumeToken: "s1", build: { ...build, outputTools: true }, tools });
    // The tools the session began with differ from the turn's: a new prefix, never a silent edit.
    const again = planSessionPrefix({ stored: old.prefix, resumeToken: "s1", build: { ...build, outputTools: true }, tools: { ...tools, outputs: true } });
    expect(old.prefix.tools).toEqual(tools);
    expect(resumed.reused).toBe(true);
    expect(resumed.instructions).toBe(old.instructions);
    expect(again.reused).toBe(false);
    expect(again.instructions).toContain("output_search");
  });

  it("is left out of a subagent's token rules' hand-off bullet", () => {
    expect(assemble({ subagent: true }).instructions).not.toContain("hand each part to a subagent");
    expect(assemble().instructions).toContain("hand each part to a subagent");
  });
});

describe("the cached prefix", () => {
  const everything = { bridge: { omp: true }, offersSubagents: true, messaging: true, widgets: true, knowledgeTools: true, codeIndexTools: true, imageTools: true, outputTools: true, webGuidance: "node modern-web.mjs", browserTools: true };

  it("is the same in two sessions of one project, up to the runtime info", () => {
    for (const provider of ["claude", "codex", "omp"] as const) {
      const a = assemble({ provider, ...everything, threadId: "11111111-1111-4111-8111-111111111111", workspace: "/srv/ucch/worktrees/a", preview: "preview :5173 branch main at 10:00" }).instructions!;
      const b = assemble({ provider, ...everything, threadId: "22222222-2222-4222-8222-222222222222", workspace: "/srv/ucch/worktrees/b", preview: "preview :5174 branch feature at 11:00" }).instructions!;
      const head = (text: string) => text.slice(0, text.lastIndexOf("\n<runtime_info>\n"));
      expect(head(a), provider).toBe(head(b));
      expect(a, provider).not.toBe(b);
    }
  });
});
