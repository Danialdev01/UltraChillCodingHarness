import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { UsageDay, UsageDayModel } from "../../packages/protocol/src/index.js";
import { UsageOutbox, UsageUploader } from "../../apps/headless/src/services/usage-outbox.js";
import { MemoryNativeStore, nativeHandlers } from "../../apps/server/src/nodes/native-store.js";
import type { NodeRow } from "../../apps/server/src/nodes/store.js";

/**
 * Native usage end to end (plan14 Phase 3): a device rolls up its local usage
 * records, queues them offline, survives a restart, and uploads over the
 * node-link handlers main serves. Uploading twice counts once.
 */

const m = (model: string, requests: number): UsageDayModel => ({
  model, requests, inputTokens: 100 * requests, outputTokens: 10 * requests, cacheReadTokens: 0, cacheWriteTokens: 0,
  tokens: 110 * requests, costUsd: requests, timeSpentMs: 1000 * requests, failed: 0, toolCalls: 0, toolErrors: 0,
  toolResultBytes: 0, toolRawBytes: 0, capturedOutputs: 0, capturedBytes: 0,
});

const record = (date: string, requests: number): UsageDay => ({
  userId: "local", day: date, complete: false,
  totals: { ...m("x", 0), sessions: 1, projects: 1 },
  breakdown: { models: [], projects: [], sessions: [{ ...m("x", 0), id: "s1", projectId: "p1", title: "t", provider: "claude", models: [m("sonnet", requests)], firstAt: "", lastAt: "" }] },
  meta: { version: 2, userEmail: null, userName: null, timeZone: "UTC", generatedAt: "" },
  updatedAt: "",
});

it("uploads offline usage once on reconnect, across a restart, counted once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-usage-"));
  try {
    const native = new MemoryNativeStore();
    const node = { id: "device-1", kind: "personal", ownerUserId: "alice", status: "active" } as NodeRow;
    const handlers = nativeHandlers("device-1", { nodes: { getNode: async () => node }, native });
    let online = false;
    let uploads = 0;
    const make = () => new UsageUploader(new UsageOutbox(join(dir, "usage-outbox.json")), {
      upload: () => (online ? async (rows) => {
        uploads++;
        return handlers["usage.upload"]({ rows });
      } : null),
      rollUp: { secret: "device-key" },
    });

    // Offline: the day is written three times (hourly) and the device restarts.
    const first = make();
    await first.report([record("2026-12-18", 1)]);
    await first.report([record("2026-12-18", 2), record("2026-12-19", 1)]);
    await first.report([record("2026-12-19", 4)]);
    expect(first.outbox.rows().map((r) => [r.day, r.requests])).toEqual([["2026-12-18", 2], ["2026-12-19", 4]]);
    expect(native.usage.size).toBe(0);

    const restarted = make();
    await restarted.outbox.load();
    online = true;
    expect(await restarted.kick()).toBe(2);
    expect(await native.usageByDevice("alice", "2026-12-01")).toEqual([{ nodeId: "device-1", requests: 6, tokens: 660, costUsd: 6, timeSpentMs: 6000, sessions: 2 }]);

    // A lost ack: the same roll-up is uploaded again and still counted once.
    await restarted.report([record("2026-12-19", 4)]);
    expect(uploads).toBe(2);
    await restarted.kick();
    expect((await native.usageByDevice("alice", "2026-12-01"))[0]?.requests).toBe(6);
    expect(restarted.outbox.status().queued).toBe(0);

    // A device signed out on main is refused; its rows stay queued.
    node.status = "revoked";
    await restarted.report([record("2026-12-20", 1)]);
    await restarted.kick();
    expect(restarted.outbox.status().queued).toBe(1);
    restarted.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
