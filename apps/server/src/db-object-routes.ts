import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CopyTableBody,
  DbObjectRef,
  ExistingName,
  ForeignKeySpec,
  MaintenanceBody,
  MoveColumnBody,
  MYSQL_PRIVILEGES,
  MysqlHost,
  PG_PRIVILEGES,
  RunRoutineBody,
  SaveObjectBody,
  TableOptionsPatch,
} from "@ucch/protocol";
import { databaseAccess, jsonParam, type DbAccessDeps } from "./db-access.js";
import { DbQueryError } from "./db-manager/index.js";
import {
  addForeignKey,
  changeTablePrivileges,
  dropForeignKey,
  dropObject,
  listObjects,
  objectDefinition,
  relations,
  runRoutine,
  saveObject,
  setEventEnabled,
  tablePrivileges,
} from "./db-manager/objects.js";
import { changeTableOptions, copyTable, maintainTable, moveColumn, tableOptions } from "./db-manager/operations.js";
import { mysqlAccount, quoteIdent } from "./db-manager/sql-ident.js";

type DbParams = { id: string; db: string };
type TableParams = DbParams & { table: string };

const PrivilegeBody = z.object({
  action: z.enum(["grant", "revoke"]),
  name: ExistingName,
  host: MysqlHost.optional(),
  privileges: z.array(z.string().max(32)).min(1).max(32),
});

/** Rebuilding or copying a big table takes as long as it takes. */
const LONG = { timeoutMs: 0 };

/** Triggers, routines, events, keys between tables, and what is done to a table as a whole. */
export function registerDbObjectRoutes(app: FastifyInstance, deps: DbAccessDeps): void {
  const withAccess = databaseAccess(deps);
  const base = "/api/database-connections/:id/db/:db";
  const table = `${base}/tables/:table`;
  const nameOf = (params: TableParams) => ExistingName.parse(params.table);

  app.get<{ Params: DbParams }>(`${base}/objects`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => ({ objects: await adapter.session(listObjects) })),
  );

  app.get<{ Params: DbParams; Querystring: Record<string, string> }>(`${base}/objects/definition`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const ref = DbObjectRef.parse(jsonParam(request.query.object));
      return { sql: await adapter.session((s) => objectDefinition(s, ref)) };
    }),
  );

  app.post<{ Params: DbParams }>(`${base}/objects`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = SaveObjectBody.parse(request.body);
      await adapter.session((s) => saveObject(s, body));
      return reply.code(201).send({ ok: true });
    }),
  );

  app.post<{ Params: DbParams }>(`${base}/objects/drop`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const ref = DbObjectRef.parse(request.body);
      await adapter.session((s) => dropObject(s, ref));
      return reply.code(204).send();
    }),
  );

  app.post<{ Params: DbParams }>(`${base}/objects/run`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = RunRoutineBody.parse(request.body);
      return { result: await adapter.session((s) => runRoutine(s, body.routine, body.args)) };
    }),
  );

  app.patch<{ Params: DbParams & { name: string } }>(`${base}/objects/events/:name`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(request.body);
      const name = ExistingName.parse(request.params.name);
      await adapter.session((s) => setEventEnabled(s, name, enabled));
      return reply.code(204).send();
    }),
  );

  app.get<{ Params: DbParams }>(`${base}/relations`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => ({ tables: await adapter.session(relations) })),
  );

  app.post<{ Params: TableParams }>(`${table}/foreign-keys`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = ForeignKeySpec.parse(request.body);
      await adapter.session((s) => addForeignKey(s, nameOf(request.params), body));
      return reply.code(201).send({ ok: true });
    }),
  );

  app.delete<{ Params: TableParams & { key: string } }>(`${table}/foreign-keys/:key`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const key = ExistingName.parse(request.params.key);
      await adapter.session((s) => dropForeignKey(s, nameOf(request.params), key));
      return reply.code(204).send();
    }),
  );

  app.get<{ Params: TableParams }>(`${table}/options`, (request, reply) =>
    withAccess(request, reply, ({ adapter }) => adapter.session((s) => tableOptions(s, nameOf(request.params)))),
  );

  app.patch<{ Params: TableParams }>(`${table}/options`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const patch = TableOptionsPatch.parse(request.body);
      await adapter.session((s) => changeTableOptions(s, nameOf(request.params), patch), LONG);
      return reply.code(204).send();
    }),
  );

  app.post<{ Params: TableParams }>(`${table}/maintenance`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const { action } = MaintenanceBody.parse(request.body);
      return { messages: await adapter.session((s) => maintainTable(s, nameOf(request.params), action), LONG) };
    }),
  );

  app.post<{ Params: TableParams }>(`${table}/copy`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = CopyTableBody.parse(request.body);
      await adapter.session((s) => copyTable(s, nameOf(request.params), body), LONG);
      return reply.code(201).send({ ok: true });
    }),
  );

  app.post<{ Params: TableParams & { column: string } }>(`${table}/columns/:column/move`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const { after } = MoveColumnBody.parse(request.body);
      const column = ExistingName.parse(request.params.column);
      await adapter.session((s) => moveColumn(s, nameOf(request.params), column, after), LONG);
      return reply.code(204).send();
    }),
  );

  app.get<{ Params: TableParams }>(`${table}/privileges`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => ({ privileges: await adapter.session((s) => tablePrivileges(s, nameOf(request.params))) })),
  );

  app.post<{ Params: TableParams }>(`${table}/privileges`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = PrivilegeBody.parse(request.body);
      const known: readonly string[] = adapter.engine === "mysql" ? MYSQL_PRIVILEGES : PG_PRIVILEGES;
      for (const p of body.privileges) if (!known.includes(p)) throw new DbQueryError(`unknown privilege "${p}"`);
      const account = adapter.engine === "mysql" ? mysqlAccount(body.name, body.host ?? "%") : quoteIdent("postgresql", body.name);
      await adapter.session((s) => changeTablePrivileges(s, nameOf(request.params), body.action, account, body.privileges));
      return reply.code(204).send();
    }),
  );
}
