import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DomainEvent } from "@ucch/protocol";
import { describe, expect, it } from "vitest";
import { CodexNormaliser, CodexProvider, codexArgv, codexMcpArgs, codexPrompt, codexSandboxMode, isCodexLimit, listCodexModels, probeCodex, probeCodexSandbox } from "./codex.js";
import { FakeProcessHost, stderr, stdout } from "./testing.js";
import { CODEX_IMAGE_INSTRUCTIONS } from "./codex-images.js";

const WORKSPACE = "/srv/ucch/workspaces/11111111-1111-4111-8111-111111111111";
const ids = {
  projectId: "11111111-1111-4111-8111-111111111111",
  threadId: "22222222-2222-4222-8222-222222222222",
  turnId: "33333333-3333-4333-8333-333333333333",
};

const fixture = readFileSync(join(import.meta.dirname, "fixtures", "codex-edit.jsonl"), "utf8");

describe("Codex model discovery", () => {
  it("initializes, follows pagination, and preserves distinct model slugs and names", async () => {
    const host = new FakeProcessHost([{
      match: (argv) => argv[1] === "app-server",
      lines: [
        stdout("startup log"),
        stdout(JSON.stringify({ id: 1, result: {} })),
        stdout(JSON.stringify({ id: 2, result: { data: [
          { id: "catalogue-id", model: "gpt-6-sol", displayName: "GPT-6 Sol" },
          { model: "hidden-model", hidden: true },
          { displayName: "Missing slug" },
        ], nextCursor: "page2" } })),
        stdout(JSON.stringify({ id: 3, result: { data: [
          { model: "gpt-5.3-codex", displayName: "GPT-5.3 Codex" },
          { model: "gpt-6-sol", displayName: "GPT-6 Sol" },
        ], nextCursor: null } })),
      ],
    }]);
    const env = { CODEX_HOME: "/credentials/account-a" };
    expect(await listCodexModels({ cwd: WORKSPACE, env, host }, "codex")).toEqual([
      { id: "gpt-6-sol", name: "GPT-6 Sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", efforts: ["low", "medium", "high"] },
    ]);
    expect(host.spawned[0]).toMatchObject({ env, holdStdin: true });
    expect(host.written.map((line) => JSON.parse(line))).toEqual([
      { method: "initialized", params: {} },
      { id: 2, method: "model/list", params: { limit: 100 } },
      { id: 3, method: "model/list", params: { limit: 100, cursor: "page2" } },
    ]);
    expect(host.signals).toContain("SIGKILL");
  });

  it("rejects unavailable catalogues so the caller can retain its fallback", async () => {
    for (const lines of [[], [stdout('{"id":1,"error":{"code":-1}}')], [
      stdout('{"id":1,"result":{}}'), stdout('{"id":2,"result":{"data":[]}}'),
    ]]) {
      const host = new FakeProcessHost([{ match: () => true, lines }]);
      await expect(listCodexModels({ cwd: WORKSPACE, env: {}, host }, "codex")).rejects.toThrow();
      expect(host.signals).toContain("SIGKILL");
    }
  });

  it("exposes only supported effort levels in order, preserving an empty list", async () => {
    const host = new FakeProcessHost([{
      match: () => true,
      lines: [
        stdout(JSON.stringify({ id: 1, result: {} })),
        stdout(JSON.stringify({ id: 2, result: { data: [
          { model: "reasoner", supportedReasoningEfforts: [
            { reasoningEffort: "xhigh" }, { reasoningEffort: "high" },
            { reasoningEffort: "low" }, { reasoningEffort: "high" },
            { reasoningEffort: "unknown" }, null,
          ] },
          { model: "no-reasoning", supportedReasoningEfforts: [] },
        ] } })),
      ],
    }]);
    expect(await listCodexModels({ cwd: WORKSPACE, env: {}, host }, "codex")).toEqual([
      { id: "reasoner", name: "reasoner", efforts: ["low", "high", "xhigh"] },
      { id: "no-reasoning", name: "no-reasoning", efforts: [] },
    ]);
  });
});

function feed(normaliser: CodexNormaliser, text: string): DomainEvent[] {
  const events: DomainEvent[] = [];
  for (const line of text.split("\n")) events.push(...normaliser.push(line));
  return events;
}

describe("codexArgv", () => {
  const caps = { ignoreRules: true };

  it("switches web search off on a knowledge-only turn", () => {
    expect(codexArgv({ bin: "codex", isRepo: true, caps, noWeb: true }).join(" ")).toContain('-c web_search="disabled"');
    expect(codexArgv({ bin: "codex", isRepo: true, caps }).join(" ")).not.toContain("web_search");
  });

  it("sets reasoning effort for new and resumed turns, leaving Default to the CLI", () => {
    for (const resumeToken of [undefined, "th-1"]) {
      for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
        const argv = codexArgv({ bin: "codex", isRepo: true, caps, effort, resumeToken });
        const index = argv.indexOf(`model_reasoning_effort="${effort}"`);
        expect(index).toBeGreaterThan(0);
        expect(argv[index - 1]).toBe("-c");
        if (resumeToken) expect(index).toBeLessThan(argv.indexOf("resume"));
      }
      for (const effort of [undefined, "off"] as const) {
        expect(codexArgv({ bin: "codex", isRepo: true, caps, effort, resumeToken })
          .some((arg) => arg.startsWith("model_reasoning_effort="))).toBe(false);
      }
    }
  });

  it("asks for JSON and a writable sandbox", () => {
    const argv = codexArgv({ bin: "codex", isRepo: true, caps });
    expect(argv.slice(0, 2)).toEqual(["codex", "exec"]);
    expect(argv).toContain("--json");
    expect(argv).toContain("features.image_generation=true");
    expect(argv.join(" ")).toContain("--sandbox workspace-write");
    expect(argv).toContain("--ignore-rules");
    expect(argv).not.toContain("--skip-git-repo-check");
  });

  it("requests the larger input budget only for Astra, including resume", () => {
    for (const resumeToken of [undefined, "th-1"]) {
      const base = { bin: "codex", isRepo: true, caps, resumeToken };
      expect(codexArgv({ ...base, model: "gpt-6.3-astra" })).toContain("model_context_window=922000");
      expect(codexArgv({ ...base, model: "gpt-6" }).some((arg) => arg.startsWith("model_context_window="))).toBe(false);
    }
  });

  it("leaves mid-turn compaction at Codex's own default, on new and resumed turns (plan2 §3.1)", () => {
    for (const resumeToken of [undefined, "th-1"]) {
      const argv = codexArgv({ bin: "codex", isRepo: true, caps, resumeToken });
      expect(argv.some((arg) => arg.startsWith("model_auto_compact_token_limit"))).toBe(false);
    }
  });

  it("passes full access only when asked to", () => {
    const argv = codexArgv({ bin: "codex", isRepo: true, caps, sandbox: "danger-full-access" });
    expect(argv.join(" ")).toContain("--sandbox danger-full-access");
    expect(argv).not.toContain("workspace-write");
  });

  // Ephemeral skips the rollout file that resume needs.
  it("never passes --ephemeral or full access by default", () => {
    for (const argv of [
      codexArgv({ bin: "codex", isRepo: true, caps }),
      codexArgv({ bin: "codex", isRepo: false, caps, resumeToken: "t", model: "gpt-5" }),
    ]) {
      expect(argv).not.toContain("--ephemeral");
      expect(argv).not.toContain("danger-full-access");
    }
  });

  it("resumes with the positional form and skips the repo check off a repo", () => {
    const argv = codexArgv({ bin: "codex", isRepo: false, caps: { ignoreRules: false }, resumeToken: "th-1", model: "gpt-5" });
    expect(argv.slice(-2)).toEqual(["resume", "th-1"]);
    expect(argv.indexOf("--sandbox")).toBeLessThan(argv.indexOf("resume"));
    expect(argv).toContain("--skip-git-repo-check");
    expect(argv).not.toContain("--ignore-rules");
    expect(argv.join(" ")).toContain("--model gpt-5");
  });
});

describe("codexArgv with the OMP bridge (solution §10.3)", () => {
  const caps = { ignoreRules: true };
  const mcp = {
    command: "/usr/bin/node",
    args: ["/opt/ucch/omp-bridge.mjs"],
    env: { UCCH_BRIDGE_ENV_FILE: "/creds/u/codex/run/t.bridge.json" },
    toolTimeoutSec: 370,
    toolsApproval: "approve" as const,
  };

  it("is unchanged with the bridge off", () => {
    expect(codexArgv({ bin: "codex", isRepo: false, caps, resumeToken: "th-1", model: "gpt-5" })).toEqual([
      "codex", "exec", "--json", "--sandbox", "workspace-write", "-c", "features.image_generation=true", "--skip-git-repo-check",
      "--ignore-rules", "--model", "gpt-5", "-c", 'model_reasoning_summary="detailed"', "resume", "th-1",
    ]);
  });

  it("adds the server with -c, new and resumed", () => {
    const flags = [
      "-c", 'mcp_servers.omp.command="/usr/bin/node"',
      "-c", 'mcp_servers.omp.args=["/opt/ucch/omp-bridge.mjs"]',
      "-c", 'mcp_servers.omp.env.UCCH_BRIDGE_ENV_FILE="/creds/u/codex/run/t.bridge.json"',
      "-c", "mcp_servers.omp.tool_timeout_sec=370",
      "-c", 'mcp_servers.omp.default_tools_approval_mode="approve"',
    ];
    expect(codexArgv({ bin: "codex", isRepo: true, caps, mcp })).toEqual([
      "codex", "exec", "--json", "--sandbox", "workspace-write", "-c", "features.image_generation=true", "--ignore-rules", "-c", 'model_reasoning_summary="detailed"', ...flags,
    ]);
    expect(codexArgv({ bin: "codex", isRepo: true, caps, mcp, resumeToken: "th-1" })).toEqual([
      "codex", "exec", "--json", "--sandbox", "workspace-write", "-c", "features.image_generation=true", "--ignore-rules", "-c", 'model_reasoning_summary="detailed"', ...flags, "resume", "th-1",
    ]);
  });

  it("quotes values as TOML strings, and refuses a name that would be another key", () => {
    const odd = codexMcpArgs("omp", { ...mcp, args: ['/a "b"\\c'], env: { X: "line\nbreak" } });
    expect(odd).toContain('mcp_servers.omp.args=["/a \\"b\\"\\\\c"]');
    expect(odd).toContain('mcp_servers.omp.env.X="line\\nbreak"');
    expect(() => codexMcpArgs("omp.x", mcp)).toThrow();
    expect(() => codexMcpArgs("omp", { ...mcp, env: { "A.B": "x" } })).toThrow();
  });
});

describe("codexPrompt", () => {
  it("fences UCCH's instructions apart from the person's request", () => {
    expect(codexPrompt("fix it", "INFO")).toBe(
      `<ucch_instructions>\n${CODEX_IMAGE_INSTRUCTIONS}\n\nINFO\n</ucch_instructions>\n\n<user_request>\nfix it\n</user_request>`,
    );
  });

  it("still fences the request, with the image rules alone, when a turn is handed nothing else", () => {
    expect(codexPrompt("fix it")).toBe(
      `<ucch_instructions>\n${CODEX_IMAGE_INSTRUCTIONS}\n</ucch_instructions>\n\n<user_request>\nfix it\n</user_request>`,
    );
  });

  it("sends a slash command exactly as written", () => {
    expect(codexPrompt("/review src", "INFO")).toBe("/review src");
    expect(codexPrompt("  /status")).toBe("  /status");
  });
});

describe("CodexNormaliser", () => {
  let clock = 0;
  const events = feed(new CodexNormaliser({ ...ids, workspace: WORKSPACE, now: () => (clock += 100) }), fixture);

  it("opens the session from thread.started", () => {
    expect(events[0]).toEqual({
      type: "agent.session_started",
      threadId: ids.threadId,
      turnId: ids.turnId,
      provider: "codex",
      sessionId: "0199a213-7f52-7b21-9d3b-0c4f4d0a7d11",
    });
  });

  it("maps reasoning to a thinking delta", () => {
    expect(events[1]).toMatchObject({ type: "agent.thinking_delta", text: "I should look at the file first." });
  });

  it("maps a command to a bash tool call and result with a duration", () => {
    const use = events.find((e) => e.type === "agent.tool_use" && e.toolUseId === "item_1");
    const result = events.find((e) => e.type === "agent.tool_result" && e.toolUseId === "item_1");
    expect(use).toMatchObject({ name: "bash", input: { command: "bash -lc ls" } });
    expect(result).toMatchObject({ content: "README.md\nsrc\nexit code: 0", isError: false, durationMs: 100 });
  });

  it("turns a file_change into a tool row and workspace-relative file events", () => {
    const changed = events.filter((e) => e.type === "file.changed");
    expect(changed).toEqual([
      { type: "file.changed", projectId: ids.projectId, path: "src/index.ts", change: "modified" },
      { type: "file.changed", projectId: ids.projectId, path: "docs/new.md", change: "added" },
    ]);
    const use = events.find((e) => e.type === "agent.tool_use" && e.toolUseId === "item_2");
    expect(use).toMatchObject({ name: "file_change" });
  });

  it("streams a whole message as one delta and stores it durably", () => {
    const delta = events.find((e) => e.type === "agent.text_delta");
    const message = events.filter((e) => e.type === "agent.message").at(-1);
    expect(delta).toMatchObject({ text: "I updated the entry point and added a doc." });
    expect(message).toMatchObject({ content: [{ type: "text", text: "I updated the entry point and added a doc." }] });
  });

  it("closes the turn with the usage figures", () => {
    expect(events.at(-1)).toEqual({
      type: "agent.turn_completed",
      threadId: ids.threadId,
      turnId: ids.turnId,
      stopReason: "end_turn",
      // Codex counts the cached prefix inside input_tokens; UCCH's input is uncached.
      usage: { inputTokens: 24763 - 24448, outputTokens: 122, cacheReadInputTokens: 24448, cacheCreationInputTokens: 0 },
      costUsd: 0,
    });
  });

  it("maps failures and a failed command", () => {
    const n = new CodexNormaliser({ ...ids, workspace: WORKSPACE });
    expect(n.push(JSON.stringify({ type: "turn.failed", error: { message: "quota exhausted" } }))).toEqual([
      { type: "agent.turn_failed", threadId: ids.threadId, turnId: ids.turnId, error: "quota exhausted" },
    ]);
    const m = new CodexNormaliser({ ...ids, workspace: WORKSPACE });
    const [use, result] = m.push(
      JSON.stringify({ type: "item.completed", item: { id: "c", type: "command_execution", command: "false", aggregated_output: "", exit_code: 1, status: "failed" } }),
    );
    expect(use?.type).toBe("agent.tool_use");
    expect(result).toMatchObject({ type: "agent.tool_result", isError: true });
  });

  // Built from `codex exec --json`'s shape and 0.166.0's own message text:
  // no logged-in Codex was at hand to record a real one (spike report).
  it("fails a usage limit once, flagged, though Codex prints it twice", () => {
    const n = new CodexNormaliser({ ...ids, workspace: WORKSPACE });
    const limit = readFileSync(join(import.meta.dirname, "fixtures", "codex-limit.jsonl"), "utf8");
    const failed = feed(n, limit).filter((e) => e.type === "agent.turn_failed");
    expect(failed).toEqual([
      {
        type: "agent.turn_failed",
        threadId: ids.threadId,
        turnId: ids.turnId,
        error: expect.stringContaining("You’ve hit your usage limit."),
        limit: true,
      },
    ]);
    expect(n.finish({ code: 1, signal: null, interrupted: false, stderrTail: "" })).toEqual([]);
  });

  it("draws Codex's own image generation as a running image_generate call", () => {
    const n = new CodexNormaliser({ ...ids, workspace: WORKSPACE });
    const started = feed(n, JSON.stringify({ type: "item.started", item: { id: "ig_1", type: "image_generation", revised_prompt: "A cat smiling" } }));
    expect(started).toEqual([
      { type: "agent.tool_use", threadId: ids.threadId, turnId: ids.turnId, toolUseId: "ig_1", name: "image_generate", input: { prompt: "A cat smiling" } },
    ]);
    const done = feed(n, JSON.stringify({ type: "item.completed", item: { id: "ig_1", type: "image_generation", status: "completed", saved_path: "/codex/generated_images/x.png" } }));
    expect(done).toEqual([
      expect.objectContaining({ type: "agent.tool_result", toolUseId: "ig_1", isError: false, content: expect.stringMatching(/shown with the reply/) }),
    ]);
    // The picture itself still comes from the rollout, at the end of the turn.
    expect(n.imagePaths.has("/codex/generated_images/x.png")).toBe(true);
  });

  it("flags a run that died on a limit, and nothing else", () => {
    const n = new CodexNormaliser({ ...ids, workspace: WORKSPACE });
    expect(n.finish({ code: 1, signal: null, interrupted: false, stderrTail: "Quota exceeded. Check your plan and billing details." })).toEqual([
      expect.objectContaining({ type: "agent.turn_failed", limit: true }),
    ]);
    for (const text of [
      "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits",
      "You’ve hit your usage limit for gpt-5-codex. Switch to another model now, or try again at 3:06 PM.",
      "Your workspace is out of credits. Add credits to continue.",
      "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
    ]) {
      expect(isCodexLimit(text), text).toBe(true);
    }
    expect(isCodexLimit("To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.")).toBe(false);
    expect(isCodexLimit("stream disconnected before completion")).toBe(false);
  });

  it("closes an interrupted run as cancelled", () => {
    const n = new CodexNormaliser({ ...ids, workspace: WORKSPACE });
    expect(n.finish({ code: null, signal: "SIGINT", interrupted: true, stderrTail: "" })).toEqual([
      expect.objectContaining({ type: "agent.turn_completed", stopReason: "cancelled" }),
    ]);
  });
});

describe("probeCodex", () => {
  const ctx = (host: FakeProcessHost) => ({ cwd: "/tmp", env: { PATH: "/usr/bin" }, host });

  it("reports not installed, with the warning, when the binary is absent", async () => {
    const health = await probeCodex(ctx(new FakeProcessHost([])), "codex");
    expect(health).toMatchObject({ installed: false, authenticated: false, authMode: "none" });
    expect(health.warnings?.[0]).toMatch(/advanced path/);
  });

  it("reads the login status prose", async () => {
    const host = new FakeProcessHost([
      { match: (a) => a[1] === "--version", lines: [stdout("codex-cli 0.42.0")] },
      { match: (a) => a[1] === "exec", lines: [stdout("--ignore-rules")] },
      { match: (a) => a[1] === "login", lines: [stdout("Logged in using ChatGPT")] },
    ]);
    const health = await probeCodex(ctx(host), "codex");
    expect(health).toMatchObject({ installed: true, authenticated: true, authMode: "subscription", version: "0.42.0" });
    expect(health.caps.ignoreRules).toBe(true);
  });

  it("treats a non-zero login status as signed out", async () => {
    const host = new FakeProcessHost([
      { match: (a) => a[1] === "--version", lines: [stdout("codex-cli 0.42.0")] },
      { match: (a) => a[1] === "exec", lines: [] },
      { match: (a) => a[1] === "login", lines: [stdout("Not logged in")], exit: { code: 1, signal: null } },
    ]);
    expect(await probeCodex(ctx(host), "codex")).toMatchObject({ authenticated: false, authMode: "none" });
  });
});

describe("Codex sandbox fallback", () => {
  const ctx = (host: FakeProcessHost) => ({ cwd: "/tmp", env: { PATH: "/usr/bin" }, host });
  const installed = [
    { match: (a: readonly string[]) => a[1] === "--version", lines: [stdout("codex-cli 0.166.0")] },
    { match: (a: readonly string[]) => a[1] === "login", lines: [stdout("Logged in using ChatGPT")] },
  ];
  const blocked = {
    match: (a: readonly string[]) => a[1] === "sandbox",
    lines: [stderr("bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.")],
    exit: { code: 1, signal: null },
  };

  it("maps policy and probe to a mode", () => {
    expect(codexSandboxMode("auto", { ignoreRules: false })).toBe("workspace-write");
    expect(codexSandboxMode("auto", { ignoreRules: false, sandbox: true })).toBe("workspace-write");
    expect(codexSandboxMode("auto", { ignoreRules: false, sandbox: false })).toBe("danger-full-access");
    expect(codexSandboxMode("workspace-write", { ignoreRules: false, sandbox: false })).toBe("workspace-write");
    expect(codexSandboxMode("danger-full-access", { ignoreRules: false, sandbox: true })).toBe("danger-full-access");
  });

  it("reads the probe: works, blocked, or unknown", async () => {
    expect(await probeCodexSandbox(ctx(new FakeProcessHost([{ match: (a) => a[1] === "sandbox" }])), "codex")).toBe(true);
    expect(await probeCodexSandbox(ctx(new FakeProcessHost([blocked])), "codex")).toBe(false);
    // An old CLI without the subcommand says nothing about namespaces.
    expect(await probeCodexSandbox(ctx(new FakeProcessHost([])), "codex")).toBeUndefined();
  });

  it("runs with full access, and says so, where bubblewrap cannot start", async () => {
    const host = new FakeProcessHost([...installed, blocked, { match: (a) => a[1] === "exec", lines: fixture.trim().split("\n").map(stdout) }]);
    const provider = new CodexProvider("codex", () => true);
    const health = await provider.probe(ctx(host));
    expect(health.warnings?.some((w) => /full access/.test(w))).toBe(true);
    const run = provider.run({ ctx: { cwd: WORKSPACE, env: { PATH: "/usr/bin", CODEX_HOME: "/creds" }, host }, prompt: "x", ...ids });
    for await (const _ of run.events) { /* drain */ }
    expect(host.spawned.find((s) => s.argv.includes("--json"))?.argv.join(" ")).toContain("--sandbox danger-full-access");
  });

  it("keeps workspace-write when the policy pins it, without probing", async () => {
    const host = new FakeProcessHost([...installed, blocked, { match: (a) => a[1] === "exec", lines: fixture.trim().split("\n").map(stdout) }]);
    const provider = new CodexProvider("codex", () => true, "workspace-write");
    await provider.probe(ctx(host));
    expect(host.spawned.some((s) => s.argv[1] === "sandbox")).toBe(false);
    const run = provider.run({ ctx: { cwd: WORKSPACE, env: { PATH: "/usr/bin", CODEX_HOME: "/creds" }, host }, prompt: "x", ...ids });
    for await (const _ of run.events) { /* drain */ }
    expect(host.spawned.find((s) => s.argv.includes("--json"))?.argv.join(" ")).toContain("--sandbox workspace-write");
  });
});

describe("CodexProvider.run", () => {
  it("feeds the prompt on stdin and refuses an API key", async () => {
    const host = new FakeProcessHost([{ match: (a) => a[1] === "exec", lines: fixture.trim().split("\n").map(stdout) }]);
    const provider = new CodexProvider("codex", () => false);
    const run = provider.run({ ctx: { cwd: WORKSPACE, env: { PATH: "/usr/bin", CODEX_HOME: "/creds" }, host }, prompt: "fix it", effort: "high", ...ids });
    const events: DomainEvent[] = [];
    for await (const event of run.events) events.push(event);
    expect(host.spawned[0]?.stdin).toContain("<image-output>");
    expect(host.spawned[0]?.stdin).toMatch(/<user_request>\nfix it\n<\/user_request>$/);
    expect(host.spawned[0]?.argv).toContain("--skip-git-repo-check");
    expect(host.spawned[0]?.argv).toContain('model_reasoning_effort="high"');
    expect(events.at(-1)?.type).toBe("agent.turn_completed");

    expect(() =>
      provider.run({ ctx: { cwd: WORKSPACE, env: { OPENAI_API_KEY: "sk" }, host }, prompt: "x", ...ids }),
    ).toThrow(/OPENAI_API_KEY/);
  });
});

describe("a plan-mode draft on Codex", () => {
  it("runs in a read-only sandbox", async () => {
    const host = new FakeProcessHost([{ match: (a) => a[1] === "exec", lines: fixture.trim().split("\n").map(stdout) }]);
    const run = new CodexProvider("codex", () => true).run({ ctx: { cwd: WORKSPACE, env: { PATH: "/usr/bin" }, host }, prompt: "plan it", readOnly: true, ...ids });
    for await (const _ of run.events) void _;
    expect(host.spawned[0]?.argv.join(" ")).toContain("--sandbox read-only");
  });
});

describe("native collaboration replay", () => {
  it("does not reopen a completed worker when its spawn item is replayed", () => {
    const n = new CodexNormaliser({ projectId: "11111111-1111-4111-8111-111111111111", threadId: "22222222-2222-4222-8222-222222222222", turnId: "33333333-3333-4333-8333-333333333333", workspace: "/tmp" });
    const spawn = JSON.stringify({ type: "item.completed", item: { id: "spawn", type: "collab_tool_call", tool: "spawn_agent", status: "completed", receiver_thread_ids: ["child"], agents_states: { child: { status: "running" } } } });
    n.push(spawn);
    const completed = n.push(JSON.stringify({ type: "item.completed", item: { id: "wait", type: "collab_tool_call", tool: "wait", agents_states: { child: { status: "completed", message: "Done" } } } }));
    expect(completed).toContainEqual(expect.objectContaining({ type: "agent.subagent_finished", status: "completed" }));
    expect(n.push(spawn)).toEqual([]);
    expect(n.push(JSON.stringify({ type: "item.updated", item: JSON.parse(spawn).item }))).toEqual([]);
  });
});

it("does not present an unidentified successful spawn call as a completed child", () => {
  const n = new CodexNormaliser({ projectId: "11111111-1111-4111-8111-111111111111", threadId: "22222222-2222-4222-8222-222222222222", turnId: "33333333-3333-4333-8333-333333333333", workspace: "/tmp" });
  const events = n.push(JSON.stringify({ type: "item.completed", item: { id: "unknown-spawn", type: "collab_tool_call", tool: "spawn_agent", status: "completed" } }));
  expect(events).toContainEqual(expect.objectContaining({ type: "agent.tool_use", name: "codex:spawn_agent" }));
  expect(events.some(event => event.type === "agent.subagent_started")).toBe(false);
});

describe("targeted native worker chat", () => {
  it("resumes the parent and explicitly targets the existing worker", async () => {
    const { codexSubagentPrompt } = await import("./codex.js");
    const prompt = codexSubagentPrompt("Update your task", "parent:/root/alpha", "parent");
    expect(prompt).toContain('"/root/alpha"');
    expect(prompt).toContain("collaboration.followup_task");
    expect(prompt).toContain("Update your task");
    expect(prompt).toContain("Do not spawn a replacement");
    expect(() => codexSubagentPrompt("hello", "other:/root/alpha", "parent")).toThrow();
    expect(() => codexSubagentPrompt("hello", "parent:/root/alpha\nother", "parent")).toThrow();
  });
});

describe("codexRateLimits", () => {
  it("reads account/rateLimits/read as session and weekly windows", async () => {
    const { codexRateLimits } = await import("./codex.js");
    expect(codexRateLimits({ rateLimits: {
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1794647687 },
      secondary: { usedPercent: 133, windowDurationMins: 10080, resetsAt: 1794834602 },
      rateLimitReachedType: null,
    }, ordinaryUsageAllowed: true })).toEqual({
      limited: false,
      windows: [
        { id: "session", usedPercent: 12, resetsAt: new Date(1794647687 * 1000).toISOString(), minutes: 300 },
        { id: "weekly", usedPercent: 100, resetsAt: new Date(1794834602 * 1000).toISOString(), minutes: 10080 },
      ],
    });
    expect(codexRateLimits({ rateLimits: { primary: { usedPercent: 100 }, rateLimitReachedType: "primary" } }).limited).toBe(true);
    expect(codexRateLimits({ rateLimits: { primary: { usedPercent: 40 } }, ordinaryUsageAllowed: false }).limited).toBe(true);
    // An older CLI does not say whether requests go through.
    expect(codexRateLimits(null)).toEqual({ windows: [], limited: null });
  });

  it("reads the plan's usage from a rollout's token_count, and leaves out one model's own allowance", async () => {
    const { codexRolloutRateLimit } = await import("./codex.js");
    const limits = {
      limit_id: "codex",
      primary: { used_percent: 100, window_minutes: 300, resets_at: 1794647687 },
      secondary: { used_percent: 31.5, window_minutes: 10080, resets_at: 1794834602 },
      rate_limit_reached_type: "rate_limit_reached",
    };
    const at = new Date(1794647687 * 1000).toISOString();
    expect(codexRolloutRateLimit(limits)).toEqual({ status: "rejected", resetsAt: at, windows: [
      { id: "session", usedPercent: 100, resetsAt: at, minutes: 300 },
      { id: "weekly", usedPercent: 31.5, resetsAt: new Date(1794834602 * 1000).toISOString(), minutes: 10080 },
    ] });
    expect(codexRolloutRateLimit({ ...limits, rate_limit_reached_type: null })).toMatchObject({ status: "allowed", resetsAt: null });
    expect(codexRolloutRateLimit({ ...limits, limit_id: "codex_other" })).toBeNull();
    expect(codexRolloutRateLimit({ limit_id: "codex", primary: null, secondary: null })).toBeNull();
  });

  it("asks the CLI's own app server, never a vendor endpoint", async () => {
    const { readCodexRateLimits } = await import("./codex.js");
    const host = new FakeProcessHost([{ match: (a) => a[1] === "app-server", lines: [
      stdout('{"id":1,"result":{}}'),
      stdout(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } } })),
    ] }]);
    const result = await readCodexRateLimits({ cwd: "/w", env: {}, host }, "codex");
    expect(result.windows).toEqual([{ id: "session", usedPercent: 5, resetsAt: null, minutes: 300 }]);
    expect(host.spawned[0]?.argv).toEqual(["codex", "app-server"]);
  });
});

it("leaves output capture to the explicit wrapper on Codex", async () => {
  const host = new FakeProcessHost([]);
  const provider = new CodexProvider("codex", () => true);
  expect(await provider.capturesOutput({ host, cwd: WORKSPACE, env: {} })).toBe(false);
  expect(host.spawned).toHaveLength(0);
});
