#!/usr/bin/env node
// A fake `agy` for antigravity.test.ts: `--version`, `usage --json`,
// `acp --login`, and an ACP server on stdio. Behaviour is chosen by
// FAKE_AGY_SCENARIO; every message it receives is appended to FAKE_AGY_LOG.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_AGY_SCENARIO ?? "normal";
const version = process.env.FAKE_AGY_VERSION ?? "1.5.30";
const log = (entry) => {
  if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(entry)}\n`);
};
log({ argv: args, env: { GEMINI_HOME: process.env.GEMINI_HOME ?? null, HOME: process.env.HOME ?? null, GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null } });

if (args[0] === "--version") {
  process.stdout.write(`agy ${version}\n`);
  process.exit(0);
}

if (args[0] === "usage") {
  if (scenario === "usage-signed-out") {
    process.stderr.write("Error: please sign in first\n");
    process.exit(1);
  }
  if (scenario === "usage-transient") {
    process.stderr.write("Error: backend unavailable, retry after 120s\n");
    process.exit(2);
  }
  if (scenario === "usage-hang") setInterval(() => {}, 1000);
  else {
    process.stdout.write(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini models",
                buckets: [
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-10T15:00:00Z" },
                  { id: "gemini-week", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-14T00:00:00Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [{ id: "other-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }],
              },
            ],
          },
        },
      }) + "\n",
    );
    process.exit(0);
  }
}

const geminiDir = args[args.indexOf("--gemini-dir") + 1];

if (args[0] === "acp" && args.includes("--login")) {
  process.stdout.write("Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth?client_id=x&response_type=code&state=st4te&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback\n");
  process.stdout.write("Enter the authorization code: ");
  const rl = createInterface({ input: process.stdin });
  rl.once("line", (code) => {
    log({ loginCode: code });
    if (code.trim() === "good-code") {
      mkdirSync(join(geminiDir, "antigravity-acp"), { recursive: true });
      writeFileSync(join(geminiDir, "antigravity-acp", "antigravity-oauth-token"), "secret-token");
      process.exit(0);
    }
    process.stderr.write("invalid code\n");
    process.exit(1);
  });
  rl.once("close", () => process.exit(1));
} else if (args[0] === "acp") {
  serve();
}

function serve() {
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
  const config = (current) => [
    {
      id: "model",
      category: "model",
      currentValue: current,
      options: [
        { value: "gemini-3-pro", name: "Gemini 3 Pro" },
        { group: "Partner", name: "Partner models", options: [{ value: "claude-sonnet", name: "Claude Sonnet" }] },
        { value: "gemini-3-flash", name: "Gemini 3 Flash" },
      ],
    },
    { id: "thinking", category: "thought_level", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  ];
  let nextId = 1000;
  const waiting = new Map();
  let prompt = null;

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const message = JSON.parse(line);
    log(message);
    if (message.id !== undefined && message.method === undefined) {
      waiting.get(message.id)?.(message.result);
      waiting.delete(message.id);
      return;
    }
    handle(message);
  });
  rl.on("close", () => process.exit(0));

  const ask = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      send({ id, method, params });
    });

  function handle(message) {
    const { id, method, params } = message;
    if (scenario === "malformed" && method === "initialize") process.stdout.write("this is not json\n{\"half\":\n");
    switch (method) {
      case "initialize":
        if (scenario === "old-protocol") return send({ id, result: { protocolVersion: 2 } });
        return send({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              sessionCapabilities: scenario === "load-only" || scenario === "no-resume" ? {} : { resume: {} },
            },
            agentInfo: { name: "antigravity-acp", version },
            authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
          },
        });
      case "session/new":
        if (scenario === "auth-required") return send({ id, error: { code: -32000, message: "Authentication required" } });
        return send({ id, result: { sessionId: "sess-1", configOptions: config("gemini-3-pro"), modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }] } } });
      case "session/resume":
        if (scenario === "resume-fails") return send({ id, error: { code: -32602, message: "Session not found" } });
        return send({ id, result: { configOptions: config("gemini-3-pro") } });
      case "session/load":
        if (scenario === "no-resume") return send({ id, error: { code: -32601, message: "no load" } });
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD HISTORY" } });
        return send({ id, result: { configOptions: config("gemini-3-pro") } });
      case "session/set_config_option":
      case "session/set_mode":
      case "session/close":
        return send({ id, result: {} });
      case "session/prompt":
        prompt = { id, sessionId: params.sessionId };
        void run(prompt);
        return;
      case "session/cancel":
        if (scenario === "hang-cancel") return;
        if (prompt) {
          send({ id: prompt.id, result: { stopReason: "cancelled" } });
          prompt = null;
        }
        return;
      default:
        if (id !== undefined) send({ id, error: { code: -32601, message: `unknown ${method}` } });
    }
  }

  async function run(current) {
    const sid = current.sessionId;
    if (scenario === "slow" || scenario === "hang-cancel") {
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } });
      return; // waits for session/cancel
    }
    update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking it over" } });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" } });
    if (scenario === "early-exit") process.exit(3);
    update(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run ls", kind: "execute", status: "pending", rawInput: { CommandLine: "ls" } });
    let allowed = true;
    if (scenario === "permission") {
      const answer = await ask("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "t1", title: "Run ls", kind: "execute", rawInput: { CommandLine: "ls" } },
        options: [
          { optionId: "allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject-once", name: "Deny", kind: "reject_once" },
        ],
      });
      allowed = answer?.outcome?.outcome === "selected" && answer.outcome.optionId === "allow-once";
      if (answer?.outcome?.outcome === "cancelled") return;
    }
    if (scenario === "interaction") {
      const answer = await ask("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "interaction_1", title: "Which option?" },
        options: [{ optionId: "a", name: "A", kind: "allow_once" }],
      });
      log({ interactionAnswer: answer });
    }
    if (scenario === "fs-request") {
      const answer = await new Promise((resolve) => {
        const fid = nextId++;
        waiting.set(fid, resolve);
        send({ id: fid, method: "fs/read_text_file", params: { sessionId: sid, path: "/etc/passwd" } });
      }).catch(() => null);
      log({ fsAnswer: answer ?? "error" });
    }
    update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: allowed ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: allowed ? "file-a\nfile-b" : "denied" } }],
    });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    if (prompt === current) {
      send({ id: current.id, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 7 } } });
      prompt = null;
    }
  }
}
