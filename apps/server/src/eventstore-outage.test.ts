import { eq } from "drizzle-orm";
import { events, threads, type Database } from "@ucch/db";
import type { DomainEvent } from "@ucch/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "./bus.js";
import { EventStore, isConnectionError } from "./eventstore.js";
import { openTestDatabase, seedThread, TEST_DATABASE_AVAILABLE, type TestDatabase } from "./runs/test-db.js";

const lost = () => Object.assign(new Error("write CONNECTION_CLOSED db:5432"), { code: "CONNECTION_CLOSED" });

describe("isConnectionError", () => {
  it("tells a lost connection from a refused statement", () => {
    for (const code of ["CONNECTION_CLOSED", "ECONNREFUSED", "57P01", "08006"]) expect(isConnectionError({ code })).toBe(true);
    expect(isConnectionError(new Error("query failed", { cause: lost() }))).toBe(true);
    // A conflict, a bad value, this process's own closed pool, and nothing at all.
    for (const error of [{ code: "23505" }, { code: "22P02" }, { code: "CONNECTION_ENDED" }, new Error("x"), null]) expect(isConnectionError(error)).toBe(false);
  });
});

describe.skipIf(!TEST_DATABASE_AVAILABLE)("an append while the database is away", () => {
  let test: TestDatabase;
  let ids: { threadId: string; projectId: string };
  /** What the next transactions meet: refused before anything ran, or committed with the answer lost. */
  let faults: ("refused" | "answer_lost")[] = [];
  let away = false;
  let db: Database;
  beforeAll(async () => {
    test = await openTestDatabase();
    db = new Proxy(test.db, {
      get(target, property) {
        if (property === "transaction") {
          return async (work: Parameters<Database["transaction"]>[0]) => {
            const fault = faults.shift();
            if (away || fault === "refused") throw lost();
            const result = await target.transaction(work);
            if (fault === "answer_lost") throw lost();
            return result;
          };
        }
        const value = (target as unknown as Record<PropertyKey, unknown>)[property];
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }, 180_000);
  beforeEach(async () => {
    ids = await seedThread(test.db);
    faults = [];
    away = false;
  });
  afterAll(async () => {
    await test?.close();
  });

  const say = (text: string): DomainEvent => ({ type: "user.message", threadId: ids.threadId, text });
  const saved = async () =>
    (await test.db.select().from(events).where(eq(events.threadId, ids.threadId)).orderBy(events.seq)).map((row) => [row.seq, (row.payload as { text: string }).text]);

  it("is written once it is back, and told to subscribers once", async () => {
    const bus = new EventBus();
    const heard: number[] = [];
    bus.subscribe({ name: "thread", threadId: ids.threadId }, ({ seq }) => void heard.push(seq!));
    faults = ["refused", "refused"];
    const stored = await new EventStore(db, bus).append(ids, [say("one"), say("two")]);
    expect(stored.map((row) => row.seq)).toEqual([0, 1]);
    expect(await saved()).toEqual([[0, "one"], [1, "two"]]);
    expect(heard).toEqual([0, 1]);
  });

  it("is not written twice when only the answer was lost", async () => {
    const store = new EventStore(db, new EventBus());
    await store.append(ids, [say("before")]);
    let projected = 0;
    faults = ["answer_lost"];
    const stored = await store.append(ids, [say("one"), { ...say("two"), mode: undefined } as DomainEvent], async () => void projected++);
    expect(stored.map((row) => row.seq)).toEqual([1, 2]);
    expect(await saved()).toEqual([[0, "before"], [1, "one"], [2, "two"]]);
    expect(projected).toBe(1);
  });

  it("keeps the order of what came while it was away", async () => {
    const store = new EventStore(db, new EventBus());
    away = true;
    const first = store.append(ids, [say("one")]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = store.append(ids, [say("two")]);
    setTimeout(() => (away = false), 300);
    await Promise.all([first, second]);
    expect(await saved()).toEqual([[0, "one"], [1, "two"]]);
  });

  it("gives up after its time, and at once on any other error", async () => {
    away = true;
    await expect(new EventStore(db, new EventBus(), { reconnectMs: 400 }).append(ids, [say("one")])).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
    away = false;
    let calls = 0;
    await expect(new EventStore(db, new EventBus()).append(ids, [say("one")], async () => {
      calls++;
      throw new Error("already has a turn");
    })).rejects.toThrow("already has a turn");
    expect(calls).toBe(1);
    expect(await saved()).toEqual([]);
    expect((await test.db.select().from(threads).where(eq(threads.id, ids.threadId))).length).toBe(1);
  });
});
