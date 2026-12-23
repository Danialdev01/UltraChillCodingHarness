import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DomainEvent } from "@ucch/protocol";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_RESUME_FAILED_PREFIX,
  ANTIGRAVITY_SIGN_IN_REQUIRED,
  AntigravityProvider,
  AntigravityUsageError,
  acpModels,
  antigravityEnv,
  antigravityLoginCode,
  parseAntigravityLoginUrl,
  parseAntigravityUsage,
  retryAfterMsOf,
  startAntigravityLogin,
  versionAtLeast,
} from "./antigravity.js";
import { HostProcessHost } from "./process.js";
import { forbiddenEnvFor, type AgentRun, type RunContext } from "./types.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.mjs");
const THREAD = "11111111-1111-4111-8111-111111111111";
const TURN = "22222222-2222-4222-8222-222222222222";
const host = new HostProcessHost();

let root: string;
let stateDir: string;
let logPath: string;

beforeAll(() => chmodSync(FAKE, 0o755));
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agy-test-"));
  stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  logPath = join(root, "log.jsonl");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function ctx(scenario = "normal", extra: Record<string, string> = {}): RunContext {
  const base = { PATH: process.env.PATH ?? "", FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: logPath, ...extra };
  return { cwd: root, env: antigravityEnv(base, stateDir), host };
}

function provider(): AntigravityProvider {
  return new AntigravityProvider({ bin: FAKE, timeouts: { cancelSettleMs: 400, exitGraceMs: 500, handshakeMs: 5_000, requestMs: 5_000 } });
}

function signIn(): void {
  mkdirSync(join(stateDir, "antigravity-acp"), { recursive: true });
  writeFileSync(join(stateDir, "antigravity-acp", "antigravity-oauth-token"), "token");
}

/** Everything the fake received, in order. */
function received(): Record<string, unknown>[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function methods(): string[] {
  return received()
    .map((entry) => entry.method)
    .filter((method): method is string => typeof method === "string");
}

async function collect(run: AgentRun, onEvent?: (event: DomainEvent) => void): Promise<DomainEvent[]> {
  const events: DomainEvent[] = [];
  for await (const event of run.events) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}

function terminals(events: DomainEvent[]): DomainEvent[] {
  return events.filter((event) => event.type === "agent.turn_completed" || event.type === "agent.turn_failed");
}

function start(scenario: string, extra: Partial<Parameters<AntigravityProvider["run"]>[0]> = {}, env: Record<string, string> = {}): AgentRun {
  return provider().run({ ctx: ctx(scenario, env), prompt: "List the files", projectId: "p", threadId: THREAD, turnId: TURN, ...extra });
}

describe("Antigravity ACP turn", () => {
  it("opens its session with no MCP server, or with the ones the caller hands it", async () => {
    await collect(start("normal"));
    const plain = received().find((entry) => entry.method === "session/new") as { params: { mcpServers: unknown[] } };
    expect(plain.params.mcpServers).toEqual([]);
    rmSync(logPath, { force: true });
    const bridge = { name: "omp", command: "/usr/bin/node", args: ["/opt/omp-bridge.mjs"], env: [{ name: "UCCH_BRIDGE_SSH", value: "1" }] };
    await collect(start("normal", { acpMcpServers: [bridge] }));
    const given = received().find((entry) => entry.method === "session/new") as { params: { mcpServers: unknown[] } };
    expect(given.params.mcpServers).toEqual([bridge]);
  });

  it("negotiates the protocol, opens a session in its asking mode, and streams a turn into UCCH events", async () => {
    const events = await collect(start("normal", { instructions: "Be brief." }));
    const init = received().find((entry) => entry.method === "initialize") as { params: { protocolVersion: number; clientCapabilities: unknown } };
    expect(init.params.protocolVersion).toBe(1);
    expect(init.params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(methods()).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
    const promptText = (received().find((entry) => entry.method === "session/prompt") as { params: { prompt: { text: string }[] } }).params.prompt[0]!.text;
    expect(promptText).toContain("<ucch_instructions>\nBe brief.");
    expect(promptText).toContain("List the files");

    expect(events.map((event) => event.type)).toEqual([
      "agent.session_started",
      "agent.thinking_delta",
      "agent.message",
      "agent.text_delta",
      "agent.text_delta",
      "agent.message",
      "agent.tool_use",
      "agent.tool_result",
      "agent.text_delta",
      "agent.message",
      "agent.turn_completed",
    ]);
    expect(events[0]).toMatchObject({ provider: "antigravity", sessionId: "sess-1" });
    expect(events[5]).toMatchObject({ content: [{ type: "text", text: "Hello world" }] });
    expect(events[6]).toMatchObject({ toolUseId: "t1", name: "Run ls", input: { kind: "execute", input: { CommandLine: "ls" } } });
    expect(events[7]).toMatchObject({ toolUseId: "t1", content: "file-a\nfile-b", isError: false });
    expect(events.at(-1)).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 7 } });
  });

  it("uses the runtime's default model when none is picked, and applies a picked one through its config option", async () => {
    await collect(start("normal"));
    expect(methods()).not.toContain("session/set_config_option");

    rmSync(logPath, { force: true });
    await collect(start("normal", { model: "claude-sonnet", effort: "high" }));
    const sets = received().filter((entry) => entry.method === "session/set_config_option") as { params: Record<string, unknown> }[];
    expect(sets.map((entry) => entry.params)).toEqual([
      { sessionId: "sess-1", configId: "model", value: "claude-sonnet" },
      { sessionId: "sess-1", configId: "thinking", value: "high" },
    ]);
  });

  it("fails a turn on a model the account does not have, without prompting", async () => {
    const events = await collect(start("normal", { model: "gpt-9" }));
    expect(terminals(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_failed" });
    expect((events.at(-1) as { error: string }).error).toContain("'gpt-9' is unavailable");
    expect(methods()).not.toContain("session/prompt");
  });

  it("lists the account's models from a session's config, groups flattened", async () => {
    const models = await provider().listModels(ctx());
    expect(models).toEqual([
      { id: "gemini-3-pro", name: "Gemini 3 Pro" },
      { id: "claude-sonnet", name: "Claude Sonnet" },
      { id: "gemini-3-flash", name: "Gemini 3 Flash" },
    ]);
    expect(acpModels({ models: { availableModels: [{ modelId: "m1", name: "M1" }] } })).toEqual([{ id: "m1", name: "M1" }]);
  });

  it("relays an approval allowed by the person as the one-time allow option", async () => {
    const run = start("permission");
    const events = await collect(run, (event) => {
      if (event.type === "agent.permission_requested") expect(run.answerPermission!(event.requestId, { behavior: "allow" })).toBe(true);
    });
    const requested = events.find((event) => event.type === "agent.permission_requested");
    expect(requested).toMatchObject({ toolUseId: "t1", toolName: "Run ls", input: { kind: "execute" } });
    const reply = received().find((entry) => entry.id === 1000 && "result" in entry) as { result: unknown };
    expect(reply.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    expect(events.find((event) => event.type === "agent.permission_resolved")).toMatchObject({ behavior: "allow" });
    expect(events.find((event) => event.type === "agent.tool_result")).toMatchObject({ isError: false });
    expect(terminals(events)).toHaveLength(1);
  });

  it("relays a denial as the reject option, and refuses a stale answer", async () => {
    const run = start("permission");
    let requestId = "";
    const events = await collect(run, (event) => {
      if (event.type === "agent.permission_requested") {
        requestId = event.requestId;
        expect(run.answerPermission!(event.requestId, { behavior: "deny" })).toBe(true);
        expect(run.answerPermission!(event.requestId, { behavior: "allow" })).toBe(false);
      }
    });
    const reply = received().find((entry) => entry.id === 1000 && "result" in entry) as { result: unknown };
    expect(reply.result).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
    expect(events.find((event) => event.type === "agent.tool_result")).toMatchObject({ isError: true });
    expect(run.answerPermission!(requestId, { behavior: "allow" })).toBe(false);
    expect(run.answerPermission!("acp-unknown", { behavior: "allow" })).toBe(false);
  });

  it("declines a request with no supported approval path, and answers unknown client methods with an error", async () => {
    const asked = await collect(start("interaction"));
    expect(asked.some((event) => event.type === "agent.permission_requested")).toBe(false);
    expect(received().find((entry) => "interactionAnswer" in entry)).toEqual({ interactionAnswer: { outcome: { outcome: "cancelled" } } });

    rmSync(logPath, { force: true });
    const fs = await collect(start("fs-request"));
    expect(received().find((entry) => "fsAnswer" in entry)).toEqual({ fsAnswer: "error" });
    const errorReply = received().find((entry) => "error" in entry) as { error: { code: number } };
    expect(errorReply.error.code).toBe(-32601);
    expect(terminals(fs)).toHaveLength(1);
  });

  it("stops with ACP cancellation and ends the turn cancelled", async () => {
    const run = start("slow");
    const events = await collect(run, (event) => {
      if (event.type === "agent.text_delta") void run.interrupt();
    });
    expect(methods()).toContain("session/cancel");
    expect(terminals(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed", stopReason: "cancelled" });
  });

  it("stops a process that does not settle after cancellation, still with one terminal event", async () => {
    const run = start("hang-cancel");
    const began = Date.now();
    const events = await collect(run, (event) => {
      if (event.type === "agent.text_delta") void run.interrupt();
    });
    expect(methods()).toContain("session/cancel");
    expect(terminals(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_completed", stopReason: "cancelled" });
    expect(Date.now() - began).toBeLessThan(5_000);
  });

  it("answers an open approval as cancelled when the person stops", async () => {
    const run = start("permission");
    const events = await collect(run, (event) => {
      if (event.type === "agent.permission_requested") void run.interrupt();
    });
    const reply = received().find((entry) => entry.id === 1000 && "result" in entry) as { result: unknown };
    expect(reply.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(events.find((event) => event.type === "agent.permission_resolved")).toMatchObject({ behavior: "deny" });
    expect(terminals(events)).toHaveLength(1);
  });

  it("tolerates malformed stdout lines", async () => {
    const events = await collect(start("malformed"));
    expect(terminals(events)).toEqual([expect.objectContaining({ type: "agent.turn_completed", stopReason: "end_turn" })]);
  });

  it("fails once when the process exits mid-turn, keeping what streamed", async () => {
    const events = await collect(start("early-exit"));
    expect(terminals(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_failed" });
    expect(events.some((event) => event.type === "agent.message")).toBe(true);
  });

  it("refuses a protocol it does not speak", async () => {
    const events = await collect(start("old-protocol"));
    expect(terminals(events)).toHaveLength(1);
    expect((events.at(-1) as { error: string }).error).toContain("ACP protocol 2");
  });

  it("says sign-in is needed when the runtime has no login", async () => {
    const events = await collect(start("auth-required"));
    expect(events.at(-1)).toMatchObject({ type: "agent.turn_failed", error: ANTIGRAVITY_SIGN_IN_REQUIRED });
  });

  it("resumes natively without resending the instructions", async () => {
    const events = await collect(start("normal", { resumeToken: "sess-1", instructions: "Be brief." }));
    expect(methods()).toEqual(["initialize", "session/resume", "session/prompt"]);
    const text = (received().find((entry) => entry.method === "session/prompt") as { params: { prompt: { text: string }[] } }).params.prompt[0]!.text;
    expect(text).toBe("List the files");
    expect(events[0]).toMatchObject({ type: "agent.session_started", sessionId: "sess-1" });
  });

  it("falls back to session/load without replaying the history into this turn", async () => {
    const events = await collect(start("load-only", { resumeToken: "sess-1" }));
    expect(methods()).toContain("session/load");
    expect(events.some((event) => event.type === "agent.text_delta" && event.text === "OLD HISTORY")).toBe(false);
    expect(terminals(events)).toEqual([expect.objectContaining({ stopReason: "end_turn" })]);
  });

  it("surfaces a failed resume instead of starting a new session", async () => {
    for (const scenario of ["resume-fails", "no-resume"]) {
      rmSync(logPath, { force: true });
      const events = await collect(start(scenario, { resumeToken: "sess-1" }));
      expect(terminals(events)).toHaveLength(1);
      expect((events.at(-1) as { error: string }).error.startsWith(ANTIGRAVITY_RESUME_FAILED_PREFIX)).toBe(true);
      expect(methods()).not.toContain("session/new");
      expect(methods()).not.toContain("session/prompt");
    }
  });

  it("refuses a read-only turn it cannot enforce", async () => {
    const events = await collect(start("normal", { readOnly: true }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "agent.turn_failed" });
    expect(received()).toEqual([]);
  });

  it("launches the executable directly with the profile's isolated state directory", async () => {
    await collect(start("normal", {}, { GEMINI_API_KEY: "leak" }));
    const launch = received()[0] as { argv: string[]; env: Record<string, string | null> };
    expect(launch.argv).toEqual(["acp", "--gemini-dir", stateDir, "--app-data-dir", "antigravity-acp"]);
    expect(launch.env.GEMINI_HOME).toBe(stateDir);
    expect(launch.env.GEMINI_API_KEY).toBeNull();
  });
});

describe("Antigravity environment", () => {
  it("drops every variable that would move the run off the personal login", () => {
    const env = antigravityEnv({ PATH: "/bin", GEMINI_API_KEY: "k", google_api_key: "k", DISPLAY: ":0", BROWSER: "x", GEMINI_HOME: "/elsewhere" }, "/state");
    expect(env).toEqual({
      PATH: "/bin",
      GEMINI_HOME: "/state",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      PYTHONUNBUFFERED: "1",
    });
    expect(forbiddenEnvFor("antigravity", { GEMINI_API_KEY: "k" })).toBe("GEMINI_API_KEY");
    expect(forbiddenEnvFor("antigravity", { ANTHROPIC_API_KEY: "k" })).toBe("ANTHROPIC_API_KEY");
    expect(forbiddenEnvFor("antigravity", { PATH: "/bin" })).toBeNull();
  });

  it("refuses to start a run that still holds an API key", () => {
    const p = provider();
    expect(() => p.run({ ctx: { ...ctx(), env: { ...ctx().env, GEMINI_API_KEY: "k" } }, prompt: "x", projectId: "p", threadId: THREAD, turnId: TURN })).toThrow(/GEMINI_API_KEY/);
  });

  it("compares versions", () => {
    expect(versionAtLeast("1.5.22", "1.5.22")).toBe(true);
    expect(versionAtLeast("agy 1.10.0", "1.5.22")).toBe(true);
    expect(versionAtLeast("1.5.21", "1.5.22")).toBe(false);
    expect(versionAtLeast("garbage", "1.5.1")).toBe(false);
  });
});

describe("Antigravity health", () => {
  it("tells a missing executable, an incompatible one and a signed-out profile apart", async () => {
    const missing = await new AntigravityProvider({ bin: join(root, "nope") }).probe(ctx());
    expect(missing).toMatchObject({ installed: false, authenticated: false });
    expect(missing.error).toMatch(/could not be run/);

    const old = await provider().probe(ctx("normal", { FAKE_AGY_VERSION: "1.4.9" }));
    expect(old).toMatchObject({ installed: false, version: "1.4.9" });
    expect(old.error).toMatch(/older than 1\.5\.1/);

    const signedOut = await provider().probe(ctx());
    expect(signedOut).toMatchObject({ installed: true, authenticated: false, version: "1.5.30" });

    signIn();
    expect(await provider().probe(ctx())).toMatchObject({ installed: true, authenticated: true, authMode: "subscription" });
  });
});

describe("Antigravity sign-in", () => {
  it("shows the CLI's Google link and relays a code to that login process only", async () => {
    const login = startAntigravityLogin(FAKE, ctx(), { timeoutMs: 10_000 });
    const url = await login.url;
    expect(url).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
    expect(login.submit("not a code at all!")).toBe(false);
    expect(login.submit("good-code")).toBe(true);
    expect(login.submit("good-code")).toBe(false);
    expect(await login.done).toEqual({ ok: true });
    expect(existsSync(join(stateDir, "antigravity-acp", "antigravity-oauth-token"))).toBe(true);
    const launch = received()[0] as { argv: string[] };
    expect(launch.argv).toContain("--login");
  });

  it("reports a rejected code", async () => {
    const login = startAntigravityLogin(FAKE, ctx(), { timeoutMs: 10_000 });
    await login.url;
    expect(login.submit("bad-code")).toBe(true);
    expect(await login.done).toMatchObject({ ok: false });
  });

  it("cancels a login", async () => {
    const login = startAntigravityLogin(FAKE, ctx(), { timeoutMs: 10_000 });
    await login.url;
    login.cancel();
    expect(await login.done).toMatchObject({ ok: false, error: "The sign-in ended before a code was entered." });
    expect(login.submit("good-code")).toBe(false);
    expect(existsSync(join(stateDir, "antigravity-acp", "antigravity-oauth-token"))).toBe(false);
  });

  it("accepts only Google's link, and only a code or the matching callback", () => {
    expect(parseAntigravityLoginUrl("go to https://evil.example/o/oauth2/auth?response_type=code&state=x")).toBeNull();
    expect(parseAntigravityLoginUrl("https://accounts.google.com/o/oauth2/auth?response_type=token&state=x")).toBeNull();
    const url = "https://accounts.google.com/o/oauth2/auth?response_type=code&state=abc";
    expect(parseAntigravityLoginUrl(`Open: ${url}`)).toBe(url);
    expect(antigravityLoginCode(" 4/0Abc-d_e ", url)).toBe("4/0Abc-d_e");
    expect(antigravityLoginCode("https://antigravity.google/oauth-callback?code=xyz&state=abc", url)).toBe("xyz");
    expect(antigravityLoginCode("https://antigravity.google/oauth-callback?code=xyz&state=other", url)).toBeNull();
    expect(antigravityLoginCode("https://evil.example/oauth-callback?code=xyz&state=abc", url)).toBeNull();
  });
});

describe("Antigravity usage", () => {
  it("reads quota groups with their windows kept apart", async () => {
    signIn();
    const usage = await provider().usage(ctx());
    expect(usage.buckets).toEqual([
      { id: "gemini-5h", group: "Gemini models", window: "session", label: "5-hour", remainingFraction: 0.75, resetsAt: "2026-12-10T15:00:00.000Z" },
      { id: "gemini-week", group: "Gemini models", window: "weekly", label: "Weekly", remainingFraction: 0.4, resetsAt: "2026-12-14T00:00:00.000Z" },
      { id: "other-5h", group: "Claude and GPT models", window: "session", label: "5-hour", remainingFraction: 1, resetsAt: null },
    ]);
    const launch = received().find((entry) => Array.isArray(entry.argv) && (entry.argv as string[])[0] === "usage") as { env: { HOME: string } };
    expect(launch.env.HOME).toBe(join(stateDir, "usage-home"));
  });

  it("says why it cannot read usage", async () => {
    await expect(provider().usage(ctx())).rejects.toMatchObject({ kind: "auth" });
    signIn();
    await expect(provider().usage(ctx("usage-signed-out"))).rejects.toMatchObject({ kind: "auth" });
    await expect(provider().usage(ctx("usage-transient"))).rejects.toMatchObject({ kind: "transient", retryAfterMs: 120_000 });
    await expect(provider().usage(ctx("normal", { FAKE_AGY_VERSION: "1.5.21" }))).rejects.toMatchObject({ kind: "capability" });
  });

  it("parses and rejects usage output", () => {
    expect(() => parseAntigravityUsage("nope")).toThrow(AntigravityUsageError);
    expect(() => parseAntigravityUsage(JSON.stringify({ status: "FAILED", command: { name: "usage", data: { groups: [] } } }))).toThrow(/FAILED/);
    expect(() => parseAntigravityUsage(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }))).toThrow(/usable/);
    expect(retryAfterMsOf("retryDelay: 90s")).toBe(90_000);
    expect(retryAfterMsOf("Retry in 2 minutes")).toBe(120_000);
    expect(retryAfterMsOf("nothing")).toBeUndefined();
  });
});
