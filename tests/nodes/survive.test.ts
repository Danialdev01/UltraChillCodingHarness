import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HostProcessHost } from "../../packages/providers/src/process.js";
import { BridgeRelay } from "../../apps/headless/src/bridge-relay.js";
import { markedProcesses, RUN_ENV, SCOPE_ENV, scopeMark } from "../../apps/headless/src/services/run-tree.js";
import { BridgeConnections } from "../../apps/server/src/nodes/bridge.js";
import { RoutedExecutor } from "../../apps/server/src/nodes/remote-executor.js";
import { RoutedProcessHost } from "../../apps/server/src/nodes/remote-process-host.js";
import { nodeTerminal } from "../../apps/server/src/nodes/remote-terminal.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/** Agents, commands, terminals and tool calls through a lost link (plan17 Phase 2). */
const P = "11111111-1111-4111-8111-111111111111";
const W = "22222222-2222-4222-8222-222222222222";
const node = process.execPath;
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let h: Harness;
let vps: HarnessNode;
let host: RoutedProcessHost;
let cwd: string;
const bridges = new Map<string, BridgeConnections>();
let schedulerSocket = "";

beforeAll(async () => {
  h = await createHarness({
    handlers: (nodeId) => {
      const b = bridges.get("main") ?? new BridgeConnections(schedulerSocket);
      bridges.set("main", b);
      return b.handlers(nodeId);
    },
  });
  schedulerSocket = join(h.credsRoot, "scheduler.sock");
  vps = await h.addNode("vps-1");
  h.store.addWorkspace(W, { primaryNodeId: vps.id }, { projects: [P] });
  await mkdir(join(vps.node.config.workspaceRoot, P), { recursive: true });
  host = new RoutedProcessHost({ local: new HostProcessHost(), credsRoot: h.credsRoot, bridgeSocket: null });
  cwd = join(h.mainRoot, P);
});
afterAll(() => h.close());
afterEach(async () => {
  if (!h.registry.isOnline(vps.id)) await vps.connect();
});

const runs = async () => (await h.registry.channel(vps.id)!.call("proc.list", {})).runs;

describe("a process on a server whose link is cut", () => {
  it("goes on, and main has every line once", async () => {
    // 40 processes with 5 cuts each: 200 cuts at random moments of heavy output.
    const N = 40;
    const script = `let i=0;const t=()=>{for(let k=0;k<100;k++)console.log(process.pid+':'+(i++)+':'+'é€'.repeat(i%40));if(!require('fs').existsSync('enough'))setTimeout(t,30)};t()`;
    const children = Array.from({ length: N }, () => host.spawn({ argv: [node, "-e", script], cwd, env }));
    const reading = children.map(async (c) => {
      const lines: string[] = [];
      for await (const { line } of c.lines) lines.push(line);
      return { lines, exit: await c.exited };
    });
    let over = false;
    const all = Promise.all(reading).finally(() => (over = true));
    let cuts = 0;
    for (; cuts < 5; cuts++) {
      await wait(60 + Math.random() * 80);
      vps.disconnect();
      await wait(Math.random() * 30);
      await vps.connect();
    }
    expect(over).toBe(false);
    await writeFile(join(vps.node.config.workspaceRoot, P, "enough"), "");
    for (const { lines, exit } of await all) {
      const pid = lines[0]!.split(":")[0];
      expect(lines.length % 100).toBe(0);
      const expected = Array.from({ length: lines.length }, (_, i) => `${pid}:${i}:${"é€".repeat((i + 1) % 40)}`);
      expect(sha(lines.join("\n"))).toBe(sha(expected.join("\n")));
      expect(exit).toEqual({ code: 0, signal: null });
    }
    await vi.waitFor(async () => expect(await runs()).toEqual([]), 10_000);
  }, 60_000);

  it("is said to go on without main, by its placement, while the link is away", async () => {
    const told: [string, boolean][] = [];
    const off = h.runs.onAway((nodeId, scope, waiting) => nodeId === vps.id && told.push([scope, waiting]));
    const two = [0, 1].map(() => host.spawn({ argv: [node, "-e", "setInterval(()=>{},1000)"], cwd, env }));
    await vi.waitFor(async () => expect(await runs()).toHaveLength(2), 10_000);
    vps.disconnect();
    await vi.waitFor(() => expect(h.runs.waitingFor(vps.id)).toEqual([W]), 10_000);
    expect(h.runs.detached).toBe(2);
    await vps.connect();
    await vi.waitFor(() => expect(told).toEqual([[W, true], [W, false]]), 10_000);
    expect(h.runs.waitingFor(vps.id)).toEqual([]);
    off();
    for (const child of two) child.signal("SIGKILL");
    await Promise.all(two.map((c) => c.exited));
  });

  it("gets each line of input once, whether written before, during or after the cut", async () => {
    const child = host.spawn({ argv: [node, "-e", "require('readline').createInterface({input:process.stdin}).on('line',l=>console.log(l.length+':'+l.slice(0,8))).on('close',()=>process.exit(0))"], cwd, env, holdStdin: true });
    const expected: string[] = [];
    let n = 0;
    const say = (size: number) => {
      const line = `${n++}`.padEnd(8, ".") + "x".repeat(size);
      expected.push(`${line.length}:${line.slice(0, 8)}`);
      child.write(line);
    };
    const seen: string[] = [];
    const reading = (async () => {
      for await (const { line } of child.lines) seen.push(line);
    })();
    say(10);
    for (let round = 0; round < 6; round++) {
      // Larger than the 1 MiB window: some of it is always on its way.
      say(3_000_000);
      say(5);
      await wait(round * 3);
      vps.disconnect();
      say(1_500_000);
      say(1);
      await vps.connect();
      say(2);
    }
    child.endStdin();
    await reading;
    expect(seen).toEqual(expected);
    expect((await child.exited).code).toBe(0);
  }, 30_000);

  it("that ended meanwhile gives its exit and the rest of its output", async () => {
    const child = host.spawn({ argv: [node, "-e", "console.log('a');setTimeout(()=>{console.log('b');process.exit(7)},150)"], cwd, env });
    await wait(80);
    vps.disconnect();
    await wait(400);
    await vps.connect();
    const lines: string[] = [];
    for await (const { line } of child.lines) lines.push(line);
    expect(lines).toEqual(["a", "b"]);
    expect((await child.exited).code).toBe(7);
  });

  it("stopped by a person during the cut ends here at once, and there before the server is used again", async () => {
    const child = host.spawn({ argv: [node, "-e", "console.log(process.pid);setInterval(()=>{},1000)"], cwd, env });
    let pid = 0;
    const reading = (async () => {
      for await (const { line } of child.lines) pid = Number(line);
    })();
    await vi.waitFor(() => expect(pid).toBeGreaterThan(0), 10_000);
    vps.disconnect();
    await wait(20);
    child.signal("SIGTERM");
    await reading;
    expect((await child.exited).signal).toBe("SIGTERM");
    expect(alive(pid)).toBe(true);
    await vps.connect();
    expect(alive(pid)).toBe(false);
  });

  it("the native loop's command goes on too", async () => {
    const done = new RoutedExecutor(cwd).exec(["/bin/sh", "-c", "echo one; sleep 0.5; echo two"], { timeoutMs: 10_000 });
    await wait(150);
    vps.disconnect();
    await wait(50);
    await vps.connect();
    expect((await done).stdout).toBe("one\ntwo\n");
  });

  it("holds the process back at the spool's limit instead of losing output or growing", async () => {
    const mb = 80;
    const child = host.spawn({ argv: [node, "-e", `const fs=require('fs');const l='y'.repeat(1023)+'\\n';let i=0;for(;i<${mb}*1024;i++){fs.writeSync(1,l);if(i%1024===0)fs.writeFileSync('progress',String(i/1024))}`], cwd, env });
    const progress = async () => Number(await readFile(join(vps.node.config.workspaceRoot, P, "progress"), "utf8").catch(() => "0"));
    await wait(100);
    vps.disconnect();
    let last = -1;
    await vi.waitFor(async () => {
      const now = await progress();
      const same = now === last;
      last = now;
      expect(same && now > 30).toBe(true);
    }, { timeout: 20_000, interval: 500 });
    expect(last).toBeLessThan(mb - 1);
    await vps.connect();
    let bytes = 0;
    for await (const { line } of child.lines) bytes += line.length + 1;
    expect(bytes).toBe(mb * 1024 * 1024);
    expect((await child.exited).code).toBe(0);
  }, 40_000);
});

describe("what a server may not go on with", () => {
  const spawnTree = async () => {
    // A command in a session of its own, as Claude Code starts one, that ignores SIGTERM and outlives its parent.
    const script = `const c=require('child_process').spawn(${JSON.stringify(node)},['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{detached:true,stdio:'ignore'});c.unref();console.log(process.pid+' '+c.pid);setInterval(()=>{},1000)`;
    const child = host.spawn({ argv: [node, "-e", script], cwd, env });
    let pids: number[] = [];
    let ended: unknown = null;
    void (async () => {
      try {
        for await (const { line } of child.lines) pids = line.split(" ").map(Number);
        ended ??= "its output ended";
      } catch (error) {
        ended = error;
      }
    })();
    // Two Node processes start one after the other: slow on a busy machine.
    await vi.waitFor(() => expect(pids, `the command's own word: ${String(ended)}`).toHaveLength(2), 20_000);
    await wait(100);
    return { child, pids };
  };

  it("a run main does not know: another main's, after a restart", async () => {
    const channel = h.registry.channel(vps.id)!;
    void channel.open("proc.spawn", { argv: [node, "-e", "setInterval(()=>{},1000)"], cwd: P, env, runId: "from-before", detachMs: 60_000 }, { deadlineMs: 0, workspaceId: W });
    await vi.waitFor(async () => expect((await runs()).map((r) => r.runId)).toContain("from-before"), 10_000);
    // Its environment reads empty for a moment while it is being started.
    await vi.waitFor(async () => expect(await markedProcesses(RUN_ENV, ["from-before"])).toHaveLength(1), 10_000);
    vps.disconnect();
    await wait(50);
    expect(await markedProcesses(RUN_ENV, ["from-before"])).toHaveLength(1);
    await vps.connect();
    expect(await markedProcesses(RUN_ENV, ["from-before"])).toEqual([]);
    expect(await runs()).toEqual([]);
  });

  it("work for a workspace its other server is about to take over, background commands included", async () => {
    const { child, pids } = await spawnTree();
    const mine = scopeMark(vps.node.config.workspaceRoot, W);
    expect(await markedProcesses(SCOPE_ENV, [mine])).toEqual(expect.arrayContaining(pids));
    // The same workspace, on another node of this machine.
    const other = spawn(node, ["-e", "setInterval(()=>{},1000)"], { env: { ...env, [SCOPE_ENV]: scopeMark("/elsewhere", W) }, stdio: "ignore" });
    let proven = 0;
    let now = 0;
    vps.node.watchFences(() => proven, () => now);
    await h.registry.channel(vps.id)!.call("proc.fence", { fences: [{ workspaceId: W, ms: 25_000 }] });
    now = 24_000;
    await wait(700);
    expect(pids.every(alive)).toBe(true);
    now = 25_001;
    const at = performance.now();
    await vi.waitFor(() => expect(pids.some(alive)).toBe(false), 8_000);
    // 25 s, the watch's half second and the 2 s grace: inside main's 30.
    expect(performance.now() - at).toBeLessThan(4_500);
    expect(await markedProcesses(SCOPE_ENV, [mine])).toEqual([]);
    expect(alive(other.pid!)).toBe(true);
    other.kill("SIGKILL");
    await child.exited;
    await h.registry.channel(vps.id)!.call("proc.fence", { fences: [] });
  }, 40_000);

  it("but goes on with what main starts while the old work is still being stopped", async () => {
    const { child, pids } = await spawnTree();
    let now = 0;
    vps.node.watchFences(() => 0, () => now);
    await h.registry.channel(vps.id)!.call("proc.fence", { fences: [{ workspaceId: W, ms: 25_000 }] });
    now = 25_001;
    // The command goes at once; what it left in the background holds out for the grace.
    await vi.waitFor(() => expect(alive(pids[0]!)).toBe(false), 8_000);
    expect(alive(pids[1]!)).toBe(true);
    await h.registry.channel(vps.id)!.call("proc.fence", { fences: [] });
    const next = await spawnTree();
    expect(pids.some(alive)).toBe(false);
    await wait(300);
    expect(next.pids.every(alive)).toBe(true);
    await child.exited;
    vps.disconnect();
    await vps.node.stopWork();
    await vps.connect();
    await next.child.exited;
  }, 60_000);

  it("anything, once it is revoked or disabled", async () => {
    const { child, pids } = await spawnTree();
    vps.disconnect();
    await vps.node.stopWork();
    expect(pids.some(alive)).toBe(false);
    await vps.connect();
    await child.exited;
  }, 40_000);

  it("a run nobody came back for", async () => {
    const channel = h.registry.channel(vps.id)!;
    void channel.open("proc.spawn", { argv: [node, "-e", "setInterval(()=>{},1000)"], cwd: P, env, runId: "abandoned", detachMs: 300 }, { deadlineMs: 0 });
    await vi.waitFor(async () => expect(await markedProcesses(RUN_ENV, ["abandoned"])).toHaveLength(1), 10_000);
    vps.disconnect();
    await vi.waitFor(async () => expect(await markedProcesses(RUN_ENV, ["abandoned"])).toEqual([]), 5_000);
  });

  it("a start under a generation a newer one replaced", async () => {
    const channel = h.registry.channel(vps.id)!;
    vps.node.placements.set("ws-moved", { role: "primary", generation: 5 });
    await expect(channel.call("proc.spawn", { argv: ["/bin/true"], cwd: P, env, runId: "old" }, { workspaceId: "ws-moved", generation: 4 })).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
    await expect(channel.call("git.exec", { cwd: P, args: ["status"] }, { workspaceId: "ws-moved", generation: 4 })).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
  });
});

it("gives a run up when its server keeps nothing: an older release", async () => {
  const has = vi.spyOn(h.registry, "has").mockReturnValue(false);
  const child = host.spawn({ argv: [node, "-e", "setInterval(()=>{},1000)"], cwd, env });
  await wait(100);
  has.mockRestore();
  vps.disconnect();
  await expect((async () => { for await (const _ of child.lines); })()).rejects.toThrow(/link closed/);
  expect((await child.exited).code).toBeNull();
});

it("a terminal goes on, says so, and takes the size it was given meanwhile", async () => {
  const t = nodeTerminal("/bin/sh", ["-c", "echo ready; read a; echo got:$a; stty size; read b"], { cols: 80, rows: 24, cwd, env }, () => {
    throw new Error("not local");
  });
  let text = "";
  t.onData((d) => (text += d));
  const exit = new Promise<{ exitCode: number }>((r) => t.onExit(r));
  await vi.waitFor(() => expect(text).toContain("ready"), 10_000);
  vps.disconnect();
  await vi.waitFor(() => expect(text).toContain("server is away"), 10_000);
  t.resize(120, 40);
  await vps.connect();
  await vi.waitFor(() => expect(text).toContain("Connected again"), 10_000);
  await wait(50);
  t.write("hello\n");
  await vi.waitFor(() => expect(text).toMatch(/got:hello\s+40 120/), 10_000);
  expect(text.match(/ready/g)).toHaveLength(1);
  t.kill();
  await exit;
});

describe("an agent's tool call", () => {
  let scheduler: Server;
  let relay: BridgeRelay;
  let path: string;
  const asked: string[] = [];
  const open = new Set<Socket>();
  beforeAll(async () => {
    // As `BridgeLeases`: one line asked, one line answered.
    scheduler = createServer((s) => {
      open.add(s);
      s.on("close", () => open.delete(s));
      s.on("error", () => {});
      let buffer = "";
      s.on("data", (d: Buffer) => {
        buffer += d.toString();
        if (!buffer.includes("\n")) return;
        const [name, delay, size] = buffer.trim().split(" ");
        buffer = "";
        asked.push(name!);
        setTimeout(() => s.end(`${name}:${"z".repeat(Number(size))}\n`), Number(delay));
      });
    });
    await new Promise<void>((r) => scheduler.listen(schedulerSocket, r));
    relay = new BridgeRelay(() => ({ channel: vps.node.channel, features: vps.node.mainFeatures }), { newCallWaitMs: 2_000, holdMs: 5_000 });
    path = join(vps.dataDir, "bridge.sock");
    await relay.listen(path);
  });
  afterAll(async () => {
    await relay.close();
    await new Promise<void>((r) => scheduler.close(() => r()));
  });
  const call = (line: string) =>
    new Promise<string>((resolve, reject) => {
      const s = connect(path, () => s.write(`${line}\n`));
      let text = "";
      s.on("data", (d: Buffer) => (text += d.toString()));
      s.on("close", () => resolve(text));
      s.on("error", reject);
    });

  it("is asked once and answered once, wherever the cut falls", async () => {
    asked.length = 0;
    const size = 3_000_000;
    const calls = Array.from({ length: 20 }, (_, i) => call(`c${i} ${i * 15} ${size}`));
    for (let i = 0; i < 5; i++) {
      await wait(40 + Math.random() * 40);
      vps.disconnect();
      await wait(20);
      await vps.connect();
    }
    const answers = await Promise.all(calls);
    answers.forEach((a, i) => expect(a.length, `c${i}`).toBe(`c${i}:`.length + size + 1));
    expect([...asked].sort()).toEqual(Array.from({ length: 20 }, (_, i) => `c${i}`).sort());
    await vi.waitFor(() => expect(bridges.get("main")!.open).toBe(0), 10_000);
  }, 30_000);

  it("made during the cut waits for main", async () => {
    vps.disconnect();
    const answer = call("late 0 3");
    await wait(200);
    await vps.connect();
    expect(await answer).toBe("late:zzz\n");
  });

  it("that the agent gives up is stopped on main, also when it gave up during the cut", async () => {
    const hangUp = async (during: boolean) => {
      const s = connect(path, () => s.write("slow 60000 1\n"));
      s.on("error", () => {});
      await vi.waitFor(() => expect(open.size).toBe(1), 10_000);
      if (during) vps.disconnect();
      s.destroy();
      if (during) {
        await wait(50);
        expect(open.size).toBe(1);
        await vps.connect();
      }
      await vi.waitFor(() => expect(open.size).toBe(0), 3_000);
    };
    await hangUp(false);
    await hangUp(true);
  });

  it("is refused in plain words when main stays away", async () => {
    vps.disconnect();
    expect(await call("never 0 1")).toContain("not connected to main");
  });
});

it("a login refreshed during the cut reaches main", async () => {
  const key = { subject: "33333333-3333-4333-8333-333333333333", provider: "codex", dirName: "codex" };
  const dir = h.vault.dirOf(key);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "auth.json"), "first");
  const channel = h.registry.channel(vps.id)!;
  const ref = await h.vault.ensure(vps.id, { ...key, envVar: "CODEX_HOME" }, channel);
  const { creds } = vps.node;
  const live = await creds.acquire(ref, "r1");
  vps.disconnect();
  await writeFile(join(live, "auth.json"), "second");
  await creds.release(ref, "r1");
  // A second run in the same cut goes on from the refreshed login, not the retired one.
  const again = await creds.acquire(ref, "r2");
  expect(await readFile(join(again, "auth.json"), "utf8")).toBe("second");
  await writeFile(join(again, "auth.json"), "third");
  await creds.release(ref, "r2");
  for (const name of await (await import("node:fs/promises")).readdir(vps.node.config.credsCacheDir)) {
    expect(await readFile(join(vps.node.config.credsCacheDir, name, "unsent.json"), "utf8")).not.toMatch(/third|second/);
  }
  await vps.connect();
  await vi.waitFor(async () => expect(await readFile(join(dir, "auth.json"), "utf8")).toBe("third"), 10_000);
  const next = await h.vault.ensure(vps.id, { ...key, envVar: "CODEX_HOME" }, h.registry.channel(vps.id)!);
  expect(next.version).toBeGreaterThan(ref.version);
  expect(await readFile(join(await creds.acquire(next, "r3"), "auth.json"), "utf8")).toBe("third");
  await creds.release(next, "r3");
});
