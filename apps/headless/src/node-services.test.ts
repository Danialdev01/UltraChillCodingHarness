import { execFileSync } from "node:child_process";
import { verify, createPublicKey } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LinkChannel, collect, memoryTransportPair, type Handlers } from "@ucch/node-link";
import { MAIN_TO_NODE, NODE_PATH_TOKENS, nodeAuthMessage } from "@ucch/protocol";
import { BridgeRelay } from "./bridge-relay.js";
import { loadNodeConfig, nodeSocketUrl } from "./config.js";
import { loadOrCreateIdentity, saveNodeId, signChallenge } from "./identity.js";
import { MainLink } from "./link.js";
import { substitute, unfilled } from "./paths.js";
import { gitEnv, gitHandlers } from "./services/git.js";
import { readMetrics } from "./services/metrics.js";
import { procHandlers } from "./services/proc.js";
import { ptyHandlers, type PtyLike } from "./services/pty.js";
import { PlacementState } from "./state.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ucch-headless-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function serve(handlers: Handlers) {
  const [a, b] = memoryTransportPair();
  const main = new LinkChannel(a, { defaultDeadlineMs: 10_000 });
  new LinkChannel(b, { handlers, serves: MAIN_TO_NODE });
  return main;
}

describe("config (B1)", () => {
  it("lays everything out under DATA_DIR and insists on https", () => {
    const c = loadNodeConfig({ UCCH_MAIN_URL: "https://main.example.com/", DATA_DIR: "/d", UCCH_JOIN_TOKEN: " t " } as NodeJS.ProcessEnv);
    expect(c.mainUrl).toBe("https://main.example.com");
    expect(c.workspaceRoot).toBe("/d/workspaces");
    expect(c.identityDir).toBe("/d/identity");
    expect(c.joinToken).toBe("t");
    expect(c.diskReserveBytes).toBe(5 * 1024 ** 3);
    expect(() => loadNodeConfig({ UCCH_MAIN_URL: "http://main" } as NodeJS.ProcessEnv)).toThrow(/https/);
    expect(loadNodeConfig({ UCCH_MAIN_URL: "http://10.0.0.2:3000", UCCH_ALLOW_INSECURE_MAIN: "1" } as NodeJS.ProcessEnv).mainUrl).toBe("http://10.0.0.2:3000");
    expect(() => loadNodeConfig({} as NodeJS.ProcessEnv)).toThrow(/UCCH_MAIN_URL/);
  });

  it("derives the socket URL", () => {
    expect(nodeSocketUrl("https://m.example.com")).toBe("wss://m.example.com/api/nodes/ws");
    expect(nodeSocketUrl("http://10.0.0.2:3000/ucch")).toBe("ws://10.0.0.2:3000/ucch/api/nodes/ws");
  });
});

describe("identity (B2)", () => {
  it("makes a key once, keeps it private, and signs challenges main can verify", async () => {
    const idDir = join(dir, "identity");
    const a = await loadOrCreateIdentity(idDir);
    const b = await loadOrCreateIdentity(idDir);
    expect(a.publicKey).toBe(b.publicKey);
    expect(Buffer.from(a.publicKey, "base64")).toHaveLength(32);
    expect((await stat(join(idDir, "node.key"))).mode & 0o777).toBe(0o600);
    expect(a.nodeId).toBeNull();
    await saveNodeId(idDir, "n-1");
    expect((await loadOrCreateIdentity(idDir)).nodeId).toBe("n-1");

    const sig = signChallenge(a, "nonce-xyz", "n-1");
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(a.publicKey, "base64")]);
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    expect(verify(null, nodeAuthMessage("nonce-xyz", "n-1"), key, Buffer.from(sig, "base64"))).toBe(true);
    expect(verify(null, nodeAuthMessage("other", "n-1"), key, Buffer.from(sig, "base64"))).toBe(false);
  });

  it("backs off exponentially with jitter, capped", () => {
    expect(MainLink.backoff(0, 1000, 30_000, () => 1)).toBe(1000);
    expect(MainLink.backoff(3, 1000, 30_000, () => 1)).toBe(8000);
    expect(MainLink.backoff(20, 1000, 30_000, () => 1)).toBe(30_000);
    expect(MainLink.backoff(20, 1000, 30_000, () => 0)).toBe(21_000);
  });
});

describe("placement fence (B3)", () => {
  it("refuses unscoped and stale writes, adopts newer generations, and blocks a secondary", async () => {
    const s = new PlacementState(join(dir, "state"));
    expect(() => s.check("fs.write", undefined, "w")).toThrow(/generation/);
    s.replaceAll([{ workspaceId: "w", role: "primary", generation: 3 }]);
    expect(() => s.check("fs.write", 2, "w")).toThrow(/older/);
    s.check("fs.write", 3, "w");
    s.check("fs.write", 4, "w");
    expect(s.get("w")).toEqual({ role: "primary", generation: 4 });
    s.set("w", { role: "secondary", generation: 4 });
    expect(() => s.check("fs.write", 4, "w")).toThrow(/secondary/);
    s.check("journal.apply", 4, "w");
    s.set("w", { role: "primary", generation: 1 });
    expect(s.get("w")?.generation).toBe(4);
    await s.flush();
    const again = new PlacementState(join(dir, "state"));
    await again.load();
    expect(again.get("w")).toEqual({ role: "secondary", generation: 4 });
  });
});

describe("path tokens (B5)", () => {
  it("fills node paths and reports what it cannot", () => {
    const paths = { root: "/data/workspaces", run: "/data/run/r1", creds: "/run/ucch/creds/x", bridge: "/data/run/s.sock" };
    expect(substitute(`${NODE_PATH_TOKENS.root}/p/a`, paths)).toBe("/data/workspaces/p/a");
    expect(substitute(`--mcp-config=${NODE_PATH_TOKENS.run}/mcp.json`, paths)).toBe("--mcp-config=/data/run/r1/mcp.json");
    expect(substitute(NODE_PATH_TOKENS.creds, { ...paths, creds: null })).toBe(NODE_PATH_TOKENS.creds);
    expect(unfilled(`x ${NODE_PATH_TOKENS.creds}`)).toBe(NODE_PATH_TOKENS.creds);
    expect(unfilled("plain")).toBeNull();
  });
});

describe("git service (B4)", () => {
  it("runs git in a jailed folder with a scrubbed environment", async () => {
    const root = join(dir, "git-root");
    await mkdir(join(root, "p"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", join(root, "p")]);
    const main = serve(gitHandlers(root));
    const r = await main.call("git.exec", { cwd: "p", args: ["rev-parse", "--is-inside-work-tree"] });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("true");
    const bad = await main.call("git.exec", { cwd: "p", args: ["not-a-command"] });
    expect(bad.code).not.toBe(0);
    await expect(main.call("git.exec", { cwd: "../..", args: ["status"] })).rejects.toMatchObject({ code: "EJAIL" });
    const env = gitEnv({ SECRET_KEY: "x", GIT_AUTHOR_NAME: "a", UCCH_GIT_TOKEN: "t", GIT_CONFIG_GLOBAL: "/home/x/.gitconfig" });
    expect(env.SECRET_KEY).toBeUndefined();
    expect(env.GIT_AUTHOR_NAME).toBe("a");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_ASKPASS).toBeUndefined();
  });
});

describe("process service (B5)", () => {
  const root = () => join(dir, "proc-root");

  it("streams output, writes overlays, fills tokens and returns the exit status", async () => {
    await mkdir(join(root(), "p"), { recursive: true });
    const main = serve(procHandlers({ root: root(), runRoot: join(dir, "runs"), bridgeSocket: "/s.sock", maxRuns: 2 }));
    const call = main.open("proc.spawn", {
      argv: ["sh", "-c", 'pwd; cat "$CFG"; echo err >&2; echo "$SOCK"; exit 3'],
      cwd: "p",
      env: { PATH: process.env.PATH!, CFG: `${NODE_PATH_TOKENS.run}/cfg.json`, SOCK: NODE_PATH_TOKENS.bridge },
      overlay: [{ path: "cfg.json", data: Buffer.from('{"a":1}\n').toString("base64") }],
      runId: "r1",
    });
    const [out, err, result] = await Promise.all([collect(call.out), collect(call.err), call.result]);
    expect(out.toString().split("\n")).toEqual([join(root(), "p"), '{"a":1}', "/s.sock", ""]);
    expect(err.toString()).toBe("err\n");
    expect(result.code).toBe(3);
  });

  it("takes stdin lines over the call, and signals", async () => {
    const main = serve(procHandlers({ root: root(), runRoot: join(dir, "runs"), bridgeSocket: null, maxRuns: 2 }));
    const call = main.open("proc.spawn", { argv: ["sh", "-c", "read a; echo got:$a"], cwd: "p", env: { PATH: process.env.PATH! }, stdin: "", holdStdin: true, runId: "r2" });
    await call.input.write("hello\n");
    call.input.end();
    expect((await collect(call.out)).toString()).toBe("got:hello\n");
    expect((await call.result).code).toBe(0);

    const long = main.open("proc.spawn", { argv: ["sleep", "30"], cwd: "p", env: { PATH: process.env.PATH! }, runId: "r3" });
    await new Promise((r) => setTimeout(r, 100));
    await expect(main.call("proc.signal", { runId: "r3", signal: "SIGTERM" })).resolves.toEqual({ found: true });
    expect((await long.result).signal).toBe("SIGTERM");
    await expect(main.call("proc.signal", { runId: "nope", signal: "SIGTERM" })).resolves.toEqual({ found: false });
  });

  it("refuses API keys, unfilled tokens, escapes and too many runs", async () => {
    const main = serve(procHandlers({ root: root(), runRoot: join(dir, "runs"), bridgeSocket: null, maxRuns: 1 }));
    const base = { argv: ["true"], cwd: "p", env: { PATH: process.env.PATH! } };
    await expect(main.call("proc.spawn", { ...base, env: { ...base.env, ANTHROPIC_API_KEY: "sk" }, runId: "a" })).rejects.toMatchObject({ code: "EACCES" });
    await expect(main.call("proc.spawn", { ...base, argv: ["echo", NODE_PATH_TOKENS.creds], runId: "b" })).rejects.toMatchObject({ code: "EINVAL" });
    await expect(main.call("proc.spawn", { ...base, cwd: "../../etc", runId: "c" })).rejects.toMatchObject({ code: "EJAIL" });
    await expect(main.call("proc.spawn", { ...base, overlay: [{ path: "../x", data: "" }], runId: "d" })).rejects.toMatchObject({ code: "EJAIL" });
    const first = main.open("proc.spawn", { ...base, argv: ["sleep", "5"], runId: "e" });
    await new Promise((r) => setTimeout(r, 50));
    await expect(main.call("proc.spawn", { ...base, runId: "f" })).rejects.toMatchObject({ code: "EBUSY" });
    await main.call("proc.signal", { runId: "e", signal: "SIGKILL" });
    await first.result;
  });

  it("kills the process when the call is cancelled", async () => {
    const main = serve(procHandlers({ root: root(), runRoot: join(dir, "runs"), bridgeSocket: null, maxRuns: 2 }));
    const ac = new AbortController();
    const call = main.open("proc.spawn", { argv: ["sh", "-c", "echo $$; sleep 30"], cwd: "p", env: { PATH: process.env.PATH! }, runId: "k" }, { signal: ac.signal });
    const it = call.out[Symbol.asyncIterator]();
    const pid = Number((await it.next()).value!.toString().trim());
    ac.abort();
    await expect(call.result).rejects.toMatchObject({ code: "ECANCELLED" });
    await new Promise((r) => setTimeout(r, 300));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe("terminal service (B5)", () => {
  it("opens, takes input, resizes and closes a terminal", async () => {
    const root = join(dir, "pty-root");
    await mkdir(join(root, "p"), { recursive: true });
    const seen: string[] = [];
    let exit: (e: { exitCode: number }) => void = () => {};
    let data: (d: string) => void = () => {};
    const fake: PtyLike = {
      pid: 42,
      write: (d) => {
        seen.push(`w:${d}`);
        data(`echo:${d}`);
      },
      resize: (c, r) => seen.push(`r:${c}x${r}`),
      kill: () => exit({ exitCode: 0 }),
      onData: (l) => ((data = l), () => {}),
      onExit: (l) => ((exit = l), () => {}),
    };
    let spawned: unknown;
    const main = serve(ptyHandlers({ root, paths: { root, bridge: null }, spawn: (file, args, o) => ((spawned = { file, args, cwd: o.cwd }), fake) }));
    const call = main.open("pty.open", { ptyId: "t1", argv: ["bash", "-l"], cwd: "p", env: {}, cols: 80, rows: 24 });
    await vi.waitFor(() => expect(spawned).toEqual({ file: "bash", args: ["-l"], cwd: join(root, "p") }), { timeout: 5_000 });
    await expect(main.call("pty.input", { ptyId: "t1", data: "ls\r" })).resolves.toEqual({ found: true });
    await main.call("pty.resize", { ptyId: "t1", cols: 100, rows: 30 });
    await main.call("pty.close", { ptyId: "t1" });
    expect((await collect(call.out)).toString()).toBe("echo:ls\r");
    expect(await call.result).toEqual({ pid: 42, code: 0, signal: null });
    expect(seen).toEqual(["w:ls\r", "r:100x30"]);
    await expect(main.call("pty.input", { ptyId: "t1", data: "x" })).resolves.toEqual({ found: false });
  });
});

describe("bridge relay (B6)", () => {
  it("relays one connection to main's scheduler byte for byte", async () => {
    // Main's side: an echo scheduler that grants a lease and answers once.
    const [a, b] = memoryTransportPair();
    new LinkChannel(a, {
      handlers: {
        "bridge.connect": async (_p, ctx) => {
          for await (const chunk of ctx.input) {
            const req = JSON.parse(chunk.toString().trim());
            await ctx.out.write(`${JSON.stringify({ type: "granted", token: req.token })}\n`);
            break;
          }
          return {};
        },
      },
    });
    const nodeSide = new LinkChannel(b);
    const relay = new BridgeRelay(() => ({ channel: nodeSide, features: [] }));
    const sock = join(dir, "sched.sock");
    await relay.listen(sock);
    expect((await stat(sock)).mode & 0o777).toBe(0o600);
    const reply = await new Promise<string>((resolve, reject) => {
      const c = connect(sock, () => c.write(`${JSON.stringify({ type: "lease", token: "tok" })}\n`));
      let got = "";
      c.on("data", (d) => (got += d.toString()));
      c.on("end", () => resolve(got));
      c.on("error", reject);
    });
    expect(JSON.parse(reply)).toEqual({ type: "granted", token: "tok" });
    await relay.close();
  });

  it("refuses when the node is not connected", async () => {
    const relay = new BridgeRelay(() => ({ channel: null, features: [] }), { newCallWaitMs: 50 });
    const sock = join(dir, "sched2.sock");
    await relay.listen(sock);
    const reply = await new Promise<string>((resolve) => {
      const c = connect(sock);
      let got = "";
      c.on("data", (d) => (got += d.toString()));
      c.on("end", () => resolve(got));
    });
    expect(JSON.parse(reply).type).toBe("refused");
    await relay.close();
  });
});

describe("metrics (B7)", () => {
  it("reports disk, memory and load", async () => {
    await writeFile(join(dir, "f"), "x");
    const m = await readMetrics(dir, { runs: 2, inflight: 1 });
    expect(m.diskTotal).toBeGreaterThan(0);
    expect(m.diskFree).toBeGreaterThan(0);
    expect(m.diskFree).toBeLessThanOrEqual(m.diskTotal);
    expect(m.memTotal).toBeGreaterThan(0);
    expect(m.cpus).toBeGreaterThan(0);
    expect(m.runs).toBe(2);
    expect(await readFile(join(dir, "f"), "utf8")).toBe("x");
  });
});

describe("jail over symlinks in services", () => {
  it("a process cannot start in a folder linked outside the root", async () => {
    const root = join(dir, "sym-root");
    await mkdir(root, { recursive: true });
    await symlink(tmpdir(), join(root, "out"));
    const main = serve(procHandlers({ root, runRoot: join(dir, "runs"), bridgeSocket: null, maxRuns: 2 }));
    await expect(main.call("proc.spawn", { argv: ["true"], cwd: "out", env: {}, runId: "s" })).rejects.toMatchObject({ code: "EJAIL" });
  });
});
