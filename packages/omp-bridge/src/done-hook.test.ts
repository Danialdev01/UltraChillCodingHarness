import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

const dir = mkdtempSync(".done-");
const envFile = join(dir, "env");
const socketPath = join(dir, "sock");
let requests: { token: string; name: string; args: unknown }[] = [];
let reply: object = {};
const server = createServer(socket => {
  let buffer = "";
  socket.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    if (!buffer.endsWith("\n")) return;
    requests.push(JSON.parse(buffer));
    socket.end(JSON.stringify(reply) + "\n");
  });
});

beforeAll(async () => {
  buildSync({ entryPoints: [join(import.meta.dirname, "done-hook.ts")], bundle: true, platform: "node", format: "esm", outfile: join(dir, "hook.mjs") });
  writeFileSync(envFile, JSON.stringify({ UCCH_SCHEDULER_SOCK: socketPath, UCCH_BRIDGE_TOKEN: "lease" }));
  server.listen(socketPath);
  await once(server, "listening");
});

beforeEach(() => { requests = []; reply = { type: "result", text: "fix index.ts" }; });

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function invoke(event: object | string, file: string | undefined = envFile) {
  const child = spawn(process.execPath, [join(dir, "hook.mjs")], { env: { ...process.env, UCCH_BRIDGE_ENV_FILE: file } });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stdin.end(typeof event === "string" ? event : JSON.stringify(event));
  expect((await once(child, "close"))[0]).toBe(0);
  return output;
}

it("blocks a stop with the gate's report, and lets a clean one through", async () => {
  // The server owns the round cap, so a continued stop still asks it.
  for (const stop_hook_active of [false, true]) {
    expect(JSON.parse(await invoke({ hook_event_name: "Stop", stop_hook_active }))).toEqual({ decision: "block", reason: "fix index.ts" });
  }
  expect(requests[0]).toMatchObject({ token: "lease", name: "done_gate", args: {} });
  reply = { type: "result", text: "" };
  expect(await invoke({ hook_event_name: "Stop", stop_hook_active: true })).toBe("");
});

it("adds diagnostics for the files Claude and Codex edited", async () => {
  const patch = "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n-x\n+y\n*** Add File: c d.ts\n+z\n*** End Patch";
  for (const [tool_name, tool_input, paths] of [
    ["Edit", { file_path: "/w/a.ts" }, ["/w/a.ts"]],
    ["Write", { file_path: "/w/b.ts" }, ["/w/b.ts"]],
    ["apply_patch", { command: patch }, ["a.ts", "b.ts", "c d.ts"]],
  ] as const) {
    const output = JSON.parse(await invoke({ hook_event_name: "PostToolUse", tool_name, tool_input }));
    expect(output).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "fix index.ts" } });
    expect(requests.at(-1)).toMatchObject({ name: "edit_diagnostics", args: { paths } });
  }
});

it("stays silent for other events, bad input and a server that refuses or is gone", async () => {
  for (const event of ["{", "", { hook_event_name: "SessionStart" }, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } }]) {
    expect(await invoke(event)).toBe("");
  }
  expect(requests).toEqual([]);
  expect(await invoke({ hook_event_name: "Stop" }, join(dir, "missing"))).toBe("");
  reply = { type: "error", reason: "lease expired" };
  expect(await invoke({ hook_event_name: "Stop" })).toBe("");
});
