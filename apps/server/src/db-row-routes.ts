import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CellSchema,
  ColumnTotal,
  DbSearchQuery,
  ExistingName,
  GridQuery,
  ReplaceBody,
  RowBatchBody,
  RowScope,
  RowsInsertBody,
  RowsQuery,
} from "@ucch/protocol";
import { databaseAccess, jsonParam, type DbAccessDeps } from "./db-access.js";
import {
  adviseColumns,
  browseRows,
  countRows,
  groupRows,
  insertRows,
  lookupRows,
  previewReplace,
  replaceInRows,
  searchTables,
  totalRows,
  updateRows,
} from "./db-manager/rows.js";

type TableParams = { id: string; db: string; table: string };
type Query = Record<string, string>;

const Keys = z.array(z.record(z.string().max(64), CellSchema)).min(1).max(20);
const Totals = z.array(ColumnTotal).min(1).max(60);

/** Sums over a huge table are stopped rather than left running on somebody's server. */
const HEAVY = { timeoutMs: 20_000 };

/** The old parameters, one sort and no filters, as the query the grid sends now. */
function gridQuery(raw: Query): GridQuery {
  const query = RowsQuery.parse(raw);
  if (query.query) return GridQuery.parse(jsonParam(query.query));
  return GridQuery.parse({
    page: query.page,
    pageSize: query.pageSize,
    sorts: query.sort ? [{ column: query.sort, dir: query.dir }] : [],
    ...(query.q ? { q: query.q } : {}),
    ...(query.where ? { where: query.where } : {}),
  });
}

/** The data grid's own routes: reading rows by filter, sort and group, and writing many at once. */
export function registerDbRowRoutes(app: FastifyInstance, deps: DbAccessDeps): void {
  const withAccess = databaseAccess(deps);
  const base = "/api/database-connections/:id/db/:db";
  const rows = `${base}/tables/:table/rows`;
  const tableOf = (params: TableParams) => ExistingName.parse(params.table);

  app.get<{ Params: TableParams; Querystring: Query }>(rows, (request, reply) =>
    withAccess(request, reply, ({ adapter }) => {
      const query = gridQuery(request.query);
      return adapter.session((s) => browseRows(s, tableOf(request.params), query));
    }),
  );

  app.get<{ Params: TableParams; Querystring: Query }>(`${rows}/count`, (request, reply) =>
    withAccess(request, reply, ({ adapter }) => {
      const scope = RowScope.parse(jsonParam(request.query.query));
      return adapter.session((s) => countRows(s, tableOf(request.params), scope), HEAVY);
    }),
  );

  app.get<{ Params: TableParams; Querystring: Query }>(`${rows}/groups`, (request, reply) =>
    withAccess(request, reply, ({ adapter }) => {
      const scope = RowScope.parse(jsonParam(request.query.query));
      const column = ExistingName.parse(request.query.column);
      return adapter.session((s) => groupRows(s, tableOf(request.params), column, scope), HEAVY);
    }),
  );

  app.get<{ Params: TableParams; Querystring: Query }>(`${rows}/totals`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const scope = RowScope.parse(jsonParam(request.query.query));
      const totals = Totals.parse(jsonParam(request.query.totals));
      return { totals: await adapter.session((s) => totalRows(s, tableOf(request.params), totals, scope), HEAVY) };
    }),
  );

  app.get<{ Params: TableParams; Querystring: Query }>(`${rows}/lookup`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const keys = Keys.parse(jsonParam(request.query.keys));
      return { rows: await adapter.session((s) => lookupRows(s, tableOf(request.params), keys)) };
    }),
  );

  app.patch<{ Params: TableParams }>(`${rows}/batch`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const { edits } = RowBatchBody.parse(request.body);
      const conflicts = await adapter.session((s) => updateRows(s, tableOf(request.params), edits));
      if (conflicts.length > 0) return reply.code(409).send({ error: "some rows changed since they were read; nothing was saved", conflicts });
      return { updated: edits.length };
    }),
  );

  app.post<{ Params: TableParams }>(`${rows}/batch`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = RowsInsertBody.parse(request.body);
      return reply.code(201).send({ inserted: await adapter.session((s) => insertRows(s, tableOf(request.params), body.rows)) });
    }),
  );

  app.get<{ Params: TableParams; Querystring: Query }>(`${rows}/replace`, (request, reply) =>
    withAccess(request, reply, ({ adapter }) => {
      const body = ReplaceBody.parse(jsonParam(request.query.query));
      return adapter.session((s) => previewReplace(s, tableOf(request.params), body), HEAVY);
    }),
  );

  app.post<{ Params: TableParams }>(`${rows}/replace`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = ReplaceBody.parse(request.body);
      return { updated: await adapter.session((s) => replaceInRows(s, tableOf(request.params), body)) };
    }),
  );

  app.get<{ Params: TableParams }>(`${base}/tables/:table/advice`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => ({
      columns: await adapter.session((s) => adviseColumns(s, tableOf(request.params)), HEAVY),
    })),
  );

  app.get<{ Params: { id: string; db: string }; Querystring: Query }>(`${base}/search`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const query = DbSearchQuery.parse(request.query);
      const wanted = query.tables?.split(",").filter(Boolean) ?? (await adapter.listTables()).map((t) => t.name);
      return { hits: await adapter.session((s) => searchTables(s, wanted, query)) };
    }),
  );
}
