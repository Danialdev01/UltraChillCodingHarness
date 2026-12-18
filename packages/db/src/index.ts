import { drizzle } from "drizzle-orm/postgres-js";
import { DrizzleQueryError } from "drizzle-orm";
import { PgPreparedQuery } from "drizzle-orm/pg-core";
import postgres from "postgres";
import * as schema from "./schema.js";
import { databaseDriver } from "./driver.js";

export * from "./schema.js";
export { schema };
export { migrationsFolder, runMigrations } from "./bootstrap.js";
export { databaseDriver, type DatabaseDriver } from "./driver.js";

export type Database = ReturnType<typeof createDatabase>;

/**
 * The transaction handle passed to `db.transaction(...)`. Exported so callers
 * can type projection callbacks without re-deriving it through conditional
 * types at every use site.
 */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Pool settings shared by both clients. Idle connections are closed after a
 * minute and every connection is recycled after half an hour, so a quiet
 * server does not hold Postgres slots it is not using and a connection never
 * outlives a failover or a proxy's own idle cut-off by much.
 */
const POOL = { idle_timeout: 60, max_lifetime: 30 * 60, onnotice: () => {} } as const;

/** Connections a client opens unless told otherwise (the server's `DB_POOL_MAX`). */
export const DEFAULT_POOL_MAX = 20;

export interface PoolOptions {
  /** Connections this client may open: what anything running queries side by side must stay under. */
  max?: number;
}

/**
 * Drizzle wraps a failed query's error in one whose message lists every
 * parameter -- password hashes and tokens among them -- which a log line, an
 * event or a reply would then carry; and it hides the driver's `code`, which
 * is how a unique conflict is told from a failure. The driver's own error is
 * thrown instead, as it was before drizzle 0.44.
 */
interface Cached {
  queryWithCache(query: string, params: unknown[], run: () => Promise<unknown>): Promise<unknown>;
}
const prepared = PgPreparedQuery.prototype as unknown as Cached;
const queryWithCache = prepared.queryWithCache;

/** Told about every query Drizzle runs: its SQL (no parameters), how long it took, and whether it succeeded. */
export type QueryObserver = (sql: string, seconds: number, ok: boolean) => void;
let observer: QueryObserver | null = null;

/**
 * Times every Drizzle query from here on (the server's `db_query_seconds`),
 * or stops with null. Queries sent through postgres.js directly are not seen.
 */
export function setQueryObserver(next: QueryObserver | null): void {
  observer = next;
}

prepared.queryWithCache = async function (this: Cached, ...args) {
  const watching = observer;
  const started = watching ? performance.now() : 0;
  let ok = false;
  try {
    const result = await queryWithCache.apply(this, args);
    ok = true;
    return result;
  } catch (error) {
    throw error instanceof DrizzleQueryError && error.cause ? error.cause : error;
  } finally {
    if (watching) {
      try {
        watching(args[0], (performance.now() - started) / 1000, ok);
      } catch {
        // A metric must never fail the query it measured.
      }
    }
  }
};

export function createDatabase(url: string, { max = DEFAULT_POOL_MAX }: PoolOptions = {}) {
  const sql = postgres(url, { ...POOL, max });
  return drizzle(sql, { schema });
}

/**
 * The database `DATABASE_DRIVER` asks for: postgres.js against a server by
 * default, or the process's shared PGlite at `url` with `pglite` (where the
 * pool size means nothing: PGlite is one connection). PGlite is imported
 * only here, so a Postgres deployment never loads it.
 */
export async function openDatabase(url: string, options: PoolOptions = {}): Promise<Database> {
  if (databaseDriver() === "pglite") {
    const { createPgliteDatabase } = await import("./pglite.js");
    return createPgliteDatabase(url);
  }
  return createDatabase(url, options);
}
