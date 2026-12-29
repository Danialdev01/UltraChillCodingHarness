import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_NODE_ID } from "../../packages/protocol/src/index.js";
import { ProjectMover } from "../../apps/server/src/nodes/project-move.js";
import { ReplicationRelay, localJournals } from "../../apps/server/src/nodes/replication.js";
import { keptRepo, keptRepoRoot, keptRepoScope } from "../../apps/server/src/nodes/storage.js";
import { registry as metrics } from "../../apps/server/src/metrics.js";
import { RunGate } from "../../apps/server/src/nodes/run-gate.js";
import { ProjectGit } from "../../apps/server/src/project-git.js";
import { sessionTree } from "../../apps/server/src/trees.js";
import * as routed from "../../packages/workspace-fs/src/routed.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/** Projects and sessions with a server of their own, on main and two real nodes. */

const run = promisify(execFile);
const ID = ["-c", "user.name=T", "-c", "user.email=t@e", "-c", "commit.gpgsign=false"];
const W = "66666666-6666-4666-8666-666666666666";
const pid = (n: number) => `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;

let h: Harness;
let a: HarnessNode;
let b: HarnessNode;
let gate: RunGate;
let relay: ReplicationRelay;
let git: ProjectGit;
let settled: string[];

const rootOn = (n: HarnessNode) => n.node.config.workspaceRoot;
const mover = (over: Partial<ConstructorParameters<typeof ProjectMover>[0]> = {}) =>
  new ProjectMover({
    store: h.store, registry: h.registry, relay, resolver: h.resolver, gate,
    busy: async () => false,
    quiesce: async () => {},
    settled: async (id) => void settled.push(id),
    nodeName: async (id) => id,
    drainMs: 300,
    pollMs: 20,
    ...over,
  });

/** A repository at main's path for the project, wherever that is routed. */
async function repoAt(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", dir]);
  await writeFile(join(dir, "README.md"), "# hi\n");
  await writeFile(join(dir, ".gitignore"), "node_modules\n");
  await run("git", ["-C", dir, ...ID, "add", "."]);
  await run("git", ["-C", dir, ...ID, "commit", "-qm", "init"]);
}
const out = async (dir: string, ...argv: string[]) => (await run("git", ["-C", dir, ...argv])).stdout.trim();

beforeAll(async () => {
  h = await createHarness();
  a = await h.addNode("vps-a");
  b = await h.addNode("vps-b");
  gate = new RunGate();
  relay = new ReplicationRelay({ store: h.store, registry: h.registry, journals: localJournals(h.mainRoot) });
  git = new ProjectGit(h.mainRoot, undefined, (p, hash) => h.resolver.sessionElsewhere(p, hash), async (p, hash) => {
    const nodeId = await h.resolver.nodeOfSession(p, hash);
    return nodeId ? keptRepo(h.mainRoot, p, nodeId) : null;
  });
  settled = [];
  h.store.addWorkspace(W, {}, { projects: [1, 2, 3, 4, 5, 6, 7, 8].map(pid) });
}, 60_000);
afterAll(() => h.close());

describe("a project on a worker while its workspace is on main", () => {
  it("has its files there, and leaves the workspace's other projects on main", async () => {
    h.store.projectNodes.set(pid(1), { nodeId: a.id, generation: 1, placementState: "ok" });
    await routed.mkdir(join(h.mainRoot, pid(1)), { recursive: true });
    await routed.writeFile(join(h.mainRoot, pid(1), "x"), "there");
    await routed.mkdir(join(h.mainRoot, pid(2)), { recursive: true });
    await routed.writeFile(join(h.mainRoot, pid(2), "x"), "here");
    expect(await readFile(join(rootOn(a), pid(1), "x"), "utf8")).toBe("there");
    expect(existsSync(join(h.mainRoot, pid(1)))).toBe(false);
    expect(await readFile(join(h.mainRoot, pid(2), "x"), "utf8")).toBe("here");
  });

  it("is not among the folders its workspace moves or mirrors", async () => {
    const roots = await h.store.rootsOf(W);
    expect(roots.some((r) => r.includes(pid(1)))).toBe(false);
    expect(roots).toContain(pid(2));
  });
});

describe("a session on another server than its project", () => {
  const P = pid(3);
  const H = "abcdef123456";
  const T = "77777777-7777-4777-8777-777777777777";
  const settle = () =>
    git.settle({ projectId: P, tree: sessionTree(h.mainRoot, P, H), hash: H, branch: `ucch/${H}`, baseBranch: "main", title: "Remote", author: { name: "T", email: "t@e" } } as Parameters<ProjectGit["settle"]>[0]);

  it("works in a clone there, and settling merges it into the project", async () => {
    await repoAt(join(h.mainRoot, P));
    h.store.sessions.set(`${P}/${H}`, { threadId: T, nodeId: b.id });
    h.resolver.forget();
    await git.addWorktree(P, H, `ucch/${H}`, "main");
    const there = join(rootOn(b), ".worktrees", P, H);
    expect(existsSync(join(h.mainRoot, ".worktrees", P, H))).toBe(false);
    expect(await out(there, "branch", "--show-current")).toBe(`ucch/${H}`);
    expect(await out(there, "status", "--porcelain")).toBe("");
    await writeFile(join(there, "done.txt"), "done\n");
    await run("git", ["-C", there, ...ID, "add", "."]);
    await run("git", ["-C", there, ...ID, "commit", "-qm", "one"]);
    await writeFile(join(there, "left.txt"), "left\n");
    const result = await settle();
    expect(result.outcome ?? result).toBeTruthy();
    expect(await readFile(join(h.mainRoot, P, "done.txt"), "utf8")).toBe("done\n");
    expect(await readFile(join(h.mainRoot, P, "left.txt"), "utf8")).toBe("left\n");
    expect(existsSync(there)).toBe(false);
  }, 60_000);

  it("keeps the clone and its work when settling conflicts", async () => {
    const there = join(rootOn(b), ".worktrees", P, H);
    await git.addWorktree(P, H, `ucch/${H}`, "main").catch(() => git.restoreWorktree(P, H, `ucch/${H}`, "main"));
    await writeFile(join(there, "README.md"), "# theirs\n");
    await writeFile(join(h.mainRoot, P, "README.md"), "# ours\n");
    await run("git", ["-C", join(h.mainRoot, P), ...ID, "commit", "-qam", "ours"]);
    await settle().catch(() => null);
    expect(await readFile(join(h.mainRoot, P, "README.md"), "utf8")).toBe("# ours\n");
    expect(await readFile(join(there, "README.md"), "utf8")).toBe("# theirs\n");
  }, 60_000);
});

describe("a subagent on another server", () => {
  it("starts from its parent's uncommitted work and comes back as a branch", async () => {
    const P = pid(4);
    const H = "bbbbbb123456";
    const repo = join(h.mainRoot, P);
    await repoAt(repo);
    await writeFile(join(repo, "README.md"), "# edited\n");
    await writeFile(join(repo, "new.txt"), "new\n");
    await mkdir(join(repo, "node_modules"));
    await writeFile(join(repo, "node_modules", "big"), "x");
    const before = await out(repo, "status", "--porcelain");
    h.store.sessions.set(`${P}/${H}`, { threadId: "88888888-8888-4888-8888-888888888888", nodeId: a.id });
    await git.cloneFrom(P, repo, H, `ucch/${H}`, "main");
    const there = join(rootOn(a), ".worktrees", P, H);
    expect(await readFile(join(there, "README.md"), "utf8")).toBe("# edited\n");
    expect(await readFile(join(there, "new.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(there, "node_modules"))).toBe(false);
    expect(await out(repo, "status", "--porcelain")).toBe(before);

    await writeFile(join(there, "result.txt"), "r\n");
    const back = await git.importClone(P, H, `ucch/${H}`, repo, "Task");
    expect(back.files).toEqual(["result.txt"]);
    expect(await out(repo, "rev-parse", `ucch/${H}`)).toBe(back.head);
    expect(await out(repo, "status", "--porcelain")).toBe(before);
    // What the result tells the parent to run, once its own work is committed.
    await run("git", ["-C", repo, ...ID, "add", "."]);
    await run("git", ["-C", repo, ...ID, "commit", "-qm", "mine"]);
    await run("git", ["-C", repo, ...ID, "cherry-pick", `${back.base}..ucch/${H}`]);
    expect(await readFile(join(repo, "result.txt"), "utf8")).toBe("r\n");
  }, 60_000);

  it("hands over work of a parent that is itself on a worker", async () => {
    const P = pid(4);
    const H = "cccccc123456";
    const parent = sessionTree(h.mainRoot, P, "bbbbbb123456");
    await writeFile(join(rootOn(a), ".worktrees", P, "bbbbbb123456", "wip.txt"), "wip\n");
    h.store.sessions.set(`${P}/${H}`, { threadId: "99999999-9999-4999-8999-999999999999", nodeId: b.id });
    await git.cloneFrom(P, parent, H, `ucch/${H}`, "main");
    expect(await readFile(join(rootOn(b), ".worktrees", P, H, "wip.txt"), "utf8")).toBe("wip\n");
    await writeFile(join(rootOn(b), ".worktrees", P, H, "deep.txt"), "d\n");
    const back = await git.importClone(P, H, `ucch/${H}`, parent, "Deep");
    expect(await out(join(rootOn(a), ".worktrees", P, "bbbbbb123456"), "rev-parse", `ucch/${H}`)).toBe(back.head);
  }, 60_000);
});

describe("a second clone on a server", () => {
  const P = pid(8);
  const H = ["eeeeee000001", "eeeeee000002", "eeeeee000003"];
  const sent = () => metrics.counter("ucch_node_link_bytes_total", "").values()[[a.id, "out", "payload"].join("\u0001")] ?? 0;
  const cloned = async (n: number) => {
    h.store.sessions.set(`${P}/${H[n]!}`, { threadId: `eeeeeeee-eeee-4eee-8eee-${String(n).padStart(12, "0")}`, nodeId: a.id });
    const before = sent();
    await git.addWorktree(P, H[n]!, `ucch/${H[n]!}`, "main");
    return sent() - before;
  };
  const treeOf = (n: number) => join(rootOn(a), ".worktrees", P, H[n]!);

  it("is sent the new commits only, and is whole by itself", async () => {
    const repo = join(h.mainRoot, P);
    await repoAt(repo);
    // Random bytes: git cannot make them smaller.
    await writeFile(join(repo, "big.bin"), randomBytes(2_000_000));
    await run("git", ["-C", repo, ...ID, "add", "."]);
    await run("git", ["-C", repo, ...ID, "commit", "-qm", "big"]);
    expect(await cloned(0)).toBeGreaterThan(2_000_000);
    await writeFile(join(repo, "small.txt"), "small\n");
    await run("git", ["-C", repo, ...ID, "add", "."]);
    await run("git", ["-C", repo, ...ID, "commit", "-qm", "small"]);
    expect(await cloned(1)).toBeLessThan(20_000);
    expect(await readFile(join(treeOf(1), "small.txt"), "utf8")).toBe("small\n");
    expect((await readFile(join(treeOf(1), "big.bin"))).equals(await readFile(join(repo, "big.bin")))).toBe(true);
    expect(await out(treeOf(1), "rev-parse", "HEAD")).toBe(await out(repo, "rev-parse", "main"));
  }, 60_000);

  it("gets everything again when what the server kept is damaged", async () => {
    const kept = join(rootOn(a), keptRepoRoot(P, a.id));
    await writeFile(join(kept, "HEAD"), "nonsense");
    expect(await cloned(2)).toBeGreaterThan(2_000_000);
    expect(await readFile(join(treeOf(2), "small.txt"), "utf8")).toBe("small\n");
  }, 60_000);

  it("leaves nothing kept once the project is gone", async () => {
    await h.store.addCleanup({ scope: keptRepoScope(P), nodeId: a.id, roots: [keptRepoRoot(P, a.id)], deleteAfter: new Date(0) });
    // The damaged one was thrown away; the clone after it went without.
    await mkdir(join(rootOn(a), keptRepoRoot(P, a.id)), { recursive: true });
    await mover().sweep();
    expect(existsSync(join(rootOn(a), keptRepoRoot(P, a.id)))).toBe(false);
    // A clone never needs it again.
    expect(await out(treeOf(0), "fsck")).toBe("");
  }, 60_000);
});

describe("moving a project", () => {
  const seed = async (n: number) => {
    const repo = join(h.mainRoot, pid(n));
    await repoAt(repo);
    await writeFile(join(repo, "wip.txt"), "wip\n");
    await run("git", ["-C", repo, "worktree", "add", "-q", "-b", "ucch/s", join(h.mainRoot, ".worktrees", pid(n), "dddddd123456")]);
    h.store.sessions.set(`${pid(n)}/dddddd123456`, { threadId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`, nodeId: null });
  };

  it("takes uncommitted work and worktrees along, and keeps the old copy a day", async () => {
    const P = pid(5);
    await seed(5);
    await mover().move(P, a.id, null);
    expect(await readFile(join(rootOn(a), P, "wip.txt"), "utf8")).toBe("wip\n");
    expect(existsSync(join(rootOn(a), ".worktrees", P, "dddddd123456", "README.md"))).toBe(true);
    expect((await h.store.projectPlacement(P))?.nodeId).toBe(a.id);
    expect(settled).toContain(P);
    await routed.writeFile(join(h.mainRoot, P, "after.txt"), "after");
    expect(await readFile(join(rootOn(a), P, "after.txt"), "utf8")).toBe("after");
    expect(existsSync(join(h.mainRoot, P, "after.txt"))).toBe(false);

    expect(await mover().sweep()).toBe(0);
    expect(existsSync(join(h.mainRoot, P, "wip.txt"))).toBe(true);
    expect(await mover({ now: () => Date.now() + 25 * 3_600_000 }).sweep()).toBe(1);
    expect(existsSync(join(h.mainRoot, P, "wip.txt"))).toBe(false);
    expect(await readFile(join(rootOn(a), P, "wip.txt"), "utf8")).toBe("wip\n");
  }, 60_000);

  it("goes on to another worker, and back to main", async () => {
    const P = pid(5);
    await mover().move(P, b.id, null);
    expect(await readFile(join(rootOn(b), P, "after.txt"), "utf8")).toBe("after");
    await mover().move(P, LOCAL_NODE_ID, null);
    expect(await readFile(join(h.mainRoot, P, "after.txt"), "utf8")).toBe("after");
    expect((await h.store.projectPlacement(P))?.nodeId).toBeNull();
    // The copy an old cleanup names is in use again: only forgotten.
    await mover({ now: () => Date.now() + 50 * 3_600_000 }).sweep();
    expect(await readFile(join(h.mainRoot, P, "after.txt"), "utf8")).toBe("after");
  }, 60_000);

  it.each([
    ["an agent still running", { busy: async () => true }, /still running/],
    ["a failure before the last copy", { quiesce: async () => { throw new Error("no"); } }, /no/],
    ["the worker leaving mid-move", { quiesce: async () => b.disconnect() }, /./],
  ] as const)("changes nothing after %s", async (_name, over, message) => {
    const P = pid(6);
    if (!existsSync(join(h.mainRoot, P))) await seed(6);
    await expect(mover(over).move(P, b.id, null)).rejects.toThrow(message);
    if (!h.registry.state(b.id)) await b.connect();
    expect(await h.store.projectPlacement(P)).toMatchObject({ nodeId: null, placementState: "ok" });
    expect(gate.pausedReason(P)).toBeNull();
    await routed.writeFile(join(h.mainRoot, P, "still.txt"), "here");
    expect(await readFile(join(h.mainRoot, P, "still.txt"), "utf8")).toBe("here");
  }, 60_000);

  it("works when tried again after a failure", async () => {
    await mover().move(pid(6), b.id, null);
    expect(await readFile(join(rootOn(b), pid(6), "wip.txt"), "utf8")).toBe("wip\n");
  }, 60_000);
});
