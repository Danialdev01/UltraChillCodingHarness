import { z } from "zod";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";
import { failure } from "../call.js";

/**
 * The workspace's saved database connections, for Claude Code, Codex and
 * OMP: the same three tools a native turn has
 * (`packages/agent/src/tools/database.ts`), answered by the server, which
 * holds the credentials. Offered with the knowledge tools: the connections
 * are listed in the same catalog.
 *
 * `db_query` may wait on a person: a statement that may write is shown in
 * the chat for approval, so its call is let run for as long as that takes.
 */
const Connection = z.string().min(1).max(200).describe("The connection's db: ref from the catalog or db_connections (its exact name works too).");
const DatabaseName = z.string().min(1).max(64).describe("The database on that server; omit for the connection's default.");

/** How long `db_query` waits for the server: an approval can take a while. */
export const DB_QUERY_WAIT_MS = 30 * 60 * 1000;

const definitions: { name: string; description: string; readOnly: boolean; inputSchema: z.ZodRawShape }[] = [
  {
    name: "db_connections",
    readOnly: true,
    description: "List the workspace's saved database connections (MySQL, PostgreSQL) by db: ref, name, engine and default database. Credentials never leave the server.",
    inputSchema: {},
  },
  {
    name: "db_schema",
    readOnly: true,
    description:
      "Look at a connection's schema without asking: with no database, the databases on the server (or the default database's tables); with database, its tables; with table, that table's columns, keys, indexes and foreign keys.",
    inputSchema: { connection: Connection, database: DatabaseName.optional(), table: z.string().min(1).max(128).optional() },
  },
  {
    name: "db_query",
    readOnly: false,
    description:
      "Run SQL on a saved connection. Reads (SELECT, SHOW, EXPLAIN, DESCRIBE) run at once in a read-only session. Anything that may change data or structure (INSERT, UPDATE, DELETE, DDL, ...) is shown to the person, who approves or denies it in the chat; nothing runs until they do. Results: up to 200 rows per statement, 64 KB in all.",
    inputSchema: {
      response_format: z.enum(["concise", "detailed"]).optional().describe("Default concise. Detailed adds SQL and timing."),
      limit: z.number().int().min(1).max(50).optional(),
      connection: Connection,
      database: DatabaseName.optional(),
      sql: z.string().min(1).max(100_000).describe("One or more statements, separated by semicolons."),
    },
  },
];

export const databaseTools = definitions.map(({ readOnly, ...definition }) =>
  tool({
    ...definition,
    annotations: { readOnlyHint: readOnly, openWorldHint: true },
    run: async (args, ctx) => {
      const outcome = await callCollaboration(
        ctx.config,
        definition.name,
        args,
        "the workspace's databases need a UCCH turn",
        definition.name === "db_query" ? DB_QUERY_WAIT_MS : 60_000,
      );
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  }),
);
