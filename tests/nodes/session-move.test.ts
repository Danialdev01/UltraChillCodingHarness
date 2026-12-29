import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_NODE_ID } from "../../packages/protocol/src/index.js";
import { claudeProjectFolder, cliTranscriptExists } from "../../packages/providers/src/cli-transcripts.js";
import { cliTranscriptExistsFor } from "../../apps/server/src/cli-session-files.js";
import { ProjectMover } from "../../apps/server/src/nodes/project-move.js";
import { ReplicationRelay, localJournals } from "../../apps/server/src/nodes/replication.js";
import { RunGate } from "../../apps/server/src/nodes/run-gate.js";
import { SessionMover, type SessionMoverOptions, type SessionSwap } from "../../apps/server/src/nodes/session-move.js";
import { keptRepo } from "../../apps/server/src/nodes/storage.js";
import { copyTranscript } from "../../apps/server/src/nodes/transcripts.js";
import { ProjectGit } from "../../apps/server/src/project-git.js";
import { sessionTree } from "../../apps/server/src/trees.js";
import * as routed from "../../packages/workspace-fs/src/routed.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/** Sessions moving between main and two real nodes (plan17 Phase 7). */

const run = promisify(execFile);
const ID = ["-c", "user.name=T", "-c", "user.email=t@e", "-c", "commit.gpgsign=false"];
const W = "66666666-6666-4666-8666-666666666666";
const USER = "00000000-0000-4000-8000-0000000000aa";
const pid = (n: number) => `51515151-5151-4151-8151-${String(n).padStart(12, "0")}`;
const tid = (n: number) => `7a7a7a7a-7a7a-4a7a-8a7a-${String(n).padStart(12, "0")}`;
const hashOf = (n: number) => `sessn${String(n).padStart(7, "0")}`;

let h: Harness;
let a: HarnessNode;
let b: HarnessNode;
let gate: RunGate;
let relay: ReplicationRelay;
let git: ProjectGit;
const swaps: SessionSwap[] = [];
const busy = new Set<string>();
/** The CLI session a thread has, when a test gives it one. */
const cli = new Map<string, { subject: string; provider: string; dirName: string; sessionId: string }>();

const rootOn = (n: HarnessNode | null) => (n ? n.node.config.workspaceRoot : h.mainRoot);
const treeOn = (n: HarnessNode | null, i: number) => join(rootOn(n), ".worktrees", pid(i), hashOf(i));
const out = async (dir: string, ...argv: string[]) => (await run("git", ["-C", dir, ...argv])).stdout.trimEnd();
const git_ = (dir: string, ...argv: string[]) => run("git", ["-C", dir, ...ID, ...argv]);
const nodeOf = async (i: number) => (await h.store.sessionPlacement(pid(i), hashOf(i)))!;

const mover = (over: Partial<SessionMoverOptions> = {}) =>
  new SessionMover({
    store: h.store, registry: h.registry, relay, resolver: h.resolver, gate, projectGit: git, workspaceRoot: h.mainRoot,
    session: async (threadId) => {
      const s = (await h.store.placedSession(threadId))!;
      return { threadId, projectId: s.projectId, hash: s.hash, branch: `ucch/${s.hash}`, baseBranch: "main", refusal: null };
    },
    busy: async (id) => busy.has(id),
    quiesce: async () => {},
    transcript: async (s, tree, from, to) => {
      const session = cli.get(s.threadId);
      return session ? copyTranscript({ registry: h.registry, credsRoot: h.credsRoot, workspaceRoot: h.mainRoot }, session, tree, from, to) : true;
    },
    swap: async (move) => {
      const s = h.store.sessions.get(`${move.session.projectId}/${move.session.hash}`)!;
      if ((s.generation ?? 1) !== move.generation - 1) throw new Error("conflict");
      Object.assign(s, { nodeId: move.nodeId, generation: move.generation });
      await h.store.addCleanup(move.cleanup);
      swaps.push(move);
    },
    settled: async () => {},
    room: async () => null,
    sweeping: async () => {},
    nodeName: async (id) => h.nodes.find((n) => n.id === id)?.name ?? "main",
    pollMs: 10,
    ...over,
  });
const move = async (i: number, to: HarnessNode | null, over: Partial<SessionMoverOptions> = {}, files: string[] = []) => {
  const { finished } = await mover(over).start({ threadId: tid(i), targetNodeId: to?.id ?? LOCAL_NODE_ID, files, userId: null });
  await finished;
};
const sweeper = (days = 0) =>
  new ProjectMover({
    store: h.store, registry: h.registry, relay, resolver: h.resolver, gate, busy: async () => false, quiesce: async () => {}, settled: async () => {}, nodeName: async (id) => id,
    now: () => Date.now() + days * 24 * 3_600_000 + 60_000,
  });

/** A project on main with one session in a worktree, and work of every kind left in it. */
async function seed(i: number): Promise<void> {
  const repo = join(h.mainRoot, pid(i));
  await mkdir(repo, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", repo]);
  for (const [name, text] of Object.entries({ ".gitignore": "node_modules\n.env\nout/\n.agent/session/\n", staged: "1\n", unstaged: "1\n", "to delete": "1\n", "old name": "a long enough line to be found again\n", "tool.sh": "#!/bin/sh\n" })) await writeFile(join(repo, name), text);
  await git_(repo, "add", ".");
  await git_(repo, "commit", "-qm", "init");
  h.store.sessions.set(`${pid(i)}/${hashOf(i)}`, { threadId: tid(i), nodeId: null });
  await git.addWorktree(pid(i), hashOf(i), `ucch/${hashOf(i)}`, "main");
  const tree = treeOn(null, i);
  await writeFile(join(tree, "done.txt"), "done\n");
  await git_(tree, "add", ".");
  await git_(tree, "commit", "-qm", "one commit");
  await writeFile(join(tree, "staged"), "2\n");
  await git_(tree, "add", "staged");
  await writeFile(join(tree, "unstaged"), "2\n");
  await rm(join(tree, "to delete"));
  await git_(tree, "mv", "old name", "new näme");
  await chmod(join(tree, "tool.sh"), 0o755);
  await mkdir(join(tree, "dir"));
  await writeFile(join(tree, "dir", "untracked.txt"), "u\n");
  await symlink("unstaged", join(tree, "link"));
  await writeFile(join(tree, ".env"), "SECRET=1\n");
  await mkdir(join(tree, "out", "deep"), { recursive: true });
  await writeFile(join(tree, "out", "deep", "big.bin"), Buffer.alloc(100_000, 7));
  await mkdir(join(tree, "node_modules", "x"), { recursive: true });
  await writeFile(join(tree, "node_modules", "x", "index.js"), "1");
  await mkdir(join(tree, ".agent", "session", "shots"), { recursive: true });
  await writeFile(join(tree, ".agent", "session", "shots", "1.png"), "png");
}

/** What `git status` lists, by path: staged and unstaged are one set after a move. */
const changed = async (dir: string) =>
  (await out(dir, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all")).split("\0").filter(Boolean).map((l) => l.slice(3)).sort();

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
  h.store.addWorkspace(W, {}, { projects: Array.from({ length: 20 }, (_, i) => pid(i)) });
}, 60_000);
afterAll(() => h.close());

describe("a session with uncommitted work", () => {
  let files: string[];
  let head: string;
  const check = async (n: HarnessNode | null) => {
    const tree = treeOn(n, 1);
    expect(await changed(tree)).toEqual(files);
    expect(await out(tree, "rev-parse", "HEAD")).toBe(head);
    expect(await out(tree, "branch", "--show-current")).toBe(`ucch/${hashOf(1)}`);
    expect(await out(tree, "rev-list", "--count", "main..HEAD")).toBe("1");
    expect(await readFile(join(tree, "staged"), "utf8")).toBe("2\n");
    expect(await readFile(join(tree, "unstaged"), "utf8")).toBe("2\n");
    expect(await readFile(join(tree, "new näme"), "utf8")).toContain("long enough");
    expect(existsSync(join(tree, "old name"))).toBe(false);
    expect(existsSync(join(tree, "to delete"))).toBe(false);
    expect(await readFile(join(tree, "dir", "untracked.txt"), "utf8")).toBe("u\n");
    expect(await readlink(join(tree, "link"))).toBe("unstaged");
    expect((await out(tree, "diff", "--summary", "tool.sh"))).toContain("100755");
    // Its screenshots come along; the conversation shows them.
    expect(await readFile(join(tree, ".agent", "session", "shots", "1.png"), "utf8")).toBe("png");
  };

  it("goes from main to a server, on to another, and back into the project", async () => {
    await seed(1);
    files = await changed(treeOn(null, 1));
    head = await out(treeOn(null, 1), "rev-parse", "HEAD");
    expect(files).toEqual(["dir/untracked.txt", "link", "new näme", "old name", "staged", "to delete", "tool.sh", "unstaged"]);

    await move(1, a);
    expect(await nodeOf(1)).toMatchObject({ nodeId: a.id, generation: 2 });
    await check(a);
    // Ignored files stay behind unless they are asked for.
    expect(existsSync(join(treeOn(a, 1), ".env"))).toBe(false);
    expect(existsSync(join(treeOn(a, 1), "node_modules"))).toBe(false);
    expect(await routed.readFile(join(treeOn(null, 1), "staged"), "utf8")).toBe("2\n");

    // The files of the new place are the ones written from now on.
    await routed.writeFile(join(treeOn(null, 1), "staged"), "2\n");
    await move(1, b);
    expect(await nodeOf(1)).toMatchObject({ nodeId: b.id, generation: 3 });
    await check(b);

    await move(1, null);
    expect(await nodeOf(1)).toMatchObject({ nodeId: null, generation: 4 });
    await check(null);
    // A worktree of the project's again, not a clone.
    expect(await out(treeOn(null, 1), "rev-parse", "--git-common-dir")).toBe(join(h.mainRoot, pid(1), ".git"));
    expect(await out(join(h.mainRoot, pid(1)), "for-each-ref", "refs/ucch")).toBe("");
  }, 120_000);

  it("settles from wherever it went", async () => {
    await move(1, a);
    await git.settle({ projectId: pid(1), tree: sessionTree(h.mainRoot, pid(1), hashOf(1)), hash: hashOf(1), branch: `ucch/${hashOf(1)}`, baseBranch: "main", title: "Moved", author: { name: "T", email: "t@e" }, deleteBranch: true } as Parameters<ProjectGit["settle"]>[0]);
    expect(await readFile(join(h.mainRoot, pid(1), "staged"), "utf8")).toBe("2\n");
    expect(await readFile(join(h.mainRoot, pid(1), "done.txt"), "utf8")).toBe("done\n");
  }, 60_000);
});

describe("ignored files", () => {
  it("are listed, and copied only when they are chosen", async () => {
    await seed(2);
    const m = mover();
    const listed = await m.ignored((await m.describe(tid(2)))!);
    expect(listed.files).toEqual([".env", "out/"]);
    expect(listed.rebuilt).toEqual(["node_modules/"]);
    await expect(m.start({ threadId: tid(2), targetNodeId: a.id, files: ["staged"], userId: null })).rejects.toThrow(/not a file git ignores/);
    await expect(m.start({ threadId: tid(2), targetNodeId: a.id, files: ["../../x"], userId: null })).rejects.toThrow(/not a file git ignores/);
    await move(2, a, {}, [".env", "out/"]);
    expect(await readFile(join(treeOn(a, 2), ".env"), "utf8")).toBe("SECRET=1\n");
    expect((await readFile(join(treeOn(a, 2), "out", "deep", "big.bin"))).length).toBe(100_000);
    expect(swaps.at(-1)!.files).toBeGreaterThan(100_000);
  }, 60_000);

  it("asks before a large move, and refuses one the server has no room for", async () => {
    await expect(move(2, b, { room: async () => "full" })).rejects.toThrow("full");
    expect((await nodeOf(2)).nodeId).toBe(a.id);
  });
});

describe("a failure", () => {
  const boom = async () => { throw new Error("boom"); };
  it.each([
    ["before the last copy", { quiesce: boom }],
    ["while the transcript is copied and the switch is refused", { swap: boom }],
    ["the server leaving mid-copy", { quiesce: async () => a.disconnect() }],
  ] as [string, Partial<SessionMoverOptions>][])("changes nothing: %s", async (_name, over) => {
    if (!existsSync(treeOn(null, 3))) await seed(3);
    const before = await out(treeOn(null, 3), "status", "--porcelain");
    await expect(move(3, a, over)).rejects.toThrow();
    if (!h.registry.state(a.id)) await a.connect();
    expect((await nodeOf(3)).nodeId).toBeNull();
    expect(gate.pausedReason(tid(3))).toBeNull();
    expect(await out(treeOn(null, 3), "status", "--porcelain")).toBe(before);
    expect(await out(treeOn(null, 3), "branch", "--show-current")).toBe(`ucch/${hashOf(3)}`);
    await routed.writeFile(join(treeOn(null, 3), "later.txt"), "here");
    expect(await readFile(join(treeOn(null, 3), "later.txt"), "utf8")).toBe("here");
  }, 60_000);

  it("does not lose the new copy when only the answer of the switch was lost", async () => {
    const real = mover();
    await move(3, a, {
      swap: async (m) => {
        await (real as unknown as { options: SessionMoverOptions }).options.swap(m);
        throw new Error("connection lost");
      },
    });
    expect((await nodeOf(3)).nodeId).toBe(a.id);
    expect(await readFile(join(treeOn(a, 3), "later.txt"), "utf8")).toBe("here");
  }, 60_000);

  it("notices a file saved while it copied", async () => {
    await seed(4);
    await expect(move(4, b, { transcript: async () => { await writeFile(join(treeOn(null, 4), "staged"), "3\n"); return true; } })).rejects.toThrow(/still changing/);
    expect((await nodeOf(4)).nodeId).toBeNull();
    expect(existsSync(treeOn(b, 4))).toBe(false);
  }, 60_000);

  it("on the way back leaves the project's branch free to settle", async () => {
    await move(4, b);
    await expect(move(4, null, { swap: boom })).rejects.toThrow("boom");
    expect(existsSync(treeOn(null, 4))).toBe(false);
    expect(await out(join(h.mainRoot, pid(4)), "worktree", "list")).not.toContain(hashOf(4));
    await move(4, null);
    expect(await readFile(join(treeOn(null, 4), "staged"), "utf8")).toBe("3\n");
  }, 60_000);
});

describe("the old server", () => {
  it("refuses a call made before the move, also after it reconnects", async () => {
    await seed(5);
    await move(5, a);
    const path = `.worktrees/${pid(5)}/${hashOf(5)}/late.txt`;
    await move(5, b);
    const late = () => {
      const call = h.registry.channel(a.id)!.open("fs.write", { path }, { generation: 2, workspaceId: tid(5) });
      call.input.end();
      return call.result;
    };
    await expect(late()).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
    a.disconnect();
    await a.connect();
    await expect(late()).rejects.toMatchObject({ code: "ESTALE_GENERATION" });
    expect(existsSync(join(rootOn(a), path))).toBe(false);
  }, 60_000);

  it("keeps its copy a day, and never one that is in use again", async () => {
    expect(existsSync(treeOn(a, 5))).toBe(true);
    await sweeper().sweep();
    expect(existsSync(treeOn(a, 5))).toBe(true);
    await sweeper(1).sweep();
    expect(existsSync(treeOn(a, 5))).toBe(false);
    expect(existsSync(treeOn(b, 5))).toBe(true);
    // Back on a server that has forgotten it, and onto one with an old copy.
    await move(5, a);
    await move(5, b);
    await sweeper(1).sweep();
    expect(await changed(treeOn(b, 5))).toContain("staged");
    await routed.writeFile(join(treeOn(null, 5), "after.txt"), "x");
    expect(existsSync(join(treeOn(b, 5), "after.txt"))).toBe(true);
  }, 90_000);
});

describe("a session that is working", () => {
  it("moves when its turn ends, and can be stopped before", async () => {
    await seed(6);
    busy.add(tid(6));
    const m = mover();
    const first = await m.start({ threadId: tid(6), targetNodeId: a.id, userId: null });
    while (m.progress(tid(6))?.phase !== "wait") await new Promise((r) => setTimeout(r, 5));
    // Not held yet: its messages still go through.
    expect(gate.pausedReason(tid(6))).toBeNull();
    await expect(m.start({ threadId: tid(6), targetNodeId: b.id, userId: null })).rejects.toThrow(/already being moved/);
    expect(m.cancel(tid(6))).toBe(true);
    await first.finished;
    expect(m.progress(tid(6))?.phase).toBe("cancelled");
    expect((await nodeOf(6)).nodeId).toBeNull();

    const second = await m.start({ threadId: tid(6), targetNodeId: a.id, userId: null });
    await new Promise((r) => setTimeout(r, 50));
    busy.delete(tid(6));
    await second.finished;
    expect((await nodeOf(6)).nodeId).toBe(a.id);
    expect(m.cancel(tid(6))).toBe(false);
  }, 60_000);

  it("holds new runs only while the last of it is copied", async () => {
    let held: string | null = null;
    await move(6, b, { transcript: async () => { held = gate.pausedReason(tid(6)); return true; } });
    expect(held).toMatch(/is moving to vps-b/);
    expect(gate.pausedReason(tid(6))).toBeNull();
    expect(await h.resolver.holdsOf(sessionTree(h.mainRoot, pid(6), hashOf(6)))).toEqual([tid(6)]);
  }, 60_000);
});

describe("what would not arrive whole is refused with the reason", () => {
  const refused = async (reason: RegExp, to: HarnessNode | null = a) => {
    const before = await nodeOf(7);
    await expect(move(7, to)).rejects.toThrow(reason);
    expect(await nodeOf(7)).toEqual(before);
  };

  it("in a worktree", async () => {
    await seed(7);
    const tree = treeOn(null, 7);
    await git_(tree, "checkout", "-q", "-b", "elsewhere");
    await refused(/on the branch elsewhere/);
    await git_(tree, "checkout", "-q", "--detach");
    await refused(/on no branch/);
    await git_(tree, "checkout", "-q", `ucch/${hashOf(7)}`);

    await mkdir(join(tree, "vendor"));
    await run("git", ["init", "-q", join(tree, "vendor")]);
    await writeFile(join(tree, "vendor", "x"), "x");
    await git_(join(tree, "vendor"), "add", ".");
    await git_(join(tree, "vendor"), "commit", "-qm", "v");
    await refused(/other repositories \(vendor\)/);
    await rm(join(tree, "vendor"), { recursive: true });

    await git_(tree, "config", "filter.lfs.clean", "cat");
    await writeFile(join(tree, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    await refused(/outside its commits \(lfs\)/);
    await rm(join(tree, ".gitattributes"));
  }, 60_000);

  it("in a clone, where stashes and other branches are nowhere else", async () => {
    await move(7, a);
    const tree = treeOn(a, 7);
    await git_(tree, "stash", "-q");
    await refused(/stashed changes/, b);
    await git_(tree, "stash", "pop", "-q");
    await git_(tree, "branch", "side");
    await move(7, b);
    const next = treeOn(b, 7);
    const commit = (await run("git", ["-C", next, ...ID, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side work"])).stdout.trim();
    await git_(next, "branch", "side", commit);
    await refused(/on side\. Push or merge/, a);
  }, 60_000);
});

describe("the agent's own transcript", () => {
  const session = "0f0f0f0f-1111-4222-8333-444444444444";
  const login = (provider: string) => ({ subject: USER, provider, dirName: provider, sessionId: session });
  const tree = () => sessionTree(h.mainRoot, pid(8), hashOf(8));
  const known = (provider: string) => cliTranscriptExistsFor(h.credsRoot, join(h.credsRoot, USER, provider), provider, session, tree());

  it.each(["claude", "codex"])("goes along and back: %s", async (provider) => {
    if (!existsSync(join(h.mainRoot, pid(8)))) await seed(8);
    if ((await nodeOf(8)).nodeId) await move(8, null);
    const home = join(h.credsRoot, USER, provider);
    const file = provider === "claude" ? join(home, "projects", claudeProjectFolder(tree())!, `${session}.jsonl`) : join(home, "sessions", "2026", "12", "29", `rollout-2026-12-29T10-00-00-${session}.jsonl`);
    await mkdir(join(file, ".."), { recursive: true });
    const text = `{"text":"what we said","signature":"${"x".repeat(200_000)}"}\n`;
    await writeFile(file, text);
    if (provider === "claude") {
      await mkdir(join(file.replace(/\.jsonl$/, ""), "tool-results"), { recursive: true });
      await writeFile(join(file.replace(/\.jsonl$/, ""), "tool-results", "1.txt"), "output");
    }
    cli.set(tid(8), login(provider));
    await move(8, a);
    expect(swaps.at(-1)!.transcript).toBe(true);
    expect(await known(provider)).toBe(true);
    // Between two servers, and home again over the older one.
    await move(8, b);
    expect(await known(provider)).toBe(true);
    await rm(file);
    await move(8, null);
    expect(await readFile(file, "utf8")).toBe(text);
    if (provider === "claude") expect(await readFile(join(file.replace(/\.jsonl$/, ""), "tool-results", "1.txt"), "utf8")).toBe("output");
    expect(await cliTranscriptExists(home, provider, session, tree())).toBe(true);
  }, 90_000);

  it("is said to be missing when there is none, and never stops the move", async () => {
    cli.set(tid(8), { ...login("claude"), sessionId: "00000000-aaaa-4aaa-8aaa-000000000000" });
    await move(8, a);
    expect(swaps.at(-1)!.transcript).toBe(false);
    await move(8, b, { transcript: async () => { throw new Error("no"); } });
    expect(swaps.at(-1)!.transcript).toBe(false);
    expect((await nodeOf(8)).nodeId).toBe(b.id);
  }, 60_000);
});
