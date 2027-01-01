import type {
  AccountPatch,
  BatchConflict,
  Cell,
  ColumnAdvice,
  ColumnTotal,
  CopyTableBody,
  CreateUserBody,
  DatabaseOperation,
  DbObject,
  DbObjectRef,
  DbSearchQuery,
  DbUser,
  ForeignKeySpec,
  GridQuery,
  ImportResult,
  MaintenanceAction,
  RelationTable,
  ReplaceBody,
  RowBatchBody,
  RowGroups,
  RowPage,
  RowScope,
  RowsInsertBody,
  SaveObjectBody,
  ServerList,
  ServerListing,
  ServerOverview,
  ServerStatus,
  ServerVariable,
  StatementResult,
  TableOptions,
  TableOptionsPatch,
  TableSearchHit,
} from "@ucch/protocol"

import { call, dbBase, fail, json, tableBase, type DbRef } from "@/lib/database-api"

/** The data grid's and the server tabs' side of the database routes; `database-api.ts` has the basics. */

const param = (value: unknown) => encodeURIComponent(JSON.stringify(value))

// --- the grid ------------------------------------------------------------------

export function fetchRows(ref: DbRef, table: string, query: Partial<GridQuery>, signal?: AbortSignal): Promise<RowPage> {
  return call(`${tableBase(ref, table)}/rows?query=${param(query)}`, { signal }, "Could not read the rows.")
}

export function fetchCount(ref: DbRef, table: string, scope: Partial<RowScope>): Promise<{ total: number; exact: boolean }> {
  return call(`${tableBase(ref, table)}/rows/count?query=${param(scope)}`, {}, "Could not count the rows.")
}

export function fetchGroups(ref: DbRef, table: string, column: string, scope: Partial<RowScope>, signal?: AbortSignal): Promise<RowGroups> {
  return call(`${tableBase(ref, table)}/rows/groups?column=${encodeURIComponent(column)}&query=${param(scope)}`, { signal }, "Could not group the rows.")
}

export async function fetchTotals(ref: DbRef, table: string, totals: ColumnTotal[], scope: Partial<RowScope>, signal?: AbortSignal): Promise<Cell[]> {
  const url = `${tableBase(ref, table)}/rows/totals?totals=${param(totals)}&query=${param(scope)}`
  return (await call<{ totals: Cell[] }>(url, { signal }, "Could not add up the column.")).totals
}

export async function lookupRows(ref: DbRef, table: string, keys: Record<string, Cell>[]): Promise<(Cell[] | null)[]> {
  return (await call<{ rows: (Cell[] | null)[] }>(`${tableBase(ref, table)}/rows/lookup?keys=${param(keys)}`, {}, "Could not read the rows.")).rows
}

/** A batch that was refused whole: which edits lost, and the rows as they are now. */
export class BatchConflictError extends Error {
  constructor(
    message: string,
    readonly conflicts: BatchConflict[],
  ) {
    super(message)
    this.name = "BatchConflictError"
  }
}

export async function saveRows(ref: DbRef, table: string, edits: RowBatchBody["edits"]): Promise<void> {
  const response = await fetch(`${tableBase(ref, table)}/rows/batch`, {
    method: "PATCH",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: json({ edits }),
  })
  if (response.status === 409) {
    const body = (await response.json().catch(() => ({}))) as { error?: string; conflicts?: BatchConflict[] }
    if (body.conflicts) throw new BatchConflictError(body.error ?? "Some rows changed since they were read.", body.conflicts)
  }
  if (!response.ok) await fail(response, "Could not save the rows.")
}

export function insertRows(ref: DbRef, table: string, rows: RowsInsertBody["rows"]): Promise<{ inserted: number }> {
  return call(`${tableBase(ref, table)}/rows/batch`, { method: "POST", body: json({ rows }) }, "Could not insert the rows.")
}

export interface ReplacePreview {
  matches: number
  samples: { before: string; after: string }[]
}
export function previewReplace(ref: DbRef, table: string, body: ReplaceBody): Promise<ReplacePreview> {
  return call(`${tableBase(ref, table)}/rows/replace?query=${param(body)}`, {}, "Could not search the column.")
}
export function replaceInRows(ref: DbRef, table: string, body: ReplaceBody): Promise<{ updated: number }> {
  return call(`${tableBase(ref, table)}/rows/replace`, { method: "POST", body: json(body) }, "Could not replace the text.")
}

// --- one table -----------------------------------------------------------------

export async function fetchAdvice(ref: DbRef, table: string): Promise<ColumnAdvice[]> {
  return (await call<{ columns: ColumnAdvice[] }>(`${tableBase(ref, table)}/advice`, {}, "Could not read the columns.")).columns
}
export function fetchTableOptions(ref: DbRef, table: string): Promise<TableOptions> {
  return call(`${tableBase(ref, table)}/options`, {}, "Could not read the table's options.")
}
export async function changeTableOptions(ref: DbRef, table: string, patch: TableOptionsPatch): Promise<void> {
  await call(`${tableBase(ref, table)}/options`, { method: "PATCH", body: json(patch) }, "Could not change the table.")
}
export async function maintainTable(ref: DbRef, table: string, action: MaintenanceAction): Promise<string[]> {
  return (await call<{ messages: string[] }>(`${tableBase(ref, table)}/maintenance`, { method: "POST", body: json({ action }) }, "Could not run it.")).messages
}
export async function copyTable(ref: DbRef, table: string, body: CopyTableBody): Promise<void> {
  await call(`${tableBase(ref, table)}/copy`, { method: "POST", body: json(body) }, "Could not copy the table.")
}
export async function moveColumn(ref: DbRef, table: string, column: string, after: string | null): Promise<void> {
  await call(`${tableBase(ref, table)}/columns/${encodeURIComponent(column)}/move`, { method: "POST", body: json({ after }) }, "Could not move the column.")
}
export async function addForeignKey(ref: DbRef, table: string, body: ForeignKeySpec): Promise<void> {
  await call(`${tableBase(ref, table)}/foreign-keys`, { method: "POST", body: json(body) }, "Could not add the foreign key.")
}
export async function dropForeignKey(ref: DbRef, table: string, name: string): Promise<void> {
  await call(`${tableBase(ref, table)}/foreign-keys/${encodeURIComponent(name)}`, { method: "DELETE" }, "Could not drop the foreign key.")
}

export interface TablePrivilege {
  grantee: string
  privilege: string
  scope: string
}
export async function fetchTablePrivileges(ref: DbRef, table: string): Promise<TablePrivilege[]> {
  return (await call<{ privileges: TablePrivilege[] }>(`${tableBase(ref, table)}/privileges`, {}, "Could not read the privileges.")).privileges
}
export async function changeTablePrivileges(
  ref: DbRef,
  table: string,
  body: { action: "grant" | "revoke"; name: string; host?: string; privileges: string[] },
): Promise<void> {
  await call(`${tableBase(ref, table)}/privileges`, { method: "POST", body: json(body) }, "Could not change the privileges.")
}

// --- one database ----------------------------------------------------------------

export async function searchDatabase(ref: DbRef, query: DbSearchQuery): Promise<TableSearchHit[]> {
  const params = new URLSearchParams({ q: query.q, mode: query.mode, ...(query.tables ? { tables: query.tables } : {}) })
  return (await call<{ hits: TableSearchHit[] }>(`${dbBase(ref)}/search?${params}`, {}, "Could not search.")).hits
}
export async function fetchRelations(ref: DbRef): Promise<RelationTable[]> {
  return (await call<{ tables: RelationTable[] }>(`${dbBase(ref)}/relations`, {}, "Could not read the tables.")).tables
}
export async function fetchObjects(ref: DbRef): Promise<DbObject[]> {
  return (await call<{ objects: DbObject[] }>(`${dbBase(ref)}/objects`, {}, "Could not list them.")).objects
}
const objectRef = ({ type, name, signature, table }: DbObjectRef): DbObjectRef => ({ type, name, signature, table })
export async function fetchDefinition(ref: DbRef, object: DbObjectRef): Promise<string> {
  return (await call<{ sql: string }>(`${dbBase(ref)}/objects/definition?object=${param(objectRef(object))}`, {}, "Could not read its definition.")).sql
}
export async function saveObject(ref: DbRef, body: SaveObjectBody): Promise<void> {
  await call(`${dbBase(ref)}/objects`, { method: "POST", body: json({ ...body, replaces: body.replaces ? objectRef(body.replaces) : null }) }, "Could not save it.")
}
export async function dropObject(ref: DbRef, object: DbObjectRef): Promise<void> {
  await call(`${dbBase(ref)}/objects/drop`, { method: "POST", body: json(objectRef(object)) }, "Could not drop it.")
}
export async function runRoutine(ref: DbRef, routine: DbObjectRef, args: (string | null)[]): Promise<StatementResult> {
  return (await call<{ result: StatementResult }>(`${dbBase(ref)}/objects/run`, { method: "POST", body: json({ routine: objectRef(routine), args }) }, "Could not run it.")).result
}
export async function setEventEnabled(ref: DbRef, name: string, enabled: boolean): Promise<void> {
  await call(`${dbBase(ref)}/objects/events/${encodeURIComponent(name)}`, { method: "PATCH", body: json({ enabled }) }, "Could not change the event.")
}

// --- the server --------------------------------------------------------------------

const server = (connectionId: string) => `/api/database-connections/${encodeURIComponent(connectionId)}/server`

export function fetchOverview(connectionId: string, signal?: AbortSignal): Promise<ServerOverview> {
  return call(`${server(connectionId)}/overview`, { signal }, "Could not reach the server.")
}
export function fetchServerStatus(connectionId: string): Promise<ServerStatus> {
  return call(`${server(connectionId)}/status`, {}, "Could not read the server's status.")
}
export async function stopProcess(connectionId: string, id: string): Promise<void> {
  await call(`${server(connectionId)}/processes/${encodeURIComponent(id)}`, { method: "DELETE" }, "Could not stop the process.")
}
export async function fetchVariables(connectionId: string): Promise<ServerVariable[]> {
  return (await call<{ variables: ServerVariable[] }>(`${server(connectionId)}/variables`, {}, "Could not read the variables.")).variables
}
export async function setVariable(connectionId: string, name: string, value: string): Promise<void> {
  await call(`${server(connectionId)}/variables/${encodeURIComponent(name)}`, { method: "PUT", body: json({ value }) }, "Could not change the variable.")
}
export function fetchServerList(connectionId: string, list: ServerList): Promise<ServerListing> {
  return call(`${server(connectionId)}/lists/${list}`, {}, "Could not read the list.")
}
export async function runServerSql(connectionId: string, sql: string, opts: { maxRows?: number; continueOnError?: boolean } = {}): Promise<StatementResult[]> {
  return (await call<{ results: StatementResult[] }>(`${server(connectionId)}/sql`, { method: "POST", body: json({ sql, ...opts }) }, "Could not run the SQL.")).results
}
export async function fetchAccounts(connectionId: string): Promise<DbUser[]> {
  return (await call<{ users: DbUser[] }>(`${server(connectionId)}/users`, {}, "Could not list the accounts.")).users
}
export async function createAccount(connectionId: string, body: CreateUserBody): Promise<void> {
  await call(`${server(connectionId)}/users`, { method: "POST", body: json(body) }, "Could not create the account.")
}
export async function patchAccount(connectionId: string, name: string, patch: AccountPatch): Promise<void> {
  await call(`${server(connectionId)}/users/${encodeURIComponent(name)}`, { method: "PATCH", body: json(patch) }, "Could not change the account.")
}
export async function dropAccount(connectionId: string, name: string, opts: { host?: string; force?: boolean }): Promise<void> {
  const params = new URLSearchParams({ ...(opts.host ? { host: opts.host } : {}), ...(opts.force ? { force: "1" } : {}) })
  await call(`${server(connectionId)}/users/${encodeURIComponent(name)}?${params}`, { method: "DELETE" }, "Could not drop the account.")
}
export function operateDatabase(connectionId: string, db: string, operation: DatabaseOperation): Promise<{ skipped: string[] }> {
  return call(`${server(connectionId)}/databases/${encodeURIComponent(db)}/operate`, { method: "POST", body: json(operation) }, "Could not change the database.")
}
export function serverExportUrl(connectionId: string, databases: string[], opts: { create: boolean; data: boolean; drop: boolean; gzip: boolean }): string {
  const params = new URLSearchParams({ databases: databases.join(",") })
  for (const [key, on] of Object.entries(opts)) params.set(key, on ? "1" : "0")
  return `${server(connectionId)}/export?${params}`
}
export function importToServer(connectionId: string, file: File, continueOnError: boolean): Promise<ImportResult> {
  return call(
    `${server(connectionId)}/import?continueOnError=${continueOnError ? "1" : "0"}`,
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file },
    "Could not import the file.",
  )
}
