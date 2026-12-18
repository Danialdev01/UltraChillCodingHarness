import { readdirSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolder } from "./bootstrap.js";
import { databaseDriver } from "./driver.js";
import type { Database } from "./index.js";
import { closePglite, createPgliteDatabase, migratePglite } from "./pglite.js";
import { events, projects, threads, users, workspaces } from "./schema.js";

const MEMORY = "memory://";

describe("DATABASE_DRIVER", () => {
  it("is postgres unless pglite is asked for", () => {
    expect(databaseDriver({})).toBe("postgres");
    expect(databaseDriver({ DATABASE_DRIVER: "" })).toBe("postgres");
    expect(databaseDriver({ DATABASE_DRIVER: "PGlite" })).toBe("pglite");
    expect(() => databaseDriver({ DATABASE_DRIVER: "sqlite" })).toThrow(/DATABASE_DRIVER/);
  });
});

describe("every migration on PGlite", () => {
  let db: Database;
  let migrateSeconds = 0;

  beforeAll(async () => {
    const started = performance.now();
    await migratePglite(MEMORY, migrationsFolder());
    migrateSeconds = (performance.now() - started) / 1000;
    db = await createPgliteDatabase(MEMORY);
  }, 120_000);

  afterAll(() => closePglite(MEMORY));

  it("applies all of them, once", async () => {
    const files = readdirSync(migrationsFolder()).filter((name) => name.endsWith(".sql"));
    const applied = await db.execute<{ n: string }>(sql`select count(*) as n from drizzle.__drizzle_migrations`);
    expect(Number(applied[0]?.n)).toBe(files.length);
    // Idempotent, as on Postgres: nothing is applied a second time.
    await migratePglite(MEMORY, migrationsFolder());
    const again = await db.execute<{ n: string }>(sql`select count(*) as n from drizzle.__drizzle_migrations`);
    expect(again[0]?.n).toBe(applied[0]?.n);
    console.info(`PGlite: ${files.length} migrations applied to an empty database in ${migrateSeconds.toFixed(2)} s`);
  });

  it("reads and writes the core tables through Drizzle", async () => {
    const [user] = await db.insert(users).values({ email: "a@example.com", login: "a", name: "A" }).returning();
    expect(user?.id).toMatch(/^[0-9a-f-]{36}$/);
    const [workspace] = await db
      .insert(workspaces)
      .values({ slug: "w", hash: "w-hash", name: "W", ownerUserId: user!.id })
      .returning();
    const [project] = await db
      .insert(projects)
      .values({ hash: "p-hash", workspaceId: workspace!.id, userId: user!.id, name: "P" })
      .returning();
    const [thread] = await db.insert(threads).values({ projectId: project!.id, hash: "t-hash" }).returning();
    expect(thread?.title).toBe("Untitled");
    expect(thread?.status).toBe("idle");

    await db.transaction(async (tx) => {
      // The event store's per-stream lock works on PGlite's single connection.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${thread!.id}, 0))`);
      await tx.insert(events).values([
        { projectId: project!.id, threadId: thread!.id, seq: 1, type: "thread.created", payload: { type: "thread.created" } as never },
        { projectId: project!.id, threadId: thread!.id, seq: 2, type: "turn.started", payload: { type: "turn.started" } as never },
      ]);
    });

    const rows = await db
      .select({ id: events.id, seq: events.seq, payload: events.payload, createdAt: events.createdAt })
      .from(events)
      .where(and(eq(events.threadId, thread!.id)))
      .orderBy(events.seq);
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(typeof rows[0]?.id).toBe("number");
    expect(rows[0]?.payload).toEqual({ type: "thread.created" });
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);

    const joined = await db.query.threads.findFirst({ where: eq(threads.id, thread!.id) });
    expect(joined?.projectId).toBe(project!.id);
  });

  it("returns raw results in postgres.js's shape", async () => {
    const counted = await db.execute<{ n: string }>(sql`select count(*) as n from events`);
    expect(Array.isArray(counted)).toBe(true);
    // postgres.js leaves bigint as a string, and so does PGlite here.
    expect(counted[0]?.n).toBe("2");
    const updated = await db.update(threads).set({ status: "running" }).where(eq(threads.status, "idle"));
    expect((updated as unknown as { count: number }).count).toBe(1);
  });

  it("throws the driver's own error, with its code", async () => {
    const error = await db
      .insert(workspaces)
      .values({ slug: "w2", hash: "w-hash", name: "dup", ownerUserId: (await db.select().from(users))[0]!.id })
      .then(() => null, (e: unknown) => e);
    expect((error as { code?: string }).code).toBe("23505");
    expect(String((error as Error).message)).not.toMatch(/params/);
  });

  it("searches with full text and trigram similarity, as the server does", async () => {
    const [row] = await db.execute<{ similarity: number; matches: boolean }>(
      sql`select word_similarity('tset', 'a test run') as similarity, to_tsvector('simple', 'a test run') @@ websearch_to_tsquery('simple', 'test') as matches`,
    );
    expect(row?.matches).toBe(true);
    expect(row?.similarity).toBeGreaterThan(0);
  });
});
