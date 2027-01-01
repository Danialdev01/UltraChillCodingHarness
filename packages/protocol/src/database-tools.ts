import { z } from "zod";
import { CellSchema, DbName, DbPassword, ExistingName, Identifier, MysqlHost, type Cell, type ColumnInfo, type DatabaseSummary, type ForeignKeyInfo } from "./database.js";
import type { DatabaseEngine } from "./database.js";
import { BATCH_ROWS_MAX, DB_OBJECTS, FILTER_OPS, FK_RULES, SEARCH_MODES, TOTAL_FNS } from "./plain.js";

/**
 * The rest of the database manager's wire format: the data grid's queries
 * (stacked sorts, typed filters, groups, totals, batch edits), the server
 * tabs, and the objects beside tables. `database.ts` has the basics.
 */

// --- Grid queries --------------------------------------------------------------

export const FilterOp = z.enum(FILTER_OPS);
export type FilterOp = z.infer<typeof FilterOp>;

export const RowFilter = z.object({
  column: z.string().min(1).max(64),
  op: FilterOp,
  /** One value, two for `between`, any number for `any_of`, none for the empty tests. */
  values: z.array(z.string().max(1000)).max(100).default([]),
});
export type RowFilter = z.infer<typeof RowFilter>;

export const RowSort = z.object({ column: z.string().min(1).max(64), dir: z.enum(["asc", "desc"]) });
export type RowSort = z.infer<typeof RowSort>;

/** Which rows, before paging: shared by the grid, its groups, its totals and a filtered export. */
export const RowScope = z.object({
  // The grid offers ten; opening a group adds its own.
  filters: z.array(RowFilter).max(11).default([]),
  match: z.enum(["all", "any"]).default("all"),
  q: z.string().max(200).optional(),
  /** How `q` is matched; as one phrase when absent. */
  qMode: z.enum(SEARCH_MODES).optional(),
  /** A raw WHERE fragment, run as-is under the user's own credentials. */
  where: z.string().max(2000).optional(),
});
export type RowScope = z.infer<typeof RowScope>;

export const GridQuery = RowScope.extend({
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
  sorts: z.array(RowSort).max(5).default([]),
});
export type GridQuery = z.infer<typeof GridQuery>;

export const ColumnTotal = z.object({ column: z.string().min(1).max(64), fn: z.enum(TOTAL_FNS) });
export type ColumnTotal = z.infer<typeof ColumnTotal>;

export interface RowGroup {
  value: Cell;
  count: number;
}
export interface RowGroups {
  groups: RowGroup[];
  /** More groups exist than were returned. */
  truncated: boolean;
}

const CellRecord = z.record(z.string().max(64), CellSchema);

export const RowBatchBody = z.object({
  edits: z.array(z.object({ key: CellRecord, values: CellRecord, original: CellRecord.default({}) })).min(1).max(BATCH_ROWS_MAX),
});
export type RowBatchBody = z.infer<typeof RowBatchBody>;
export interface BatchConflict {
  index: number;
  /** The row as it is now, or null when it is gone. */
  row: Cell[] | null;
}

export const RowsInsertBody = z.object({
  rows: z
    .array(z.object({ values: CellRecord, functions: z.record(z.string().max(64), z.string().max(32)).default({}) }))
    .min(1)
    .max(100),
});
export type RowsInsertBody = z.infer<typeof RowsInsertBody>;

export const ReplaceBody = z.object({
  column: z.string().min(1).max(64),
  find: z.string().min(1).max(1000),
  replace: z.string().max(1000),
});
export type ReplaceBody = z.infer<typeof ReplaceBody>;

export interface TableSearchHit {
  table: string;
  matches: number | null;
  error?: string;
}
export const DbSearchQuery = z.object({
  q: z.string().min(1).max(200),
  mode: z.enum(SEARCH_MODES).default("phrase"),
  tables: z.string().max(4096).optional(),
});
export type DbSearchQuery = z.infer<typeof DbSearchQuery>;

// --- The server ----------------------------------------------------------------

export interface ServerOverview {
  engine: DatabaseEngine;
  /** "MariaDB", "MySQL" or "PostgreSQL": what is really answering. */
  product: string;
  version: string;
  user: string;
  charset: string;
  collation: string;
  encrypted: boolean;
  uptimeSeconds: number | null;
  latencyMs: number;
  databases: (DatabaseSummary & { system: boolean; collation: string | null })[];
  /** Some databases were not counted, so a sum of `tables` is a floor. */
  tablesPartial: boolean;
}

export interface ServerProcess {
  id: string;
  user: string;
  host: string | null;
  db: string | null;
  state: string | null;
  seconds: number | null;
  query: string | null;
  /** The connection this very list was read on. */
  self: boolean;
}
export interface ServerStatus {
  counters: { name: string; value: string }[];
  processes: ServerProcess[];
}

/** Any read-only list from the server: variables, charsets, engines, plugins, replication. */
export interface ServerListing {
  columns: string[];
  rows: (string | null)[][];
  note?: string;
}
export const SERVER_LISTS = ["charsets", "engines", "plugins", "replication"] as const;
export type ServerList = (typeof SERVER_LISTS)[number];

export interface ServerVariable {
  name: string;
  value: string;
  description: string | null;
  editable: boolean;
}
export const VariableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]{0,100}$/, "not a variable name");
export const SetVariableBody = z.object({ value: z.string().max(2000) });

export const AccountPatch = z.object({
  host: MysqlHost.optional(),
  password: DbPassword.optional(),
  locked: z.boolean().optional(),
  /** Server-wide privileges on MySQL, role attributes on PostgreSQL. */
  grant: z.array(z.string().max(32)).max(40).optional(),
  revoke: z.array(z.string().max(32)).max(40).optional(),
});
export type AccountPatch = z.infer<typeof AccountPatch>;

export const ServerImportQuery = z.object({ continueOnError: z.enum(["0", "1", "true", "false"]).default("0") });

// --- One database ----------------------------------------------------------------

export const DbObjectType = z.enum(DB_OBJECTS);
export type DbObjectType = z.infer<typeof DbObjectType>;

export interface DbObject {
  type: DbObjectType;
  name: string;
  /** PostgreSQL's overloads share a name; this tells them apart. */
  signature: string | null;
  /** The table a trigger is on. */
  table: string | null;
  /** When it runs, what it returns: the line under the name. */
  detail: string;
  enabled: boolean | null;
  /** Parameters a run asks for. */
  params: { name: string; type: string; mode: string }[];
  definition: string | null;
}

/** An object as the routes name one. */
export const DbObjectRef = z.object({
  type: DbObjectType,
  name: ExistingName,
  signature: z.string().max(2000).nullish(),
  table: ExistingName.nullish(),
});
export type DbObjectRef = z.infer<typeof DbObjectRef>;
export const SaveObjectBody = z.object({
  type: DbObjectType,
  sql: z.string().min(1).max(200_000),
  /** The object this takes the place of, when it is an edit. */
  replaces: DbObjectRef.nullish(),
});
export type SaveObjectBody = z.infer<typeof SaveObjectBody>;
export const RunRoutineBody = z.object({ routine: DbObjectRef, args: z.array(z.string().max(10_000).nullable()).max(64) });
export type RunRoutineBody = z.infer<typeof RunRoutineBody>;

export interface RelationTable {
  name: string;
  columns: Pick<ColumnInfo, "name" | "type" | "primary">[];
  foreignKeys: ForeignKeyInfo[];
}

export const DatabaseOperation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("rename"), name: Identifier }),
  z.object({ action: z.literal("copy"), name: Identifier, data: z.boolean().default(true) }),
  z.object({ action: z.literal("collation"), collation: z.string().regex(/^[A-Za-z0-9_]{1,64}$/) }),
]);
export type DatabaseOperation = z.infer<typeof DatabaseOperation>;

// --- One table -------------------------------------------------------------------

export interface TableOptions {
  engine: string | null;
  collation: string | null;
  comment: string;
  autoIncrement: string | null;
  overheadBytes: number | null;
  dataBytes: number | null;
  indexBytes: number | null;
  createdAt: string | null;
  updatedAt: string | null;
  engines: string[];
  collations: string[];
  partitions: { name: string; expression: string; rows: number | null }[];
}
export const TableOptionsPatch = z.object({
  engine: z.string().regex(/^[A-Za-z0-9_]{1,64}$/).optional(),
  collation: z.string().regex(/^[A-Za-z0-9_]{1,64}$/).optional(),
  comment: z.string().max(2048).optional(),
  autoIncrement: z.string().regex(/^\d{1,20}$/).optional(),
});
export type TableOptionsPatch = z.infer<typeof TableOptionsPatch>;

export const MaintenanceBody = z.object({
  action: z.enum(["analyze", "check", "optimize", "repair", "vacuum", "vacuum_full", "reindex"]),
});
export type MaintenanceAction = z.infer<typeof MaintenanceBody>["action"];

export const CopyTableBody = z.object({
  name: Identifier,
  /** Another database on the same server (MySQL only); this one when absent. */
  db: DbName.optional(),
  data: z.boolean().default(true),
  /** Take the original away once the copy is there. */
  move: z.boolean().default(false),
});
export type CopyTableBody = z.infer<typeof CopyTableBody>;

export const ForeignKeySpec = z
  .object({
    name: Identifier.optional(),
    columns: z.array(ExistingName).min(1).max(16),
    refTable: ExistingName,
    refColumns: z.array(ExistingName).min(1).max(16),
    onUpdate: z.enum(FK_RULES).default("NO ACTION"),
    onDelete: z.enum(FK_RULES).default("NO ACTION"),
  })
  .refine((fk) => fk.columns.length === fk.refColumns.length, "each column needs a referenced column");
export type ForeignKeySpec = z.infer<typeof ForeignKeySpec>;

export const MoveColumnBody = z.object({ after: ExistingName.nullable() });

export interface ColumnAdvice {
  column: string;
  type: string;
  nulls: number;
  distinct: number;
  min: string | null;
  max: string | null;
  maxLength: number | null;
  suggestion: string | null;
}
