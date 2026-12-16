import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";

const dir = mkdtempSync(".capture-");
const envFile = join(dir, "env");
const socketPath = join(dir, "sock");
const text = "é".repeat(5000);
const requests: unknown[] = [];
const server = createServer(socket => {
  let buffer = "";
  socket.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    if (!buffer.endsWith("\n")) return;
    const request = JSON.parse(buffer);
    requests.push(request);
    if (request.args.title === "stall") return;
    socket.end(JSON.stringify({ type: "result", text: JSON.stringify({ id: "out_abcdefghij" }) }) + "\n");
  });
});

beforeAll(async () => {
  buildSync({
    entryPoints: ["capture-hook", "capture-cli"].map(name => join(import.meta.dirname, name + ".ts")),
    bundle: true, platform: "node", format: "esm", outdir: dir, outExtension: { ".js": ".mjs" },
  });
  writeFileSync(envFile, JSON.stringify({ UCCH_SCHEDULER_SOCK: socketPath, UCCH_BRIDGE_TOKEN: "lease" }));
  server.listen(socketPath);
  await once(server, "listening");
});

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function invoke(input: string, args: string[] = [], file = envFile) {
  const script = join(dir, args.length ? "capture-cli.mjs" : "capture-hook.mjs");
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, UCCH_BRIDGE_ENV_FILE: file } });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stdin.end(input);
  expect((await once(child, "close"))[0]).toBe(0);
  return output;
}

function payload(tool_name: string, tool_response: unknown, command = "test") {
  return JSON.stringify({ tool_name, tool_input: { command, url: "https://example.org" }, tool_response });
}

it("stores a byte count and preserves each Claude response shape", async () => {
  const marker = expect.stringContaining("out_abcdefghij");
  for (const [name, response, expected] of [
    ["Bash", { stdout: text, exitCode: 2 }, { stdout: marker, exitCode: 2 }],
    ["Bash", { stdout: "", stderr: text, exitCode: 1 }, { stdout: "", stderr: marker, exitCode: 1 }],
    ["WebFetch", { result: text, code: 200 }, { result: marker, code: 200 }],
    ["mcp__omp__test", text, marker],
    ["mcp__omp__test", [{ type: "text", text }], [{ type: "text", text: marker }]],
  ] as const) {
    const result = JSON.parse(await invoke(payload(name, response)));
    expect(result.hookSpecificOutput).toEqual({ hookEventName: "PostToolUse", updatedToolOutput: expected });
    expect(requests.at(-1)).toMatchObject({ token: "lease", name: "output_store", args: { text, raw_bytes: 10000 } });
  }
});

it("ignores malformed input, images, bounded reads and the exact threshold", async () => {
  const count = requests.length;
  for (const input of ["{", payload("Read", text), payload("mcp__omp__output_read", text),
    payload("Bash", { stdout: text, isImage: true }), payload("Bash", { stdout: text.slice(0, 4096) }),
    payload("mcp__omp__test", [{ type: "text", text }, { type: "image" }])]) {
    expect(await invoke(input)).toBe("");
  }
  expect(requests).toHaveLength(count);
});

it("fails open for an absent socket or a stalled scheduler", async () => {
  const missing = join(dir, "missing");
  writeFileSync(missing, JSON.stringify({ UCCH_SCHEDULER_SOCK: missing + ".sock", UCCH_BRIDGE_TOKEN: "lease" }));
  expect(await invoke(payload("Bash", { stdout: text }), [], missing)).toBe("");
  expect(await invoke(payload("Bash", { stdout: text }, "stall"))).toBe("");
});

it("uses the same store for large wrapper output", async () => {
  const result = await invoke("", ["--", process.execPath, "-e", "process.stdout.write('x'.repeat(10000))"]);
  expect(result).toContain("out_abcdefghij");
  expect(result.length).toBeLessThan(8192);
});

it("counts discarded bytes and lines while retaining the actual final line", async () => {
  const result = await invoke("", ["--", process.execPath, "-e", "process.stdout.write('x\\n'.repeat(2700000) + 'END')"]);
  expect(result).toContain("5,394,884 bytes (2,697,442 lines)");
  expect(result.endsWith("END")).toBe(true);
  expect(requests.at(-1)).toMatchObject({ args: { raw_bytes: 5400003 } });
});
