import type { FastifyInstance } from "fastify";
import {
  AccountPatch,
  CreateUserBody,
  DatabaseOperation,
  DbName,
  DropUserQuery,
  ExistingName,
  ExportQuery,
  SERVER_LISTS,
  ServerImportQuery,
  SetVariableBody,
  SqlBody,
  VariableName,
  type ServerList,
  type TableDetail,
} from "@ucch/protocol";
import { databaseAccess, type DbAccess, type DbAccessDeps } from "./db-access.js";
import { importSql, sendDump, uploadText } from "./db-manager-routes.js";
import { sqlDump } from "./db-manager/dump.js";
import { DbRefusal } from "./db-manager/index.js";
import { operateDatabase } from "./db-manager/operations.js";
import {
  isSystemDatabase,
  patchAccount,
  requireDroppable,
  serverList,
  serverOverview,
  serverStatus,
  serverVariables,
  setVariable,
  stopProcess,
} from "./db-manager/server-info.js";
import { quoteIdent } from "./db-manager/sql-ident.js";

type ServerParams = { id: string };
type Query = Record<string, string>;

/** The overview page waits this long for a server before calling it offline. */
const OVERVIEW_TIMEOUT = { timeoutMs: 10_000 };
const LONG = { timeoutMs: 0 };

/** What is asked of a server with no database chosen, under `/api/database-connections/:id/server`. */
export function registerDbServerRoutes(app: FastifyInstance, deps: DbAccessDeps): void {
  const withAccess = databaseAccess(deps);
  const base = "/api/database-connections/:id/server";

  app.get<{ Params: ServerParams }>(`${base}/overview`, (request, reply) =>
    withAccess(request, reply, async ({ adapter, open }) => {
      const databases = await adapter.describeDatabases();
      return adapter.session((s) => serverOverview(s, databases, async (db) => (await open(db).listTables()).length), OVERVIEW_TIMEOUT);
    }),
  );

  app.get<{ Params: ServerParams }>(`${base}/status`, (request, reply) =>
    withAccess(request, reply, ({ adapter }) => adapter.session(serverStatus)),
  );

  app.delete<{ Params: ServerParams & { pid: string } }>(`${base}/processes/:pid`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      await adapter.session((s) => stopProcess(s, request.params.pid));
      return reply.code(204).send();
    }),
  );

  app.get<{ Params: ServerParams }>(`${base}/variables`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => ({ variables: await adapter.session(serverVariables) })),
  );

  app.put<{ Params: ServerParams & { name: string } }>(`${base}/variables/:name`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const name = VariableName.parse(request.params.name);
      const { value } = SetVariableBody.parse(request.body);
      await adapter.session((s) => setVariable(s, name, value));
      return reply.code(204).send();
    }),
  );

  app.get<{ Params: ServerParams & { list: string } }>(`${base}/lists/:list`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const list = request.params.list as ServerList;
      if (!SERVER_LISTS.includes(list)) return reply.code(404).send({ error: "no such list" });
      return adapter.session((s) => serverList(s, list));
    }),
  );

  app.post<{ Params: ServerParams }>(`${base}/sql`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = SqlBody.parse(request.body);
      return { results: await adapter.runSql(body.sql, { maxRows: body.maxRows, continueOnError: body.continueOnError }) };
    }),
  );

  // --- accounts ----------------------------------------------------------------

  app.get<{ Params: ServerParams }>(`${base}/users`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => ({ users: await adapter.listUsers() })),
  );

  app.post<{ Params: ServerParams }>(`${base}/users`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const body = CreateUserBody.parse(request.body);
      await adapter.createUser(body.name, body.password, body.host);
      return reply.code(201).send({ ok: true });
    }),
  );

  app.patch<{ Params: ServerParams & { name: string } }>(`${base}/users/:name`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const name = ExistingName.parse(request.params.name);
      const patch = AccountPatch.parse(request.body);
      await adapter.session(async (s) => {
        // Locking the account in use would lock this connection out with it.
        if (patch.locked) await requireDroppable(s, name, patch.host);
        await patchAccount(s, name, patch);
      });
      return reply.code(204).send();
    }),
  );

  app.delete<{ Params: ServerParams & { name: string }; Querystring: Query }>(`${base}/users/:name`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      const name = ExistingName.parse(request.params.name);
      const query = DropUserQuery.parse(request.query);
      await adapter.session((s) => requireDroppable(s, name, query.host));
      await adapter.dropUser(name, query.host, query.force);
      return reply.code(204).send();
    }),
  );

  // --- whole databases -----------------------------------------------------------

  app.post<{ Params: ServerParams & { name: string } }>(`${base}/databases/:name/operate`, (request, reply) =>
    withAccess(request, reply, async ({ adapter, open }) => {
      const name = DbName.parse(request.params.name);
      const operation = DatabaseOperation.parse(request.body);
      if (isSystemDatabase(adapter.engine, name)) throw new DbRefusal("that is one of the server's own databases");
      // PostgreSQL will not rename or copy the database a session is in, which
      // is the connection's own default one when it is the one asked about.
      const server = adapter.engine === "postgresql" ? open("postgres") : adapter;
      return server.session((s) => operateDatabase(s, name, operation), LONG);
    }),
  );

  app.get<{ Params: ServerParams; Querystring: Query }>(`${base}/export`, (request, reply) =>
    withAccess(request, reply, async ({ adapter, open }) => {
      const query = ExportQuery.parse({ ...request.query, format: "sql" });
      const names = [...new Set((request.query.databases ?? "").split(",").filter(Boolean))].map((n) => DbName.parse(n));
      if (names.length === 0) throw new DbRefusal("choose at least one database");
      if (names.length > 1 && adapter.engine === "postgresql") throw new DbRefusal("PostgreSQL databases are exported one file each");
      return sendDump(request, reply, serverDump(open, names, query), "sql", names.length === 1 ? names[0]! : "databases", query.gzip);
    }),
  );

  app.post<{ Params: ServerParams; Querystring: Query }>(`${base}/import`, (request, reply) =>
    withAccess(request, reply, async ({ adapter }) => {
      if (!Buffer.isBuffer(request.body)) return reply.code(415).send({ error: "send the file as application/octet-stream" });
      const query = ServerImportQuery.parse(request.query);
      return importSql(adapter, uploadText(request.body), query.continueOnError === "1" || query.continueOnError === "true");
    }),
  );
}

/** Several MySQL databases in one script, each made and entered before its tables. */
async function* serverDump(open: DbAccess["open"], names: string[], query: ExportQuery): AsyncGenerator<string> {
  for (const name of names) {
    const adapter = open(name);
    const tables: TableDetail[] = [];
    for (const table of await adapter.listTables()) tables.push(await adapter.describeTable(table.name));
    if (adapter.engine === "mysql") yield `CREATE DATABASE IF NOT EXISTS ${quoteIdent("mysql", name)};\nUSE ${quoteIdent("mysql", name)};\n\n`;
    yield* sqlDump(adapter, name, tables, query);
    yield "\n";
  }
}
