import { and, eq, gte, sql } from "drizzle-orm";
import { deviceUsageDays, nativeProjectStubs, type Database } from "@ucch/db";
import { parseNodeParams, type DeviceUsageRow, type NativeProjectStub } from "@ucch/protocol";
import type { NodeStore } from "./store.js";

/**
 * What main keeps for people's Native projects (plan14 §4): usage roll-ups
 * per device and project stubs. Devices send both over the node link
 * (`usage.upload`, `projects.stub`, `projects.unstub`); only a personal
 * node, for its owner, is heard.
 */

export interface DeviceUsageTotal {
  nodeId: string;
  requests: number;
  tokens: number;
  costUsd: number;
  timeSpentMs: number;
  sessions: number;
}

export interface StubRow extends NativeProjectStub {
  nodeId: string;
  updatedAt: Date;
}

export interface NativeStore {
  /** Replaces each (node, day, model, project) row: a repeated upload counts once. */
  putUsage(nodeId: string, userId: string, rows: readonly DeviceUsageRow[]): Promise<number>;
  /** One person's Native usage since `sinceDay` (YYYY-MM-DD), per device. */
  usageByDevice(userId: string, sinceDay: string): Promise<DeviceUsageTotal[]>;
  putStub(nodeId: string, stub: NativeProjectStub): Promise<void>;
  removeStub(nodeId: string, projectId: string): Promise<void>;
  stubsOf(nodeIds: readonly string[]): Promise<StubRow[]>;
}

const tokensOf = (r: DeviceUsageRow) => r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;

export class DrizzleNativeStore implements NativeStore {
  constructor(private readonly db: Database) {}

  async putUsage(nodeId: string, userId: string, rows: readonly DeviceUsageRow[]) {
    if (rows.length === 0) return 0;
    const values = rows.map((r) => ({ nodeId, userId, ...r, projectName: r.projectName ?? null, updatedAt: new Date() }));
    const excluded = (column: string) => sql.raw(`excluded."${column}"`);
    await this.db
      .insert(deviceUsageDays)
      .values(values)
      .onConflictDoUpdate({
        target: [deviceUsageDays.nodeId, deviceUsageDays.day, deviceUsageDays.model, deviceUsageDays.projectKey],
        set: {
          projectName: excluded("project_name"),
          requests: excluded("requests"),
          inputTokens: excluded("input_tokens"),
          outputTokens: excluded("output_tokens"),
          cacheReadTokens: excluded("cache_read_tokens"),
          cacheWriteTokens: excluded("cache_write_tokens"),
          costUsd: excluded("cost_usd"),
          timeSpentMs: excluded("time_spent_ms"),
          sessions: excluded("sessions"),
          updatedAt: excluded("updated_at"),
        },
      });
    return rows.length;
  }

  async usageByDevice(userId: string, sinceDay: string) {
    const d = deviceUsageDays;
    const rows = await this.db
      .select({
        nodeId: d.nodeId,
        requests: sql<number>`sum(${d.requests})::float8`,
        tokens: sql<number>`sum(${d.inputTokens} + ${d.outputTokens} + ${d.cacheReadTokens} + ${d.cacheWriteTokens})::float8`,
        costUsd: sql<number>`sum(${d.costUsd})::float8`,
        timeSpentMs: sql<number>`sum(${d.timeSpentMs})::float8`,
        sessions: sql<number>`sum(${d.sessions})::float8`,
      })
      .from(d)
      .where(and(eq(d.userId, userId), gte(d.day, sinceDay)))
      .groupBy(d.nodeId);
    return rows.map((r) => ({ nodeId: r.nodeId, requests: Number(r.requests), tokens: Number(r.tokens), costUsd: Number(r.costUsd), timeSpentMs: Number(r.timeSpentMs), sessions: Number(r.sessions) }));
  }

  async putStub(nodeId: string, stub: NativeProjectStub) {
    await this.db
      .insert(nativeProjectStubs)
      .values({ nodeId, ...stub })
      .onConflictDoUpdate({ target: [nativeProjectStubs.nodeId, nativeProjectStubs.projectId], set: { name: stub.name, remoteControl: stub.remoteControl, updatedAt: new Date() } });
  }

  async removeStub(nodeId: string, projectId: string) {
    await this.db.delete(nativeProjectStubs).where(and(eq(nativeProjectStubs.nodeId, nodeId), eq(nativeProjectStubs.projectId, projectId)));
  }

  async stubsOf(nodeIds: readonly string[]) {
    if (nodeIds.length === 0) return [];
    const rows = await this.db.select().from(nativeProjectStubs).where(sql`${nativeProjectStubs.nodeId} in ${nodeIds}`);
    return rows.map((r) => ({ nodeId: r.nodeId, projectId: r.projectId, name: r.name, remoteControl: r.remoteControl, updatedAt: r.updatedAt }));
  }
}

export class MemoryNativeStore implements NativeStore {
  usage = new Map<string, DeviceUsageRow & { nodeId: string; userId: string }>();
  stubs = new Map<string, StubRow>();

  async putUsage(nodeId: string, userId: string, rows: readonly DeviceUsageRow[]) {
    for (const r of rows) this.usage.set([nodeId, r.day, r.model, r.projectKey].join("\0"), { ...r, nodeId, userId });
    return rows.length;
  }

  async usageByDevice(userId: string, sinceDay: string) {
    const totals = new Map<string, DeviceUsageTotal>();
    for (const r of this.usage.values()) {
      if (r.userId !== userId || r.day < sinceDay) continue;
      const t = totals.get(r.nodeId) ?? { nodeId: r.nodeId, requests: 0, tokens: 0, costUsd: 0, timeSpentMs: 0, sessions: 0 };
      t.requests += r.requests;
      t.tokens += tokensOf(r);
      t.costUsd += r.costUsd;
      t.timeSpentMs += r.timeSpentMs;
      t.sessions += r.sessions;
      totals.set(r.nodeId, t);
    }
    return [...totals.values()];
  }

  async putStub(nodeId: string, stub: NativeProjectStub) {
    this.stubs.set(`${nodeId}\0${stub.projectId}`, { ...stub, nodeId, updatedAt: new Date() });
  }

  async removeStub(nodeId: string, projectId: string) {
    this.stubs.delete(`${nodeId}\0${projectId}`);
  }

  async stubsOf(nodeIds: readonly string[]) {
    return [...this.stubs.values()].filter((s) => nodeIds.includes(s.nodeId));
  }
}

/** The node-link handlers a connected node gets for these methods. */
export function nativeHandlers(nodeId: string, deps: { nodes: Pick<NodeStore, "getNode">; native: NativeStore }) {
  /** The calling node's owner; refuses anything but an active personal node. */
  const owner = async (): Promise<string> => {
    const node = await deps.nodes.getNode(nodeId);
    if (!node || node.kind !== "personal" || !node.ownerUserId || node.status !== "active") throw Object.assign(new Error("only a signed-in personal device may do this"), { code: "EACCES" });
    return node.ownerUserId;
  };
  return {
    "usage.upload": async (params: unknown) => {
      const { rows } = parseNodeParams("usage.upload", params);
      return { stored: await deps.native.putUsage(nodeId, await owner(), rows) };
    },
    "projects.stub": async (params: unknown) => {
      const stub = parseNodeParams("projects.stub", params);
      await owner();
      await deps.native.putStub(nodeId, stub);
      return { ok: true };
    },
    "projects.unstub": async (params: unknown) => {
      const { projectId } = parseNodeParams("projects.unstub", params);
      await owner();
      await deps.native.removeStub(nodeId, projectId);
      return { ok: true };
    },
  };
}
