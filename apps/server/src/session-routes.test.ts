import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { threads, turns } from "@ucch/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";
import { registerSessionRoutes } from "./session-routes.js";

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
