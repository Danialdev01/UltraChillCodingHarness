import { and, asc, eq, like } from "drizzle-orm";
import { databaseConnections, projects, threads, type Database, type DatabaseConnection } from "@ucch/db";
import { pageOutput } from "./agent-database-output.js";
import type { OutputStore, ToolResult } from "@ucch/agent";
import type { AccountArea, Cell, DatabaseEngine, StatementResult, WorkspacePermission } from "@ucch/protocol";
import { decryptSecret } from "./crypto.js";
import type { DbAdapter, DbTarget } from "./db-manager/index.js";
import { classifySql } from "./db-manager/sql-classify.js";

/**
 * The workspace's saved database connections, for agents.
 *
 * The agent never holds a credential: it names a connection by its ref
 * (`db:<id>`, from the catalog or `db_connections`), and the server opens it
 * with the password stored in the Database connections section. Schema
 * lookups and reads run at once -- reads in a read-only session, so the
 * database itself refuses a write the classifier missed. Anything that may
 * write waits for a person's approval (`approve`), shown in the chat as the
 * same card a tool permission is.
 */

export const DB_REF_PREFIX = "db:";
export const dbRef = (id: string) => `${DB_REF_PREFIX}${id.slice(0, 8)}`;

/** Rows kept per statement, and the size of a whole answer. */
export const DB_MAX_ROWS = 200;
export const DB_MAX_BYTES = 64 * 1024;
const STATEMENT_MS = 30_000;
const CELL_MAX = 500;
const DB_NAME = /^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,63}$/;

export interface DbWriteRequest {
  connection: string;
  connectionRef: string;
  engine: DatabaseEngine;
  database: string | null;
  sql: string;
  statements: number;
}

export type DbApproval = (request: DbWriteRequest) => Promise<{ behavior: "allow" | "deny"; message?: string }>;

export interface AgentDatabaseDeps {
  outputs?: OutputStore;
  db: Database;
  secretKey: string | undefined;
  adapterFor(target: DbTarget, db: string | null): DbAdapter;
  workspaceAllows(workspaceId: string, userId: string, permission: WorkspacePermission): Promise<boolean>;
  accountAllows(userId: string, area: AccountArea, need: "view" | "full"): Promise<boolean>;
}

interface Source {
  threadId: string;
  workspaceId: string;
  userId: string;
  readOnly: boolean;
}

type Args = Record<string, unknown>;

class Refusal extends Error {}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length ? v.trim() : null);

export class AgentDatabase {
  constructor(private readonly deps: AgentDatabaseDeps) {}

  async call(threadId: string, name: string, args: Args, approve: DbApproval): Promise<ToolResult> {
    try {
      const source = await this.#source(threadId);
      // Any role that may work in the project: the same as a live query in
      // the Database section, which viewers do not get.
      if (!(await this.deps.workspaceAllows(source.workspaceId, source.userId, "project.write"))) {
        throw new Refusal("This session's person may not use this workspace's databases: viewers cannot run queries. Ask a workspace owner for access.");
      }
      if (!(await this.deps.accountAllows(source.userId, "database", "view"))) {
        throw new Refusal("This session's person has no access to database connections: a server admin limited their account. Ask the admin about access.");
      }
      const content = await this.#dispatch(source, name, args, approve);
      return { content, isError: false };
    } catch (error) {
      if (error instanceof Refusal) return { content: error.message, isError: true };
      if (error instanceof Error) return { content: `${error.message}. Check the connection and db_schema. Verify any writes before retrying.`, isError: true };
      throw error;
    }
  }

  #dispatch(source: Source, name: string, args: Args, approve: DbApproval): Promise<string> {
    switch (name) {
      case "db_connections":
        return this.#connections(source);
      case "db_schema":
        return this.#schema(source, args);
      case "db_query":
        return this.#query(source, args, approve);
      default:
        throw new Refusal(`unknown database tool: ${name}`);
    }
  }

  async #source(threadId: string): Promise<Source> {
    const [row] = await this.deps.db
      .select({ readOnly: threads.readOnly, createdBy: threads.createdByUserId, creator: projects.userId, workspaceId: projects.workspaceId })
      .from(threads)
      .innerJoin(projects, eq(projects.id, threads.projectId))
      .where(eq(threads.id, threadId))
      .limit(1);
    if (!row) throw new Refusal("This session is gone. Open a new session.");
    return { threadId, workspaceId: row.workspaceId, userId: row.createdBy ?? row.creator, readOnly: row.readOnly };
  }

  async #connections(source: Source): Promise<string> {
    const rows = await this.deps.db
      .select()
      .from(databaseConnections)
      .where(eq(databaseConnections.workspaceId, source.workspaceId))
      .orderBy(asc(databaseConnections.createdAt));
    if (!rows.length) return "This workspace has no saved database connections. Someone can add one in the Database section.";
    return rows.map(connectionLine).join("\n");
  }

  /** A connection of this workspace by its ref (`db:<id prefix>`) or its exact name. */
  async #connection(source: Source, args: Args): Promise<DatabaseConnection> {
    const ref = str(args.connection);
    if (!ref) throw new Refusal("connection is empty: pass a db: ref from db_connections");
    const match = /^db:([0-9a-f-]{4,36})$/i.exec(ref);
    const rows = await this.deps.db
      .select()
      .from(databaseConnections)
      .where(
        and(
          eq(databaseConnections.workspaceId, source.workspaceId),
          match ? like(databaseConnections.id, `${match[1]!.toLowerCase()}%`) : eq(databaseConnections.name, ref),
        ),
      )
      .limit(2);
    if (rows.length === 0) throw new Refusal(`No database connection ${JSON.stringify(ref)} in this workspace; list them with db_connections.`);
    if (rows.length > 1) throw new Refusal(`${JSON.stringify(ref)} matches more than one connection; use its full db: ref.`);
    return rows[0]!;
  }

  #open(row: DatabaseConnection, database: string | null): DbAdapter {
    if (!this.deps.secretKey) throw new Refusal("The server has no SECRET_KEY, so stored database passwords cannot be read. Ask the admin to restore the key.");
    let password: string;
    try {
      password = decryptSecret(row.passwordEncrypted, this.deps.secretKey);
    } catch {
      throw new Refusal("The stored password for this connection cannot be read; remove and add the connection again.");
    }
    return this.deps.adapterFor(
      { engine: row.engine as DbTarget["engine"], host: row.host, port: row.port, username: row.username, password, database: row.database },
      database,
    );
  }

  /** The database asked for, else the connection's default, else none (MySQL) or `postgres`. */
  #database(row: DatabaseConnection, args: Args): string | null {
    const asked = str(args.database);
    if (asked && !DB_NAME.test(asked)) throw new Refusal(`not a database name: ${asked}. Choose a name from db_schema.`);
    return asked ?? row.database ?? (row.engine === "postgresql" ? "postgres" : null);
  }

  async #schema(source: Source, args: Args): Promise<string> {
    const row = await this.#connection(source, args);
    const table = str(args.table);
    const asked = str(args.database);
    // No database named and none saved: the list of databases is the answer.
    if (!asked && !table && !row.database) {
      const databases = await this.#open(row, null).listDatabases();
      return [`${row.name} (${row.engine}) databases:`, ...databases.map((d) => `- ${d}`), "Pass database to list its tables."].join("\n");
    }
    const database = this.#database(row, args);
    const adapter = this.#open(row, database);
    if (!table) {
      const [tables, databases] = await Promise.all([adapter.listTables(), asked ? Promise.resolve(null) : adapter.listDatabases().catch(() => null)]);
      const lines = [`${row.name} (${row.engine}) · database ${database ?? "(none)"}: ${tables.length} tables`];
      for (const t of tables) {
        lines.push(`- ${t.name}${t.tableType === "view" ? " [view]" : ""}${t.rowEstimate !== null ? ` ~${t.rowEstimate} rows` : ""}${t.comment ? ` — ${t.comment}` : ""}`);
      }
      if (databases?.length) lines.push(`Other databases on this server: ${databases.join(", ")}`);
      lines.push("Pass table to see its columns, keys and indexes.");
      return cap(lines.join("\n"));
    }
    const detail = await adapter.describeTable(table);
    const lines = [`${detail.name} (${detail.tableType}) in ${database ?? "(default)"}`, "Columns:"];
    for (const c of detail.columns) {
      const flags = [c.primary ? "PK" : null, c.unique ? "unique" : null, c.nullable ? "null" : "not null", c.autoincrement ? "auto" : null, c.generated ? "generated" : null, c.default !== null ? `default ${c.default}` : null].filter(Boolean);
      lines.push(`- ${c.name} ${c.type} (${flags.join(", ")})`);
    }
    if (detail.indexes.length) {
      lines.push("Indexes:");
      for (const i of detail.indexes) lines.push(`- ${i.name}${i.primary ? " primary" : i.unique ? " unique" : ""} (${i.columns.join(", ")})`);
    }
    if (detail.foreignKeys.length) {
      lines.push("Foreign keys:");
      for (const f of detail.foreignKeys) lines.push(`- ${f.name}: (${f.columns.join(", ")}) -> ${f.refTable}(${f.refColumns.join(", ")})`);
    }
    return cap(lines.join("\n"));
  }

  async #query(source: Source, args: Args, approve: DbApproval): Promise<string> {
    const sql = typeof args.sql === "string" ? args.sql : "";
    if (!sql.trim()) throw new Refusal("sql is empty. Supply a statement using names from db_schema.");
    if (sql.length > 100_000) throw new Refusal("sql is over 100,000 characters. Split it into smaller requests.");
    const row = await this.#connection(source, args);
    const database = this.#database(row, args);
    const engine = row.engine as DatabaseEngine;
    const { statements, write } = classifySql(sql, engine);
    if (write) {
      if (source.readOnly) throw new Refusal("This session is read-only (plan mode): it may read the database but not change it. Use a read-only query.");
      if (!(await this.deps.accountAllows(source.userId, "database", "full"))) {
        throw new Refusal("This session's person may only read databases: a server admin limited their account. Ask the admin about access.");
      }
      const decision = await approve({
        connection: row.name,
        connectionRef: dbRef(row.id),
        engine,
        database,
        sql,
        statements: statements.length,
      });
      if (decision.behavior !== "allow") {
        throw new Refusal(`The person denied this SQL; nothing ran. Stop and follow their feedback.${decision.message ? ` Their note: ${decision.message}` : ""}`);
      }
    }
    const results = await this.#open(row, database).runSql(sql, {
      maxRows: DB_MAX_ROWS,
      continueOnError: false,
      timeoutMs: STATEMENT_MS,
      ...(write ? {} : { readOnly: true }),
    });
    const entries = new Set<number>();
    const lines = resultLines(results, statements.length, write, entries, args.response_format === "detailed");
    const limit = typeof args.limit === "number" && Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : 50;
    return pageOutput(this.deps.outputs, source.threadId, "db_query", lines, entries, limit);
  }
}

export function connectionLine(row: Pick<DatabaseConnection, "id" | "name" | "engine" | "database">): string {
  return `${dbRef(row.id)} · ${row.name} (${row.engine}${row.database ? `, database ${row.database}` : ""})`;
}

export function formatResults(results: StatementResult[], total: number, write: boolean): string {
  return resultLines(results, total, write).join("\n");
}

function resultLines(results: StatementResult[], total: number, write: boolean, entries?: Set<number>, detailed = true): string[] {
  const out: string[] = [];
  results.forEach((r, i) => {
    if (detailed) out.push(`-- [${i + 1}/${total}] ${r.statement} (${r.durationMs} ms)`);
    else if (total > 1) out.push(`-- [${i + 1}/${total}]`);
    if (r.error) {
      out.push(`ERROR: ${r.error}. Check db_schema and the SQL before proceeding.`);
      return;
    }
    if (r.columns) {
      out.push(r.columns.join("\t"));
      for (const row of r.rows ?? []) {
        entries?.add(out.length);
        out.push(row.map(value => cell(value, entries !== undefined)).join("\t"));
      }
      out.push(`(${r.rows?.length ?? 0} rows${r.truncated ? `, cut to the first ${DB_MAX_ROWS}. Page reads with ORDER BY and LIMIT/OFFSET` : ""})`);
    } else {
      out.push(`${r.affectedRows ?? 0} rows affected${r.insertId ? `, insert id ${r.insertId}` : ""}`);
    }
  });
  if (results.length < total) out.push(`Stopped after statement ${results.length}: the rest did not run.`);
  if (!write) out.push("(ran read-only)");
  return out;
}

function cell(value: Cell, full: boolean): string {
  if (value === null || value === undefined) return "NULL";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const flat = text.replace(/[\t\n\r]/g, " ");
  return !full && flat.length > CELL_MAX ? `${flat.slice(0, CELL_MAX)}…` : flat;
}

function cap(text: string): string {
  if (Buffer.byteLength(text) <= DB_MAX_BYTES) return text;
  return `${Buffer.from(text).subarray(0, DB_MAX_BYTES).toString("utf8")}\n… (cut at ${DB_MAX_BYTES / 1024} KB; narrow the query)`;
}
