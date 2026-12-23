import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostExecutor, type ApprovalRequest } from "@ucch/agent";
import { REMOTE_SSH_TOOLS } from "@ucch/protocol/plain";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeSshToolNames,
  foldRemoteCliEvent,
  nativeToolOf,
  remoteCliInstructions,
  remoteCliPermission,
  remoteCliResult,
  remoteCliTally,
  REMOTE_CLI_RULES,
  remoteImageName,
  remoteScratchDir,
  remoteSshHostTools,
  runRemoteSshTool,
} from "./remote-cli-turn.js";

const CHAT = "11111111-1111-4111-8111-111111111111";
const TURN = "22222222-2222-4222-8222-222222222222";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function host(): { dir: string; executor: HostExecutor } {
  const dir = mkdtempSync(join(tmpdir(), "remote-cli-"));
  dirs.push(dir);
  return { dir, executor: new HostExecutor(dir) };
}

describe("the Terminal agent's CLI turn helpers", () => {
  it("adds the ssh rules to the conversation's prompt", () => {
    expect(remoteCliInstructions("You manage web-1.")).toBe(`You manage web-1.\n\n${REMOTE_CLI_RULES}`);
    expect(remoteCliInstructions("  ")).toBe(REMOTE_CLI_RULES);
    expect(REMOTE_CLI_RULES).toContain("never run local commands");
    for (const tool of REMOTE_SSH_TOOLS) expect(REMOTE_CLI_RULES).toContain(tool);
  });

  it("maps each ssh tool to its native tool, and offers OMP the native schemas under ssh names", () => {
    expect(REMOTE_SSH_TOOLS.map(nativeToolOf)).toEqual(["bash", "read_file", "write_file", "edit_file", "delete_file"]);
    const tools = remoteSshHostTools();
    expect(tools.map((tool) => tool.name)).toEqual([...REMOTE_SSH_TOOLS]);
    const edit = tools.find((tool) => tool.name === "ssh_edit_file")!;
    expect(Object.keys((edit.parameters as { properties: object }).properties)).toEqual(["path", "old_string", "new_string", "replace_all"]);
    expect(edit.description).toMatch(/^On the SSH server: /);
    expect(claudeSshToolNames()).toEqual(REMOTE_SSH_TOOLS.map((tool) => `mcp__omp__${tool}`));
  });

  it("puts each conversation in a scratch folder of its own under the subject, refusing odd ids", () => {
    expect(remoteScratchDir("/creds", "user-1", CHAT)).toBe(`/creds/user-1/remote-chats/${CHAT}`);
    expect(() => remoteScratchDir("/creds", "user-1", "../../etc")).toThrow(/conversation id/);
    expect(() => remoteScratchDir("/creds", "../u", CHAT)).toThrow(/subject/);
    expect(remoteImageName(TURN, 0, "image/jpeg")).toBe(`${TURN}-0.jpg`);
    expect(remoteImageName(TURN, 2, "image/png")).toBe(`${TURN}-2.png`);
  });

  it("allows only an ssh tool when a CLI asks, and never Antigravity's own tools", () => {
    expect(remoteCliPermission("claude", "mcp__omp__ssh_bash", {})).toBe("allow");
    expect(remoteCliPermission("claude", "Bash", { command: "ls" })).toBe("deny");
    expect(remoteCliPermission("claude", "mcp__omp__ssh_bashful", {})).toBe("deny");
    expect(remoteCliPermission("omp", "ssh_write_file", {})).toBe("allow");
    expect(remoteCliPermission("omp", "bash", {})).toBe("deny");
    expect(remoteCliPermission("antigravity", "ssh_read_file", { kind: "other" })).toBe("allow");
    expect(remoteCliPermission("antigravity", "omp/ssh_bash", { kind: "other" })).toBe("allow");
    expect(remoteCliPermission("antigravity", "ssh_bash", { kind: "execute" })).toBe("deny");
    expect(remoteCliPermission("antigravity", "echo ssh_bash", { kind: "other" })).toBe("deny");
  });

  it("adds up the turn: its last answer, usage, session and reading, the window filled in when unknown", () => {
    const tally = remoteCliTally();
    const ids = { threadId: CHAT, turnId: TURN };
    foldRemoteCliEvent(tally, { type: "agent.session_started", ...ids, provider: "claude", sessionId: "s-1" });
    foldRemoteCliEvent(tally, { type: "agent.message", ...ids, messageId: "m1", content: [{ type: "text", text: "first" }] } as never);
    foldRemoteCliEvent(tally, { type: "agent.message", ...ids, messageId: "m2", content: [{ type: "text", text: "done" }] } as never);
    foldRemoteCliEvent(tally, { type: "context.usage", ...ids, usedTokens: 1200, windowTokens: null, thresholdTokens: null });
    const usage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    foldRemoteCliEvent(tally, { type: "agent.turn_completed", ...ids, stopReason: null, usage, costUsd: 0.01 });
    const result = remoteCliResult(tally, { provider: "claude", model: undefined, resumeToken: null });
    expect(result).toMatchObject({ text: "done", usage, costUsd: 0.01, providerSessionId: "s-1" });
    expect(result.contextReading?.tokens).toBe(1200);
    expect(result.contextReading?.limit).toBeGreaterThan(0);
    // No session named: the one resumed stays the one to resume.
    expect(remoteCliResult(remoteCliTally(), { provider: "codex", model: "gpt-5", resumeToken: "r-1" })).toMatchObject({ providerSessionId: "r-1", model: "gpt-5" });
    expect(remoteCliResult(remoteCliTally(), { provider: "codex", model: undefined, resumeToken: null }).contextReading).toBeUndefined();
  });
});

describe("runRemoteSshTool", () => {
  const signal = new AbortController().signal;

  it("runs the native tool on the executor, asking first for a change and not for a read", async () => {
    const { dir, executor } = host();
    writeFileSync(join(dir, "app.conf"), "port=80\n");
    const asked: ApprovalRequest[] = [];
    const common = { chatId: CHAT, turnId: TURN, executor: async () => executor, signal, approve: async (request: ApprovalRequest) => (asked.push(request), { behavior: "allow" as const }) };

    const read = await runRemoteSshTool({ ...common, name: "ssh_read_file", args: { path: "app.conf" } });
    expect("text" in read && read.text).toContain("port=80");
    expect(asked).toEqual([]);

    const edited = await runRemoteSshTool({ ...common, name: "ssh_edit_file", args: { path: "app.conf", old_string: "80", new_string: "8080" } });
    expect("text" in edited).toBe(true);
    expect(readFileSync(join(dir, "app.conf"), "utf8")).toBe("port=8080\n");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ toolName: "ssh_edit_file", permission: "write", input: { path: "app.conf", old_string: "80", new_string: "8080" } });

    const ran = await runRemoteSshTool({ ...common, name: "ssh_bash", args: { command: "cat app.conf" } });
    expect("text" in ran && ran.text).toContain("port=8080");
    expect(asked.map((request) => request.toolName)).toEqual(["ssh_edit_file", "ssh_bash"]);
  });

  it("says the person refused, and runs nothing", async () => {
    const { dir, executor } = host();
    const outcome = await runRemoteSshTool({
      chatId: CHAT,
      name: "ssh_write_file",
      args: { path: "x.txt", content: "hi" },
      executor: async () => executor,
      approve: async () => ({ behavior: "deny" }),
      signal,
    });
    expect(outcome).toEqual({ error: "the person refused" });
    expect(() => readFileSync(join(dir, "x.txt"))).toThrow();
  });

  it("refuses a name that is not an ssh tool, a turn with no connection, and bad arguments", async () => {
    const { executor } = host();
    const allow = async () => ({ behavior: "allow" as const });
    expect(await runRemoteSshTool({ chatId: CHAT, name: "bash", args: {}, executor: async () => executor, approve: allow, signal })).toMatchObject({ error: expect.stringContaining("no ssh tool") });
    expect(await runRemoteSshTool({ chatId: CHAT, name: "ssh_bash", args: { command: "true" }, executor: async () => null, approve: allow, signal })).toMatchObject({ error: expect.stringContaining("no connection") });
    const bad = await runRemoteSshTool({ chatId: CHAT, name: "ssh_read_file", args: { nope: 1 }, executor: async () => executor, approve: allow, signal });
    expect("error" in bad).toBe(true);
  });
});
