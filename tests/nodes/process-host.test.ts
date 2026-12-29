import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HostProcessHost } from "../../packages/providers/src/process.js";
import { RoutedProcessHost, translateSpawn } from "../../apps/server/src/nodes/remote-process-host.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

const P = "11111111-1111-4111-8111-111111111111";
const LOCAL_P = "33333333-3333-4333-8333-333333333333";
const W = "22222222-2222-4222-8222-222222222222";
const node = process.execPath;
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };

let h: Harness;
let vps: HarnessNode;
let host: RoutedProcessHost;
let cwd: string;
let credsRoot: string;

beforeAll(async () => {
  h = await createHarness();
  vps = await h.addNode("vps-1");
  h.store.addWorkspace(W, { primaryNodeId: vps.id }, { projects: [P] });
  h.store.addWorkspace("local-ws", {}, { projects: [LOCAL_P] });
  await mkdir(join(vps.node.config.workspaceRoot, P), { recursive: true });
  await mkdir(join(h.mainRoot, LOCAL_P), { recursive: true });
  credsRoot = await mkdtemp(join(tmpdir(), "ucch-creds-"));
  host = new RoutedProcessHost({ local: new HostProcessHost(), credsRoot, bridgeSocket: join(credsRoot, "omp-scheduler.sock") });
  cwd = join(h.mainRoot, P);
});

afterAll(() => h.close());

describe("RoutedProcessHost on a node", () => {
  it("runs in the workspace's folder on the node, with stdin, stdout and stderr", async () => {
    const result = await host.run({
      argv: [node, "-e", "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{process.stdout.write('got '+d+' in '+process.cwd()+'\\nsecond');process.stderr.write('warn\\n');})"],
      cwd,
      env,
      stdin: "hello",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`got hello in ${join(vps.node.config.workspaceRoot, P)}\nsecond`);
    expect(result.stderr).toBe("warn");
  });

  it("writes the files a run makes on the node's disk, not main's", async () => {
    await host.run({ argv: [node, "-e", "require('fs').writeFileSync('made-here.txt','x')"], cwd, env });
    expect(await readFile(join(vps.node.config.workspaceRoot, P, "made-here.txt"), "utf8")).toBe("x");
    await expect(readFile(join(h.mainRoot, P, "made-here.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps stdin open when asked, line by line", async () => {
    const child = host.spawn({ argv: [node, "-e", "require('readline').createInterface({input:process.stdin}).on('line',l=>console.log('echo:'+l)).on('close',()=>process.exit(0))"], cwd, env, holdStdin: true });
    child.write("one");
    child.write("two");
    const seen: string[] = [];
    for await (const { line } of child.lines) {
      seen.push(line);
      if (seen.length === 2) child.endStdin();
    }
    expect(seen).toEqual(["echo:one", "echo:two"]);
    expect((await child.exited).code).toBe(0);
  });

  it("keeps a character whole when a piece of output ends inside it", async () => {
    // One line far past the 1 MiB window, of three-byte characters: some piece ends inside one.
    const result = await host.run({ argv: [node, "-e", "process.stdout.write('x'+'\u20ac'.repeat(900000)+'\\n')"], cwd, env });
    expect(result.stdout.length).toBe(900_001);
    expect(result.stdout).not.toContain("\ufffd");
  });

  it("stops a child on SIGTERM, as locally", async () => {
    const child = host.spawn({ argv: [node, "-e", "process.stdout.write('up\\n');setInterval(()=>{},1000)"], cwd, env });
    for await (const line of child.lines) if (line.line === "up") child.signal("SIGTERM");
    const exit = await child.exited;
    expect(exit.signal === "SIGTERM" || exit.code === 143).toBe(true);
  });

  it("reports a missing binary rather than hanging", async () => {
    await expect(host.run({ argv: ["/definitely/not/here"], cwd, env })).rejects.toThrow(/could not run/);
  });

  it("refuses a stray API key on the node (plan10 E5)", async () => {
    await expect(host.run({ argv: [node, "-e", "1"], cwd, env: { ...env, ANTHROPIC_API_KEY: "sk-ant-x" } })).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });

  it("still runs a local workspace's process on main", async () => {
    const result = await host.run({ argv: [node, "-e", "process.stdout.write(process.cwd())"], cwd: join(h.mainRoot, LOCAL_P), env });
    expect(result.stdout).toBe(join(h.mainRoot, LOCAL_P));
  });

  it("fails fast, naming the server, when the node is offline (plan10 C7)", async () => {
    vps.disconnect();
    await new Promise((r) => setTimeout(r, 10));
    await expect(host.run({ argv: [node, "-e", "1"], cwd, env })).rejects.toThrow(/vps-1.*offline/);
    await vps.connect();
    expect((await host.run({ argv: [node, "-e", "1"], cwd, env })).code).toBe(0);
  });
});

describe("translateSpawn", () => {
  it("writes main's paths as the node's placeholders and ships the turn's files", async () => {
    const credsDir = join(credsRoot, "user-1", "claude");
    await mkdir(join(credsDir, "run"), { recursive: true });
    const mcp = join(credsDir, "run", "turn-1.mcp.json");
    await writeFile(mcp, JSON.stringify({ mcpServers: { omp: { env: { UCCH_SCHEDULER_SOCK: join(credsRoot, "omp-scheduler.sock"), UCCH_WORKTREE: `${h.mainRoot}/${P}` } } } }), { mode: 0o600 });
    const t = await translateSpawn(
      { argv: ["claude", "--mcp-config", mcp, "--add-dir", `${h.mainRoot}/${P}/docs`], cwd: `${h.mainRoot}/${P}`, env: { CLAUDE_CONFIG_DIR: credsDir, PATH: "/usr/bin" } },
      h.mainRoot,
      { credsRoot, bridgeSocket: join(credsRoot, "omp-scheduler.sock") },
    );
    expect(t.argv).toEqual(["claude", "--mcp-config", "@@UCCH_RUN@@/turn-1.mcp.json", "--add-dir", `@@UCCH_ROOT@@/${P}/docs`]);
    expect(t.cwd).toBe(`@@UCCH_ROOT@@/${P}`);
    expect(t.env.CLAUDE_CONFIG_DIR).toBe("@@UCCH_CREDS@@");
    expect(t.credential).toEqual({ subject: "user-1", provider: "claude", dirName: "claude", envVar: "CLAUDE_CONFIG_DIR" });
    expect(t.overlay).toHaveLength(1);
    const shipped = JSON.parse(Buffer.from(t.overlay[0]!.data, "base64").toString("utf8"));
    expect(shipped.mcpServers.omp.env).toEqual({ UCCH_SCHEDULER_SOCK: "@@UCCH_BRIDGE@@", UCCH_WORKTREE: `@@UCCH_ROOT@@/${P}` });
    expect(t.overlay[0]!.mode).toBe(0o600);
  });

  it("finds an OMP login from its agent folder", async () => {
    const t = await translateSpawn({ argv: ["omp"], cwd: `${h.mainRoot}/${P}`, env: { PI_CODING_AGENT_DIR: join(credsRoot, "u2", "omp", "agent") } }, h.mainRoot, { credsRoot, bridgeSocket: null });
    expect(t.credential).toMatchObject({ subject: "u2", provider: "omp", dirName: "omp", envVar: "PI_CODING_AGENT_DIR" });
    expect(t.env.PI_CODING_AGENT_DIR).toBe("@@UCCH_CREDS@@/agent");
  });
});

describe("routing runs to the right node (plan10 C7)", () => {
  it("runs two workspaces on two nodes at once, each writing only to its own node", async () => {
    const other = await h.addNode("dokploy-2");
    const P2 = "44444444-4444-4444-8444-444444444444";
    h.store.addWorkspace("w2", { primaryNodeId: other.id }, { projects: [P2] });
    await mkdir(join(other.node.config.workspaceRoot, P2), { recursive: true });
    const script = (name: string) => `const fs=require('fs');for(let i=0;i<20;i++)fs.writeFileSync('${name}-'+i+'.txt',String(i));setTimeout(()=>{},200)`;
    const [a, b] = await Promise.all([
      host.run({ argv: [node, "-e", script("a")], cwd: join(h.mainRoot, P), env }),
      host.run({ argv: [node, "-e", script("b")], cwd: join(h.mainRoot, P2), env }),
    ]);
    expect([a.code, b.code]).toEqual([0, 0]);
    const { readdir } = await import("node:fs/promises");
    const onVps = await readdir(join(vps.node.config.workspaceRoot, P));
    const onOther = await readdir(join(other.node.config.workspaceRoot, P2));
    expect(onVps.filter((f) => f.startsWith("a-"))).toHaveLength(20);
    expect(onVps.some((f) => f.startsWith("b-"))).toBe(false);
    expect(onOther.filter((f) => f.startsWith("b-"))).toHaveLength(20);
    expect(onOther.some((f) => f.startsWith("a-"))).toBe(false);
    await expect(readdir(join(h.mainRoot, P2))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
