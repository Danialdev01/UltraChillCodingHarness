/** Run with DATABASE_URL set to a PostgreSQL database. No persistent writes.
 * pnpm exec tsx apps/server/scripts/desktop-replay.ts */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { createDatabase, openDatabase, type Database } from "@ucch/db";
import { EventStore } from "../src/eventstore.js";
import { EventBus } from "../src/bus.js";

async function measure(db: Database) {
  return db.transaction(async (tx) => {
    const thread = randomUUID();
    await tx.execute(sql`create temporary table events (
      thread_id uuid, project_id uuid, seq int, type text, created_at timestamptz, payload jsonb,
      primary key(thread_id, seq)) on commit drop`);
    await tx.execute(sql`insert into pg_temp.events
      select ${thread}::uuid, ${randomUUID()}::uuid, n, 'message', now(),
      jsonb_build_object('text', repeat('x', 512)) from generate_series(1, 10000) n`);
    const store = new EventStore(tx as unknown as Database, new EventBus());
    const timings: number[] = [];
    for (let i = 0; i < 55; i++) {
      const start = performance.now();
      const rows = await store.readThreadRaw(thread, -1, 128);
      if (i >= 5) timings.push(performance.now() - start);
      if (rows.length !== 128 || rows[0]?.seq !== 9873 || rows.at(-1)?.seq !== 10000) throw new Error("bad replay");
    }
    timings.sort((a, b) => a - b);
    return { medianMs: timings[24], p95Ms: timings[47] };
  });
}

if (!process.env.DATABASE_URL?.startsWith("postgres")) throw new Error("set DATABASE_URL to a Postgres URL");
const pg = createDatabase(process.env.DATABASE_URL, { max: 1 });
try {
  console.log("PostgreSQL", await measure(pg));
} finally {
  await pg.$client.end();
}
process.env.DATABASE_DRIVER = "pglite";
console.log("PGlite", await measure(await openDatabase("memory://")));
