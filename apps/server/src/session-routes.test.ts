import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { threads, turns, users } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";
import { applyProjection } from "./engine.js";
import { listWorkspaceSessions, registerSessionRoutes } from "./session-routes.js";

const usage = (n: number) => ({ inputTokens: n, outputTokens: n, cacheReadInputTokens: n, cacheCreationInputTokens: n });

describe.skipIf(!TEST_DATABASE_AVAILABLE)("GET /api/workspaces/:id/sessions/:threadId/usage", () => {
  let test: TestDatabase;
  const app = Fastify();
  let mine: Awaited<ReturnType<typeof seedThread>>;
  let other: Awaited<ReturnType<typeof seedThread>>;

  beforeAll(async () => {
    test = await openTestDatabase();
    mine = await seedThread(test.db);
    other = await seedThread(test.db);
    registerSessionRoutes(app, {
      db: test.db,
      principal: async () => ({ userId: mine.userId }),
      canView: async (id) => id === mine.workspaceId,
    });
  }, 120_000);
  afterAll(async () => {
    await app.close();
    await test?.close();
  });

  const read = (workspaceId: string, threadId: string) => app.inject(`/api/workspaces/${workspaceId}/sessions/${threadId}/usage`);

  it("adds up every turn, its subagents' at any depth too, and no other session's", async () => {
    expect((await read(mine.workspaceId, mine.threadId)).json()).toEqual({ tokens: 0 });
    const child = randomUUID();
    const grandchild = randomUUID();
    await test.db.insert(threads).values({ id: child, projectId: mine.projectId, hash: "childthread1", parentThreadId: mine.threadId });
    await test.db.insert(threads).values({ id: grandchild, projectId: mine.projectId, hash: "childthread2", parentThreadId: child });
    await test.db.insert(turns).values([
      { threadId: mine.threadId, seq: 0, usage: usage(100) },
      { threadId: mine.threadId, seq: 1, usage: usage(10), error: "cut off" },
      // Under way: its usage is not known yet.
      { threadId: mine.threadId, seq: 2 },
      { threadId: child, seq: 0, usage: usage(1_000) },
      { threadId: grandchild, seq: 0, usage: usage(10_000) },
      { threadId: other.threadId, seq: 0, usage: usage(7) },
    ]);
    expect((await read(mine.workspaceId, mine.threadId)).json()).toEqual({ tokens: 4 * 11_110 });
  });

  it("does not say anything about a session of another workspace", async () => {
    expect((await read(mine.workspaceId, other.threadId)).statusCode).toBe(404);
    expect((await read(other.workspaceId, other.threadId)).statusCode).toBe(404);
    expect((await read(mine.workspaceId, "nope")).statusCode).toBe(404);
  });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("a session that waits for its person", () => {
  let test: TestDatabase;
  beforeAll(async () => {
    test = await openTestDatabase();
  }, 120_000);
  afterAll(() => test?.close());

  it("is listed as awaiting from the question to the answer, unless it was put away", async () => {
    const { workspaceId, threadId } = await seedThread(test.db);
    const turnId = randomUUID();
    const awaiting = async () => (await listWorkspaceSessions(test.db, workspaceId, { archived: true })).sessions[0]!.awaiting;
    const project = (...events: DomainEvent[]) => test.db.transaction((tx) => applyProjection(tx, events, null));
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };

    await project({ type: "user.message", threadId, text: "plan it", plan: "draft" }, { type: "turn.started", threadId, turnId });
    expect(await awaiting()).toBe(false);
    await project({ type: "agent.permission_requested", threadId, turnId, requestId: "r", toolUseId: null, toolName: "Bash", input: {}, description: null });
    expect(await awaiting()).toBe(true);
    await project({ type: "agent.permission_resolved", threadId, turnId, requestId: "r", behavior: "allow" });
    expect(await awaiting()).toBe(false);

    // Still writing its plan: not asked yet.
    await project({ type: "agent.message", threadId, turnId, content: [{ type: "text", text: "<proposed_plan>Do it</proposed_plan>" }] });
    expect(await awaiting()).toBe(false);
    await project({ type: "agent.turn_completed", threadId, turnId, stopReason: "end_turn", usage, costUsd: 0 });
    expect(await awaiting()).toBe(true);

    await test.db.update(threads).set({ settleState: "settled" }).where(eq(threads.id, threadId));
    expect(await awaiting()).toBe(false);
    await test.db.update(threads).set({ settleState: null, archivedAt: new Date() }).where(eq(threads.id, threadId));
    expect(await awaiting()).toBe(false);
    await test.db.update(threads).set({ archivedAt: null }).where(eq(threads.id, threadId));
    expect(await awaiting()).toBe(true);

    await project({ type: "user.message", threadId, text: "run it", plan: "run" });
    expect(await awaiting()).toBe(false);
  });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("the sidebar's saved tab", () => {
  let test: TestDatabase;
  let userId: string;
  const app = Fastify();
  const url = "/api/account/sidebar-mode";
  beforeAll(async () => {
    test = await openTestDatabase();
    userId = (await seedThread(test.db)).userId;
    registerSessionRoutes(app, { db: test.db, principal: async () => ({ userId }), canView: async () => true });
  }, 120_000);
  afterAll(async () => {
    await app.close();
    await test?.close();
  });
  const save = (mode: unknown) => app.inject({ method: "PUT", url, payload: { mode } });
  const read = async () => (await app.inject(url)).json();

  it("opens as Sessions when it was Projects, the tab Orchestrator replaced", async () => {
    await test.db.update(users).set({ sidebarMode: "projects" }).where(eq(users.id, userId));
    expect(await read()).toEqual({ mode: "sessions" });
    // A page loaded before the change still saves the old name.
    expect((await save("projects")).json()).toEqual({ mode: "sessions" });
  });

  it("keeps Orchestrator, and refuses a tab there is not", async () => {
    expect((await save("orchestrator")).json()).toEqual({ mode: "orchestrator" });
    expect((await save("tasks")).statusCode).toBe(400);
    expect(await read()).toEqual({ mode: "orchestrator" });
  });
});
