import { z } from "zod";
import { DATABASE_ENGINES, DEV_DATABASE_NAME } from "./plain.js";

/**
 * What the Database view and its routes say to each other.
 *
 * A connection is a server, not a database: the server is what the user has
 * credentials for, and the databases behind it are listed live rather than
 * stored. The password crosses the wire once, on creation, and never comes
 * back -- `DatabaseConnectionSummary` has no field for it.
 */

export const DatabaseEngine = z.enum(DATABASE_ENGINES);
export type DatabaseEngine = z.infer<typeof DatabaseEngine>;

/** The name of a development database; what it may be is `DEV_DATABASE_NAME`. */
export const DevDatabaseName = z.string().regex(DEV_DATABASE_NAME, "lower-case letters, digits and underscores, starting with a letter");
export type DevDatabaseName = z.infer<typeof DevDatabaseName>;

/** A project's own development database: which shared server, and its name. */
export const ProjectDatabase = z.object({ engine: DatabaseEngine, name: DevDatabaseName });
export type ProjectDatabase = z.infer<typeof ProjectDatabase>;

export const DatabaseConnectionCreate = z.object({
  name: z.string().trim().min(1).max(80),
  engine: DatabaseEngine,
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(255),
  /** Empty is allowed: a local server with no password is still a server. */
  password: z.string().max(1024),
  database: z.string().trim().max(255).optional(),
});
export type DatabaseConnectionCreate = z.infer<typeof DatabaseConnectionCreate>;

/**
 * A change to a saved connection. Every field is optional, and the password
 * most of all: the form never sees the stored one, so leaving it out means
 * "keep it" rather than "clear it".
 */
export const DatabaseConnectionUpdate = DatabaseConnectionCreate.partial();
export type DatabaseConnectionUpdate = z.infer<typeof DatabaseConnectionUpdate>;

export interface DatabaseConnectionSummary {
  id: string;
  name: string;
  engine: DatabaseEngine;
  host: string;
  port: number;
  username: string;
  database: string | null;
  /** ISO date. */
  createdAt: string;
}

/** One database on a server, as the connection page lists them. */
export interface DatabaseSummary {
  name: string;
  /** On disk, as the engine reports it; null when the credentials cannot ask. */
  sizeBytes: number | null;
  /** Tables and views; null when counting would mean a connection per database (PostgreSQL). */
  tables: number | null;
}

export const CreateDatabaseBody = z.object({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, "letters, digits and underscores; must not start with a digit"),
});
export type CreateDatabaseBody = z.infer<typeof CreateDatabaseBody>;

// ---------------------------------------------------------------------------
// The database manager: what the Structure / Data / SQL / Import / Export /
// Permissions views and their routes say to each other.
// ---------------------------------------------------------------------------

/**
 * A cell as JSON carries it. Binary comes as base64 with its true size, cut
 * at 16 KiB so a row of blobs does not become a page of blobs; `truncated`
 * marks the cut and makes the cell read-only in the grid.
 */
export const CellSchema = z.union([
  z.null(),
  z.string(),
  z.number(),
  z.boolean(),
  z.object({ $bytes: z.string(), size: z.number().int().min(0), truncated: z.literal(true).optional() }),
]);
export type Cell = z.infer<typeof CellSchema>;

export type CellKind =
  | "number"
  | "text"
  | "bool"
  | "date"
  | "datetime"
  | "time"
  | "json"
  | "bytes"
  | "enum"
  | "other";

export type TableType = "table" | "view";

export interface TableSummary {
  name: string;
  tableType: TableType;
  /** The engine's estimate; null for views. */
  rowEstimate: number | null;
  sizeBytes: number | null;
  comment: string | null;
  /** Storage engine (MySQL); null where there is no such thing. */
  engine: string | null;
  collation: string | null;
  /** Allocated but unused space, which optimising gives back. */
  overheadBytes: number | null;
}

export interface ColumnInfo {
  name: string;
  /** The full type as the engine prints it: `varchar(255)`, `timestamp with time zone`. */
  type: string;
  /** The bare type family used to pick `kind`. */
  dataType: string;
  kind: CellKind;
  nullable: boolean;
  default: string | null;
  primary: boolean;
  unique: boolean;
  autoincrement: boolean;
  generated: boolean;
  comment: string | null;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  type: string | null;
}

export interface ForeignKeyInfo {
  name: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  onUpdate: string;
  onDelete: string;
}

export interface TableDetail {
  name: string;
  tableType: TableType;
  columns: ColumnInfo[];
  primaryKey: string[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
  /** False for the MySQL engines that cannot undo a half-done batch (MyISAM and friends). */
  transactional: boolean;
}

export const RowsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
  sort: z.string().max(64).optional(),
  dir: z.enum(["asc", "desc"]).default("asc"),
  /** A quick text search across the text-like columns. */
  q: z.string().max(200).optional(),
  /** A raw WHERE fragment, run as-is under the user's own credentials. */
  where: z.string().max(2000).optional(),
  /** A `GridQuery` as JSON, in place of everything above: stacked sorts and typed filters. */
  query: z.string().max(6000).optional(),
});
export type RowsQuery = z.infer<typeof RowsQuery>;

export interface RowPage {
  columns: ColumnInfo[];
  primaryKey: string[];
  /** No primary key, or a view: rows can be read but not edited in place. */
  readOnly: boolean;
  rows: Cell[][];
  total: number;
  /** False when `total` is the engine's estimate rather than a count. */
  exact: boolean;
  page: number;
  pageSize: number;
  /** The SELECT that was run, with its values written in, and how long it took. */
  sql: string;
  durationMs: number;
}

const CellRecord = z.record(z.string().max(64), CellSchema);

export const RowInsertBody = z.object({ values: CellRecord });
export type RowInsertBody = z.infer<typeof RowInsertBody>;
/**
 * `original` is what the changed cells held when the grid read them: the
 * update goes through only while they still do, so two people editing one
 * cell see a conflict instead of the second silently winning.
 */
export const RowUpdateBody = z.object({ key: CellRecord, values: CellRecord, original: CellRecord.optional() });
export type RowUpdateBody = z.infer<typeof RowUpdateBody>;
export const RowDeleteBody = z.object({ keys: z.array(CellRecord).min(1).max(500) });
export type RowDeleteBody = z.infer<typeof RowDeleteBody>;

export const SQL_MAX_BYTES = 1024 * 1024;

export const SqlBody = z.object({
  sql: z.string().min(1).max(SQL_MAX_BYTES),
  maxRows: z.number().int().min(1).max(5000).default(1000),
  continueOnError: z.boolean().default(false),
});
export type SqlBody = z.infer<typeof SqlBody>;

export interface StatementResult {
  /** The statement, cut to 200 characters for the result heading. */
  statement: string;
  durationMs: number;
  columns?: string[];
  rows?: Cell[][];
  truncated?: boolean;
  affectedRows?: number;
  insertId?: string;
  command?: string;
  error?: string;
}

// --- Structure -------------------------------------------------------------

/** A name for something being created: plain enough to never need quoting. */
export const Identifier = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, "letters, digits and underscores; must not start with a digit");
/** A name for something that already exists, whatever it is called; always quoted. */
export const ExistingName = z.string().min(1).max(64).regex(/^[^`"\x00-\x1f]+$/);
export const DbName = z.string().min(1).max(64).regex(/^[^`"\x00-\x1f/\\]+$/);
export const TypeText = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_ (),'[\]]+$/, "a type like varchar(255), integer or timestamp with time zone")
  .refine(balancedQuotes, "unbalanced quotes");
export const DefaultExpr = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_ ().,:'+\-]+$/, "an expression like CURRENT_TIMESTAMP or now()")
  .refine(balancedQuotes, "unbalanced quotes");
export const MysqlHost = z.string().min(1).max(255).regex(/^[A-Za-z0-9_.%:\-]+$/);
export const DbPassword = z.string().min(1).max(128).regex(/^[\x20-\x7e]+$/, "printable ASCII only");

function balancedQuotes(text: string): boolean {
  return (text.match(/'/g) ?? []).length % 2 === 0;
}

export const ColumnDefault = z.union([
  z.object({ kind: z.literal("literal"), value: z.string().max(1024) }),
  z.object({ kind: z.literal("expression"), value: DefaultExpr }),
]);
export type ColumnDefault = z.infer<typeof ColumnDefault>;

export const ColumnSpec = z.object({
  name: Identifier,
  type: TypeText,
  nullable: z.boolean().default(true),
  autoincrement: z.boolean().default(false),
  default: ColumnDefault.nullable().default(null),
  primaryKey: z.boolean().default(false),
  unique: z.boolean().default(false),
  comment: z.string().max(1024).optional(),
});
export type ColumnSpec = z.infer<typeof ColumnSpec>;

export const CreateTableBody = z.object({
  name: Identifier,
  columns: z.array(ColumnSpec).min(1).max(200),
});
export type CreateTableBody = z.infer<typeof CreateTableBody>;

export const RenameTableBody = z.object({ name: Identifier });
export const AddColumnBody = z.object({ column: ColumnSpec, after: ExistingName.optional() });
export type AddColumnBody = z.infer<typeof AddColumnBody>;
export const ModifyColumnBody = z.object({ column: ColumnSpec });
export const IndexSpec = z.object({
  name: Identifier,
  columns: z.array(ExistingName).min(1).max(16),
  unique: z.boolean().default(false),
  /** `primary` and `fulltext` are kinds of their own; otherwise `unique` decides. */
  kind: z.enum(["index", "primary", "fulltext"]).default("index"),
});
export type IndexSpec = z.infer<typeof IndexSpec>;

// --- Import / export ---------------------------------------------------------

const QueryBool = z.union([
  z.boolean(),
  z.enum(["0", "1", "true", "false"]).transform((v) => v === "1" || v === "true"),
]);

export const ExportFormat = z.enum(["sql", "csv", "json"]);
export type ExportFormat = z.infer<typeof ExportFormat>;

export const ExportQuery = z.object({
  format: ExportFormat,
  /** Comma-separated table names; all tables when absent. CSV and JSON need exactly one. */
  tables: z.string().max(4096).optional(),
  create: QueryBool.default(true),
  data: QueryBool.default(true),
  drop: QueryBool.default(false),
  gzip: QueryBool.default(false),
  /** A grid's `RowScope` as JSON, and the columns to keep: one table only. */
  scope: z.string().max(6000).optional(),
  columns: z.string().max(4096).optional(),
});
export type ExportQuery = z.infer<typeof ExportQuery>;

export const ImportQuery = z.object({
  format: ExportFormat,
  table: ExistingName.optional(),
  continueOnError: QueryBool.default(false),
  emptyAsNull: QueryBool.default(true),
});
export type ImportQuery = z.infer<typeof ImportQuery>;

export type ImportResult =
  | { format: "sql"; statements: number; executed: number; durationMs: number; failed?: { index: number; statement: string; error: string } }
  | { format: "csv" | "json"; inserted: number; durationMs: number };

// --- Permissions -------------------------------------------------------------

// Which privileges each engine has (`privilegesFor`): `plain.ts`, for the browser.

export const CreateUserBody = z.object({
  name: Identifier,
  host: MysqlHost.optional(),
  password: DbPassword,
});
export type CreateUserBody = z.infer<typeof CreateUserBody>;

export const GrantBody = z.object({
  host: MysqlHost.optional(),
  privileges: z.array(z.string().max(32)).min(1).max(32),
  /** Revoke only: also take away CONNECT on the database (PostgreSQL). */
  connect: z.boolean().optional(),
});
export type GrantBody = z.infer<typeof GrantBody>;

export const DropUserQuery = z.object({
  host: MysqlHost.optional(),
  force: QueryBool.default(false),
});

export interface DbUser {
  name: string;
  /** MySQL accounts are `user@host`; null for PostgreSQL roles. */
  host: string | null;
  /** Privileges on the open database (MySQL) or its public tables (PostgreSQL). */
  privileges: string[];
  /** MySQL global privileges, which apply here too. */
  global: string[];
  /** PostgreSQL: connect / create on the database; login, superuser, and so on. */
  flags: Record<string, boolean>;
}
