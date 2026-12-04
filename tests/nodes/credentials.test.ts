import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { credentialAad, newBoxKeyPair, open, seal } from "../../packages/node-link/src/index.js";
import { HostProcessHost } from "../../packages/providers/src/process.js";
import { RoutedProcessHost } from "../../apps/server/src/nodes/remote-process-host.js";
import { expiresAtOf, readBundle } from "../../apps/server/src/nodes/credential-vault.js";
import { cliTranscriptExistsFor } from "../../apps/server/src/cli-session-files.js";
import { refuseForbiddenEnv, scrubProcessEnv } from "../../apps/headless/src/services/proc.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/**
 * Plan10 E: one login on main, used by runs on any node.
 *
 * The "CLI" here is a Node script that behaves as an OAuth client does: it
 * reads `.credentials.json` from `CLAUDE_CONFIG_DIR`, and when the access
 * token expires within ten minutes it refreshes it against a fake OAuth
 * server (a file holding the one refresh token that is still valid),
 * rotating the refresh token as real servers do. Using a refresh token that
 * was already rotated is the auth error E3 is about.
 */

const W = "44444444-4444-4444-8444-444444444444";
const P = "45454545-4545-4545-8545-454545454545";
const USER = "00000000-0000-4000-8000-0000000000aa";
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };

const CLI = String.raw`
const fs = require("fs"), path = require("path");
const dir = process.env.CLAUDE_CONFIG_DIR;
const file = path.join(dir, ".credentials.json");
const server = process.env.FAKE_OAUTH;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lock = (p) => { for (;;) { try { fs.mkdirSync(p); return; } catch { sleep(5); } } };
// A CLI locks its own folder while it refreshes: runs on one machine share it.
lock(path.join(dir, ".lock"));
let c = JSON.parse(fs.readFileSync(file, "utf8"));
if (c.claudeAiOauth.expiresAt - Date.now() < 10 * 60 * 1000) {
  lock(server + ".lock");
  const valid = fs.readFileSync(server, "utf8");
  if (valid !== c.claudeAiOauth.refreshToken) {
    fs.rmdirSync(server + ".lock");
    fs.rmdirSync(path.join(dir, ".lock"));
    console.error("401: refresh token was already used");
    process.exit(3);
  }
  const next = "r-" + Math.random().toString(36).slice(2);
  fs.writeFileSync(server, next);
  fs.rmdirSync(server + ".lock");
  c.claudeAiOauth = { accessToken: "a-" + next, refreshToken: next, expiresAt: Date.now() + 3600 * 1000 };
  fs.writeFileSync(file, JSON.stringify(c));
}
fs.rmdirSync(path.join(dir, ".lock"));
setTimeout(() => console.log("token " + c.claudeAiOauth.accessToken), Number(process.env.HOLD_MS || 0));
`;

let h: Harness;
let a: HarnessNode;
let b: HarnessNode;
let c: HarnessNode;
let host: RoutedProcessHost;
let scratch: string;
let cli: string;
let oauth: string;
const loginDir = () => join(h.credsRoot, USER, "claude");

async function signIn(expiresInMs: number, refreshToken = "r-0"): Promise<void> {
  await mkdir(loginDir(), { recursive: true });
  await writeFile(join(loginDir(), ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `a-${refreshToken}`, refreshToken, expiresAt: Date.now() + expiresInMs } }));
  await writeFile(join(loginDir(), ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  await writeFile(oauth, refreshToken);
}

function run(workspace: string, extra: Record<string, string> = {}) {
  return host.run({
    argv: [process.execPath, cli],
    cwd: join(h.mainRoot, workspace),
    env: { ...env, CLAUDE_CONFIG_DIR: loginDir(), FAKE_OAUTH: oauth, ...extra },
  });
}

beforeAll(async () => {
  h = await createHarness();
  a = await h.addNode("node-a");
  b = await h.addNode("node-b");
  c = await h.addNode("node-c");
  scratch = await mkdtemp(join(tmpdir(), "ucch-cli-"));
  cli = join(scratch, "cli.cjs");
  oauth = join(scratch, "oauth-server");
  await writeFile(cli, CLI);
  host = new RoutedProcessHost({
    local: new HostProcessHost(),
    credsRoot: h.credsRoot,
    bridgeSocket: join(h.credsRoot, "omp-scheduler.sock"),
    credentials: (nodeId, ref, channel) => h.vault.ensure(nodeId, ref, channel),
    credentialsDone: (nodeId, ref) => h.vault.runEnded(nodeId, ref),
  });
  for (const [i, n] of [a, b, c].entries()) {
    const projectId = P.slice(0, -1) + String(i);
    h.store.addWorkspace(`${W.slice(0, -1)}${i}`, { primaryNodeId: n.id }, { projects: [projectId] });
    await mkdir(join(n.node.config.workspaceRoot, projectId), { recursive: true });
  }
}, 60_000);

afterAll(async () => {
  await h.close();
  await rm(scratch, { recursive: true, force: true });
});

const projectOn = (n: HarnessNode) => P.slice(0, -1) + String([a, b, c].indexOf(n));

describe("sealed boxes (plan10 E1)", () => {
  it("opens only with the recipient's key and the same reference", () => {
    const pair = newBoxKeyPair();
    const other = newBoxKeyPair();
    const ref = { subject: "u", provider: "claude", dirName: "claude", version: 3 };
    const sealed = seal(Buffer.from("secret"), pair.publicKey, credentialAad(ref));
    expect(open(sealed, pair, credentialAad(ref)).toString()).toBe("secret");
    expect(() => open(sealed, other, credentialAad(ref))).toThrow();
    expect(() => open(sealed, pair, credentialAad({ ...ref, version: 4 }))).toThrow();
  });

  it("bundles only what the CLI needs, and reads when a token expires", async () => {
    const dir = join(scratch, "bundle");
    await mkdir(join(dir, "projects", "x"), { recursive: true });
    await mkdir(join(dir, "skills", "s"), { recursive: true });
    await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt: 1234 } }));
    await writeFile(join(dir, "projects", "x", "t.jsonl"), "{}");
    await writeFile(join(dir, "skills", "s", "SKILL.md"), "# s");
    await writeFile(join(dir, "debug.log"), "noise");
    const files = await readBundle(dir, "claude");
    expect(files.map((f) => f.path)).toEqual([".credentials.json", "skills/s/SKILL.md"]);
    expect(expiresAtOf("claude", files)?.getTime()).toBe(1234);
    const jwt = `x.${Buffer.from(JSON.stringify({ exp: 99 })).toString("base64url")}.y`;
    expect(expiresAtOf("codex", [{ path: "auth.json", data: Buffer.from(JSON.stringify({ tokens: { access_token: jwt } })).toString("base64") }])?.getTime()).toBe(99_000);
  });
});

describe("one sign-in on main (plan10 E1, E2)", () => {
  it("a node that never saw a login runs with main's, and keeps only ciphertext", async () => {
    await signIn(3600_000, "r-first");
    const result = await run(projectOn(a));
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("token a-r-first");
    // The cache holds the sealed bundle; the decrypted folder is gone.
    const cached = await readdir(a.node.config.credsCacheDir, { recursive: true });
    for (const f of cached) {
      const body = await readFile(join(a.node.config.credsCacheDir, f)).catch(() => Buffer.alloc(0));
      expect(body.toString()).not.toContain("r-first");
    }
    expect(await readdir(join(a.node.config.runDir, "creds")).catch(() => [])).toEqual([]);
    expect(a.node.creds.liveCount()).toBe(0);
  });

  it("a token refreshed on node A is the one node B uses next, without signing in again", async () => {
    await signIn(60_000, "r-old");
    const onA = await run(projectOn(a));
    expect(onA.code).toBe(0);
    const refreshed = JSON.parse(await readFile(join(loginDir(), ".credentials.json"), "utf8")).claudeAiOauth;
    expect(refreshed.refreshToken).not.toBe("r-old");
    expect(onA.stdout).toBe(`token ${refreshed.accessToken}`);
    // B uses what A wrote back; using r-old again would be the 401.
    const onB = await run(projectOn(b));
    expect(onB.stderr).toBe("");
    expect(onB.stdout).toBe(`token ${refreshed.accessToken}`);
  });

  it("keeps CLI transcripts on the node between runs", async () => {
    await signIn(3600_000, "r-t");
    await host.run({ argv: [process.execPath, "-e", "require('fs').writeFileSync(process.env.CLAUDE_CONFIG_DIR+'/projects/t.jsonl','turn 1')"], cwd: join(h.mainRoot, projectOn(c)), env: { ...env, CLAUDE_CONFIG_DIR: loginDir() } });
    const again = await host.run({ argv: [process.execPath, "-e", "process.stdout.write(require('fs').readFileSync(process.env.CLAUDE_CONFIG_DIR+'/projects/t.jsonl','utf8'))"], cwd: join(h.mainRoot, projectOn(c)), env: { ...env, CLAUDE_CONFIG_DIR: loginDir() } });
    expect(again.stdout).toBe("turn 1");
    // A transcript is not a credential: main's login folder never gets it.
    await expect(readFile(join(loginDir(), "projects", "t.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("CLI transcripts stay with the node (plan10 C6.10)", () => {
  const SID = "5e55105e-0000-4000-8000-00000000c610";
  it("main finds a transcript a run on the node wrote, where `--resume` there would look, and deletes it with the session", async () => {
    await signIn(3600_000, "r-tr");
    const cwd = join(h.mainRoot, projectOn(b));
    const write = `const fs=require('fs');const d=process.env.CLAUDE_CONFIG_DIR+'/projects/'+process.cwd().replace(/[^a-zA-Z0-9]/g,'-');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+'/${SID}.jsonl','{}')`;
    expect((await host.run({ argv: [process.execPath, "-e", write], cwd, env: { ...env, CLAUDE_CONFIG_DIR: loginDir() } })).code).toBe(0);
    expect(await cliTranscriptExistsFor(h.credsRoot, loginDir(), "claude", SID, cwd)).toBe(true);
    expect(await cliTranscriptExistsFor(h.credsRoot, loginDir(), "claude", SID.replace("c610", "dead"), cwd)).toBe(false);
    // Another project's folder is not where the CLI would look.
    expect(await cliTranscriptExistsFor(h.credsRoot, loginDir(), "claude", SID, join(h.mainRoot, projectOn(b), "sub"))).toBe(false);
    const forgot = (await h.registry.channel(b.id)!.call("creds.forget", { sessionIds: [SID] })) as { removed: number };
    expect(forgot.removed).toBe(1);
    expect(await cliTranscriptExistsFor(h.credsRoot, loginDir(), "claude", SID, cwd)).toBe(false);
  });
});

describe("refresh race (plan10 E3)", () => {
  it("5 parallel runs on 3 nodes with an expiring token all succeed", async () => {
    await signIn(60_000, "r-race");
    const where = [a, b, c, a, b];
    const results = await Promise.all(where.map((n) => run(projectOn(n), { HOLD_MS: "200" })));
    for (const r of results) {
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
    }
    // Exactly one refresh happened, and main holds its result.
    const stored = JSON.parse(await readFile(join(loginDir(), ".credentials.json"), "utf8")).claudeAiOauth;
    expect(await readFile(oauth, "utf8")).toBe(stored.refreshToken);
    expect(new Set(results.map((r) => r.stdout))).toEqual(new Set([`token ${stored.accessToken}`]));
  }, 60_000);
});

describe("skills reach every node (plan10 E4)", () => {
  it("a skill added on main is in the next run's login folder on another node", async () => {
    await signIn(3600_000, "r-s");
    await mkdir(join(loginDir(), "skills", "deploy"), { recursive: true });
    await writeFile(join(loginDir(), "skills", "deploy", "SKILL.md"), "# deploy");
    for (const n of [b, c]) {
      const r = await host.run({ argv: [process.execPath, "-e", "process.stdout.write(require('fs').readFileSync(process.env.CLAUDE_CONFIG_DIR+'/skills/deploy/SKILL.md','utf8'))"], cwd: join(h.mainRoot, projectOn(n)), env: { ...env, CLAUDE_CONFIG_DIR: loginDir() } });
      expect(r.stdout).toBe("# deploy");
    }
  });
});

describe("env guard on the node (plan10 E5)", () => {
  it("refuses a spawn carrying ANTHROPIC_API_KEY", async () => {
    await expect(run(projectOn(a), { ANTHROPIC_API_KEY: "sk-ant-x" })).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });

  it("applies omp's own allowance and nothing more", () => {
    expect(() => refuseForbiddenEnv({ OPENROUTER_API_KEY: "k" }, "omp")).not.toThrow();
    expect(() => refuseForbiddenEnv({ OPENAI_API_KEY: "k" }, "omp")).toThrow(/OPENAI_API_KEY/);
    expect(() => refuseForbiddenEnv({ CODEX_API_KEY: "k" }, "codex")).toThrow(/CODEX_API_KEY/);
  });

  it("scrubs the node's own environment at boot", () => {
    const own: NodeJS.ProcessEnv = { PATH: "/bin", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "y" };
    expect(scrubProcessEnv(own).sort()).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
    expect(own).toEqual({ PATH: "/bin" });
  });
});
