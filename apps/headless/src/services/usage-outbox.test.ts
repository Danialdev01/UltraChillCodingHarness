import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceUsageRow, UsageDay, UsageDayModel } from "@ucch/protocol";
import { projectKeyOf, rollUpUsageDays, UsageOutbox, UsageUploader } from "./usage-outbox.js";

const figures = (requests: number, model: string | null): UsageDayModel => ({
  model, requests, inputTokens: 10 * requests, outputTokens: 5 * requests, cacheReadTokens: 1, cacheWriteTokens: 2,
  tokens: 15 * requests + 3, costUsd: 0.1 * requests, timeSpentMs: 100 * requests, failed: 0, toolCalls: 0, toolErrors: 0,
  toolResultBytes: 0, toolRawBytes: 0, capturedOutputs: 0, capturedBytes: 0,
});

function day(date: string, sessions: { id: string; projectId: string; models: UsageDayModel[] }[]): UsageDay {
  return {
    userId: "u", day: date, complete: false,
    totals: { ...figures(0, null), sessions: sessions.length, projects: 0 },
    breakdown: {
      models: [],
      projects: [{ ...figures(0, null), id: "p1", name: "Secret project", hash: "h", workspaceId: "w", workspaceName: "W", sessions: 0 }],
      sessions: sessions.map((s) => ({ ...figures(0, null), ...s, title: "t", provider: "claude", firstAt: "", lastAt: "" })),
    },
    meta: { version: 2, userEmail: null, userName: null, timeZone: "UTC", generatedAt: "" },
    updatedAt: "",
  };
}

const row = (n: number, extra: Partial<DeviceUsageRow> = {}): DeviceUsageRow => ({
  day: "2026-12-01", model: "m", projectKey: `k${n}`, projectName: null, requests: n, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, timeSpentMs: 0, sessions: 1, ...extra,
});

describe("rollUpUsageDays", () => {
  it("sums sessions per day, model and project, hashing project names by default", () => {
    const rows = rollUpUsageDays([day("2026-12-01", [
      { id: "s1", projectId: "p1", models: [figures(2, "sonnet"), figures(1, "opus")] },
      { id: "s2", projectId: "p1", models: [figures(3, "sonnet")] },
      { id: "s3", projectId: "p2", models: [figures(1, null)] },
    ])], { secret: "device-secret" });
    const key = projectKeyOf("device-secret", "p1");
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).not.toBe(projectKeyOf("other-device", "p1"));
    const sonnet = rows.find((r) => r.model === "sonnet")!;
    expect(sonnet).toMatchObject({ day: "2026-12-01", projectKey: key, projectName: null, requests: 5, inputTokens: 50, outputTokens: 25, cacheReadTokens: 2, cacheWriteTokens: 4, sessions: 2 });
    expect(sonnet.costUsd).toBeCloseTo(0.5);
    expect(rows.find((r) => r.model === "unknown")?.projectKey).toBe(projectKeyOf("device-secret", "p2"));
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain("Secret project");
  });

  it("names a project only when its owner allows it", () => {
    const rows = rollUpUsageDays([day("2026-12-01", [{ id: "s1", projectId: "p1", models: [figures(1, "m")] }])], { secret: "s", allowName: (id) => id === "p1" });
    expect(rows[0]?.projectName).toBe("Secret project");
  });
});

describe("UsageOutbox", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "usage-outbox-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uploads oldest first in batches and survives a restart", async () => {
    const file = join(dir, "outbox.json");
    const outbox = new UsageOutbox(file, { batch: 2 });
    await outbox.enqueue([row(1), row(2), row(3)]);
    const reloaded = new UsageOutbox(file, { batch: 2 });
    await reloaded.load();
    expect(reloaded.rows().map((r) => r.projectKey)).toEqual(["k1", "k2", "k3"]);
    const batches: string[][] = [];
    expect(await reloaded.flush(async (rows) => batches.push(rows.map((r) => r.projectKey)))).toBe(3);
    expect(batches).toEqual([["k1", "k2"], ["k3"]]);
    expect(reloaded.status()).toEqual({ queued: 0, bytes: 0, full: false });
    const after = new UsageOutbox(file);
    await after.load();
    expect(after.rows()).toEqual([]);
  });

  it("replaces a queued row by key and moves it to the back", async () => {
    const outbox = new UsageOutbox(join(dir, "o.json"));
    await outbox.enqueue([row(1), row(2)]);
    await outbox.enqueue([row(1, { requests: 9 })]);
    expect(outbox.rows().map((r) => [r.projectKey, r.requests])).toEqual([["k2", 2], ["k1", 9]]);
  });

  it("keeps everything after a failed batch, and resumes in order", async () => {
    const outbox = new UsageOutbox(join(dir, "o.json"), { batch: 1 });
    await outbox.enqueue([row(1), row(2), row(3)]);
    let calls = 0;
    await expect(outbox.flush(async () => {
      if (++calls === 2) throw new Error("link down");
    })).rejects.toThrow("link down");
    expect(outbox.rows().map((r) => r.projectKey)).toEqual(["k2", "k3"]);
    const sent: string[] = [];
    await outbox.flush(async (rows) => void sent.push(...rows.map((r) => r.projectKey)));
    expect(sent).toEqual(["k2", "k3"]);
  });

  it("keeps a row replaced while its old value was in flight", async () => {
    const outbox = new UsageOutbox(join(dir, "o.json"));
    await outbox.enqueue([row(1)]);
    const sent: number[] = [];
    await outbox.flush(async (rows) => {
      sent.push(...rows.map((r) => r.requests));
      if (sent.length === 1) await outbox.enqueue([row(1, { requests: 7 })]);
    });
    // The newer value went in a second batch of the same flush.
    expect(sent).toEqual([1, 7]);
    expect(outbox.rows()).toEqual([]);
  });

  it("joins a flush already running", async () => {
    const outbox = new UsageOutbox(join(dir, "o.json"));
    await outbox.enqueue([row(1)]);
    const upload = vi.fn(async () => {});
    await Promise.all([outbox.flush(upload), outbox.flush(upload)]);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("drops the oldest rows over the cap and says so until it empties", async () => {
    const changes: boolean[] = [];
    const outbox = new UsageOutbox(join(dir, "o.json"), { capBytes: 600, onChange: (s) => changes.push(s.full) });
    await outbox.enqueue(Array.from({ length: 10 }, (_, i) => row(i)));
    const kept = outbox.rows().map((r) => r.projectKey);
    expect(kept.length).toBeLessThan(10);
    expect(kept.at(-1)).toBe("k9");
    expect(outbox.status().bytes).toBeLessThanOrEqual(600);
    expect(outbox.status().full).toBe(true);
    const reloaded = new UsageOutbox(join(dir, "o.json"));
    await reloaded.load();
    expect(reloaded.status().full).toBe(true);
    await outbox.flush(async () => {});
    expect(outbox.status().full).toBe(false);
    expect(changes.at(-1)).toBe(false);
  });

  it("treats a corrupt file as empty and skips invalid rows", async () => {
    const file = join(dir, "o.json");
    await writeFile(file, "{not json");
    const a = new UsageOutbox(file);
    await a.load();
    expect(a.rows()).toEqual([]);
    await writeFile(file, JSON.stringify({ v: 1, nextSeq: 5, full: false, entries: [{ seq: 1, row: { ...row(1), day: "bad" } }, { seq: 2, row: row(2) }] }));
    const b = new UsageOutbox(file);
    await b.load();
    expect(b.rows().map((r) => r.projectKey)).toEqual(["k2"]);
    await b.enqueue([row(3)]);
    expect(JSON.parse(await readFile(file, "utf8")).entries.map((e: { seq: number }) => e.seq)).toEqual([2, 5]);
  });
});

describe("UsageUploader", () => {
  it("queues offline, retries, and uploads once the link is back", async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), "usage-up-"));
    try {
      let online = false;
      let fail = true;
      const received: DeviceUsageRow[][] = [];
      const uploader = new UsageUploader(new UsageOutbox(join(dir, "o.json")), {
        upload: () => (online ? async (rows) => {
          if (fail) throw new Error("timeout");
          received.push(rows);
        } : null),
        rollUp: { secret: "s" },
        retryMs: 1000,
      });
      await uploader.report([day("2026-12-01", [{ id: "s1", projectId: "p1", models: [figures(1, "m")] }])]);
      expect(uploader.outbox.status().queued).toBe(1);
      online = true;
      expect(await uploader.kick()).toBe(0);
      fail = false;
      await vi.advanceTimersByTimeAsync(1000);
      await uploader.kick(); // joins the retry's flush, or finds nothing left
      expect(received).toHaveLength(1);
      expect(uploader.outbox.status().queued).toBe(0);
      uploader.stop();
    } finally {
      vi.useRealTimers();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
