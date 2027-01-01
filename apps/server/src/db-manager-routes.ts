import { Readable } from "node:stream";
import { createGzip, gunzipSync } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AddColumnBody,
  CreateTableBody,
  CreateUserBody,
  DropUserQuery,
  ExistingName,
  ExportQuery,
  GrantBody,
  ImportQuery,
  IndexSpec,
  ModifyColumnBody,
  RenameTableBody,
  RowDeleteBody,
  RowInsertBody,
  RowUpdateBody,
  GridQuery,
  SqlBody,
  type ExportFormat,
  type ImportResult,
  type TableDetail,
} from "@ucch/protocol";
import { databaseAccess, jsonParam, type DbAccessDeps } from "./db-access.js";
import { DbRefusal, RowConflictError, type DbAdapter } from "./db-manager/index.js";
import { requireColumns } from "./db-manager/adapter.js";
import { scopeTail } from "./db-manager/rows.js";
import { parseCsv } from "./db-manager/csv.js";
import { csvDump, jsonDump, sqlDump } from "./db-manager/dump.js";
import { splitStatements } from "./db-manager/sql-split.js";
import { contentDisposition } from "./uploads.js";

/**
 * A dump that always ends. The headers are gone by the time a table is
 * read, so an error partway cannot become a status code; left to itself
 * it left the chunked response open and the download spinning. It becomes
 * the last line of the file instead, where the person opening it will see
 * it, and the stream closes.
 */
async function* finishing(
  generator: AsyncIterable<string>,
  format: ExportFormat,
  request: FastifyRequest,
): AsyncGenerator<string> {
  try {
    yield* generator;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    request.log.warn({ err: error }, "export failed partway");
    // In JSON it also keeps the file from parsing, so half a table is not taken for a whole one.
    yield format !== "sql" ? `\n"export failed: ${message.replace(/"/g, '""')}"\n` : `\n-- export failed: ${message.replace(/\n/g, " ")}\n`;
  }
}

type DbParams = { id: string; db: string };
type TableParams = DbParams & { table: string };

const CONTENT_TYPES: Record<ExportFormat, string> = {
  sql: "application/sql; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
};

/** Streams a dump to a file, compressed when asked; a closed tab stops reading the tables. */
export function sendDump(
  request: FastifyRequest,
  reply: FastifyReply,
  generator: AsyncIterable<string>,
  format: ExportFormat,
  stem: string,
  gzip: boolean,
): FastifyReply {
  const text = Readable.from(finishing(generator, format, request));
  request.raw.on("close", () => text.destroy());
  const body = gzip ? text.pipe(createGzip()) : text;
  return reply
    .header("content-type", gzip ? "application/gzip" : CONTENT_TYPES[format])
    .header("content-disposition", contentDisposition(`${stem}.${format}${gzip ? ".gz" : ""}`))
    .header("cache-control", "private, no-store")
    .send(body);
}

/** The most an uploaded archive may unpack to: a few kilobytes can claim to be gigabytes. */
const UNPACKED_MAX = 256 * 1024 * 1024;

/** An uploaded file as text, unpacked first when it is gzip. */
export function uploadText(body: Buffer): string {
  let bytes = body;
  if (body[0] === 0x1f && body[1] === 0x8b) {
    try {
      bytes = gunzipSync(body, { maxOutputLength: UNPACKED_MAX });
    } catch {
      throw new DbRefusal("the gzip file is damaged, or unpacks to more than 256 MB");
    }
  }
  return bytes.toString("utf8").replace(/^\uFEFF/, "");
}

/** Runs an uploaded SQL script and says where it stopped. */
export async function importSql(adapter: DbAdapter, text: string, continueOnError: boolean): Promise<ImportResult> {
  const started = performance.now();
  const statements = splitStatements(text, adapter.engine);
  const results = await adapter.runSql(text, { maxRows: 1, continueOnError, timeoutMs: 0 });
  const failedAt = results.findIndex((r) => r.error);
  return {
    format: "sql",
    statements: statements.length,
    executed: results.filter((r) => !r.error).length,
    durationMs: Math.round(performance.now() - started),
    ...(failedAt === -1 ? {} : { failed: { index: failedAt, statement: results[failedAt]!.statement, error: results[failedAt]!.error! } }),
  };
}

/** A JSON array of objects as the header and rows a CSV would have had. */
function jsonRows(text: string): { header: string[]; rows: string[][] } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new DbRefusal("the file is not valid JSON");
  }
  if (!Array.isArray(data) || data.length === 0 || data.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new DbRefusal("a JSON import is a list of objects, one per row");
  }
  const objects = data as Record<string, unknown>[];
  const header = [...new Set(objects.flatMap((row) => Object.keys(row)))];
  // `\N` is what the CSV reader takes for NULL, apart from an empty string.
  const cell = (value: unknown) => (value === null || value === undefined ? "\\N" : typeof value === "object" ? JSON.stringify(value) : typeof value === "boolean" ? (value ? "1" : "0") : String(value));
  return { header, rows: objects.map((row) => header.map((name) => cell(row[name]))) };
}

/**
 * The database views: structure, rows, SQL, import/export, users -- every
 * one under `/api/database-connections/:id/db/:db`.
 * Who may ask, and what an error becomes, is `databaseAccess`.
 */
export function registerDbManagerRoutes(app: FastifyInstance, deps: DbAccessDeps): void {
  const withAccess = databaseAccess(deps);
  /** The same, for the routes that only need the open database's adapter. */
  const withAdapter = (request: FastifyRequest<{ Params: DbParams }>, reply: FastifyReply, fn: (adapter: DbAdapter, db: string) => Promise<unknown>) =>
    withAccess(request, reply, ({ adapter, db }) => fn(adapter, db!));

  const base = "/api/database-connections/:id/db/:db";

  // --- structure -----------------------------------------------------------

  app.get<{ Params: DbParams }>(`${base}/tables`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => ({ tables: await adapter.listTables() })),
  );

  app.get<{ Params: TableParams }>(`${base}/tables/:table`, (request, reply) =>
    withAdapter(request, reply, (adapter) => adapter.describeTable(ExistingName.parse(request.params.table))),
  );

  app.get<{ Params: TableParams }>(`${base}/tables/:table/create-sql`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => ({ sql: await adapter.createTableSql(ExistingName.parse(request.params.table)) })),
  );

  app.post<{ Params: DbParams }>(`${base}/tables`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.createTable(CreateTableBody.parse(request.body));
      return reply.code(201).send({ ok: true });
    }),
  );

  app.patch<{ Params: TableParams }>(`${base}/tables/:table`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.renameTable(ExistingName.parse(request.params.table), RenameTableBody.parse(request.body).name);
      return reply.code(204).send();
    }),
  );

  app.delete<{ Params: TableParams }>(`${base}/tables/:table`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.dropTable(ExistingName.parse(request.params.table));
      return reply.code(204).send();
    }),
  );

  app.post<{ Params: TableParams }>(`${base}/tables/:table/truncate`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.truncateTable(ExistingName.parse(request.params.table));
      return reply.code(204).send();
    }),
  );

  app.post<{ Params: TableParams }>(`${base}/tables/:table/columns`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.addColumn(ExistingName.parse(request.params.table), AddColumnBody.parse(request.body));
      return reply.code(201).send({ ok: true });
    }),
  );

  app.patch<{ Params: TableParams & { column: string } }>(`${base}/tables/:table/columns/:column`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.modifyColumn(
        ExistingName.parse(request.params.table),
        ExistingName.parse(request.params.column),
        ModifyColumnBody.parse(request.body).column,
      );
      return reply.code(204).send();
    }),
  );

  app.delete<{ Params: TableParams & { column: string } }>(`${base}/tables/:table/columns/:column`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.dropColumn(ExistingName.parse(request.params.table), ExistingName.parse(request.params.column));
      return reply.code(204).send();
    }),
  );

  app.post<{ Params: TableParams }>(`${base}/tables/:table/indexes`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.addIndex(ExistingName.parse(request.params.table), IndexSpec.parse(request.body));
      return reply.code(201).send({ ok: true });
    }),
  );

  app.delete<{ Params: TableParams & { index: string } }>(`${base}/tables/:table/indexes/:index`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      await adapter.dropIndex(ExistingName.parse(request.params.table), ExistingName.parse(request.params.index));
      return reply.code(204).send();
    }),
  );

  // --- rows ----------------------------------------------------------------

  app.post<{ Params: TableParams }>(`${base}/tables/:table/rows`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      const result = await adapter.insertRow(ExistingName.parse(request.params.table), RowInsertBody.parse(request.body).values);
      return reply.code(201).send(result);
    }),
  );

  app.patch<{ Params: TableParams }>(`${base}/tables/:table/rows`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      const body = RowUpdateBody.parse(request.body);
      try {
        await adapter.updateRow(ExistingName.parse(request.params.table), body.key, body.values, body.original);
      } catch (error) {
        if (error instanceof RowConflictError) return reply.code(409).send({ error: error.message, row: error.row });
        throw error;
      }
      return { ok: true };
    }),
  );

  app.delete<{ Params: TableParams }>(`${base}/tables/:table/rows`, (request, reply) =>
    withAdapter(request, reply, (adapter) => adapter.deleteRows(ExistingName.parse(request.params.table), RowDeleteBody.parse(request.body).keys)),
  );

  // --- sql -----------------------------------------------------------------

  app.post<{ Params: DbParams }>(`${base}/sql`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      const body = SqlBody.parse(request.body);
      return { results: await adapter.runSql(body.sql, { maxRows: body.maxRows, continueOnError: body.continueOnError }) };
    }),
  );

  // --- export / import -------------------------------------------------------

  app.get<{ Params: DbParams; Querystring: Record<string, string> }>(`${base}/export`, (request, reply) =>
    withAdapter(request, reply, async (adapter, db) => {
      const query = ExportQuery.parse(request.query);
      const wanted = query.tables
        ?.split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const names = wanted && wanted.length > 0 ? wanted : (await adapter.listTables()).map((t) => t.name);
      if (query.format !== "sql" && names.length !== 1) throw new DbRefusal(`a ${query.format.toUpperCase()} export is one table at a time`);
      if ((query.scope || query.columns) && names.length !== 1) throw new DbRefusal("chosen rows or columns are exported one table at a time");
      const tables: TableDetail[] = [];
      for (const name of names) tables.push(await adapter.describeTable(ExistingName.parse(name)));

      const stem = names.length === 1 ? `${db}-${names[0]}` : db;
      const only = tables[0]!;
      const tail = query.scope ? scopeTail(adapter, only, GridQuery.parse(jsonParam(query.scope))) : "";
      if (query.columns) {
        const keep = query.columns.split(",");
        requireColumns(only, keep, "columns");
        only.columns = keep.map((name) => only.columns.find((c) => c.name === name)!);
      }
      const generator =
        query.format === "csv" ? csvDump(adapter, only, tail) : query.format === "json" ? jsonDump(adapter, only, tail) : sqlDump(adapter, db, tables, { ...query, tail });
      return sendDump(request, reply, generator, query.format, stem, query.gzip);
    }),
  );

  app.post<{ Params: DbParams; Querystring: Record<string, string> }>(`${base}/import`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      if (!Buffer.isBuffer(request.body)) return reply.code(415).send({ error: "send the file as application/octet-stream" });
      const query = ImportQuery.parse(request.query);
      const text = uploadText(request.body);
      if (query.format === "sql") return importSql(adapter, text, query.continueOnError);

      const started = performance.now();
      if (!query.table) throw new DbRefusal(`a ${query.format.toUpperCase()} import needs a target table`);
      let header: string[] | undefined;
      let rows: string[][];
      if (query.format === "json") ({ header, rows } = jsonRows(text));
      else {
        rows = parseCsv(text);
        header = rows.shift();
      }
      if (!header || header.length === 0) throw new DbRefusal("the CSV has no header row");
      // An empty string in JSON is an empty string; only CSV cannot say which it meant.
      const { inserted } = await adapter.importCsv(query.table, header, rows, { emptyAsNull: query.format === "csv" && query.emptyAsNull });
      const result: ImportResult = { format: query.format, inserted, durationMs: Math.round(performance.now() - started) };
      return result;
    }),
  );

  // --- users -----------------------------------------------------------------

  app.get<{ Params: DbParams }>(`${base}/users`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => ({ users: await adapter.listUsers() })),
  );

  app.post<{ Params: DbParams }>(`${base}/users`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      const body = CreateUserBody.parse(request.body);
      await adapter.createUser(body.name, body.password, body.host);
      return reply.code(201).send({ ok: true });
    }),
  );

  app.delete<{ Params: DbParams & { name: string }; Querystring: Record<string, string> }>(`${base}/users/:name`, (request, reply) =>
    withAdapter(request, reply, async (adapter) => {
      const query = DropUserQuery.parse(request.query);
      await adapter.dropUser(ExistingName.parse(request.params.name), query.host, query.force);
      return reply.code(204).send();
    }),
  );

  for (const action of ["grant", "revoke"] as const) {
    app.post<{ Params: DbParams & { name: string } }>(`${base}/users/:name/${action}`, (request, reply) =>
      withAdapter(request, reply, async (adapter) => {
        const body = GrantBody.parse(request.body);
        await adapter[action]({ name: ExistingName.parse(request.params.name), host: body.host, privileges: body.privileges, connect: body.connect });
        return reply.code(204).send();
      }),
    );
  }
}
