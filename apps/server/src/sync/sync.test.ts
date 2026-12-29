import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeviceOutbox, LEASE_MS, MemoryChunkStore, type AppendGroup, type LeaseEvent } from "@ucch/sync";
import { RunElsewhereError, RunGate } from "../nodes/run-gate.js";
import { MemorySyncStore } from "./memory-store.js";
import { registerSyncRoutes, syncHandlers } from "./routes.js";
import { SyncService } from "./service.js";

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";
const W = "ws";
const USER = "u1";

interface World {
  store: MemorySyncStore;
  sync: SyncService;
  clock: { now: number };
  root: string;
  appended: AppendGroup[];
  leaseEvents: { threadId: string; events: LeaseEvent[] }[];
}

async function world(): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "ucch-sync-"));
  const store = new MemorySyncStore();
  store.projects.set(P, { id: P, workspaceId: W, location: "cloud", homeNodeId: null, syncArchivedAt: null });
  store.nodes.set("d1", { id: "d1", name: "Linux PC", kind: "personal", status: "active", ownerUserId: USER });
  store.nodes.set("d2", { id: "d2", name: "Laptop", kind: "personal", status: "active", ownerUserId: USER });
  store.nodes.set("srv", { id: "srv", name: "Server", kind: "server", status: "active", ownerUserId: null });
  store.nodes.set("x1", { id: "x1", name: "Stranger", kind: "personal", status: "active", ownerUserId: "u2" });
  store.addThread(T, P);
  const clock = { now: 1_000_000 };
  const appended: AppendGroup[] = [];
  const leaseEvents: World["leaseEvents"] = [];
  let seq = 0;
  const sync = new SyncService({
    store,
    chunks: new MemoryChunkStore(),
    projectRoot: () => root,
    isMember: async (ws, user) => ws === W && user === USER,
    appendUploaded: async (_projectId, group) => {
      appended.push(group);
      return group.events.map((e) => {
        seq++;
        store.uploads.set(`${e.originNode}\u0000${e.localSeq}`, { seq, branchTurnId: group.branchTurnId });
        return seq;
      });
    },
    refreshGit: async () => {},
    onLease: (threadId, events) => leaseEvents.push({ threadId, events }),
    now: () => clock.now,
  });
  return { store, sync, clock, root, appended, leaseEvents };
}

describe("SyncService", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });
  afterEach(async () => {
    await rm(w.root, { recursive: true, force: true });
  });

  it("moves projects between modes", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/home/me/p");
    expect((await w.store.project(P))!.location).toBe("sync");
    await w.sync.modeChange(USER, P, "clone", "d2", "/home/me/p");
    await w.sync.modeChange(USER, P, "remove", "d1");
    expect((await w.store.project(P))!.location).toBe("sync");
    await w.sync.modeChange(USER, P, "remove", "d2");
    expect((await w.store.project(P))!.location).toBe("cloud");
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    await w.sync.modeChange(USER, P, "detach", "d1");
    const detached = (await w.store.project(P))!;
    expect(detached).toMatchObject({ location: "native", homeNodeId: "d1" });
    expect(detached.syncArchivedAt?.getTime()).toBe(w.clock.now);
    await w.sync.modeChange(USER, P, "enable", "d1", "/p");
    expect((await w.store.project(P))!.location).toBe("sync");
    await expect(w.sync.modeChange(USER, P, "clone", "srv", "/p")).rejects.toMatchObject({ status: 403 });
    await expect(w.sync.modeChange(USER, P, "clone", "x1", "/p")).rejects.toMatchObject({ status: 403 });
    await expect(w.sync.modeChange("u2", P, "clone", "x1", "/p")).rejects.toMatchObject({ status: 404 });
  });

  it("refuses devices without a clone, other people's devices, and cloud projects", async () => {
    await expect(w.sync.deviceLease("d1", T, "acquire")).rejects.toMatchObject({ reason: "not-sync" });
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    await expect(w.sync.deviceLease("d2", T, "acquire")).rejects.toMatchObject({ reason: "not-cloned" });
    await expect(w.sync.deviceLease("x1", T, "acquire")).rejects.toMatchObject({ status: 404 });
    await expect(w.sync.deviceLease("srv", T, "acquire")).rejects.toMatchObject({ status: 403 });
  });

  it("acquires, renews and expires a lease; the run gate routes turns to the holder", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    const gate = new RunGate();
    gate.setRunnerLookup((id) => w.sync.runnerFor(id));
    expect(await gate.routeTurn(T)).toBeNull();
    const got = await w.sync.deviceLease("d1", T, "acquire");
    expect(got).toMatchObject({ ok: true, holder: "d1", epoch: 1 });
    await expect(gate.enterTurn(W, T)).rejects.toBeInstanceOf(RunElsewhereError);
    expect((await w.sync.mainTurnStarted(T, "m1")).ok).toBe(false);
    expect((await w.sync.deviceTurn("d1", T, 1, "turn-1", "started")).ok).toBe(true);
    w.clock.now += 10_000;
    expect((await w.sync.deviceLease("d1", T, "renew", 1)).ok).toBe(true);
    // The device sleeps: the lease lapses mid-turn and the session returns to main.
    w.clock.now += LEASE_MS + 1;
    const leave = await gate.enterTurn(W, T);
    leave();
    const status = await w.sync.status(USER, P, T, () => false);
    expect(status).toMatchObject({ runnerNodeId: null, runnerEpoch: 2, interrupted: { turnId: "turn-1", nodeId: "d1", nodeName: "Linux PC" } });
    expect(status.devices[0]!.state).toBe("offline");
    expect((await w.sync.deviceLease("d1", T, "renew", 1)).ok).toBe(false);
    expect(await w.sync.resolveInterrupted(USER, T, "server")).toBe("turn-1");
    expect((await w.sync.status(USER, P, T, () => true)).interrupted).toBeNull();
  });

  it("hands over at the turn boundary, or cancels the turn when forced", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    await w.sync.mainTurnStarted(T, "m1");
    const pending = await w.sync.handover(USER, T, "d1");
    expect(pending.holder).toBeNull();
    expect((await w.sync.status(USER, P, T, () => true)).pendingHandover).toEqual({ to: "d1" });
    await w.sync.mainTurnEnded(T, "m1");
    expect((await w.sync.runnerFor(T)).holder).toBe("d1");
    // Run on server, forced while the device runs a turn: the device is told to cancel it.
    const lease = await w.sync.deviceLease("d1", T, "renew", 1);
    await w.sync.deviceTurn("d1", T, lease.epoch, "dt", "started");
    const forced = await w.sync.handover(USER, T, null, true);
    expect(forced.holder).toBeNull();
    const told = await w.sync.deviceLease("d1", T, "renew", lease.epoch);
    expect(told).toMatchObject({ ok: false, cancelTurn: "dt" });
    await expect(w.sync.handover(USER, T, "d2")).rejects.toMatchObject({ reason: "not-cloned" });
  });

  it("uploads 100 offline events idempotently and files a stale device's work as a branch turn", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    const lease = await w.sync.deviceLease("d1", T, "acquire");
    const box = new DeviceOutbox("d1");
    for (let n = 0; n < 100; n++) box.push({ threadId: T, epoch: lease.epoch, turnId: "t", type: "x", payload: n });
    const first = await w.sync.upload("d1", box.batch(1000));
    const again = await w.sync.upload("d1", box.batch(1000));
    expect(first.map((v) => v.seq)).toEqual(again.map((v) => v.seq));
    expect(again.every((v) => v.status === "duplicate")).toBe(true);
    expect(w.appended.flatMap((g) => g.events).length).toBe(100);
    box.ack(first.map((v) => v.localSeq));
    // Offline past the lease: main took the session back.
    w.clock.now += LEASE_MS + 1;
    box.push({ threadId: T, epoch: lease.epoch, turnId: "late", type: "x", payload: "late" });
    const late = await w.sync.upload("d1", box.batch());
    expect(late[0]).toMatchObject({ status: "branch", branchTurnId: `branch:d1:${lease.epoch}:late` });
    await expect(w.sync.upload("d2", box.batch())).rejects.toMatchObject({ status: 403 });
  });

  it("returns queued messages after a cursor", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    w.store.messages.set(T, [1, 2, 3].map((seq) => ({ seq, text: `m${seq}`, event: {} })));
    expect((await w.sync.queue("d1", T, 1)).map((m) => m.text)).toEqual(["m2", "m3"]);
  });

  it("refuses a stale write and resolves conflicts from the web", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    await writeFile(join(w.root, "a.txt"), "main");
    const files = await w.sync.index("d1", P);
    expect(files).toEqual([expect.objectContaining({ path: "a.txt", vector: { local: 1 } })]);
    const stale = await w.sync.write("d1", P, "a.txt", { vector: { d1: 1 }, sha256: null }, null);
    expect(stale).toEqual({ ok: false, reason: "stale" });
    expect(await w.sync.write("d1", P, "node_modules/x", { vector: { d1: 1 }, sha256: null }, null)).toEqual({ ok: false, reason: "ignored" });
    await mkdir(join(w.root, ".ucch-conflicts/t"), { recursive: true });
    await writeFile(join(w.root, ".ucch-conflicts/t/a.txt"), "device");
    await w.sync.done("d1", P, [], [{ path: "a.txt", conflictPath: ".ucch-conflicts/t/a.txt", nodeId: "d1", sha256: "0".repeat(64) }]);
    expect((await w.store.devices(P))[0]!.state).toBe("conflict");
    await w.sync.resolveConflict(USER, P, ".ucch-conflicts/t/a.txt", "mine");
    expect(await readFile(join(w.root, "a.txt"), "utf8")).toBe("device");
    expect(await w.store.openConflicts(P)).toEqual([]);
    expect((await w.store.fileVersions(P))["a.txt"]!.vector).toEqual({ local: 2 });
  });

  it("closes a main turn a restart left running, and refuses main while a device holds the session", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    expect(await w.sync.mainTurnStarted(T, "m1")).toMatchObject({ ok: true });
    // Main still runs m1: a second turn waits.
    expect(await w.sync.mainTurnStarted(T, "m2", () => true)).toMatchObject({ ok: false, reason: "turn-running" });
    // m1 died with the old process: it is closed at its boundary and m2 starts.
    expect(await w.sync.mainTurnStarted(T, "m2", () => false)).toMatchObject({ ok: true });
    await w.sync.mainTurnEnded(T, "m2");
    await w.sync.deviceLease("d1", T, "acquire");
    expect(await w.sync.mainTurnStarted(T, "m3", () => false)).toMatchObject({ ok: false, holder: "d1" });
    expect(await w.sync.deviceName("d1")).toBe("Linux PC");
  });

  it("asks the engine to cancel main's turn when Run here is forced during it", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    await w.sync.mainTurnStarted(T, "m1");
    await w.sync.handover(USER, T, "d1", true);
    expect(w.leaseEvents.flatMap((e) => e.events)).toContainEqual({ type: "cancel-turn", turnId: "m1", nodeId: null });
    // Its end afterwards changes nothing: the device holds the session now.
    expect(await w.sync.mainTurnEnded(T, "m1")).toMatchObject({ holder: "d1" });
  });

  it("tells a device its Sync projects, folders and held sessions (sync.projects)", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/home/me/p");
    const h1 = syncHandlers("d1", w.sync);
    expect(await h1["sync.projects"]({})).toEqual({ projects: [{ projectId: P, localPath: "/home/me/p", threads: [] }] });
    await h1["sync.lease"]({ threadId: T, op: "acquire" });
    expect(await h1["sync.projects"]({})).toEqual({ projects: [{ projectId: P, localPath: "/home/me/p", threads: [{ threadId: T, epoch: 1, takenSeq: 0 }] }] });
    expect(await syncHandlers("d2", w.sync)["sync.projects"]({})).toEqual({ projects: [] });
    await expect(syncHandlers("srv", w.sync)["sync.projects"]({})).rejects.toMatchObject({ status: 403 });
  });

  it("serves the sync.* link handlers", async () => {
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    const h = syncHandlers("d1", w.sync);
    const lease = await h["sync.lease"]({ threadId: T, op: "acquire" });
    expect(lease).toMatchObject({ ok: true, holder: "d1" });
    await expect(h["sync.lease"]({ threadId: "nope", op: "acquire" })).rejects.toThrow(/sync.lease/);
    await expect(h["sync.read"]({ projectId: P, path: "../etc/passwd" })).rejects.toThrow(/project-relative/);
  });
});

describe("sync routes", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
  });
  afterEach(async () => {
    await rm(w.root, { recursive: true, force: true });
  });

  const app = (canWrite = true) => {
    const a = Fastify();
    registerSyncRoutes(a, { sync: w.sync, resolve: async (r) => (r.params.hash === "h" ? { projectId: P, userId: USER, canWrite } : null), online: (id) => id === "d1" });
    return a;
  };

  it("reruns a device's interrupted turn on the server as the person who chose it", async () => {
    const reruns: string[][] = [];
    const a = Fastify();
    registerSyncRoutes(a, { sync: w.sync, resolve: async () => ({ projectId: P, userId: USER, canWrite: true }), online: () => false, rerun: async (...args) => void reruns.push(args) });
    await w.sync.modeChange(USER, P, "clone", "d1", "/p");
    const lease = await w.sync.deviceLease("d1", T, "acquire");
    await w.sync.deviceTurn("d1", T, lease.epoch, "dt", "started");
    // The device sleeps mid-turn: its lease runs out.
    w.clock.now += LEASE_MS + 1;
    const res = await a.inject({ method: "POST", url: "/api/projects/h/sync", payload: { action: "interrupted", threadId: T, choice: "server" } });
    expect(res.statusCode).toBe(200);
    expect(reruns).toEqual([[T, "dt", USER]]);
  });

  it("GET and POST /api/projects/:hash/sync", async () => {
    const a = app();
    const missing = await a.inject({ method: "GET", url: "/api/projects/zz/sync" });
    expect(missing.statusCode).toBe(404);
    const cloned = await a.inject({ method: "POST", url: "/api/projects/h/sync", payload: { action: "clone", nodeId: "d1", localPath: "/p" } });
    expect(cloned.statusCode).toBe(200);
    expect(cloned.json()).toMatchObject({ ok: true, mode: "sync", devices: [{ nodeId: "d1", name: "Linux PC", online: true, state: "cloning" }] });
    const runner = await a.inject({ method: "POST", url: "/api/projects/h/sync", payload: { action: "runner", threadId: T, nodeId: "d1" } });
    expect([runner.statusCode, runner.json().reason]).toEqual([409, "not-supported"]);
    // One handed over before that was refused can still be brought back.
    await w.sync.handover(USER, T, "d1", false);
    const got = await a.inject({ method: "GET", url: `/api/projects/h/sync?threadId=${T}` });
    expect(got.json()).toMatchObject({ mode: "sync", runnerNodeId: "d1", conflicts: [], interrupted: null });
    const back = await a.inject({ method: "POST", url: "/api/projects/h/sync", payload: { action: "runner", threadId: T, nodeId: null } });
    expect(back.json()).toMatchObject({ runnerNodeId: null });
    const bad = await a.inject({ method: "POST", url: "/api/projects/h/sync", payload: { action: "detach" } });
    expect(bad.statusCode).toBe(400);
    const refused = await a.inject({ method: "POST", url: "/api/projects/h/sync", payload: { action: "clone", nodeId: "d1", localPath: "/p" } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().reason).toBe("already-cloned");
    const readOnly = await app(false).inject({ method: "POST", url: "/api/projects/h/sync", payload: { action: "remove", nodeId: "d1" } });
    expect(readOnly.statusCode).toBe(403);
  });
});
