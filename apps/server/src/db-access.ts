import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { DbName } from "@ucch/protocol";
import { decryptSecret } from "./crypto.js";
import type { DatabaseConnectionService } from "./database-connections.js";
import { DbConnectError, DbQueryError, DbRefusal, type DbAdapter, type DbTarget } from "./db-manager/index.js";

export interface DbAccessDeps {
  /** Who is asking, from the request's cookies, or null. */
  principalFor(cookies: Record<string, string | undefined>): Promise<{ userId: string } | null>;
  connections: DatabaseConnectionService;
  secretKey: string | undefined;
  adapterFor(target: DbTarget, db: string | null): DbAdapter;
}

const NO_SECRET_KEY = "SECRET_KEY is not configured, so the stored password cannot be read";

/** An adapter on the server itself (`db` null) or on one of its databases, and how to open another. */
export interface DbAccess {
  adapter: DbAdapter;
  db: string | null;
  open(db: string | null): DbAdapter;
}

/**
 * Auth, ownership, decryption and error mapping, once for every route that
 * touches a saved server.
 *
 * All of it runs on the user's own server with the user's own stored
 * credentials; what is guarded is *which* server (the ownership check on
 * `:id`), not what may be asked of it. Errors keep the engine's own words,
 * since "column x of relation y does not exist" is the answer.
 */
export function databaseAccess(deps: DbAccessDeps) {
  return async function withAccess(
    request: FastifyRequest<{ Params: { id: string; db?: string } }>,
    reply: FastifyReply,
    fn: (access: DbAccess) => Promise<unknown>,
  ): Promise<unknown> {
    const params = request.params as { id: string; db?: string };
    const principal = await deps.principalFor(request.cookies);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const row = await deps.connections.findForUser(params.id, principal.userId);
    if (!row) return reply.code(404).send({ error: "connection not found" });
    if (!deps.secretKey) return reply.code(409).send({ error: NO_SECRET_KEY });
    const db = params.db === undefined ? null : DbName.safeParse(params.db);
    if (db && !db.success) return reply.code(400).send({ error: "invalid database name" });

    let password: string;
    try {
      password = decryptSecret(row.passwordEncrypted, deps.secretKey);
    } catch {
      // Encrypted under a SECRET_KEY that has since changed.
      return reply.code(409).send({ error: "the stored password cannot be read; remove and add the connection again" });
    }
    const target: DbTarget = {
      engine: row.engine as DbTarget["engine"],
      host: row.host,
      port: row.port,
      username: row.username,
      password,
      database: row.database,
    };
    const open = (name: string | null) => deps.adapterFor(target, name);
    const name = db ? db.data : null;

    try {
      return await fn({ adapter: open(name), db: name, open });
    } catch (error) {
      if (error instanceof ZodError) {
        const issue = error.issues[0];
        return reply.code(400).send({ error: issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "invalid request" });
      }
      if (error instanceof DbRefusal) return reply.code(422).send({ error: error.message });
      if (error instanceof DbQueryError) return reply.code(400).send({ error: error.message, code: error.code });
      if (error instanceof DbConnectError) {
        request.log.info({ engine: row.engine, host: row.host, port: row.port, reason: error.message }, "database request failed");
        return reply.code(502).send({ error: `Could not connect: ${error.message}` });
      }
      throw error;
    }
  };
}

/** A JSON query parameter, parsed; text that is not JSON is the caller's mistake, not ours. */
export function jsonParam(text: string | undefined): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new DbQueryError("the query is not valid JSON");
  }
}
