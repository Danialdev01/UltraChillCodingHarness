import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { openDatabase, projects, runMigrations, threads, users, workspaceMembers, workspaces, type Database } from "@ucch/db";

/**
 * A real Postgres for the run tests: a scratch database on
 * `UCCH_TEST_DATABASE_URL` (a server where it may create and drop one,
 * `postgres://user:pass@host:port/postgres`) like the other database tests,
 * else PGlite -- the embedded Postgres the desktop app runs on -- in a
 * temporary folder, so the tests run everywhere. `UCCH_TEST_DATABASE=none`
 * skips them instead.
 */
export const TEST_DATABASE_AVAILABLE = process.env.UCCH_TEST_DATABASE !== "none";

export interface TestDatabase {
  db: Database;
  close(): Promise<void>;
}

export async function openTestDatabase(): Promise<TestDatabase> {
  const admin = process.env.UCCH_TEST_DATABASE_URL;
  if (admin) {
    const name = `ucch_runs_${randomBytes(4).toString("hex")}`;
    const sql = postgres(admin, { max: 1, onnotice: () => {} });
    await sql.unsafe(`create database ${name}`);
    const url = new URL(admin);
    url.pathname = `/${name}`;
    await runMigrations(url.toString());
    const db = await openDatabase(url.toString(), { max: 8 });
    return {
      db,
      close: async () => {
        await (db as unknown as { $client?: postgres.Sql }).$client?.end();
        await sql.unsafe(`drop database if exists ${name}`);
        await sql.end();
      },
    };
  }
  const folder = await mkdtemp(join(tmpdir(), "ucch-runs-db-"));
  const previous = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = "pglite";
  try {
    await runMigrations(folder);
    const db = await openDatabase(folder);
    return {
      db,
      // PGlite holds no handle the process waits on: its folder is all there is to clean up.
      close: () => rm(folder, { recursive: true, force: true }),
    };
  } finally {
    if (previous === undefined) delete process.env.DATABASE_DRIVER;
    else process.env.DATABASE_DRIVER = previous;
  }
}

/** A person, their workspace, a project in it and a main session bound to Claude Code: what a run needs. */
export async function seedThread(db: Database, options: { provider?: string | null } = {}): Promise<{ userId: string; projectId: string; threadId: string; workspaceId: string }> {
  const tag = randomBytes(4).toString("hex");
  const [user] = await db.insert(users).values({ login: `run-${tag}` }).returning();
  const [workspace] = await db.insert(workspaces).values({ ownerUserId: user!.id, name: "W", slug: `w-${tag}`, hash: `ws${tag}0000` }).returning();
  await db.insert(workspaceMembers).values({ workspaceId: workspace!.id, userId: user!.id, role: "owner" });
  const [project] = await db.insert(projects).values({ hash: `pr${tag}0000`, workspaceId: workspace!.id, userId: user!.id, name: "p" }).returning();
  const [thread] = await db
    .insert(threads)
    .values({
      projectId: project!.id,
      hash: `th${tag}0000`,
      createdByUserId: user!.id,
      credentialUserId: user!.id,
      ...(options.provider === null ? {} : { provider: options.provider ?? "claude" }),
    })
    .returning();
  return { userId: user!.id, projectId: project!.id, threadId: thread!.id, workspaceId: workspace!.id };
}
