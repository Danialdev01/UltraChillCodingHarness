/**
 * Which database the server talks to: a Postgres server through postgres.js
 * (the default, and what every deployment of main runs), or PGlite, the
 * embedded Postgres the desktop app keeps in its own data folder.
 *
 * With `pglite`, `DATABASE_URL` names where PGlite keeps its files instead of
 * a server: a `file:` URL or a plain path for a folder on disk, or
 * `memory://` for a database that lives only as long as the process.
 */
export type DatabaseDriver = "postgres" | "pglite";

export function databaseDriver(env: NodeJS.ProcessEnv = process.env): DatabaseDriver {
  const value = env.DATABASE_DRIVER?.trim().toLowerCase();
  if (!value || value === "postgres") return "postgres";
  if (value === "pglite") return "pglite";
  throw new Error(`DATABASE_DRIVER must be "postgres" or "pglite", not "${env.DATABASE_DRIVER}"`);
}
