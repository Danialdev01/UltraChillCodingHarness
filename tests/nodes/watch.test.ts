import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routedSubscribe } from "../../apps/server/src/nodes/watch.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

const P = "11111111-1111-4111-8111-111111111111";
let h: Harness;
let vps: HarnessNode;

beforeAll(async () => {
  h = await createHarness();
  vps = await h.addNode("vps-1");
  h.store.addWorkspace("w", { primaryNodeId: vps.id }, { projects: [P] });
  await mkdir(join(vps.node.config.workspaceRoot, P, "src"), { recursive: true });
});
afterAll(() => h.close());

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("routed file watching (plan10 C6.3)", () => {
  it("reports changes on the node as main's paths, ignores node_modules, and stops on unsubscribe", async () => {
    let local = 0;
    const subscribe = routedSubscribe(h.registry, (async () => {
      local++;
      return { unsubscribe: async () => {} };
    }) as never);
    const seen: { path: string; type: string }[] = [];
    const dir = join(h.mainRoot, P);
    const sub = await subscribe(dir, (_e, events) => seen.push(...events), {});
    expect(local).toBe(0);
    await writeFile(join(vps.node.config.workspaceRoot, P, "src", "a.ts"), "x");
    await mkdir(join(vps.node.config.workspaceRoot, P, "node_modules"), { recursive: true });
    await writeFile(join(vps.node.config.workspaceRoot, P, "node_modules", "junk.js"), "x");
    await until(() => seen.some((e) => e.path === join(dir, "src", "a.ts")));
    expect(seen.find((e) => e.path === join(dir, "src", "a.ts"))!.type).toBe("create");
    expect(seen.some((e) => e.path.includes("node_modules"))).toBe(false);
    await sub.unsubscribe();
    expect(subscribe.active()).toBe(0);
  });

  it("keeps watching a local workspace with the local watcher", async () => {
    let local = 0;
    const subscribe = routedSubscribe(h.registry, (async () => {
      local++;
      return { unsubscribe: async () => {} };
    }) as never);
    await subscribe("/somewhere/else", () => {}, {});
    expect(local).toBe(1);
  });
});
