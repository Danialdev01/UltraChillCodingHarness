#!/usr/bin/env node
/**
 * A stand-in for the `claude` CLI, for load tests: it answers the harness's
 * probes and plays a turn in Claude Code's stream-json, at a rate you
 * choose, without a subscription or the network.
 *
 *   CLAUDE_BIN=/path/to/fake-claude.mjs
 *
 * Its own options come before or among the CLI's, or from the environment
 * (handy because CLAUDE_BIN is a path, not a command line -- or wrap it in a
 * two-line script that passes them):
 *
 *   --rate N     tokens a second             FAKE_CLAUDE_RATE    (60)
 *   --chunk N    tokens per text delta       FAKE_CLAUDE_CHUNK   (1)
 *   --length N   tokens in the answer        FAKE_CLAUDE_LENGTH  (1500)
 *   --rss-mb N   memory to allocate and hold FAKE_CLAUDE_RSS_MB  (0), as the
 *                real CLI holds ~370 MB
 *   --start-ms N time to load before it      FAKE_CLAUDE_START_MS (0), as
 *                reads stdin, as the real CLI does: 500-1500
 *   --fixture F  the stream to replay        FAKE_CLAUDE_FIXTURE
 *                (fixtures/claude-text.jsonl, from packages/providers)
 *
 * What it answers:
 *   --version             a version line
 *   -p --help             help text naming the flags the harness probes for
 *   auth status           a logged-in subscription, as JSON
 *   -p ... (stream-json)  reads the user line from stdin, then replays the
 *                         fixture with its text answer replaced by --length
 *                         tokens at --rate, and the result's usage to match.
 *                         After the result it waits for stdin to close, as
 *                         the real CLI does when the harness holds stdin.
 *   a user line mid-turn  a steering message: echoed back (`isReplay`, with
 *                         --replay-user-messages) as soon as it is read, and
 *                         answered with "Steered: <text>" -- at the end of the
 *                         answer, or after the result in a pass of its own,
 *                         as the real CLI does when the model had finished.
 *   SIGINT                stops the answer and prints the aborted result the
 *                         real CLI prints for the stop button.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const OWN = new Set(["--rate", "--chunk", "--length", "--rss-mb", "--start-ms", "--fixture"]);
const argv = process.argv.slice(2);
const own = {};
const cli = [];
for (let i = 0; i < argv.length; i++) {
  if (OWN.has(argv[i])) own[argv[i].slice(2)] = argv[++i];
  else cli.push(argv[i]);
}
const option = (name, env, fallback) => {
  const value = Number(own[name] ?? process.env[env]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
const rate = Math.max(1, option("rate", "FAKE_CLAUDE_RATE", 60));
const chunk = Math.max(1, Math.round(option("chunk", "FAKE_CLAUDE_CHUNK", 1)));
const length = Math.max(1, Math.round(option("length", "FAKE_CLAUDE_LENGTH", 1500)));
const rssMb = option("rss-mb", "FAKE_CLAUDE_RSS_MB", 0);
const startMs = option("start-ms", "FAKE_CLAUDE_START_MS", 0);
const fixture =
  own.fixture ?? process.env.FAKE_CLAUDE_FIXTURE ?? join(dirname(fileURLToPath(import.meta.url)), "fixtures", "claude-text.jsonl");

const out = (line) => process.stdout.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);

if (cli.includes("--version")) {
  out("2.1.270 (Claude Code)");
  process.exit(0);
}
if (cli.includes("--help")) {
  out(
    [
      "Usage: claude [options] [command] [prompt]",
      "  -p, --print                    Print response and exit",
      "  --output-format <format>       text, json or stream-json",
      "  --input-format <format>        text or stream-json",
      "  --include-partial-messages     Include partial message chunks",
      "  --permission-mode <mode>       Permission mode for the session",
      "  --permission-prompt-tool <t>   Tool for permission prompts",
      "  --permission-prompts <where>   Where permission prompts are answered",
      "  --setting-sources <sources>    Setting sources to load",
      "  --model <model>                Model for the session",
      "  --resume <id>                  Resume a conversation",
    ].join("\n"),
  );
  process.exit(0);
}
if (cli[0] === "auth" && cli[1] === "status") {
  out({ loggedIn: true, authMethod: "claude.ai", email: "load-test@example.com", subscriptionType: "max" });
  process.exit(0);
}
if (!cli.includes("-p") && !cli.includes("--print")) {
  process.stderr.write(`fake-claude: nothing to do for: ${cli.join(" ")}\n`);
  process.exit(2);
}

// The real CLI names itself, and the resource sampler counts `claude`
// processes by that name.
process.title = "claude";

// The memory the real CLI holds. Filled, not just allocated: an untouched
// allocation is never resident and would measure nothing.
const held = rssMb > 0 ? Buffer.alloc(rssMb * 1024 * 1024, 1) : null;

const resumeAt = cli.indexOf("--resume");
const sessionId = resumeAt >= 0 && cli[resumeAt + 1] ? cli[resumeAt + 1] : randomUUID();
const template = readFileSync(fixture, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line));

const WORDS = "a stand in for claude code streaming one token after another so the harness has something to render".split(" ");
const textOf = (from, n) => {
  let text = "";
  for (let i = from; i < from + n; i++) text += (i > 0 && i % 80 === 0 ? "\n\n" : i > 0 ? " " : "") + WORDS[i % WORDS.length];
  return text;
};
const answer = textOf(0, length);

const replay = cli.includes("--replay-user-messages");
const userText = (line) => {
  const content = line?.message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? (content.find((block) => block.type === "text")?.text ?? "") : "";
};
const echo = (line) => {
  if (replay) out({ ...line, session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), isReplay: true });
};
/** Steering read during the answer, and steering read after its result. */
const steered = [];
const late = [];
let answered = false;
let onLate = () => {};

let interrupted = false;
let stdinClosed = false;
let onStdinClosed = () => {};
const input = createInterface({ input: process.stdin });
const firstLine = new Promise((resolve) => input.once("line", resolve));
let first = true;
input.on("line", (raw) => {
  if (first) {
    first = false;
    return;
  }
  let line;
  try {
    line = JSON.parse(raw);
  } catch {
    return;
  }
  if (line.type !== "user") return;
  if (answered) {
    late.push(line);
    onLate();
  } else {
    echo(line);
    steered.push(userText(line));
  }
});
input.on("close", () => {
  stdinClosed = true;
  onStdinClosed();
});

process.on("SIGINT", () => {
  interrupted = true;
});
process.on("SIGTERM", () => process.exit(143));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = (line) => {
  const copy = { ...line };
  if ("session_id" in copy) copy.session_id = sessionId;
  if (copy.type === "system" && copy.subtype === "init") copy.cwd = process.cwd();
  if ("uuid" in copy) copy.uuid = randomUUID();
  return copy;
};

async function streamText(index) {
  const interval = (1000 * chunk) / rate;
  const started = performance.now();
  for (let sent = 0; sent < length && !interrupted; ) {
    const n = Math.min(chunk, length - sent);
    out(
      stamp({
        type: "stream_event",
        event: { type: "content_block_delta", index, delta: { type: "text_delta", text: textOf(sent, n) } },
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid: "",
      }),
    );
    sent += n;
    const wait = started + (sent / chunk) * interval - performance.now();
    if (wait > 0) await sleep(wait);
  }
}

// Asked for its models, by a caller that then kills it: the real one answers in about half a second.
const firstRead = firstLine.then((raw) => {
  try {
    const line = JSON.parse(raw);
    return line.type === "control_request" ? line : null;
  } catch {
    return null;
  }
});

// Loading its session and tools: a line that comes meanwhile waits.
if (startMs > 0) await sleep(startMs);
const control = await firstRead;
if (control) {
  const models = [{ value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet 5.6", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] }];
  out({ type: "control_response", response: { subtype: "success", request_id: control.request_id, response: { models } } });
  await sleep(30_000);
  process.exit(0);
}
const opening = await firstLine;
try {
  echo(JSON.parse(opening));
} catch {}
const startedAt = Date.now();
let textStreamed = false;
for (const line of template) {
  if (interrupted) break;
  const event = line.type === "stream_event" ? line.event : null;
  // The fixture's own text deltas are replaced, all at once, by ours.
  if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
    if (!textStreamed) {
      textStreamed = true;
      await streamText(event.index);
    }
    continue;
  }
  if (line.type === "assistant" && line.message?.content?.some((block) => block.type === "text")) {
    const text = [answer, ...steered.map((said) => `Steered: ${said}`)].join("\n\n");
    out(stamp({ ...line, message: { ...line.message, content: [{ type: "text", text }] } }));
    continue;
  }
  if (line.type === "result") {
    answered = true;
    out(
      stamp({
        ...line,
        result: answer,
        duration_ms: Date.now() - startedAt,
        usage: { ...line.usage, output_tokens: length },
      }),
    );
    continue;
  }
  out(stamp(line));
}

if (interrupted) {
  out({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    terminal_reason: "aborted_streaming",
    session_id: sessionId,
    duration_ms: Date.now() - startedAt,
    usage: { input_tokens: 0, output_tokens: 0 },
    total_cost_usd: 0,
    result: null,
  });
}

// A steer the model had finished before: read, answered, another result.
const passTemplate = template.find((line) => line.type === "assistant" && line.message?.content?.some((block) => block.type === "text"));
const resultTemplate = template.find((line) => line.type === "result");
async function latePasses() {
  while (!interrupted && !stdinClosed) {
    const line = late.shift();
    if (!line) {
      await Promise.race([new Promise((resolve) => (onLate = resolve)), new Promise((resolve) => (onStdinClosed = resolve)), sleep(30_000)]);
      if (late.length === 0) return;
      continue;
    }
    await sleep(50);
    echo(line);
    const text = `Steered: ${userText(line)}`;
    if (passTemplate) out(stamp({ ...passTemplate, message: { ...passTemplate.message, id: `msg_${randomUUID()}`, content: [{ type: "text", text }] } }));
    if (resultTemplate) out(stamp({ ...resultTemplate, result: text, duration_ms: Date.now() - startedAt, usage: { ...resultTemplate.usage, output_tokens: 5 } }));
  }
}
if (!interrupted) await latePasses();

// The harness closes stdin once it has read the result; the real CLI waits
// for that, and so does this -- but not for ever.
if (!stdinClosed) {
  await Promise.race([new Promise((resolve) => (onStdinClosed = resolve)), sleep(30_000)]);
}
if (held) held[0] = 0;
process.exit(0);
