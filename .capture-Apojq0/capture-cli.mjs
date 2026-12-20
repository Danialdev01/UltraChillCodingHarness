// packages/omp-bridge/src/capture-cli.ts
import { spawn } from "node:child_process";
import { constants } from "node:os";

// packages/protocol/src/tool-output.ts
var CAPTURE_THRESHOLD_BYTES = 8192;
var CAPTURE_HEAD_BYTES = 3072;
var CAPTURE_TAIL_BYTES = 2048;
var OUTPUT_MAX_STORED_BYTES = 5 * 1024 * 1024;
var OUTPUT_THREAD_MAX_BYTES = 50 * 1024 * 1024;
var OUTPUT_TOOL_NAMES = ["output_search", "output_read"];
var CAPTURE_SKIP_TOOLS = [
  ...OUTPUT_TOOL_NAMES,
  "read_file",
  "knowledge_read",
  "use_skill",
  "ucch_agent",
  "ucch_session_read",
  "ucch_inbox"
];
var OUTPUT_STORE_REQUEST = "output_store";
var OUTPUT_HANDLE_PATTERN = /\bout_[a-z2-7]{10}\b/;
function utf8Bytes(text) {
  return new TextEncoder().encode(text).length;
}
function lineCount(text) {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return text.endsWith("\n") ? lines - 1 : lines;
}
function outputMarker(handle, hiddenBytes, hiddenLines) {
  return `\u2026 ${hiddenBytes.toLocaleString("en-US")} bytes (${hiddenLines.toLocaleString("en-US")} lines) hidden: output ${handle} \u2014 output_search(query, output_id) or output_read(output_id, from_line) \u2026`;
}
function outputExcerpt(text, handle, { headBytes = CAPTURE_HEAD_BYTES, tailBytes = CAPTURE_TAIL_BYTES } = {}) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(text);
  if (bytes.length <= headBytes + tailBytes) return { content: text, hiddenBytes: 0, hiddenLines: 0 };
  let headEnd = bytes.lastIndexOf(10, headBytes - 1) + 1;
  if (headEnd <= 0) headEnd = headBytes;
  const tailFloor = bytes.length - tailBytes;
  let tailStart = bytes.indexOf(10, tailFloor - 1) + 1;
  if (tailStart <= 0 || tailStart >= bytes.length) tailStart = tailFloor;
  if (tailStart < headEnd) tailStart = headEnd;
  const head = decoder.decode(bytes.subarray(0, headEnd));
  const middle = decoder.decode(bytes.subarray(headEnd, tailStart));
  const tail = decoder.decode(bytes.subarray(tailStart));
  const hiddenBytes = tailStart - headEnd;
  const hiddenLines = lineCount(middle);
  const marker = outputMarker(handle, hiddenBytes, hiddenLines);
  return {
    content: `${head.endsWith("\n") ? head : `${head}
`}
${marker}

${tail}`,
    hiddenBytes,
    hiddenLines
  };
}

// packages/omp-bridge/src/capture-store.ts
import { readFile } from "node:fs/promises";

// packages/omp-bridge/src/spawn.ts
import { createConnection } from "node:net";
var SPAWN_WAIT_MS = 60 * 60 * 1e3;
function callCollaboration(config, name, args, noTurn = "project messaging needs a UCCH turn", timeoutMs = 3e4) {
  if (!config.schedulerSock || !config.leaseToken) return Promise.resolve({ error: noTurn });
  return new Promise((resolve) => {
    const socket = createConnection(config.schedulerSock);
    let buffer = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: "collaboration request timed out" }), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ type: "collaboration", token: config.leaseToken, name, args })}
`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 2e6) return finish({ error: "collaboration response too large" });
      if (!buffer.includes("\n")) return;
      try {
        const result = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
        finish(result.type === "result" ? { text: String(result.text ?? "") } : { error: String(result.reason ?? "request refused") });
      } catch {
        finish({ error: "invalid collaboration response" });
      }
    });
    socket.on("error", () => finish({ error: "could not reach the UCCH server" }));
    socket.on("close", () => finish({ error: "UCCH connection closed" }));
  });
}
var MAX_BROWSER_RESPONSE = 48 * 1024 * 1024;

// packages/omp-bridge/src/capture-store.ts
async function capture(tool, title, text, rawBytes = utf8Bytes(text), overflow) {
  const path = process.env.UCCH_BRIDGE_ENV_FILE;
  if (!path || rawBytes <= CAPTURE_THRESHOLD_BYTES) return;
  try {
    const env = JSON.parse(await readFile(path, "utf8"));
    const schedulerSock = env.UCCH_SCHEDULER_SOCK;
    const leaseToken = env.UCCH_BRIDGE_TOKEN;
    if (typeof schedulerSock !== "string" || typeof leaseToken !== "string") return;
    const bytes = Buffer.from(text);
    let limit = Math.min(bytes.length, OUTPUT_MAX_STORED_BYTES);
    const args = { tool, title: title.slice(0, 256), text: "", raw_bytes: rawBytes };
    const budget = 12e6 - 256 - utf8Bytes(JSON.stringify(leaseToken));
    for (; ; ) {
      while (limit && (bytes[limit] & 192) === 128) limit--;
      if (!limit) return;
      args.text = bytes.toString("utf8", 0, limit);
      if (utf8Bytes(JSON.stringify(args)) < budget) break;
      limit = Math.floor(limit / 2);
    }
    const result = await callCollaboration({ schedulerSock, leaseToken }, OUTPUT_STORE_REQUEST, args, void 0, 2500);
    if ("error" in result) return;
    const { id } = JSON.parse(result.text);
    if (typeof id !== "string" || id.match(OUTPUT_HANDLE_PATTERN)?.[0] !== id) return;
    const excerpt = outputExcerpt(text, id);
    if (!overflow) return excerpt.content;
    let missingLines = overflow.newlines;
    for (const byte of bytes) if (byte === 10) missingLines--;
    return excerpt.content.replace(
      outputMarker(id, excerpt.hiddenBytes, excerpt.hiddenLines),
      outputMarker(id, excerpt.hiddenBytes + overflow.omitted, excerpt.hiddenLines + missingLines)
    );
  } catch {
    return;
  }
}

// packages/omp-bridge/src/capture-cli.ts
async function run(args) {
  const child = spawn(
    args.length === 1 ? "sh" : args[0],
    args.length === 1 ? ["-c", args[0]] : args.slice(1),
    { stdio: ["inherit", "pipe", "pipe"], detached: true }
  );
  const forward = (signal) => {
    if (child.pid) {
      try {
        process.kill(-child.pid, signal);
      } catch {
      }
    }
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  const head = Buffer.allocUnsafe(OUTPUT_MAX_STORED_BYTES);
  let tail = Buffer.alloc(0);
  let total = 0;
  let newlines = 0;
  function collect(chunk) {
    for (const byte of chunk) if (byte === 10) newlines++;
    const copied = chunk.copy(head, Math.min(total, head.length));
    total += chunk.length;
    if (copied < chunk.length) {
      const keep = CAPTURE_TAIL_BYTES + 1;
      tail = Buffer.concat([tail, chunk.subarray(copied).subarray(-keep)]).subarray(-keep);
    }
  }
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const status = await new Promise((resolve) => {
    child.on("error", (error) => {
      console.error(error.message);
      resolve(error.code === "ENOENT" ? 127 : 126);
    });
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)));
  });
  process.off("SIGINT", forward);
  process.off("SIGTERM", forward);
  const prefix = head.subarray(0, total);
  const omitted = total - prefix.length - tail.length;
  const output = tail.length ? Buffer.concat([prefix, tail]) : prefix;
  const excerpt = total > CAPTURE_THRESHOLD_BYTES ? await capture("Bash", args.join(" "), output.toString("utf8"), total, omitted ? { omitted, newlines } : void 0) : void 0;
  if (excerpt) process.stdout.write(excerpt);
  else if (omitted) {
    process.stdout.write(prefix);
    process.stdout.write("\n[" + omitted + " bytes omitted]\n");
    process.stdout.write(tail);
  } else process.stdout.write(output);
  return status;
}
if (process.argv[2] !== "--" || process.argv.length < 4) {
  console.error("Usage: ucch-capture -- <command...>");
  process.exitCode = 2;
} else {
  process.exitCode = await run(process.argv.slice(3));
}
