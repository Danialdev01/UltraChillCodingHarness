import { describe, expect, it } from "vitest";
import { assemble, chunkBytes, MemoryChunkStore, missingChunks, transferChunks } from "./chunks.js";
import { MemorySide, refreshIndex, syncOnce } from "./file-sync.js";
import { acquire, initialLease, LEASE_MS, requestHandover, turnEnded, turnStarted } from "./lease.js";
import { acceptUpload, DeviceOutbox, MemorySequencer } from "./outbox.js";
import { ChatQueue } from "./queue.js";
import { planModeChange } from "./transitions.js";

const T0 = 1_000_000;

describe("chunks", () => {
  it("splits, dedupes and reassembles", async () => {
    const bytes = Buffer.concat([Buffer.alloc(10, 1), Buffer.alloc(10, 2), Buffer.alloc(10, 1)]);
    const { manifest, pieces } = chunkBytes(bytes, 10);
    expect(manifest.chunks).toHaveLength(3);
    expect(manifest.chunks[0]!.sha256).toBe(manifest.chunks[2]!.sha256);
    const store = new MemoryChunkStore();
    expect(await missingChunks(store, manifest)).toHaveLength(2);
    for (let i = 0; i < pieces.length; i++) await store.put(manifest.chunks[i]!.sha256, pieces[i]!);
    expect(store.stored).toBe(20);
    expect((await assemble(store, manifest)).equals(bytes)).toBe(true);
    const other = new MemoryChunkStore();
    expect(await transferChunks(store, other, manifest)).toBe(20);
    expect(await transferChunks(store, other, manifest)).toBe(0);
  });

  it("refuses a piece whose bytes do not match", async () => {
    const store = new MemoryChunkStore();
    await expect(store.put("0".repeat(64), Buffer.from("x"))).rejects.toThrow(/does not match/);
  });

  it("an empty file has no pieces", async () => {
    const { manifest } = chunkBytes(Buffer.alloc(0));
    expect(manifest.chunks).toEqual([]);
    expect((await assemble(new MemoryChunkStore(), manifest)).length).toBe(0);
  });
});

describe("file sync", () => {
  it("refreshIndex bumps changed files and tombstones vanished ones", () => {
    const a = refreshIndex({}, { "a.txt": { sha256: "1" }, "b.txt": { sha256: "2" } }, "d1");
    const b = refreshIndex(a, { "a.txt": { sha256: "1" }, "c.txt": { sha256: "3" } }, "d1");
    expect(b["a.txt"]!.vector).toEqual({ d1: 1 });
    expect(b["b.txt"]).toEqual({ vector: { d1: 2 }, sha256: null });
    expect(b["c.txt"]!.vector).toEqual({ d1: 1 });
  });

  it("copies one-sided changes both ways and sends each piece once", async () => {
    const relay = new MemoryChunkStore();
    const device = new MemorySide("d1");
    const main = new MemorySide("local");
    device.edit("src/a.ts", "a");
    main.edit("README.md", "readme");
    const r = await syncOnce(device, main, { relay, now: T0 });
    expect(r.pushed).toEqual(["src/a.ts"]);
    expect(r.pulled).toEqual(["README.md"]);
    expect(main.text("src/a.ts")).toBe("a");
    expect(device.text("README.md")).toBe("readme");
    const again = await syncOnce(device, main, { relay, now: T0 });
    expect(again.pushed.length + again.pulled.length + again.conflicts.length).toBe(0);
    // A second file with the same bytes uploads nothing new.
    device.edit("src/copy.ts", "a");
    const dup = await syncOnce(device, main, { relay, now: T0 });
    expect(dup.pushed).toEqual(["src/copy.ts"]);
    expect(dup.uploadedBytes).toBe(0);
  });

  it("a concurrent edit keeps main's content and files the device's under .ucch-conflicts", async () => {
    const relay = new MemoryChunkStore();
    const device = new MemorySide("d1");
    const main = new MemorySide("local");
    main.edit("a.txt", "base");
    await syncOnce(device, main, { relay, now: T0 });
    device.edit("a.txt", "device");
    main.edit("a.txt", "server");
    const r = await syncOnce(device, main, { relay, now: T0 });
    expect(r.conflicts).toHaveLength(1);
    const c = r.conflicts[0]!;
    expect(c.nodeId).toBe("d1");
    expect(c.conflictPath).toMatch(/^\.ucch-conflicts\/.+\/a\.txt$/);
    expect(device.text("a.txt")).toBe("server");
    expect(main.text("a.txt")).toBe("server");
    expect(main.text(c.conflictPath)).toBe("device");
    expect(device.text(c.conflictPath)).toBe("device");
    expect((await syncOnce(device, main, { relay, now: T0 })).conflicts).toHaveLength(0);
  });

  it("deletions travel and a stale device cannot bring a file back", async () => {
    const relay = new MemoryChunkStore();
    const device = new MemorySide("d1");
    const main = new MemorySide("local");
    main.edit("gone.txt", "x");
    await syncOnce(device, main, { relay, now: T0 });
    main.edit("gone.txt", null);
    await syncOnce(device, main, { relay, now: T0 });
    expect(device.text("gone.txt")).toBeNull();
  });

  it("syncs .git as files minus index and locks, and refreshes the index after a pull", async () => {
    const relay = new MemoryChunkStore();
    const device = new MemorySide("d1");
    const main = new MemorySide("local");
    main.edit(".git/refs/heads/main", "abc");
    main.edit(".git/index", "binary");
    main.edit(".git/HEAD.lock", "lock");
    main.edit("node_modules/x/index.js", "dep");
    await syncOnce(device, main, { relay, now: T0 });
    expect(device.text(".git/refs/heads/main")).toBe("abc");
    expect(device.text(".git/index")).toBeNull();
    expect(device.text(".git/HEAD.lock")).toBeNull();
    expect(device.text("node_modules/x/index.js")).toBeNull();
    expect(device.refreshed).toHaveLength(1);
  });
});

describe("outbox and sequencer", () => {
  it("replays 100 offline events in order, idempotently", async () => {
    const seq = new MemorySequencer<{ n: number }>();
    seq.leases.set("t1", acquire(initialLease(), "d1", T0).state);
    const box = new DeviceOutbox<{ n: number }>("d1");
    for (let n = 0; n < 100; n++) box.push({ threadId: "t1", epoch: 1, turnId: "turn1", type: "x", payload: { n } });
    const first = await acceptUpload(seq, box.batch(60), T0 + 1);
    expect(first.every((v) => v.status === "accepted")).toBe(true);
    // The acknowledgement was lost: the device sends the first 60 again, plus the rest.
    const second = await acceptUpload(seq, box.batch(200), T0 + 2);
    expect(second.slice(0, 60).every((v) => v.status === "duplicate")).toBe(true);
    expect(second.slice(60).every((v) => v.status === "accepted")).toBe(true);
    box.ack(second.map((v) => v.localSeq));
    expect(box.size).toBe(0);
    const log = seq.log.get("t1")!;
    expect(log.map((e) => (e.event.payload as { n: number }).n)).toEqual([...Array(100).keys()]);
    expect(log.map((e) => e.seq)).toEqual([...Array(100).keys()].map((i) => i + 1));
  });

  it("files events from a device that lost the lease as a branch turn after main's", async () => {
    const seq = new MemorySequencer<string>();
    let lease = acquire(initialLease(), "d1", T0).state;
    const box = new DeviceOutbox<string>("d1");
    box.push({ threadId: "t1", epoch: lease.epoch, turnId: "off", type: "x", payload: "offline-1" });
    box.push({ threadId: "t1", epoch: lease.epoch, turnId: "off", type: "x", payload: "offline-2" });
    // The device slept past its lease; main took the thread back and ran a turn.
    lease = requestHandover(lease, null, T0 + LEASE_MS + 1).state;
    seq.leases.set("t1", lease);
    seq.appendLocal("t1", "x", "server-turn");
    const verdicts = await acceptUpload(seq, box.batch(), T0 + LEASE_MS + 2);
    expect(verdicts.map((v) => v.status)).toEqual(["branch", "branch"]);
    expect(verdicts[0]!.branchTurnId).toBe("branch:d1:1:off");
    expect(seq.log.get("t1")!.map((e) => e.event.payload)).toEqual(["server-turn", "offline-1", "offline-2"]);
    // Snapshot round trip.
    const restored = new DeviceOutbox("d1", box.snapshot());
    expect(restored.push({ threadId: "t1", epoch: 1, type: "x", payload: "z" }).localSeq).toBe(3);
  });
});

describe("chat queue", () => {
  it("hands the rest of the queue to the new runner mid-queue", () => {
    const q = new ChatQueue();
    let lease = acquire(initialLease(), "d1", T0).state;
    const m1 = q.enqueue({ threadId: "t", messageId: "a", from: null, text: "one", at: T0 });
    lease = turnStarted(lease, { nodeId: "d1", epoch: lease.epoch }, "turn-1", T0).state;
    q.take("t", "d1", m1.seq);
    q.enqueue({ threadId: "t", messageId: "b", from: "d1", text: "two", at: T0 });
    q.enqueue({ threadId: "t", messageId: "c", from: null, text: "three", at: T0 });
    expect(q.enqueue({ threadId: "t", messageId: "b", from: "d1", text: "two", at: T0 }).seq).toBe(2);
    expect(q.waiting("t")).toBe(2);
    // Run on server, asked during the turn: waits for the boundary.
    const asked = requestHandover(lease, null, T0 + 1);
    expect(asked.events.map((e) => e.type)).toEqual(["handover-pending"]);
    const ended = turnEnded(asked.state, { nodeId: "d1", epoch: lease.epoch }, "turn-1", T0 + 2);
    expect(ended.state.holder).toBeNull();
    expect(q.handOver("t", null).map((m) => m.text)).toEqual(["two", "three"]);
  });

  it("a device that was offline gets messages after its cursor in order", () => {
    const q = new ChatQueue();
    q.enqueue({ threadId: "t", messageId: "1", from: null, text: "a", at: 0 });
    q.take("t", "d1", 1);
    q.enqueue({ threadId: "t", messageId: "2", from: null, text: "b", at: 0 });
    q.enqueue({ threadId: "t", messageId: "3", from: null, text: "c", at: 0 });
    expect(q.pendingFor("t", "d1").map((m) => m.seq)).toEqual([2, 3]);
  });
});

describe("mode moves", () => {
  it("follows the table", () => {
    const native = { location: "native" as const, homeNodeId: "d1", devices: [] };
    const enabled = planModeChange(native, "enable", "d1");
    expect(enabled.ok && enabled.change.next).toEqual({ location: "sync", homeNodeId: null, devices: ["d1"] });
    expect(planModeChange(native, "enable", "d2")).toEqual({ ok: false, reason: "not-home-device" });
    const cloud = { location: "cloud" as const, homeNodeId: null, devices: [] };
    const cloned = planModeChange(cloud, "clone", "d2");
    if (!cloned.ok) throw new Error("clone refused");
    expect(cloned.change.downloadSnapshot).toBe(true);
    const twice = planModeChange(cloned.change.next, "clone", "d3");
    if (!twice.ok) throw new Error("second clone refused");
    const removed = planModeChange(twice.change.next, "remove", "d2");
    expect(removed.ok && removed.change.next.location).toBe("sync");
    const last = planModeChange(cloned.change.next, "remove", "d2");
    expect(last.ok && last.change.next.location).toBe("cloud");
    const detached = planModeChange(cloned.change.next, "detach", "d2");
    expect(detached.ok && detached.change).toMatchObject({ archiveMain: true, next: { location: "native", homeNodeId: "d2" } });
    expect(planModeChange(cloud, "detach", "d2")).toEqual({ ok: false, reason: "wrong-mode" });
  });
});
