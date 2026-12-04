import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nodeTerminal } from "../../apps/server/src/nodes/remote-terminal.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

const P = "11111111-1111-4111-8111-111111111111";
let h: Harness;
let vps: HarnessNode;

beforeAll(async () => {
  h = await createHarness();
  vps = await h.addNode("vps-1");
  h.store.addWorkspace("w", { primaryNodeId: vps.id }, { projects: [P] });
  await mkdir(join(vps.node.config.workspaceRoot, P), { recursive: true });
});
afterAll(() => h.close());

function collect(t: ReturnType<typeof nodeTerminal>) {
  let out = "";
  t.onData((d) => (out += d));
  const exited = new Promise<{ exitCode: number }>((r) => t.onExit(r));
  return { text: () => out, exited };
}

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("node terminals (plan10 C5)", () => {
  it("opens in the workspace's folder on the node, takes input typed before it is ready, resizes and exits", async () => {
    let localUsed = false;
    const t = nodeTerminal(
      "/bin/sh",
      ["-c", "pwd; stty size; read x; echo got:$x"],
      { cols: 80, rows: 24, cwd: join(h.mainRoot, P), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color" } },
      () => {
        localUsed = true;
        throw new Error("should not open locally");
      },
    );
    const c = collect(t);
    t.write("typed-early\r");
    const exit = await c.exited;
    expect(localUsed).toBe(false);
    expect(exit.exitCode).toBe(0);
    expect(c.text()).toContain(join(vps.node.config.workspaceRoot, P));
    expect(c.text()).toContain("24 80");
    expect(c.text()).toContain("got:typed-early");
  });

  it("resizes a running terminal and closes it on kill", async () => {
    const t = nodeTerminal("/bin/sh", ["-c", "trap 'stty size' WINCH; while :; do sleep 0.05; done"], { cols: 80, rows: 24, cwd: join(h.mainRoot, P), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }, () => {
      throw new Error("local");
    });
    const c = collect(t);
    await new Promise((r) => setTimeout(r, 300));
    t.resize(100, 40);
    await until(() => c.text().includes("40 100"));
    t.kill();
    await c.exited;
  });

  it("tells the user when the server is offline", async () => {
    vps.disconnect();
    await new Promise((r) => setTimeout(r, 10));
    const t = nodeTerminal("/bin/sh", [], { cols: 80, rows: 24, cwd: join(h.mainRoot, P), env: {} }, () => {
      throw new Error("local");
    });
    const c = collect(t);
    expect((await c.exited).exitCode).toBe(1);
    expect(c.text()).toMatch(/vps-1.*offline/);
    await vps.connect();
  });
});
