import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { events, openDatabase, projects, runMigrations, sessionQueues, threads, users, workspaces, type Database } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { EventBus } from "./bus.js";
import { EventStore } from "./eventstore.js";
import { ENDED_KEPT_MS, sessionQueueStore } from "./session-queue-store.js";
import { SessionQueue, type SessionQueueDeps } from "./session-queue.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root: string;
let db: Database;
let userId: string;
let projectId: string;
let threadId: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-session-queue-"));
  const previous = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = "pglite";
  try {
    await runMigrations(join(root, "db"));
    db = await openDatabase(join(root, "db"));
  } finally {
    if (previous === undefined) delete process.env.DATABASE_DRIVER;
    else process.env.DATABASE_DRIVER = previous;
  }
  const [user] = await db.insert(users).values({ login: "u" }).returning();
  userId = user!.id;
  const [workspace] = await db.insert(workspaces).values({ ownerUserId: userId, name: "Home", slug: "home", hash: "ws0000000000" }).returning();
  const [project] = await db.insert(projects).values({ hash: "pr0000000000", workspaceId: workspace!.id, userId, name: "app", defaultBranch: "main" }).returning();
  projectId = project!.id;
});
afterAll(async () => {
  await (db as unknown as { $client?: { close?(): Promise<void> } }).$client?.close?.();
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await db.delete(threads);
  const [thread] = await db.insert(threads).values({ projectId, hash: `t${randomUUID().replaceAll("-", "").slice(0, 11)}`, title: "Queue", createdByUserId: userId }).returning();
  threadId = thread!.id;
});

const task = (n: number) => ({ taskId: `t${n}`, title: `Task ${n}`, text: `Plan ${n}` });

/** One server process: its bus, its queues, and turns the test ends by hand. */
function server(options: Partial<SessionQueueDeps> = {}) {
  const bus = new EventBus();
  const log = new EventStore(db, bus);
  const sent: string[] = [];
  const errors: unknown[] = [];
  const emit = (event: Record<string, unknown>) =>
    log.append({ projectId, threadId }, [{ threadId, ...event } as unknown as DomainEvent]);
  const status = (value: string) => db.update(threads).set({ status: value as never }).where(eq(threads.id, threadId));
  const queue = new SessionQueue({
    bus,
    dispatch: async (_principal, command) => {
      if (command.type !== "thread.send") throw new Error("unexpected");
      sent.push(command.text);
      await status("running");
      return { ok: true, events: await emit({ type: "user.message", text: command.text }) };
    },
    startTask: async () => null,
    onError: (error) => void errors.push(error),
    sleep: async () => {},
    store: sessionQueueStore(db),
    ...options,
  });
  const end = async (event: Record<string, unknown> = {}) => {
    await status("idle");
    await emit({ type: "agent.turn_completed", turnId: randomUUID(), stopReason: "end_turn", usage: {}, costUsd: 0, ...event });
  };
  return { queue, sent, errors, emit, status, end, states: () => queue.get(threadId)?.items.map((i) => i.state), up: async () => (await queue.load(), queue.resume()) };
}
const row = async () => (await db.select().from(sessionQueues).where(eq(sessionQueues.threadId, threadId)))[0];

/** A queue of `count` whose first task was sent, and then the server went down. */
async function cutOff(count = 2) {
  const first = server();
  first.queue.start(threadId, userId, Array.from({ length: count }, (_, i) => task(i + 1)), { provider: "claude", model: "m" });
  await vi.waitFor(() => expect(first.sent).toEqual(["Plan 1"]));
  await first.queue.freeze();
  return first;
}

describe("a session queue through a restart", () => {
  it("keeps its messages until it ends, and then only how it went", async () => {
    const { queue, end, sent, errors } = server();
    queue.start(threadId, userId, [{ ...task(1), images: [{ uploadId: "u1", name: "a.png", type: "image/png" }] }], { provider: "claude" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(await row()).toMatchObject({ status: "running", sentAfter: -1, messages: { t1: { text: "Plan 1", images: [{ uploadId: "u1" }] } } });
    await end();
    await vi.waitFor(async () => expect(await row()).toMatchObject({ status: "done", messages: null, items: [{ state: "done" }] }));
    expect(errors).toEqual([]);
    // Shown after a restart too, but not carried on; cleared for good by the next stop.
    const next = server();
    expect(await next.up()).toBe(0);
    expect(next.queue.get(threadId)?.status).toBe("done");
    expect(next.queue.stop(threadId)).toBeNull();
    await vi.waitFor(async () => expect(await row()).toBeUndefined());
  });

  it("forgets a queue that ended long ago", async () => {
    await db.insert(sessionQueues).values({ threadId, status: "done", items: [], agent: { provider: "claude" }, startedByUserId: userId, startedAt: new Date(0), endedAt: new Date(Date.now() - ENDED_KEPT_MS - 1_000) });
    const next = server();
    await next.up();
    expect(next.queue.get(threadId)).toBeNull();
    expect(await row()).toBeUndefined();
  });

  it("does not take a turn the shutdown cut off for a cancelled one", async () => {
    const first = await cutOff();
    await first.end({ stopReason: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await row()).toMatchObject({ status: "running", items: [{ state: "running" }, { state: "waiting" }] });
    expect(first.sent).toEqual(["Plan 1"]);
  });

  it("waits for the turn that carries the interrupted one on, and sends nothing twice", async () => {
    const first = await cutOff();
    await first.end({ stopReason: "interrupted" });
    await db.update(threads).set({ scheduledResume: { resumeId: randomUUID() } as never }).where(eq(threads.id, threadId));
    const next = server();
    expect(await next.up()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(next.states()).toEqual(["running", "waiting"]);
    await db.update(threads).set({ scheduledResume: null, status: "running" }).where(eq(threads.id, threadId));
    await next.emit({ type: "user.message", text: "Carry on" });
    await next.end();
    await vi.waitFor(() => expect(next.sent).toEqual(["Plan 2"]));
    await next.end();
    await vi.waitFor(() => expect(next.queue.get(threadId)?.status).toBe("done"));
    expect(next.states()).toEqual(["done", "done"]);
  });

  it("uses the result of a turn that ended while the server was going down", async () => {
    const first = await cutOff(3);
    await first.end();
    const next = server();
    await next.up();
    await vi.waitFor(() => expect(next.sent).toEqual(["Plan 2"]));
    // The failure count comes along: a failure before the restart and one after are two in a row.
    await next.status("idle");
    await next.emit({ type: "agent.turn_failed", turnId: randomUUID(), error: "boom" });
    await vi.waitFor(() => expect(next.sent).toEqual(["Plan 2", "Plan 3"]));
    await next.queue.freeze();
    const last = server();
    await last.status("idle");
    await last.emit({ type: "agent.turn_failed", turnId: randomUUID(), error: "boom" });
    await last.up();
    await vi.waitFor(() => expect(last.queue.get(threadId)).toMatchObject({ status: "failed", reason: "2 tasks failed in a row" }));
  });

  it("sends a message that never went, and one whose turn never opened", async () => {
    const first = server({ dispatch: () => new Promise(() => {}) });
    first.queue.start(threadId, userId, [task(1)], { provider: "claude" });
    await vi.waitFor(async () => expect((await row())?.sentAfter).toBe(-1));
    await first.queue.freeze();

    const second = server();
    await second.up();
    await vi.waitFor(() => expect(second.sent).toEqual(["Plan 1"]));
    await second.queue.freeze();
    await second.status("idle");
    await second.emit({ type: "turn.dequeued", reason: "restart" });

    const third = server();
    await third.up();
    await vi.waitFor(() => expect(third.sent).toEqual(["Plan 1"]));
    await third.end();
    await vi.waitFor(() => expect(third.queue.get(threadId)?.status).toBe("done"));
  });

  it("fails a task whose turn nothing carries on, and goes on with the next", async () => {
    const first = await cutOff();
    await first.end({ stopReason: "interrupted" });
    const next = server();
    await next.up();
    await vi.waitFor(() => expect(next.sent).toEqual(["Plan 2"]));
    expect(next.queue.get(threadId)!.items[0]).toMatchObject({ state: "failed", error: expect.stringContaining("restarted") });
  });

  it("still stops after the current task when it was asked to before the restart", async () => {
    const first = server();
    first.queue.start(threadId, userId, [task(1), task(2)], { provider: "claude" });
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.queue.stop(threadId);
    await first.queue.freeze();
    await first.end();
    const next = server();
    await next.up();
    await vi.waitFor(() => expect(next.queue.get(threadId)?.status).toBe("stopped"));
    expect(next.states()).toEqual(["done", "skipped"]);
    expect(next.sent).toEqual([]);
  });

  it("leaves out a task that is not Planned any more, and ends when its starter lost access", async () => {
    const first = await cutOff(3);
    await first.end();
    const next = server({ recheck: async (_thread, taskId) => (taskId === "t2" ? { skip: "the task was deleted" } : null) });
    await next.up();
    await vi.waitFor(() => expect(next.sent).toEqual(["Plan 3"]));
    expect(next.queue.get(threadId)!.items[1]).toMatchObject({ state: "skipped", error: "the task was deleted" });
    await next.queue.freeze();
    await next.end();

    await db.delete(threads);
    await db.insert(threads).values({ id: threadId, projectId, hash: "t00000000000", title: "Queue", createdByUserId: userId });
    const again = await cutOff();
    await again.end();
    const refused = server({ recheck: async () => ({ stop: "no access" }) });
    await refused.up();
    await vi.waitFor(() => expect(refused.queue.get(threadId)).toMatchObject({ status: "failed", reason: "no access" }));
    expect(refused.sent).toEqual([]);
  });
});
