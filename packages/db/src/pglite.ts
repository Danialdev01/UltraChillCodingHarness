import { PGlite, types, type Results, type Transaction as PgliteTx } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { fileURLToPath } from "node:url";
// For its side effect as much as the type: index.ts installs the error
// unwrapping and the query observer on Drizzle's prepared queries, which
// PGlite's prepared queries inherit, so a caller that reaches PGlite without
// index.ts (a test, a script) still gets the driver's own errors.
import "./index.js";
import type { Database } from "./index.js";
import * as schema from "./schema.js";

/**
 * PGlite, the embedded Postgres, behind the same `Database` the server uses
 * on postgres.js. Only ever loaded through a dynamic import when
 * `DATABASE_DRIVER=pglite`, so a Postgres deployment never loads the wasm.
 *
 * PGlite is one connection in one process, so every caller in the process
 * that names the same location shares one instance: the migrations at boot
 * and the application's database must see the same files (or, for
 * `memory://`, the same memory), and two instances on one folder would
 * corrupt it.
 */

const open = new Map<string, Promise<PGlite>>();

/** Where PGlite keeps its files: `memory://` as is, a `file:` URL as its path, anything else as a path. */
export function pgliteLocation(url: string): string {
  if (url === "memory://" || url.startsWith("idb://")) return url;
  if (url.startsWith("file:")) return fileURLToPath(url);
  return url;
}

/**
 * Result parsing that matches postgres.js. postgres.js leaves `bigint` as a
 * string where PGlite would make a number that loses precision past 2^53;
 * code reading `count(*)` through `db.execute` already copes with strings.
 */
const parsers = {
  [types.INT8]: (value: string) => value,
  // bigint[]
  1016: (value: string) => types.arrayParser(value, (item: string) => item, 1016),
};

/**
 * The shared PGlite for a location, opened on first use. `pg_trgm` is loaded
 * because migration 0087 creates it and the tool output search ranks with
 * `word_similarity`; PGlite ships it as a contrib extension.
 */
export function openPglite(url: string): Promise<PGlite> {
  const location = pgliteLocation(url);
  let pending = open.get(location);
  if (!pending) {
    pending = PGlite.create(location, { extensions: { pg_trgm }, parsers });
    open.set(location, pending);
    // A failed open is not remembered, so the next caller tries again.
    pending.catch(() => open.delete(location));
  }
  return pending;
}

/** Closes the shared PGlite for a location; the next open starts it again (empty, for `memory://`). */
export async function closePglite(url: string): Promise<void> {
  const location = pgliteLocation(url);
  const pending = open.get(location);
  if (!pending) return;
  open.delete(location);
  await (await pending).close();
}

/**
 * A raw query's result in postgres.js's shape: an array of rows with a
 * `count`, which is what callers of `db.execute(...)` and of an insert,
 * update or delete without `returning` read. PGlite's own `{ rows,
 * affectedRows }` stays reachable as `rows`, which Drizzle itself reads.
 */
function asRowList(result: Results<unknown>): unknown {
  const list = [...result.rows];
  Object.defineProperties(list, {
    count: { value: result.affectedRows || result.rows.length, enumerable: false },
    command: { value: result.command, enumerable: false },
    rows: { value: result.rows, enumerable: false },
  });
  return list;
}

type Queryable = Pick<PGlite, "query"> | PgliteTx;

/**
 * The client Drizzle's PGlite driver is given: PGlite, with raw results (the
 * object row mode, used for statements Drizzle does not map) in postgres.js's
 * shape. Mapped selects use the array row mode and pass through untouched.
 */
function rowListClient(pg: PGlite) {
  const wrap = (target: Queryable) => ({
    async query(query: string, params?: unknown[], options?: { rowMode?: "object" | "array" }) {
      const result = await target.query(query, params, options as never);
      return options?.rowMode === "array" ? result : asRowList(result);
    },
  });
  return {
    ...wrap(pg),
    transaction<T>(run: (tx: ReturnType<typeof wrap>) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => run(wrap(tx)));
    },
    close: () => pg.close(),
    pglite: pg,
  };
}

/**
 * A `Database` on PGlite. The type is postgres.js's so every caller works
 * unchanged; the differences callers can meet are that `$client` is not a
 * postgres.js `Sql`, and that a query on `db` made while a `db.transaction`
 * callback is running waits for that transaction to end (PGlite has one
 * connection), so a transaction callback must use its `tx` throughout or it
 * waits on itself forever.
 */
export async function createPgliteDatabase(url: string): Promise<Database> {
  const pg = await openPglite(url);
  return drizzle(rowListClient(pg) as unknown as PGlite, { schema }) as unknown as Database;
}

/** Applies pending migrations from `folder` to the shared PGlite at `url`. */
export async function migratePglite(url: string, folder: string): Promise<void> {
  const pg = await openPglite(url);
  await migrate(drizzle(rowListClient(pg) as unknown as PGlite), { migrationsFolder: folder });
}
