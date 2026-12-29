import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { nodes, projects, threads, users, workspaces, type Database } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { applyProjection } from "../engine.js";
import { openTestDatabase, TEST_DATABASE_AVAILABLE, type TestDatabase } from "../runs/test-db.js";
import { DrizzleNodeStore } from "./store.js";

/** The switch of a session's move, and the fence told to its servers, against a real database (plan17 Phase 7). */
describe.skipIf(!TEST_DATABASE_AVAILABLE)("a session's server in the database", () => {
  let test: TestDatabase;
  let db: Database;
  let store: DrizzleNodeStore;
  let projectId: string;
  const thread = { id: randomUUID(), hash: "sessnabc1234" };
  const [a, b] = [randomUUID(), randomUUID()];
  const moved = (nodeId: string | null, generation: number): DomainEvent => ({ type: "thread.moved", threadId: thread.id, nodeId, generation, from: "x", to: "y", transcript: true });
  const swap = (event: DomainEvent) => db.transaction((tx) => applyProjection(tx, [event], null));

  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
    store = new DrizzleNodeStore(db);
    const [user] = await db.insert(users).values({ login: "mover" }).returning();
    const [workspace] = await db.insert(workspaces).values({ ownerUserId: user!.id, name: "W", slug: "w-move", hash: "wsmove000000" }).returning();
    await db.insert(nodes).values([a, b].map((id, i) => ({ id, name: `vps-${i}`, publicKey: `key-${i}` })));
    const [project] = await db.insert(projects).values({ hash: "prmove000000", workspaceId: workspace!.id, userId: user!.id, name: "app" }).returning();
    projectId = project!.id;
    await db.insert(threads).values({ id: thread.id, projectId, hash: thread.hash, title: "s", branch: "ucch/x", baseBranch: "main", worktreeState: "ready" });
  }, 120_000);
  afterAll(() => test?.close());

  it("switches once per generation, and never while a turn is open", async () => {
    await swap(moved(a, 2));
    expect(await store.placedSession(thread.id)).toEqual({ threadId: thread.id, projectId, hash: thread.hash, nodeId: a, generation: 2, live: true });
    await expect(swap(moved(b, 2))).rejects.toThrow(/changed while it was being moved/);
    await db.update(threads).set({ status: "running" }).where(eq(threads.id, thread.id));
    await expect(swap(moved(b, 3))).rejects.toThrow(/changed while it was being moved/);
    await db.update(threads).set({ status: "idle" }).where(eq(threads.id, thread.id));
    expect((await store.sessionPlacement(projectId, thread.hash))?.nodeId).toBe(a);
  });

  it("tells the old server the new generation for as long as its copy is there", async () => {
    await swap(moved(b, 3));
    await store.addCleanup({ scope: thread.id, nodeId: a, roots: ["x"], deleteAfter: new Date() });
    // A kept repository's scope is no id, and a deleted session's names nothing.
    await store.addCleanup({ scope: `repo-${projectId}`, nodeId: a, roots: ["y"], deleteAfter: new Date() });
    await store.addCleanup({ scope: randomUUID(), nodeId: a, roots: ["z"], deleteAfter: new Date() });
    expect(await store.placementsOn(a)).toEqual([{ workspaceId: thread.id, role: "secondary", generation: 3 }]);
    expect(await store.placementsOn(b)).toEqual([{ workspaceId: thread.id, role: "primary", generation: 3 }]);
    // Back there: it is the session's own server again, whatever cleanup is still noted.
    await swap(moved(a, 4));
    expect(await store.placementsOn(a)).toEqual([{ workspaceId: thread.id, role: "primary", generation: 4 }]);
    await swap(moved(null, 5));
    expect(await store.placementsOn(a)).toEqual([{ workspaceId: thread.id, role: "secondary", generation: 5 }]);
  });
});
