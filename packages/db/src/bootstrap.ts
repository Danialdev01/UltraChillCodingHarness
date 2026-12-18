import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { databaseDriver } from "./driver.js";

/**
 * Where the migrations are: beside the sources by default; a bundled server,
 * which has no sources beside it, names the folder it shipped instead.
 */
export function migrationsFolder(): string {
  return process.env.MIGRATIONS_DIR || join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
}

/**
 * Applies pending migrations.
 *
 * Called on server boot so a fresh deployment comes up with a schema rather
 * than failing on the first query. Drizzle records applied migrations in a
 * metadata table, so this is idempotent and safe to run on every start.
 *
 * A dedicated single-use connection is opened and closed here: migrations run
 * before the application pool exists, and holding a pool open across DDL is a
 * good way to deadlock against your own queries. PGlite (`DATABASE_DRIVER=
 * pglite`) has one connection only, so it is opened here and left open for
 * the application to share.
 */
export async function runMigrations(url: string): Promise<void> {
  const folder = migrationsFolder();
  if (databaseDriver() === "pglite") {
    const { migratePglite } = await import("./pglite.js");
    await migratePglite(url, folder);
    return;
  }
  const sql = postgres(url, { max: 1 });
  try {
    await migrate(drizzle(sql), { migrationsFolder: folder });
  } finally {
    await sql.end();
  }
}
