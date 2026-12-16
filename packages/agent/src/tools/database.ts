import { z } from "zod/v4";
import { defineTool } from "../tool.js";

/**
 * The workspace's saved database connections, as tools. The server holds
 * the credentials and does the work (`ToolContext.database`); the agent
 * names a connection by its `db:` ref from the catalog.
 *
 * `db_query` is marked `read` for the generic gate on purpose: the server
 * decides itself -- reads run at once, read-only; a statement that may
 * write always waits for a person, whatever the session's permission mode
 * or "allow all".
 */

const Connection = z.string().min(1).max(200).describe("The connection's db: ref from the catalog or db_connections (its exact name works too).");
const DatabaseName = z.string().min(1).max(64).describe("The database on that server; omit for the connection's default.");

export const DB_TOOL_NAMES: readonly string[] = ["db_connections", "db_schema", "db_query"];

export const dbConnections = defineTool({
  name: "db_connections",
  description: "List the workspace's saved database connections (MySQL, PostgreSQL) by db: ref, name, engine and default database. Credentials never leave the server.",
  permission: "read",
  inputSchema: z.strictObject({}),
  run: (args, ctx) => ctx.database!("db_connections", args, ctx),
});

export const dbSchema = defineTool({
  name: "db_schema",
  description:
    "Look at a connection's schema without asking: with no database, the databases on the server (or the default database's tables); with database, its tables; with table, that table's columns, keys, indexes and foreign keys.",
  permission: "read",
  inputSchema: z.strictObject({
    connection: Connection,
    database: DatabaseName.nullable(),
    table: z.string().min(1).max(128).nullable(),
  }),
  run: (args, ctx) => ctx.database!("db_schema", args, ctx),
});

export const dbQuery = defineTool({
  name: "db_query",
  description:
    "Run SQL on a saved connection. Reads (SELECT, SHOW, EXPLAIN, DESCRIBE) run at once in a read-only session. Anything that may change data or structure (INSERT, UPDATE, DELETE, DDL, ...) is shown to the person, who approves or denies it; nothing runs until they do. Results: up to 200 rows per statement, 64 KB in all.",
  permission: "read",
  inputSchema: z.strictObject({
    response_format: z.enum(["concise", "detailed"]).nullable().describe("Default concise. Detailed adds SQL and timing."),
    connection: Connection,
    database: DatabaseName.nullable(),
    limit: z.number().int().positive().nullable().describe("Maximum rows to display inline, up to 50."),
    sql: z.string().min(1).max(100_000).describe("One or more statements, separated by semicolons."),
  }),
  run: (args, ctx) => ctx.database!("db_query", args, ctx),
});

export const databaseTools = [dbConnections, dbSchema, dbQuery];
