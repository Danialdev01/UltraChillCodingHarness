import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { HostProcessHost, type ProcessHost, type RunResult, type SpawnSpec } from "@ucch/providers";
import { afterEach, describe, expect, it } from "vitest";
import { readBridgeConfig } from "./config.js";
import { createBridgeServer } from "./server.js";

/** fake-omp answers `--version` as 18.14.1 does, with no key and no network. */
const FAKE_OMP = join(import.meta.dirname, "../../../scripts/load/fake-omp.mjs");

const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

async function connect(env: NodeJS.ProcessEnv, host: ProcessHost = new HostProcessHost(), parentEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH }) {
  const server = createBridgeServer(readBridgeConfig(env, import.meta.dirname), host, parentEnv);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

/** A host that records what it was asked to run and answers as told. */
function recording(answer: Partial<RunResult> | Error) {
  const seen: SpawnSpec[] = [];
  const host: ProcessHost = {
    spawn: () => {
      throw new Error("not used");
    },
    run: async (spec) => {
      seen.push(spec);
      if (answer instanceof Error) throw answer;
      return { code: 0, signal: null, stdout: "", stderr: "", ...answer };
    },
  };
  return { host, seen };
}

describe("the omp bridge", () => {
  it("offers omp_ping and the §10.2 tools, each with an input schema", async () => {
    const client = await connect({ UCCH_OMP_BIN: FAKE_OMP });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "omp_ping",
      "omp_task",
      "omp_review",
      "omp_symbols",
      "omp_rename",
      "omp_codemod",
      "omp_debug",
      "omp_recall",
      "omp_retain",
      "omp_handoff_brief",
    ]);
    const task = tools.find((tool) => tool.name === "omp_task")!;
    expect(task.inputSchema).toMatchObject({
      type: "object",
      properties: { agent: { enum: ["scout", "reviewer", "security-reviewer", "sonic"] } },
      required: ["agent", "assignment"],
    });
    const rename = tools.find((tool) => tool.name === "omp_rename")!;
    expect(rename.inputSchema.required).toEqual(["symbol", "file", "newName", "apply"]);
  });

  it("offers ucch_agent alone when the turn has subagents but not OMP's tools", async () => {
    const client = await connect({ UCCH_OMP_BIN: FAKE_OMP, UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BRIDGE_SUBAGENTS: "1" });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["ucch_agent"]);
    expect(tools[0]!.inputSchema.required).toEqual(["description", "task"]);
    // Never deferred behind Claude Code's ToolSearch (plan2 §2.4).
    expect(tools[0]!._meta).toEqual({ "anthropic/alwaysLoad": true });
  });

  it("leaves every tool but the essentials to ToolSearch", async () => {
    const client = await connect({ UCCH_OMP_BIN: FAKE_OMP, UCCH_BRIDGE_SUBAGENTS: "1", UCCH_WIDGETS: "1", UCCH_BRIDGE_MESSAGING: "1" });
    const { tools } = await client.listTools();
    const pinned = tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] === true).map((tool) => tool.name);
    expect(pinned.sort()).toEqual(["show_widget", "ucch_agent"]);
    expect(tools.length).toBeGreaterThan(pinned.length);
  });

  it("offers show_widget only when widgets are allowed, and answers it without running anything", async () => {
    const without = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BRIDGE_SUBAGENTS: "1" });
    expect((await without.listTools()).tools.map((tool) => tool.name)).not.toContain("show_widget");

    const { host, seen } = recording({ stdout: "x" });
    const client = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_WIDGETS: "1" }, host);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["show_widget"]);
    expect(tools[0]!.annotations?.readOnlyHint).toBe(true);
    expect(tools[0]!.inputSchema.required).toEqual(["title", "widget_code"]);

    const result = await client.callTool({ name: "show_widget", arguments: { title: "t", widget_code: "<svg></svg>" } });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: '{"ok":true}' }]);
    expect(seen).toEqual([]);

    const big = await client.callTool({ name: "show_widget", arguments: { title: "t", widget_code: "x".repeat(200_001) } });
    expect(big.isError).toBe(true);
  });

  it("routes both output tools through the turn lease", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-spawn-"));
    const path = join(dir, "s.sock");
    const seen: unknown[] = [];
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.once("data", (line: string) => {
        seen.push(JSON.parse(line));
        socket.end(`${JSON.stringify({ type: "result", text: "found it" })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const client = await connect({
        UCCH_BRIDGE_OMP_TOOLS: "0",
        UCCH_BRIDGE_OUTPUTS: "1",
        UCCH_SCHEDULER_SOCK: path,
        UCCH_BRIDGE_TOKEN: "tok",
      });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["output_search", "output_read"]);
      const calls = [
        { name: "output_search", args: { query: "error", output_id: "out_1", limit: null } },
        { name: "output_read", args: { output_id: "out_1", from_line: 2 } },
      ];
      for (const { name, args } of calls) {
        expect(await client.callTool({ name, arguments: args })).toEqual({ content: [{ type: "text", text: "found it" }] });
      }
      expect(seen).toEqual(calls.map(({ name, args }) => ({ type: "collaboration", token: "tok", name, args })));
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("in SSH mode lists the ssh tools alone, always loaded, and asks the server for each", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-ssh-"));
    const path = join(dir, "s.sock");
    const seen: unknown[] = [];
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as { name: string };
        seen.push(request);
        socket.end(`${JSON.stringify(request.name === "ssh_delete_file" ? { type: "error", reason: "the person refused" } : { type: "result", text: "ok" })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      // Everything else asked for too: SSH mode ignores it all.
      const client = await connect({
        UCCH_OMP_BIN: FAKE_OMP,
        OPENROUTER_API_KEY: "sk-or-test",
        UCCH_BRIDGE_SSH: "1",
        UCCH_BRIDGE_SUBAGENTS: "1",
        UCCH_BRIDGE_MESSAGING: "1",
        UCCH_BRIDGE_KNOWLEDGE: "1",
        UCCH_BRIDGE_OUTPUTS: "1",
        UCCH_BRIDGE_CODE_INDEX: "1",
        UCCH_BRIDGE_SKILLS: "1",
        UCCH_WIDGETS: "1",
        UCCH_BROWSER: "1",
        UCCH_SCHEDULER_SOCK: path,
        UCCH_BRIDGE_TOKEN: "tok",
      });
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["ssh_bash", "ssh_read_file", "ssh_write_file", "ssh_edit_file", "ssh_delete_file"]);
      expect(tools.every((tool) => tool._meta?.["anthropic/alwaysLoad"] === true)).toBe(true);
      expect(tools.find((tool) => tool.name === "ssh_read_file")?.annotations?.readOnlyHint).toBe(true);
      expect(tools.find((tool) => tool.name === "ssh_edit_file")?.inputSchema.required).toEqual(["path", "old_string", "new_string"]);

      expect(await client.callTool({ name: "ssh_bash", arguments: { command: "uptime" } })).toEqual({ content: [{ type: "text", text: "ok" }] });
      const refused = await client.callTool({ name: "ssh_delete_file", arguments: { path: "/tmp/x" } });
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([{ type: "text", text: "the person refused" }]);
      expect(seen).toEqual([
        { type: "collaboration", token: "tok", name: "ssh_bash", args: { command: "uptime" } },
        { type: "collaboration", token: "tok", name: "ssh_delete_file", args: { path: "/tmp/x" } },
      ]);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("says the ssh tools need the server when it has no socket", async () => {
    const client = await connect({ UCCH_BRIDGE_SSH: "1" });
    const result = await client.callTool({ name: "ssh_read_file", arguments: { path: "a" } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "the ssh tools need a UCCH turn" }]);
  });

  it("answers ucch_agent with the server's result over the scheduler socket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-spawn-"));
    const path = join(dir, "s.sock");
    const seen: unknown[] = [];
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.once("data", (line: string) => {
        seen.push(JSON.parse(line));
        socket.end(`${JSON.stringify({ type: "result", text: "found it" })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const client = await connect({
        UCCH_BRIDGE_OMP_TOOLS: "0",
        UCCH_BRIDGE_SUBAGENTS: "1",
        UCCH_SCHEDULER_SOCK: path,
        UCCH_BRIDGE_TOKEN: "tok",
      });
      const result = await client.callTool({
        name: "ucch_agent",
        arguments: { description: "Research", task: "Find the bug.", model: "gpt6 sol" },
      });
      expect(result).toEqual({ content: [{ type: "text", text: "found it" }] });
      expect(seen).toEqual([{ type: "spawn", token: "tok", description: "Research", task: "Find the bug.", model: "gpt6 sol" }]);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("says ucch_agent needs the server when it has no socket", async () => {
    const client = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BRIDGE_SUBAGENTS: "1" });
    const result = await client.callTool({ name: "ucch_agent", arguments: { description: "x", task: "y" } });
    expect(result.isError).toBe(true);
  });

  it("answers a tool call over MCP with omp's answer and its cost", async () => {
    const client = await connect(
      { UCCH_OMP_BIN: FAKE_OMP },
      new HostProcessHost(),
      { PATH: process.env.PATH, FAKE_OMP_FIXTURE: join(import.meta.dirname, "../../providers/src/fixtures/omp-plain.jsonl") },
    );
    const result = await client.callTool({ name: "omp_handoff_brief", arguments: { transcript: "Did a thing." } });
    expect(result.isError).toBeUndefined();
    expect((result.content as { text: string }[])[0]!.text).toMatch(/^Hello from the scripted model\.\n\nomp: 1\.2k in \/ 80 out · \$0\.0012 · \d+ s$/);
  });

  it("refuses input that does not fit a tool's schema before starting omp", async () => {
    const { host, seen } = recording({});
    const client = await connect({ UCCH_OMP_BIN: FAKE_OMP }, host);
    const result = await client.callTool({ name: "omp_task", arguments: { agent: "evil", assignment: "x" } });
    expect(result.isError).toBe(true);
    expect(seen).toEqual([]);
  });

  it("answers omp_ping with the version omp reports", async () => {
    const client = await connect({ UCCH_OMP_BIN: FAKE_OMP });
    expect(await client.callTool({ name: "omp_ping", arguments: {} })).toEqual({ content: [{ type: "text", text: "omp/18.14.1" }] });
  });

  it("runs omp in the worktree, under the subject's agent dir, with the workspace's key only", async () => {
    const { host, seen } = recording({ stdout: "omp/18.14.1\n" });
    const client = await connect(
      { UCCH_OMP_BIN: "/opt/omp", UCCH_OMP_AGENT_DIR: "/creds/u/omp/agent", UCCH_WORKTREE: "/ws/p", OPENROUTER_API_KEY: "sk-or-ws" },
      host,
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-operator", OPENROUTER_API_KEY: "sk-or-ws" },
    );
    await client.callTool({ name: "omp_ping", arguments: {} });
    expect(seen).toEqual([
      {
        argv: ["/opt/omp", "--version"],
        cwd: "/ws/p",
        env: { PATH: "/usr/bin", TERM: "dumb", CI: "1", OMP_SKIP_SETUP: "1", PI_CODING_AGENT_DIR: "/creds/u/omp/agent", OPENROUTER_API_KEY: "sk-or-ws" },
      },
    ]);
  });

  it("reports a failure as a tool error with one line, never a thrown one", async () => {
    const failed = await connect({ UCCH_OMP_BIN: "/opt/omp" }, recording({ code: 1, stderr: "error: broken install\nat …" }).host);
    expect(await failed.callTool({ name: "omp_ping", arguments: {} })).toEqual({
      content: [{ type: "text", text: "omp --version failed: error: broken install" }],
      isError: true,
    });
    const missing = await connect({ UCCH_OMP_BIN: "/nonexistent/omp" });
    const result = await missing.callTool({ name: "omp_ping", arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toMatch(/\/nonexistent\/omp/);
  });
});

it("offers messaging to children without allowing recursive spawning", async () => {
  const client = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BRIDGE_MESSAGING: "1" });
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["ucch_sessions", "ucch_session_read", "ucch_message", "ucch_inbox", "ucch_agent_status", "ucch_agent_cancel"]);
  expect((await client.callTool({ name: "ucch_message", arguments: { sessionId: "33333333-3333-4333-8333-333333333333", text: "hello" } })).isError).toBe(true);
});

describe("the shared browser on the bridge", () => {
  it("offers the browser tools only with UCCH_BROWSER, with their shared schemas", async () => {
    const without = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_WIDGETS: "1" });
    expect((await without.listTools()).tools.some((tool) => tool.name.startsWith("browser_"))).toBe(false);
    const client = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BROWSER: "1" });
    const tools = (await client.listTools()).tools.filter((tool) => tool.name.startsWith("browser_"));
    expect(tools.map((tool) => tool.name)).toHaveLength(14);
    const act = tools.find((tool) => tool.name === "browser_act")!;
    expect(act.inputSchema.properties).toHaveProperty("ref");
    expect(act.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((tool) => tool.name === "browser_screenshot")!.annotations?.readOnlyHint).toBe(true);
  });

  it("on entry lists browser_open alone, and the rest once it has succeeded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-browser-bridge-"));
    const path = join(dir, "s.sock");
    let fail = true;
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.once("data", () => {
        socket.end(`${JSON.stringify(fail ? { type: "result", text: "Blocked", isError: true } : { type: "result", text: "Opened tab t1" })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const client = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BROWSER: "entry", UCCH_SCHEDULER_SOCK: path, UCCH_BRIDGE_TOKEN: "tok" });
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        changed++;
      });
      const names = async () => (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith("browser_"));
      expect(await names()).toEqual(["browser_open"]);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("video_read");
      const args = { session: null, url: "https://example.com", new_tab: null, viewport: null };
      // A failed open unlocks nothing.
      await client.callTool({ name: "browser_open", arguments: args });
      expect(await names()).toEqual(["browser_open"]);
      fail = false;
      const opened = await client.callTool({ name: "browser_open", arguments: args });
      expect(JSON.stringify(opened)).toContain("The other browser tools are now available.");
      expect(await names()).toHaveLength(14);
      expect(changed).toBeGreaterThan(0);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs a call on the server and hands back its screenshot as an image", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-browser-bridge-"));
    const path = join(dir, "s.sock");
    const seen: unknown[] = [];
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      socket.once("data", (line: string) => {
        seen.push(JSON.parse(line));
        socket.end(`${JSON.stringify({ type: "result", text: "Saved shot.png", images: [{ mediaType: "image/png", data: "AAAA", path: "shot.png" }] })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const client = await connect({ UCCH_BRIDGE_OMP_TOOLS: "0", UCCH_BROWSER: "1", UCCH_SCHEDULER_SOCK: path, UCCH_BRIDGE_TOKEN: "tok" });
      const args = { session: "demo", tab: null, full_page: true, detail: null, ref: null, selector: null, viewport: null, name: null };
      const result = await client.callTool({ name: "browser_screenshot", arguments: args });
      expect(result).toEqual({ content: [{ type: "text", text: "Saved shot.png" }, { type: "image", data: "AAAA", mimeType: "image/png" }] });
      expect(seen).toEqual([{ type: "browser", token: "tok", op: "browser_screenshot", args }]);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the Orchestrator's tools", () => {
  const offered = async (role?: string) =>
    (await (await connect({ UCCH_OMP_BIN: FAKE_OMP, ...(role ? { UCCH_BRIDGE_ROLE: role } : {}) })).listTools()).tools
      .map((tool) => tool.name).filter((name) => name.startsWith("orchestrator_") || name === "staff_report");

  it("are offered by role, and to no other session", async () => {
    expect((await offered("orchestrator")).sort()).toEqual(["orchestrator_models", "orchestrator_overlaps", "orchestrator_sessions", "orchestrator_start", "orchestrator_stop", "orchestrator_tasks"]);
    expect(await offered("staff")).toEqual(["staff_report"]);
    expect(await offered()).toEqual([]);
    expect(await offered("admin")).toEqual([]);
  });
});
