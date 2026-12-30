import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { projectTasks, threads, type Database } from "@ucch/db";
import type { TaskStage } from "@ucch/protocol";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";
import { SettledTasks } from "./settled-tasks.js";
import { TasksService } from "./tasks.js";

describe.skipIf(!TEST_DATABASE_AVAILABLE)("tasks of a settled session", () => {
  let test: TestDatabase;
  let db: Database;
  let tasks: TasksService;
  let settled: SettledTasks;
  let seed: Awaited<ReturnType<typeof seedThread>>;
  let other: Awaited<ReturnType<typeof seedThread>>;
  const cancel = vi.fn();
  const announce = vi.fn(async () => {});
  const onError = vi.fn();

  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
    tasks = new TasksService(db);
    settled = new SettledTasks({ tasks, cancel, announce, onError });
    other = await seedThread(db);
  }, 120_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    announce.mockResolvedValue(undefined);
    await db.delete(projectTasks);
    seed = await seedThread(db);
  });

  afterAll(() => test?.close());

  const task = async (stage: TaskStage, threadId: string | null = seed.threadId) => {
    const made = await tasks.create(seed.userId, { title: stage, workspaceId: seed.workspaceId, projectId: seed.projectId });
    await tasks.move(made.id, stage);
    await tasks.progress(made.id, { threadId });
    return made.id;
  };
  const stageOf = async (id: string) => (await tasks.get(id))?.stage;

  it("moves the ones it started to Done, and leaves the rest", async () => {
    const working = await task("in_progress");
    const review = await task("in_review");
    const planned = await task("planned");
    const canceled = await task("canceled");
    const elsewhere = await task("in_progress", other.threadId);
    await tasks.progress(review, { status: "running" });

    await settled.settled(seed.threadId);

    expect(await tasks.get(working)).toMatchObject({ stage: "done", status: "idle" });
    expect(await tasks.get(review)).toMatchObject({ stage: "done", status: "idle" });
    const [row] = await db.select().from(projectTasks).where(eq(projectTasks.id, working));
    expect(row?.completedAt).toBeInstanceOf(Date);
    expect(await stageOf(planned)).toBe("planned");
    expect(await stageOf(canceled)).toBe("canceled");
    expect(await stageOf(elsewhere)).toBe("in_progress");
    expect(cancel.mock.calls.flat().sort()).toEqual([working, review].sort());
    expect(announce).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("still finds them when the settle deletes the session", async () => {
    const id = await task("in_progress");
    const finish = await settled.removing(seed.threadId);
    expect(await stageOf(id)).toBe("in_progress");
    await db.delete(threads).where(eq(threads.id, seed.threadId));
    await finish();
    expect(await tasks.get(id)).toMatchObject({ stage: "done", threadId: null });
  });

  it("catches up at start, but not on a task put back after the settle", async () => {
    const missed = await task("in_review");
    const active = await task("in_progress", other.threadId);
    await db.update(threads).set({ settleState: "settled", settledAt: new Date(Date.now() + 5) }).where(eq(threads.id, seed.threadId));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const putBack = await task("in_progress");

    await settled.catchUp();
    expect(await stageOf(missed)).toBe("done");
    expect(await stageOf(putBack)).toBe("in_progress");
    expect(await stageOf(active)).toBe("in_progress");
  });

  it("carries on past one that fails, without throwing", async () => {
    const ids = [await task("in_progress"), await task("in_progress")];
    announce.mockRejectedValueOnce(new Error("no"));
    await settled.settled(seed.threadId);
    expect(await Promise.all(ids.map(stageOf))).toEqual(["done", "done"]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
