import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AppendGroup,
  DeviceOutbox,
  type FileVersion,
  FolderSide,
  initialLease,
  jsonVersionStore,
  LEASE_MS,
  type LeaseState,
  MemoryChunkStore,
  RemoteChunkStore,
  RemoteMainSide,
  syncOnce,
} from "../../packages/sync/src/index.js";
import { RunElsewhereError, RunGate } from "../../apps/server/src/nodes/run-gate.js";
import { syncHandlers } from "../../apps/server/src/sync/routes.js";
import { SyncService } from "../../apps/server/src/sync/service.js";
import type { ConflictRow, DeviceRow, SyncNode, SyncProject, SyncStore } from "../../apps/server/src/sync/store.js";

/**
 * Plan14 Phase 4 end to end: main (`SyncService` over memory and a temp
 * checkout) and two simulated devices, each a folder synced through the
 * `sync.*` node-link handlers -- the same params validation a real device's
 * calls go through.
 */

const PROJECT = "11111111-1111-4111-8111-111111111111";
const THREAD = "22222222-2222-4222-8222-222222222222";
const WS = "ws";

class MemorySyncStore implements SyncStore {
  projectRow: SyncProject = { id: PROJECT, workspaceId: WS, location: "cloud", homeNodeId: null, syncArchivedAt: null };
  nodes = new Map<string, SyncNode>();
  deviceRows: DeviceRow[] = [];
  leases = new Map<string, LeaseState>([[THREAD, initialLease()]]);
  files: Record<string, FileVersion> = {};
  conflicts: (ConflictRow & { resolution: string | null })[] = [];
  messages: { seq: number; text: string; event: unknown }[] = [];
  uploads = new Map<string, { seq: number; branchTurnId: string | null }>();
  log: { seq: number; type: string; branchTurnId: string | null; payload: unknown }[] = [];

  async project(id: string) {
    return id === PROJECT ? this.projectRow : null;
  }
  async setLocation(_id: string, next: Pick<SyncProject, "location" | "homeNodeId" | "syncArchivedAt">) {
    this.projectRow = { ...this.projectRow, ...next };
  }
  async node(id: string) {
    return this.nodes.get(id) ?? null;
  }
  async devices() {
    return this.deviceRows;
  }
  async addDevice(_p: string, nodeId: string, localPath: string) {
    this.deviceRows.push({ nodeId, localPath, state: "cloning", name: this.nodes.get(nodeId)?.name ?? nodeId, ownerUserId: this.nodes.get(nodeId)?.ownerUserId ?? null });
  }
  async removeDevice(_p: string, nodeId: string | null) {
    this.deviceRows = nodeId ? this.deviceRows.filter((d) => d.nodeId !== nodeId) : [];
  }
  async setDeviceState(_p: string, nodeId: string, state: string) {
    for (const d of this.deviceRows) if (d.nodeId === nodeId) d.state = state;
  }
  async thread(id: string) {
    const lease = this.leases.get(id);
    return lease ? { projectId: PROJECT, lease } : null;
  }
  async saveLease(id: string, expectEpoch: number, state: LeaseState) {
    if (this.leases.get(id)?.epoch !== expectEpoch) return false;
    this.leases.set(id, state);
    return true;
  }
  async fileVersions() {
    return structuredClone(this.files);
  }
  async putFileVersions(_p: string, rows: Record<string, FileVersion>) {
    Object.assign(this.files, structuredClone(rows));
  }
  async openConflicts() {
    return this.conflicts.filter((c) => !c.resolution);
  }
  async addConflict(_p: string, row: Omit<ConflictRow, "id" | "createdAt">) {
    if (!this.conflicts.some((c) => c.conflictPath === row.conflictPath)) this.conflicts.push({ ...row, id: String(this.conflicts.length + 1), createdAt: new Date(), resolution: null });
  }
  async resolveConflict(_p: string, conflictPath: string, resolution: string) {
    const c = this.conflicts.find((x) => x.conflictPath === conflictPath && !x.resolution);
    if (!c) return null;
    c.resolution = resolution;
    return c;
  }
  async messagesAfter(_t: string, afterSeq: number) {
    return this.messages.filter((m) => m.seq > afterSeq);
  }
  async uploaded(origin: string, localSeq: number) {
    return this.uploads.get(`${origin}:${localSeq}`) ?? null;
  }
  append(group: AppendGroup): number[] {
    return group.events.map((e) => {
      const seq = this.log.length + 1;
      this.log.push({ seq, type: e.type, branchTurnId: group.branchTurnId, payload: e.payload });
      this.uploads.set(`${e.originNode}:${e.localSeq}`, { seq, branchTurnId: group.branchTurnId });
      return seq;
    });
  }
}

let dir: string;
let clock: number;
let store: MemorySyncStore;
let service: SyncService;
let refreshed: string[];

function device(nodeId: string) {
  const handlers = syncHandlers(nodeId, service) as Record<string, (p: unknown) => Promise<unknown>>;
  const call = (method: string, params: Record<string, unknown>) => {
    const h = handlers[method];
    if (!h) throw new Error(`no handler ${method}`);
    // A JSON round trip, as over the link.
    return h(JSON.parse(JSON.stringify(params))).then((r) => JSON.parse(JSON.stringify(r)) as unknown);
  };
  const root = join(dir, nodeId);
  const relay = new RemoteChunkStore(call);
  const local = new FolderSide({ nodeId, root, versions: jsonVersionStore(join(dir, `${nodeId}-index.json`)) });
  return {
    nodeId,
    root,
    call,
    round: () => syncOnce(local, new RemoteMainSide(call, PROJECT, relay), { relay, now: clock }),
    write: async (path: string, text: string) => {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), text);
    },
    read: (path: string) => readFile(join(root, path), "utf8").catch(() => null),
  };
}

const mainRoot = () => join(dir, "main");
const mainRead = (path: string) => readFile(join(mainRoot(), path), "utf8").catch(() => null);
const mainWrite = async (path: string, text: string) => {
  await mkdir(join(mainRoot(), path, ".."), { recursive: true });
  await writeFile(join(mainRoot(), path), text);
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ucch-sync-e2e-"));
  await mkdir(join(dir, "main"), { recursive: true });
  clock = 1_000_000;
  refreshed = [];
  store = new MemorySyncStore();
  for (const id of ["d1", "d2"]) store.nodes.set(id, { id, name: `Device ${id}`, kind: "personal", status: "active", ownerUserId: "u1" });
  store.nodes.set("d3", { id: "d3", name: "Someone else's", kind: "personal", status: "active", ownerUserId: "u2" });
  service = new SyncService({
    store,
    chunks: new MemoryChunkStore(),
    projectRoot: () => mainRoot(),
    isMember: async (_ws, userId) => userId === "u1",
    appendUploaded: async (_p, group) => store.append(group),
    refreshGit: async (root) => {
      refreshed.push(root);
    },
    now: () => clock,
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("sync mode end to end", () => {
  it("clones to two devices, syncs edits both ways, and files a concurrent edit as a conflict", async () => {
    await mainWrite("README.md", "hello");
    await mainWrite(".git/refs/heads/main", "abc");
    await mainWrite(".git/index", "binary index");
    await service.modeChange("u1", PROJECT, "clone", "d1", "/home/u/p");
    await service.modeChange("u1", PROJECT, "clone", "d2", "C:\\p");
    expect(store.projectRow.location).toBe("sync");
    const d1 = device("d1");
    const d2 = device("d2");

    // Clone: the first round copies the snapshot, minus git's index.
    await d1.round();
    await d2.round();
    expect(await d1.read("README.md")).toBe("hello");
    expect(await d1.read(".git/refs/heads/main")).toBe("abc");
    expect(await d1.read(".git/index")).toBeNull();
    expect(store.deviceRows.every((d) => d.state === "in_sync")).toBe(true);

    // d1 edits; main gets it; d2 gets it from main.
    await d1.write("src/app.ts", "v1");
    expect((await d1.round()).pushed).toEqual(["src/app.ts"]);
    expect(await mainRead("src/app.ts")).toBe("v1");
    expect((await d2.round()).pulled).toEqual(["src/app.ts"]);
    expect(await d2.read("src/app.ts")).toBe("v1");

    // A ref moved on main reaches d1, and d1's round refreshes nothing on main (it only pulled).
    await mainWrite(".git/refs/heads/main", "def");
    await d1.round();
    expect(await d1.read(".git/refs/heads/main")).toBe("def");

    // d2 pushes a ref change: main refreshes its git index.
    await d2.write(".git/refs/heads/feature", "123");
    await d2.round();
    expect(refreshed).toEqual([mainRoot()]);

    // Both edit the same file: main's (here d2's, which reached main first) wins, d1's is kept under .ucch-conflicts.
    await d1.write("src/app.ts", "from d1");
    await d2.write("src/app.ts", "from d2");
    await d2.round();
    const r = await d1.round();
    expect(r.conflicts).toHaveLength(1);
    const copy = r.conflicts[0]!.conflictPath;
    expect(copy).toMatch(/^\.ucch-conflicts\/.+\/src\/app\.ts$/);
    expect(await d1.read("src/app.ts")).toBe("from d2");
    expect(await mainRead("src/app.ts")).toBe("from d2");
    expect(await mainRead(copy)).toBe("from d1");
    const status = await service.status("u1", PROJECT, null, () => true);
    expect(status.conflicts.map((c) => c.conflictPath)).toEqual([copy]);
    expect(status.devices.find((d) => d.nodeId === "d1")!.state).toBe("conflict");

    // Keep mine: the conflict copy's content goes in place and reaches every device.
    await service.resolveConflict("u1", PROJECT, copy, "mine");
    expect(await mainRead("src/app.ts")).toBe("from d1");
    expect(await mainRead(copy)).toBeNull();
    await d2.round();
    expect(await d2.read("src/app.ts")).toBe("from d1");
    expect(await d2.read(copy)).toBeNull();
    expect((await service.status("u1", PROJECT, null, () => true)).conflicts).toEqual([]);
  });

  it("refuses devices without a clone, other people's devices and non-sync projects", async () => {
    const d1 = device("d1");
    await expect(d1.round()).rejects.toThrow(/not synced/);
    await service.modeChange("u1", PROJECT, "clone", "d1", "/p");
    await expect(device("d2").round()).rejects.toThrow(/no clone/);
    await expect(service.modeChange("u1", PROJECT, "clone", "d3", "/p")).rejects.toThrow(/not one of your devices/);
    store.deviceRows.push({ nodeId: "d3", localPath: "/p", state: "in_sync", name: "x", ownerUserId: "u2" });
    await expect(device("d3").round()).rejects.toThrow(/not found/);
  });

  it("moves between modes: clone, remove the last clone, enable from native, detach", async () => {
    await service.modeChange("u1", PROJECT, "clone", "d1", "/p");
    await service.modeChange("u1", PROJECT, "remove", "d1");
    expect(store.projectRow.location).toBe("cloud");
    store.projectRow = { ...store.projectRow, location: "native", homeNodeId: "d1" };
    await expect(service.modeChange("u1", PROJECT, "enable", "d2", "/p")).rejects.toThrow(/not-home-device/);
    await service.modeChange("u1", PROJECT, "enable", "d1", "/p");
    expect(store.projectRow).toMatchObject({ location: "sync", homeNodeId: null });
    await service.modeChange("u1", PROJECT, "clone", "d2", "/q");
    await service.modeChange("u1", PROJECT, "detach", "d2");
    expect(store.projectRow).toMatchObject({ location: "native", homeNodeId: "d2" });
    expect(store.deviceRows).toEqual([]);
    const status = await service.status("u1", PROJECT, null, () => true);
    expect(new Date(status.archivedUntil!).getTime() - clock).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("routes turns to the lease holder and hands over mid-queue at the turn boundary", async () => {
    await service.modeChange("u1", PROJECT, "clone", "d1", "/p");
    const gate = new RunGate();
    gate.setRunnerLookup((t) => service.runnerFor(t));
    const d1 = device("d1");
    expect(await gate.routeTurn(THREAD)).toBeNull();

    // Run here: d1 takes the lease; main may not start a turn.
    const taken = (await d1.call("sync.lease", { threadId: THREAD, op: "acquire" })) as { ok: boolean; epoch: number };
    expect(taken.ok).toBe(true);
    await expect(gate.enterTurn(WS, THREAD)).rejects.toBeInstanceOf(RunElsewhereError);
    expect((await service.mainTurnStarted(THREAD, "m1")).ok).toBe(false);

    // Messages queue in seq order; d1 runs the first.
    store.messages.push({ seq: 1, text: "one", event: {} }, { seq: 2, text: "two", event: {} }, { seq: 3, text: "three", event: {} });
    const queued = (await d1.call("sync.queue", { threadId: THREAD, afterSeq: 0 })) as { messages: { seq: number }[] };
    expect(queued.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(((await d1.call("sync.turn", { threadId: THREAD, epoch: taken.epoch, turnId: "t1", phase: "started" })) as { ok: boolean }).ok).toBe(true);

    // Run on server, during the turn: pending until the boundary.
    const asked = await service.handover("u1", THREAD, null);
    expect(asked.holder).toBe("d1");
    expect((await service.status("u1", PROJECT, THREAD, () => true)).pendingHandover).toEqual({ to: null });
    clock += 5_000;
    await d1.call("sync.lease", { threadId: THREAD, op: "renew", epoch: taken.epoch });
    const ended = (await d1.call("sync.turn", { threadId: THREAD, epoch: taken.epoch, turnId: "t1", phase: "ended" })) as { holder: string | null };
    expect(ended.holder).toBeNull();
    expect(await gate.routeTurn(THREAD)).toBeNull();
    const release = await gate.enterTurn(WS, THREAD);
    release();
    // Main picks up after what d1 took.
    expect((await store.messagesAfter(THREAD, 1)).map((m) => m.text)).toEqual(["two", "three"]);

    // A forced Run here cancels main's running turn.
    expect((await service.mainTurnStarted(THREAD, "m2")).ok).toBe(true);
    const forced = await service.handover("u1", THREAD, "d1", true);
    expect(forced.holder).toBe("d1");
  });

  it("marks a turn interrupted when the device's lease lapses, and reruns it on the server", async () => {
    await service.modeChange("u1", PROJECT, "clone", "d1", "/p");
    const d1 = device("d1");
    const { epoch } = (await d1.call("sync.lease", { threadId: THREAD, op: "acquire" })) as { epoch: number };
    await d1.call("sync.turn", { threadId: THREAD, epoch, turnId: "t1", phase: "started" });
    clock += LEASE_MS + 1;
    const runner = await service.runnerFor(THREAD);
    expect(runner.holder).toBeNull();
    expect(runner.interrupted).toMatchObject({ turnId: "t1", nodeId: "d1" });
    expect((await service.status("u1", PROJECT, THREAD, () => true)).interrupted).toMatchObject({ turnId: "t1", nodeName: "Device d1" });
    const renewed = (await d1.call("sync.lease", { threadId: THREAD, op: "renew", epoch })) as { ok: boolean; reason: string };
    // Main already settled the lapse, so the device is no longer the holder.
    expect(renewed.ok).toBe(false);
    expect(["expired", "not-holder"]).toContain(renewed.reason);
    expect(await service.resolveInterrupted("u1", THREAD, "server")).toBe("t1");
  });

  it("replays 100 offline events idempotently, and files a lost-lease turn as a branch", async () => {
    await service.modeChange("u1", PROJECT, "clone", "d1", "/p");
    const d1 = device("d1");
    const { epoch } = (await d1.call("sync.lease", { threadId: THREAD, op: "acquire" })) as { epoch: number };
    const box = new DeviceOutbox("d1");
    for (let n = 0; n < 100; n++) box.push({ threadId: THREAD, epoch, turnId: "t1", type: "x", payload: { n } });
    const upload = (events: unknown[]) => d1.call("sync.upload", { events }) as Promise<{ verdicts: { localSeq: number; status: string; seq: number }[] }>;
    const first = await upload(box.batch(40));
    expect(first.verdicts.every((v) => v.status === "accepted")).toBe(true);
    const all = await upload(box.batch(1000));
    expect(all.verdicts.filter((v) => v.status === "duplicate")).toHaveLength(40);
    box.ack(all.verdicts.map((v) => v.localSeq));
    expect(box.size).toBe(0);
    expect(store.log.map((e) => (e.payload as { n: number }).n)).toEqual([...Array(100).keys()]);

    // The device sleeps past its lease, keeps working offline, then comes back.
    box.push({ threadId: THREAD, epoch, turnId: "t2", type: "x", payload: { n: 100 } });
    clock += LEASE_MS + 1;
    await service.handover("u1", THREAD, null);
    const late = await upload(box.batch());
    expect(late.verdicts[0]).toMatchObject({ status: "branch" });
    expect(store.log.at(-1)!.branchTurnId).toBe(`branch:d1:${epoch}:t2`);

    // Someone else's events are refused.
    await expect(upload([{ threadId: THREAD, localSeq: 1, originNode: "d2", epoch: 0, turnId: null, type: "x", payload: {} }])).rejects.toThrow(/only its own/);
  });
});
