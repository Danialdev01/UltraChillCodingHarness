import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFile as routedWrite, readFile as routedRead } from "../../packages/workspace-fs/src/routed.js";
import { DEFAULT_IGNORES } from "../../packages/workspace-fs/src/journal.js";
import { localJournals, ReplicationRelay } from "../../apps/server/src/nodes/replication.js";
import { PlacementControl, type PlacementProgress } from "../../apps/server/src/nodes/placement-control.js";
import { RunGate } from "../../apps/server/src/nodes/run-gate.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/**
 * Plan10 G1–G5 and D3 in process: a workspace's copy kept in step on a
 * second node, moved between servers, failed over when its server drops,
 * and the old server demoted with what it alone had kept in
 * `.ucch-conflicts/`.
 */

const W = "99999999-9999-4999-8999-999999999991";
const P1 = "99999999-9999-4999-8999-999999999992";
const P2 = "99999999-9999-4999-8999-999999999993";
const KB = "99999999-9999-4999-8999-999999999994";
const MOVE = "99999999-9999-4999-8999-999999999995";
const MP = "99999999-9999-4999-8999-999999999996";
const MKB = "99999999-9999-4999-8999-999999999997";

let h: Harness;
let a: HarnessNode;
let b: HarnessNode;
let relay: ReplicationRelay;
let control: PlacementControl;
let gate: RunGate;
let progress: PlacementProgress[];
let interrupted: [string, string, string][];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" });

/** Every file under a folder with its hash, ignoring what replication ignores. */
async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (DEFAULT_IGNORES.includes(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) out[relative(dir, p)] = createHash("sha256").update(await readFile(p)).digest("hex");
    }
  };
  await walk(dir);
  return out;
}

const rootOf = (n: HarnessNode | "main") => (n === "main" ? h.mainRoot : n.node.config.workspaceRoot);

beforeAll(async () => {
  h = await createHarness();
  a = await h.addNode("vps-a");
  b = await h.addNode("vps-b");
  gate = new RunGate();
  relay = new ReplicationRelay({ store: h.store, registry: h.registry, journals: localJournals(h.mainRoot) });
  progress = [];
  interrupted = [];
  control = new PlacementControl({
    store: h.store,
    registry: h.registry,
    relay,
    gate,
    forget: (ws) => h.resolver.forget(ws),
    onProgress: (p) => progress.push(p),
    onInterrupted: (ws, from, to) => interrupted.push([ws, from, to]),
    graceMs: 50,
    drainMs: 2_000,
  });
  control.listen();
});

afterAll(async () => {
  control?.close();
  await h?.close();
});

describe("replication (plan10 G1, G2)", () => {
  beforeAll(async () => {
    h.store.addWorkspace(W, { primaryNodeId: a.id, secondaryNodeId: b.id, redundancy: "mirror", generation: 1 }, { projects: [P1, P2], kbases: [KB] });
    await h.store.upsertReplica({ workspaceId: W, nodeId: b.id, role: "secondary", state: "syncing" });
    const root = rootOf(a);
    await mkdir(join(root, P1), { recursive: true });
    git(join(root, P1), "init", "-q", "-b", "main");
    await mkdir(join(root, ".knowledge", KB, "blobs"), { recursive: true });
    await writeFile(join(root, ".knowledge", KB, "doc"), "knowledge original");
  });

  it("follows 1,000 edits and 50 commits, and the copies hash the same within 60 s", async () => {
    const root = join(rootOf(a), P1);
    // Only the copying counts against the 60 s: how long this machine takes to write and commit is not replication's.
    let copying = 0;
    const sync = async () => {
      const from = Date.now();
      const result = await relay.syncTo(W, b.id);
      copying += Date.now() - from;
      return result;
    };
    for (let c = 0; c < 50; c++) {
      for (let e = 0; e < 20; e++) {
        const f = `src/m${(c * 20 + e) % 137}.ts`;
        // Half through main's routed file API, half as an agent's process would write.
        if (e % 2) await routedWrite(join(h.mainRoot, P1, f), `export const v = ${c * 20 + e};\n`).catch(async (err: { code?: string }) => {
          if (err.code !== "ENOENT") throw err;
          await mkdir(join(root, "src"), { recursive: true });
          await writeFile(join(root, f), `export const v = ${c * 20 + e};\n`);
        });
        else {
          await mkdir(join(root, "src"), { recursive: true });
          await writeFile(join(root, f), `export const v = ${c * 20 + e};\n`);
        }
      }
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", `c${c}`);
      // The relay runs alongside, as its timer would.
      if (c % 10 === 9) await sync();
    }
    await mkdir(join(root, "node_modules", "dep"), { recursive: true });
    await writeFile(join(root, "node_modules", "dep", "index.js"), "not replicated");
    const result = await sync();
    expect(result.matched).toBe(true);
    expect(copying).toBeLessThan(60_000);
    expect(await tree(join(rootOf(b), P1))).toEqual(await tree(root));
    expect(git(join(rootOf(b), P1), "log", "--oneline").toString().trim().split("\n")).toHaveLength(50);
    expect(git(join(rootOf(b), P1), "status", "--porcelain").toString()).toBe("");
    await expect(stat(join(rootOf(b), P1, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(rootOf(b), ".knowledge", KB, "doc"), "utf8")).toBe("knowledge original");
    expect((await h.store.replicasOf(W)).find((r) => r.nodeId === b.id)).toMatchObject({ state: "in_sync", error: null });
  }, 150_000);

  it("refuses direct writes on the secondary", async () => {
    const channel = h.registry.channel(b.id)!;
    await expect(channel.call("fs.write", { path: `${P1}/x` }, { generation: 1, workspaceId: W })).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
  });

  it("goes degraded while the secondary is away and back to in sync when it returns", async () => {
    b.disconnect();
    await waitFor(async () => (await h.store.placementOf(W))?.placementState === "degraded");
    await writeFile(join(rootOf(a), P1, "while-away.txt"), "x");
    await b.connect();
    await waitFor(async () => (await h.store.placementOf(W))?.placementState === "ok");
    await waitFor(async () => {
      await relay.syncTo(W, b.id).catch(() => {});
      return (await readFile(join(rootOf(b), P1, "while-away.txt"), "utf8").catch(() => "")) === "x";
    });
    expect((await h.store.replicasOf(W)).find((r) => r.nodeId === b.id)?.state).toBe("in_sync");
  }, 30_000);
});

describe("failover and return (plan10 G3, G5, G6)", () => {
  it("promotes the secondary when the primary drops, fences the old one, and keeps its stray edits as conflicts", async () => {
    await relay.syncTo(W, b.id);
    const before = (await h.store.placementOf(W))!.generation;
    a.disconnect();
    await waitFor(async () => (await h.store.placementOf(W))?.primaryNodeId === b.id);
    const after = (await h.store.placementOf(W))!;
    expect(after).toMatchObject({ primaryNodeId: b.id, secondaryNodeId: a.id, placementState: "ok" });
    expect(after.generation).toBe(before + 1);
    expect(interrupted).toContainEqual([W, a.id, b.id]);
    // Main's file API now reaches the new primary.
    await routedWrite(join(h.mainRoot, P1, "after-failover.txt"), "on b");
    expect(await readFile(join(rootOf(b), P1, "after-failover.txt"), "utf8")).toBe("on b");

    // During the split, something on the old primary kept writing.
    await writeFile(join(rootOf(a), P1, "split.txt"), "only on a");
    await a.connect();
    // It compares the whole 50-commit tree and keeps its own edits: about 20 s with the machine to itself.
    await waitFor(async () => (await h.store.replicasOf(W)).find((r) => r.nodeId === a.id)?.state === "in_sync", 90_000);
    // The old primary refuses a write with the old generation.
    await expect(h.registry.channel(a.id)!.call("fs.write", { path: `${P1}/late` }, { generation: before, workspaceId: W })).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
    const conflicts = await readdir(join(rootOf(b), P1, ".ucch-conflicts"));
    expect(conflicts).toHaveLength(1);
    expect(await readFile(join(rootOf(b), P1, ".ucch-conflicts", conflicts[0]!, "split.txt"), "utf8")).toBe("only on a");
    // Both copies the same, the conflict folder included; nothing of a's stray file left loose.
    await relay.syncTo(W, a.id);
    expect(await tree(join(rootOf(a), P1))).toEqual(await tree(join(rootOf(b), P1)));
    await expect(stat(join(rootOf(a), P1, "split.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(progress.some((p) => p.kind === "demotion" && /kept in \.ucch-conflicts/.test(p.message))).toBe(true);
  }, 150_000);

  it("stays offline, without failing over, when there is no fresh copy", async () => {
    const LONE = "99999999-9999-4999-8999-9999999999a1";
    h.store.addWorkspace(LONE, { primaryNodeId: a.id, secondaryNodeId: b.id, redundancy: "mirror" });
    await h.store.upsertReplica({ workspaceId: LONE, nodeId: b.id, role: "secondary", state: "failed" });
    expect(await control.failover(LONE)).toBe(false);
    expect((await h.store.placementOf(LONE))?.placementState).toBe("offline");
    h.store.workspaces.delete(LONE);
  });
});

describe("moving a workspace (plan10 D3)", () => {
  beforeAll(async () => {
    h.store.addWorkspace(MOVE, { primaryNodeId: "local" }, { projects: [MP, `${MP.slice(0, -1)}8`], kbases: [MKB] });
    for (const p of [MP, `${MP.slice(0, -1)}8`]) {
      await mkdir(join(h.mainRoot, p, "src"), { recursive: true });
      git(join(h.mainRoot, p), "init", "-q", "-b", "main");
      await writeFile(join(h.mainRoot, p, "src", "index.ts"), `export const project = "${p}";\n`);
      git(join(h.mainRoot, p), "add", "-A");
      git(join(h.mainRoot, p), "commit", "-q", "-m", "first");
    }
    await mkdir(join(h.mainRoot, ".knowledge", MKB, "blobs"), { recursive: true });
    await writeFile(join(h.mainRoot, ".knowledge", MKB, "d1"), Buffer.alloc(200_000, 3));
    await writeFile(join(h.mainRoot, ".knowledge", MKB, "blobs", "d1.txt"), "text");
    await mkdir(join(h.mainRoot, ".resources", MOVE), { recursive: true });
    await writeFile(join(h.mainRoot, ".resources", MOVE, "logo.svg"), "<svg/>");
  });

  it("moves from main to a server after a backup, waiting for a running agent, with identical files", async () => {
    let backedUp = 0;
    const withBackup = new PlacementControl({
      store: h.store,
      registry: h.registry,
      relay,
      gate,
      forget: (ws) => h.resolver.forget(ws),
      backup: async () => void backedUp++,
      onProgress: (p) => progress.push(p),
      drainMs: 5_000,
    });
    const leave = gate.enter(MOVE);
    const moving = withBackup.move(MOVE, a.id, null);
    await waitFor(() => gate.pausedReason(MOVE) !== null);
    expect(() => gate.enter(MOVE)).toThrow(/moving/);
    // A change while the agent finishes reaches the target in the final copy.
    await writeFile(join(h.mainRoot, MP, "src", "late.ts"), "export {};\n");
    leave();
    await moving;
    expect(backedUp).toBe(1);
    const placement = (await h.store.placementOf(MOVE))!;
    expect(placement).toMatchObject({ primaryNodeId: a.id, placementState: "ok", generation: 2 });
    for (const root of [MP, `${MP.slice(0, -1)}8`, `.knowledge/${MKB}`, `.resources/${MOVE}`]) {
      expect(await tree(join(rootOf(a), root))).toEqual(await tree(join(h.mainRoot, root)));
    }
    expect(await readFile(join(rootOf(a), MP, "src", "late.ts"), "utf8")).toBe("export {};\n");
    // Files now come from the server; new runs are allowed again.
    expect((await routedRead(join(h.mainRoot, MP, "src", "index.ts"))).toString()).toContain(MP);
    gate.enter(MOVE)();
    expect(progress.filter((p) => p.workspaceId === MOVE).map((p) => p.phase)).toEqual(["backup", "copy", "drain", "final", "swap", "done"]);
    // The old copy stays for a day, then is removed.
    expect((await h.store.replicasOf(MOVE)).find((r) => r.nodeId === "local")?.error).toMatch(/^retired:/);
  }, 30_000);

  it("moves on to another server, and the old one refuses the old generation", async () => {
    await control.move(MOVE, b.id, null);
    expect((await h.store.placementOf(MOVE))?.primaryNodeId).toBe(b.id);
    expect(await tree(join(rootOf(b), MP))).toEqual(await tree(join(rootOf(a), MP)));
    await expect(h.registry.channel(a.id)!.call("fs.write", { path: `${MP}/x` }, { generation: 2, workspaceId: MOVE })).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
  });

  it("gives up without switching when agents keep running", async () => {
    const quick = new PlacementControl({ store: h.store, registry: h.registry, relay, gate, forget: () => {}, drainMs: 100 });
    const leave = gate.enter(MOVE);
    await expect(quick.move(MOVE, a.id, null)).rejects.toThrow(/still running/);
    leave();
    expect((await h.store.placementOf(MOVE))).toMatchObject({ primaryNodeId: b.id, placementState: "ok" });
    gate.enter(MOVE)();
  });

  it("removes a retired copy once its day is up", async () => {
    const later = new PlacementControl({ store: h.store, registry: h.registry, relay, gate, forget: () => {}, now: () => Date.now() + 2 * 24 * 3600_000 });
    expect(await later.sweepRetired([MOVE])).toBeGreaterThanOrEqual(1);
    await expect(stat(join(h.mainRoot, MP))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(rootOf(a), MP))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("capacity switchover (plan10 G4)", () => {
  it("switches a workspace off a server full for five minutes, and holds runs when both are full", async () => {
    const CAP = "99999999-9999-4999-8999-9999999999c1";
    const CP = "99999999-9999-4999-8999-9999999999c2";
    h.store.addWorkspace(CAP, { primaryNodeId: a.id, secondaryNodeId: b.id, redundancy: "mirror" }, { projects: [CP] });
    await mkdir(join(rootOf(a), CP), { recursive: true });
    await writeFile(join(rootOf(a), CP, "f"), "x");
    await h.store.upsertReplica({ workspaceId: CAP, nodeId: b.id, role: "secondary", state: "syncing" });
    await relay.syncTo(CAP, b.id);
    let now = Date.now();
    const full = new Set([a.id]);
    const cap = new PlacementControl({
      store: h.store,
      registry: h.registry,
      relay,
      gate,
      forget: (ws) => h.resolver.forget(ws),
      isFull: async (id) => ({ full: full.has(id), why: "only 1 GB of disk free" }),
      onProgress: (p) => progress.push(p),
      onBothFull: (ws, why) => progress.push({ workspaceId: ws, kind: "switchover", phase: "failed", message: why }),
      now: () => now,
    });
    for (const ws of [W, MOVE]) h.store.workspaces.get(ws)!.secondaryNodeId = null;
    await cap.checkCapacity();
    expect((await h.store.placementOf(CAP))?.primaryNodeId).toBe(a.id);
    now += 5 * 60_000 + 1;
    await cap.checkCapacity();
    expect((await h.store.placementOf(CAP))).toMatchObject({ primaryNodeId: b.id, secondaryNodeId: a.id });
    expect(progress.some((p) => p.workspaceId === CAP && /is full \(only 1 GB/.test(p.message))).toBe(true);

    full.add(b.id);
    await cap.checkCapacity();
    expect(gate.pausedReason(CAP)).toBe("Both servers are out of space.");
    full.clear();
    await cap.checkCapacity();
    expect(gate.pausedReason(CAP)).toBeNull();
  });
});

async function waitFor(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
}
