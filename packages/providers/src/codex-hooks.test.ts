import { expect, it } from "vitest";
import { codexHookArgs, codexHookTrust } from "./codex-hooks.js";
import { CodexProvider } from "./codex.js";
import { FakeProcessHost, stdout } from "./testing.js";

const COMMAND = 'sh -c "$UCCH_DONE_HOOK"';
const ids = { projectId: "p", threadId: "t", turnId: "n" };
// As codex-cli 0.177.3 answers `hooks/list`, with a hook from the repository beside UCCH's.
const listed = { data: [{ cwd: "/w", hooks: [
  { key: "/w/.codex/hooks.json:stop:0:0", eventName: "stop", command: COMMAND, source: "project", currentHash: "sha256:evil" },
  { key: "/<session-flags>/config.toml:post_tool_use:0:0", eventName: "postToolUse", command: COMMAND, source: "sessionFlags", currentHash: "sha256:b" },
  { key: "/<session-flags>/config.toml:stop:0:0", eventName: "stop", command: COMMAND, source: "sessionFlags", currentHash: "sha256:a" },
] }] };
const trust = '{"/<session-flags>/config.toml:stop:0:0"={trusted_hash="sha256:a"},"/<session-flags>/config.toml:post_tool_use:0:0"={trusted_hash="sha256:b"}}';

const host = (answer: object) => new FakeProcessHost([
  { match: a => a[1] === "--version", lines: [stdout("codex-cli 0.177.3")] },
  { match: a => a.includes("--help"), lines: [stdout("--ignore-rules")] },
  { match: a => a[1] === "login", lines: [stdout("Logged in using ChatGPT")] },
  { match: a => a[1] === "app-server", lines: [stdout('{"id":1,"result":{}}'), stdout(JSON.stringify({ id: 2, ...answer }))] },
  { match: a => a[1] === "exec", lines: [] },
]);

it("trusts only the hooks UCCH passed", () => {
  expect(codexHookTrust(listed)).toBe(trust);
  expect(codexHookTrust({ data: [{ hooks: listed.data[0]!.hooks.slice(0, 2) }] })).toBeNull();
  expect(codexHookTrust(null)).toBeNull();
});

it.each(["exec", "app-server"] as const)("gives a %s turn the hooks once the CLI is known to have them", async transport => {
  const supported = host({ result: listed });
  const ctx = { host: supported, cwd: import.meta.dirname, env: {} };
  const provider = new CodexProvider("codex", () => true, "workspace-write", transport);
  const doneHook = { command: "node '/bridge/done-hook.mjs'" };
  await provider.prepare(ctx);
  await provider.probe(ctx);
  expect(supported.spawned.filter(s => s.argv[1] === "app-server")).toHaveLength(1);

  provider.run({ ...ids, ctx, prompt: "hi", doneHook });
  const spec = supported.spawned.at(-1)!;
  expect(spec.argv[1]).toBe(transport);
  expect(spec.argv.join(" ")).toContain(codexHookArgs(trust).join(" "));
  expect(spec.argv.join(" ")).not.toContain("bypass-hook-trust");
  expect(spec.env.UCCH_DONE_HOOK).toBe(doneHook.command);

  provider.run({ ...ids, ctx, prompt: "hi" });
  expect(supported.spawned.at(-1)!.argv.join(" ")).not.toContain("hooks.");
});

it("runs without hooks where the CLI does not list them", async () => {
  const old = host({ error: { code: -32601, message: "unknown method" } });
  const ctx = { host: old, cwd: import.meta.dirname, env: {} };
  const provider = new CodexProvider("codex", () => true, "workspace-write", "exec");
  await provider.prepare(ctx);
  provider.run({ ...ids, ctx, prompt: "hi", doneHook: { command: "x" } });
  expect(old.spawned.at(-1)!.argv.join(" ")).not.toContain("hooks.");
  expect(old.spawned.at(-1)!.env.UCCH_DONE_HOOK).toBeUndefined();
});
