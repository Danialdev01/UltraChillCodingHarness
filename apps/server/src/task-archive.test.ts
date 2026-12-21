import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { projects, projectTasks, workspaces, type Database } from "@ucch/db";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";
import { TaskArchiver, type TaskLogLine } from "./task-archive.js";
import { TasksService } from "./tasks.js";

const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!TEST_DATABASE_AVAILABLE)("archiving done tasks", () => {
  let test: TestDatabase;
  let db: Database;
  let tasks: TasksService;
  let dir: string;
  let file: string;
  let userId: string;
  let workspaceId: string;
  let projectId: string;
  const audit = vi.fn(async () => null);
  const announce = vi.fn(async () => {});
  const onError = vi.fn();

  const archiver = (path = file) => new TaskArchiver({ tasks, file: path, audit, announce, onError });
  const lines = async (): Promise<TaskLogLine[]> =>
    (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as TaskLogLine);
  const inDays = (days: number) => new Date(Date.now() + days * DAY);

  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
    tasks = new TasksService(db);
    ({ userId, workspaceId, projectId } = await seedThread(db));
    await db.update(projects).set({ name: "Shop" }).where(eq(projects.id, projectId));
    await db.update(workspaces).set({ name: "Personal" }).where(eq(workspaces.id, workspaceId));
  }, 120_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    await db.delete(projectTasks);
    dir = await mkdtemp(join(tmpdir(), "task-archive-"));
    file = join(dir, "logs", "completed-tasks.log");
    return () => rm(dir, { recursive: true, force: true });
  });

  afterAll(() => test?.close());

  const doneTask = async (title = "Fix the cart") => {
    const task = await tasks.create(userId, { title, description: "Line one\nLine two", workspaceId, projectId });
    await tasks.move(task.id, "in_progress");
    return (await tasks.move(task.id, "done"))!;
  };

  it("waits a week, then logs the task and takes it off the board", async () => {
    const task = await doneTask();
    expect(await archiver().tick(inDays(6.9))).toBe(0);
    expect(await tasks.listWorkspace(workspaceId, userId)).toHaveLength(1);

    expect(await archiver().tick(inDays(7.1))).toBe(1);
    const [line] = await lines();
    expect(line).toMatchObject({ title: "Fix the cart", description: "Line one\nLine two", project: "Shop", workspace: "Personal", taskId: task.id });
    expect(Math.abs(Date.parse(line!.completedAt) - Date.now())).toBeLessThan(60_000);

    expect(await tasks.listWorkspace(workspaceId, userId)).toHaveLength(0);
    expect(await tasks.listMine(userId, "planned")).toHaveLength(0);
    expect(await tasks.list(projectId)).toHaveLength(0);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "task.archive", projectId }));
    expect(announce).toHaveBeenCalledWith(expect.objectContaining({ change: "deleted", taskId: task.id }), expect.anything());

    // Once only, and the row is kept.
    expect(await archiver().tick(inDays(8))).toBe(0);
    expect(await lines()).toHaveLength(1);
    expect(await tasks.get(task.id)).not.toBeNull();
  });

  it("keeps the completion time through an edit, and starts over when moved out", async () => {
    const task = await doneTask();
    await db.update(projectTasks).set({ completedAt: inDays(-8) }).where(eq(projectTasks.id, task.id));
    await tasks.update(task.id, { title: "Renamed" }, userId);
    await tasks.reorder(task.id, 5);
    const [edited] = await db.select().from(projectTasks).where(eq(projectTasks.id, task.id));
    expect(edited!.completedAt!.getTime()).toBeLessThan(inDays(-7).getTime());

    await tasks.move(task.id, "in_progress");
    expect(await archiver().tick()).toBe(0);
    await tasks.move(task.id, "done");
    expect(await archiver().tick()).toBe(0);
  });

  it("leaves the tasks on the board when the log cannot be written", async () => {
    await doneTask();
    await writeFile(join(dir, "blocked"), "");
    expect(await archiver(join(dir, "blocked", "x.log")).tick(inDays(8))).toBe(0);
    expect(onError).toHaveBeenCalledOnce();
    expect(await tasks.listWorkspace(workspaceId, userId)).toHaveLength(1);
    expect(await archiver().tick(inDays(8))).toBe(1);
  });

  it("clears a backlog larger than one batch", async () => {
    await db.insert(projectTasks).values(
      Array.from({ length: 130 }, (_, i) => ({ createdByUserId: userId, title: `T${i}`, stage: "done", completedAt: inDays(-10) })),
    );
    expect(await archiver().tick()).toBe(130);
    expect(new Set((await lines()).map((l) => l.taskId)).size).toBe(130);
  });
});
