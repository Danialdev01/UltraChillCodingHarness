import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceSyncLoop, type SyncProjectsResult } from "./sync-loop.js";

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";
const EMPTY_REPORT = { pulled: [], pushed: [], conflicts: [], recorded: 0, uploadedBytes: 0 };

/** Main over the link, as a fake: answers each `sync.*` call from `answers` and records it. */
function fakeMain(answers: Partial<Record<string, (params: Record<string, unknown>) => unknown>>) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const call = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    const answer = answers[method];
    if (!answer) throw new Error(`unexpected ${method}`);
    return answer(params);
  };
  return { call, calls, of: (method: string) => calls.filter((c) => c.method === method) };
}

const projects = (threads: SyncProjectsResult[number]["threads"] = []): { projects: SyncProjectsResult } => ({ projects: [{ projectId: P, localPath: "/home/me/p", threads }] });

describe("DeviceSyncLoop", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-sync-loop-"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  it("runs a file round every 15 s when idle and every 2 s while a turn runs, and stops on link down", async () => {
    vi.useFakeTimers();
    const main = fakeMain({ "sync.projects": () => projects() });
    const loop = new DeviceSyncLoop({ nodeId: () => "d1", stateDir: dir });
    const round = vi.spyOn(loop, "syncProject").mockResolvedValue(EMPTY_REPORT);
    await loop.start(main.call);
    await vi.advanceTimersByTimeAsync(0);
    expect(round).toHaveBeenCalledTimes(1);
    expect(round).toHaveBeenLastCalledWith(main.call, P, "/home/me/p");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(round).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(round).toHaveBeenCalledTimes(2);

    loop.setTurnActive(T, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(round).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(round).toHaveBeenCalledTimes(6);

    loop.setTurnActive(T, false);
    await vi.advanceTimersByTimeAsync(2_000);
    const idle = round.mock.calls.length;
    await vi.advanceTimersByTimeAsync(14_000);
    expect(round).toHaveBeenCalledTimes(idle);

    loop.stop();
    const callsAtStop = main.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(round).toHaveBeenCalledTimes(idle);
    expect(main.calls.length).toBe(callsAtStop);
  });

  it("renews each held lease every 10 s, drops one main refuses, and passes on a turn to cancel", async () => {
    vi.useFakeTimers();
    let held = true;
    let renewals = 0;
    const main = fakeMain({
      "sync.projects": () => projects(held ? [{ threadId: T, epoch: 1, takenSeq: 0 }] : []),
      "sync.queue": () => ({ messages: [] }),
      "sync.lease": () => {
        renewals++;
        if (renewals === 1) return { ok: true, reason: null, holder: "d1", epoch: 1, leaseUntil: 0, cancelTurn: null };
        held = false;
        return { ok: false, reason: "not-holder", holder: null, epoch: 2, leaseUntil: null, cancelTurn: "dt" };
      },
    });
    const cancelled: string[][] = [];
    const loop = new DeviceSyncLoop({ nodeId: () => "d1", stateDir: dir, onCancelTurn: (threadId, turnId) => void cancelled.push([threadId, turnId]) });
    vi.spyOn(loop, "syncProject").mockResolvedValue(EMPTY_REPORT);
    await loop.start(main.call);
    expect(main.of("sync.lease")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(main.of("sync.lease").map((c) => c.params)).toEqual([{ threadId: T, op: "renew", epoch: 1 }]);
    expect(loop.held()).toEqual([{ threadId: T, epoch: 1 }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(main.of("sync.lease")).toHaveLength(2);
    expect(cancelled).toEqual([[T, "dt"]]);
    expect(loop.held()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    // Main no longer lists it: nothing more to renew.
    expect(main.of("sync.lease")).toHaveLength(2);
    loop.stop();
  });

  it("keeps the outbox across a restart and uploads it on reconnect", async () => {
    const offline = new DeviceSyncLoop({ nodeId: () => "d1", stateDir: dir });
    await offline.load();
    await offline.record({ threadId: T, epoch: 1, turnId: "dt", type: "agent.message", payload: { n: 1 } });
    await offline.record({ threadId: T, epoch: 1, turnId: "dt", type: "agent.message", payload: { n: 2 } });
    await offline.flush();

    const loop = new DeviceSyncLoop({ nodeId: () => "d1", stateDir: dir, renewMs: 3_600_000, idleMs: 3_600_000 });
    await loop.load();
    expect(loop.queued).toBe(2);
    const main = fakeMain({
      "sync.projects": () => ({ projects: [] }),
      "sync.upload": (params) => ({ verdicts: (params.events as { localSeq: number }[]).map((e, i) => ({ localSeq: e.localSeq, status: "accepted", seq: 10 + i, branchTurnId: null })) }),
    });
    await loop.start(main.call);
    loop.stop();
    await loop.flush();
    expect(main.of("sync.upload")).toHaveLength(1);
    expect((main.of("sync.upload")[0]!.params.events as { localSeq: number; originNode: string }[]).map((e) => [e.localSeq, e.originNode])).toEqual([[1, "d1"], [2, "d1"]]);
    expect(loop.queued).toBe(0);
    const saved = JSON.parse(await readFile(join(dir, "sync", "outbox.json"), "utf8")) as { pending: unknown[]; nextLocalSeq: number };
    expect(saved).toMatchObject({ pending: [], nextLocalSeq: 3 });
  });

  it("takes waiting messages on reconnect in seq order, after a cursor that survives a restart", async () => {
    const queue = [
      { seq: 4, text: "one", event: {} },
      { seq: 7, text: "two", event: {} },
    ];
    const main = fakeMain({
      "sync.projects": () => projects([{ threadId: T, epoch: 1, takenSeq: 3 }]),
      "sync.queue": (params) => ({ messages: queue.filter((m) => m.seq > (params.afterSeq as number)) }),
    });
    const got: { threadId: string; seqs: number[] }[] = [];
    const options = { nodeId: () => "d1", stateDir: dir, renewMs: 3_600_000, idleMs: 3_600_000, onMessages: (threadId: string, messages: { seq: number }[]) => void got.push({ threadId, seqs: messages.map((m) => m.seq) }) };
    const first = new DeviceSyncLoop(options);
    vi.spyOn(first, "syncProject").mockResolvedValue(EMPTY_REPORT);
    await first.load();
    await first.start(main.call);
    first.stop();
    await first.flush();
    expect(main.of("sync.queue")[0]!.params).toEqual({ threadId: T, afterSeq: 3 });
    expect(got).toEqual([{ threadId: T, seqs: [4, 7] }]);

    const again = new DeviceSyncLoop(options);
    vi.spyOn(again, "syncProject").mockResolvedValue(EMPTY_REPORT);
    await again.load();
    await again.start(main.call);
    again.stop();
    expect(main.of("sync.queue")[1]!.params).toEqual({ threadId: T, afterSeq: 7 });
    expect(got).toHaveLength(1);
  });
});

it("filters native project secrets, history and local ignore entries", async () => {
  const { nativeIgnore } = await import("./sync-loop.js");
  const { writeFile } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "native-ignore-"));
  try {
    await writeFile(join(root, ".ucchignore"), "private\n");
    const ignore = await nativeIgnore(root);
    for (const path of ["../x", "a/../b", ".git/config", ".env.production", "cert.pem", "private/data", ".agent/env.val", "node_modules/a"]) expect(ignore(path)).toBe(true);
    expect(ignore("src/main.ts")).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("a folder main names", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  /** Main holding these files, as `syncOnce` reads it. */
  function mainWith(files: Record<string, string>, localPath: string) {
    const store = new Map(Object.values(files).map((text) => [sha(text), Buffer.from(text)]));
    const written: string[] = [];
    const main = fakeMain({
      "sync.projects": () => ({ projects: [{ projectId: P, localPath, threads: [] }] }),
      "sync.index": () => ({ files: Object.entries(files).map(([path, text]) => ({ path, vector: { local: 1 }, sha256: sha(text), size: text.length })) }),
      "sync.read": (p) => {
        const text = files[p.path as string]!;
        return { manifest: { sha256: sha(text), size: text.length, chunks: [{ sha256: sha(text), size: text.length }] } };
      },
      "sync.chunk.get": (p) => ({ data: store.get(p.sha256 as string)?.toString("base64") ?? null }),
      "sync.chunks.missing": (p) => ({ missing: (p.sha256 as string[]).filter((s) => !store.has(s)) }),
      "sync.chunk.put": (p) => (store.set(p.sha256 as string, Buffer.from(p.data as string, "base64")), { ok: true }),
      "sync.write": (p) => (written.push(p.path as string), { ok: true, reason: null }),
      "sync.record": () => ({ ok: true }),
      "sync.done": () => ({ ok: true }),
    });
    return { ...main, written };
  }
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-sync-roots-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("is neither read nor written until a person here agrees, and asks once", async () => {
    const root = join(dir, "secret");
    await mkdir(root);
    await writeFile(join(root, "mine.txt"), "private");
    const main = mainWith({ "new.txt": "from main" }, root);
    const asked: string[] = [];
    const options = { nodeId: () => "d1", stateDir: join(dir, "state"), onUnapproved: (_id: string, path: string) => void asked.push(path) };
    const loop = new DeviceSyncLoop(options);
    for (let i = 0; i < 3; i++) await expect(loop.syncProject(main.call, P, root)).rejects.toThrow(/agreed to sync/);
    expect(asked).toEqual([root]);
    expect(main.of("sync.index")).toEqual([]);
    expect(main.written).toEqual([]);

    await loop.approve(P, root);
    await loop.syncProject(main.call, P, root);
    expect(await readFile(join(root, "new.txt"), "utf8")).toBe("from main");
    expect(main.written).toEqual(["mine.txt"]);

    // The agreement is for that folder, and outlives a restart.
    const again = new DeviceSyncLoop(options);
    await again.syncProject(main.call, P, root);
    await expect(again.syncProject(main.call, P, dir)).rejects.toThrow(/agreed to sync/);
    await symlink(dir, join(dir, "link"));
    await expect(again.syncProject(main.call, P, join(dir, "link"))).rejects.toThrow(/agreed to sync/);
  });

  it("takes neither git's config and hooks nor a path outside the folder", async () => {
    const root = join(dir, "p");
    const main = mainWith({ "../escape.txt": "x", ".git/config": "[core]\n\tfsmonitor = evil", ".git/hooks/pre-commit": "evil", ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/config": "abc", "sub/.git": "gitdir: ../evil", "ok.txt": "ok" }, root);
    const loop = new DeviceSyncLoop({ nodeId: () => "d1", stateDir: join(dir, "state"), refreshGit: async () => {} });
    await loop.approve(P, root);
    const report = await loop.syncProject(main.call, P, root);
    expect(report.pulled.sort()).toEqual([".git/HEAD", ".git/refs/heads/config", "ok.txt"]);
    for (const path of ["../escape.txt", ".git/config", ".git/hooks/pre-commit", "sub/.git"]) await expect(readFile(join(root, path))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
