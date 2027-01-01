import type { DbObject, DbObjectRef, DbObjectType, ForeignKeyInfo, ForeignKeySpec, RelationTable, SaveObjectBody, StatementResult } from "@ucch/protocol";
import { DbQueryError, DbRefusal } from "./adapter.js";
import { serializeCell } from "./serialize.js";
import { ident, literal, requireDb, tableName, type DbSession } from "./session.js";
import { quoteIdent } from "./sql-ident.js";

/** What lives in a database beside its tables: triggers, routines, events, and the keys between tables. */

const str = (s: DbSession, value: string) => literal(s.engine, value);

export async function listObjects(s: DbSession): Promise<DbObject[]> {
  return s.engine === "mysql" ? mysqlObjects(s) : postgresObjects(s);
}

async function mysqlObjects(s: DbSession): Promise<DbObject[]> {
  const db = str(s, requireDb(s));
  const triggers = await s.rows(`SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event
    FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${db} ORDER BY TRIGGER_NAME`);
  const routines = await s.rows(`SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type, DTD_IDENTIFIER AS returns FROM information_schema.ROUTINES
    WHERE ROUTINE_SCHEMA = ${db} ORDER BY ROUTINE_NAME`);
  const params = await s.rows(`SELECT SPECIFIC_NAME AS routine, ROUTINE_TYPE AS type, PARAMETER_NAME AS name, DTD_IDENTIFIER AS dtd, PARAMETER_MODE AS mode
    FROM information_schema.PARAMETERS WHERE SPECIFIC_SCHEMA = ${db} AND ORDINAL_POSITION > 0 ORDER BY ORDINAL_POSITION`);
  const events = await s.rows(`SELECT EVENT_NAME AS name, STATUS AS status, EVENT_TYPE AS type, EXECUTE_AT AS at, INTERVAL_VALUE AS n, INTERVAL_FIELD AS unit
    FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${db} ORDER BY EVENT_NAME`);
  const base = { signature: null, table: null, enabled: null, params: [], definition: null };
  return [
    ...triggers.map((r): DbObject => ({ ...base, type: "trigger", name: String(r.name), table: String(r.tbl), detail: `${r.timing} ${r.event} on ${r.tbl}` })),
    ...routines.map((r): DbObject => {
      const type: DbObjectType = r.type === "PROCEDURE" ? "procedure" : "function";
      return {
        ...base,
        type,
        name: String(r.name),
        detail: type === "function" ? `returns ${r.returns}` : "",
        params: params
          .filter((p) => p.routine === r.name && p.type === r.type)
          .map((p) => ({ name: String(p.name), type: String(p.dtd), mode: String(p.mode ?? "IN") })),
      };
    }),
    ...events.map((r): DbObject => ({
      ...base,
      type: "event",
      name: String(r.name),
      detail: r.type === "ONE TIME" ? `once at ${r.at}` : `every ${r.n} ${String(r.unit).toLowerCase()}`,
      enabled: r.status === "ENABLED",
    })),
  ];
}

async function postgresObjects(s: DbSession): Promise<DbObject[]> {
  const triggers = await s.rows(`select t.tgname as name, c.relname as tbl, pg_get_triggerdef(t.oid, true) as def, t.tgenabled <> 'D' as enabled
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and not t.tgisinternal order by t.tgname`);
  // Functions an extension brought are its own, not this database's.
  const routines = await s.rows(`select p.proname as name, p.prokind as kind, pg_get_function_identity_arguments(p.oid) as signature,
      pg_get_function_result(p.oid) as returns, pg_get_functiondef(p.oid) as def, p.proargnames as names, p.proargmodes::text[] as modes,
      (select array_agg(format_type(a, null) order by o) from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) with ordinality u(a, o)) as types
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind in ('f', 'p')
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') order by p.proname`);
  const MODES: Record<string, string> = { i: "IN", o: "OUT", b: "INOUT", v: "VARIADIC", t: "TABLE" };
  return [
    ...triggers.map((r): DbObject => ({
      type: "trigger",
      name: String(r.name),
      signature: null,
      table: String(r.tbl),
      detail: `${/ (BEFORE|AFTER|INSTEAD OF) .*? ON /i.exec(String(r.def))?.[0].trim().replace(/ ON$/i, "") ?? ""} on ${r.tbl}`,
      enabled: Boolean(r.enabled),
      params: [],
      definition: `${r.def};`,
    })),
    ...routines.map((r): DbObject => {
      const types = (r.types as string[] | null) ?? [];
      const names = (r.names as string[] | null) ?? [];
      const modes = (r.modes as string[] | null) ?? [];
      return {
        type: r.kind === "p" ? "procedure" : "function",
        name: String(r.name),
        signature: String(r.signature ?? ""),
        table: null,
        detail: r.kind === "p" ? "" : `returns ${r.returns}`,
        enabled: null,
        params: types
          .map((type, i) => ({ name: names[i] || `$${i + 1}`, type, mode: MODES[modes[i] ?? "i"] ?? "IN" }))
          .filter((p) => p.mode !== "OUT" && p.mode !== "TABLE"),
        definition: `${String(r.def).trim()};`,
      };
    }),
  ];
}

const KEYWORD: Record<DbObjectType, string> = { trigger: "TRIGGER", procedure: "PROCEDURE", function: "FUNCTION", event: "EVENT" };

/** MySQL's own text for an object, which `listObjects` leaves out: it takes a query each. */
export async function objectDefinition(s: DbSession, ref: DbObjectRef): Promise<string> {
  if (s.engine === "postgresql") {
    const found = (await postgresObjects(s)).find((o) => o.type === ref.type && o.name === ref.name && (ref.signature ?? null) === o.signature && (ref.table ?? o.table) === o.table);
    if (!found?.definition) throw new DbQueryError(`${ref.type} "${ref.name}" does not exist`);
    return found.definition;
  }
  const [row] = await s.rows(`SHOW CREATE ${KEYWORD[ref.type]} ${tableName(s, ref.name)}`);
  const sql = row?.["SQL Original Statement"] ?? row?.["Create Procedure"] ?? row?.["Create Function"] ?? row?.["Create Event"];
  if (!sql) throw new DbRefusal(`this account may not read the definition of "${ref.name}"`);
  return String(sql);
}

function dropSql(s: DbSession, ref: DbObjectRef): string {
  const name = tableName(s, ref.name);
  if (s.engine === "mysql") return `DROP ${KEYWORD[ref.type]} ${name}`;
  if (ref.type === "trigger") {
    if (!ref.table) throw new DbQueryError("a trigger is dropped from its table: name it");
    return `DROP TRIGGER ${ident(s, ref.name)} ON ${tableName(s, ref.table)}`;
  }
  return "";
}

/**
 * The signature is text from the catalog that came back through the browser,
 * so it is looked up again rather than trusted into a statement.
 */
async function dropStatement(s: DbSession, ref: DbObjectRef): Promise<string> {
  if (s.engine === "mysql" || ref.type === "trigger") return dropSql(s, ref);
  if (ref.type === "event") throw new DbRefusal("PostgreSQL has no scheduled events");
  const [row] = await s.rows(`select pg_get_function_identity_arguments(p.oid) as signature from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = ${str(s, ref.name)} and pg_get_function_identity_arguments(p.oid) = ${str(s, ref.signature ?? "")}`);
  if (!row) throw new DbQueryError(`${ref.type} "${ref.name}" does not exist`);
  return `DROP ${KEYWORD[ref.type]} ${tableName(s, ref.name)}(${row.signature})`;
}

export async function dropObject(s: DbSession, ref: DbObjectRef): Promise<void> {
  await s.run(await dropStatement(s, ref));
}

/** One CREATE statement of the kind named, and nothing else. */
function requireCreate(type: DbObjectType, sql: string): string {
  const bare = sql.replace(/^(\s+|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "");
  const head = new RegExp(`^CREATE\\s+(OR\\s+REPLACE\\s+)?(DEFINER\\s*=\\s*\\S+\\s+)?(CONSTRAINT\\s+|AGGREGATE\\s+)?${KEYWORD[type]}\\b`, "i");
  if (!head.test(bare)) throw new DbQueryError(`expected a statement starting with CREATE ${KEYWORD[type]}`);
  return bare.trim();
}

/**
 * Creates an object, or puts an edited one in the old one's place.
 * PostgreSQL does both in one transaction. MySQL cannot, so the old
 * definition is read first and put back if the new one is refused.
 */
export async function saveObject(s: DbSession, body: SaveObjectBody): Promise<void> {
  const sql = requireCreate(body.type, body.sql);
  const old = body.replaces;
  if (!old) {
    await s.run(sql);
    return;
  }
  const drop = await dropStatement(s, old);
  if (s.engine === "postgresql") {
    // Replaced in place where it can be: a function in use cannot be dropped.
    const replace = body.type !== "trigger" && /^CREATE\s+OR\s+REPLACE\b/i.test(sql);
    await s.transaction(async () => {
      if (!replace) await s.run(drop);
      await s.run(sql);
    });
    return;
  }
  const before = await objectDefinition(s, old);
  await s.run(drop);
  try {
    await s.run(sql);
  } catch (error) {
    await s.run(before);
    throw error;
  }
}

export async function setEventEnabled(s: DbSession, name: string, enabled: boolean): Promise<void> {
  if (s.engine !== "mysql") throw new DbRefusal("PostgreSQL has no scheduled events");
  await s.run(`ALTER EVENT ${tableName(s, name)} ${enabled ? "ENABLE" : "DISABLE"}`);
}

export async function runRoutine(s: DbSession, ref: DbObjectRef, args: (string | null)[]): Promise<StatementResult> {
  if (ref.type !== "procedure" && ref.type !== "function") throw new DbQueryError("only a routine can be run");
  const routine = (await listObjects(s)).find((o) => o.type === ref.type && o.name === ref.name && (ref.signature ?? null) === o.signature);
  if (!routine) throw new DbQueryError(`${ref.type} "${ref.name}" does not exist`);
  if (args.length !== routine.params.length) throw new DbQueryError(`${ref.name} takes ${routine.params.length} argument(s)`);
  const name = tableName(s, ref.name);
  const values = args.map((arg) => literal(s.engine, arg));
  const started = performance.now();

  if (s.engine === "mysql" && ref.type === "procedure") {
    // OUT parameters only come back through session variables.
    const slots = routine.params.map((p, i) => (p.mode === "IN" ? values[i]! : `@ucch_${i}`));
    for (const [i, p] of routine.params.entries()) if (p.mode !== "IN") await s.rows(`SET @ucch_${i} = ${p.mode === "INOUT" ? values[i] : "NULL"}`);
    const reply = (await s.rows(`CALL ${name}(${slots.join(", ")})`)) as unknown;
    // A procedure that selects answers with a list of result sets.
    const first = Array.isArray(reply) ? reply.find((part): part is Record<string, unknown>[] => Array.isArray(part)) : undefined;
    const outs = routine.params.flatMap((p, i) => (p.mode === "IN" ? [] : [`@ucch_${i} AS ${quoteIdent("mysql", p.name)}`]));
    const rows = first ?? (outs.length > 0 ? await s.rows(`SELECT ${outs.join(", ")}`) : []);
    return result(`CALL ${ref.name}`, rows, started);
  }
  if (ref.type === "procedure") return result(`CALL ${ref.name}`, await s.rows(`CALL ${name}(${values.join(", ")})`), started);
  return result(
    `SELECT ${ref.name}`,
    await s.rows(s.engine === "mysql" ? `SELECT ${name}(${values.join(", ")}) AS result` : `select * from ${name}(${values.join(", ")}) limit 1000`),
    started,
  );
}

function result(statement: string, rows: Record<string, unknown>[], started: number): StatementResult {
  const columns = Object.keys(rows[0] ?? {});
  return { statement, durationMs: Math.round(performance.now() - started), columns, rows: rows.slice(0, 1000).map((r) => columns.map((c) => serializeCell(r[c]))) };
}

/** Every table with its columns and keys in two queries, for the designer and the query builder. */
export async function relations(s: DbSession): Promise<RelationTable[]> {
  const mysql = s.engine === "mysql";
  const db = mysql ? str(s, requireDb(s)) : "";
  const columns = await s.rows(
    mysql
      ? `SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS name, c.COLUMN_TYPE AS type, c.COLUMN_KEY = 'PRI' AS pk FROM information_schema.COLUMNS c
         JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND t.TABLE_TYPE <> 'VIEW'
         WHERE c.TABLE_SCHEMA = ${db} ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`
      : `select c.relname as tbl, a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
                exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisprimary and a.attnum = any(i.indkey)) as pk
         from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped order by c.relname, a.attnum`,
  );
  const keys = await s.rows(
    mysql
      ? `SELECT k.TABLE_NAME AS tbl, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS ref_tbl, k.REFERENCED_COLUMN_NAME AS ref_col,
                r.UPDATE_RULE AS on_update, r.DELETE_RULE AS on_delete
         FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
         WHERE k.TABLE_SCHEMA = ${db} AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`
      : `select c.relname as tbl, con.conname as name, a.attname as col, rc.relname as ref_tbl, ra.attname as ref_col,
                con.confupdtype as on_update, con.confdeltype as on_delete
         from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_class rc on rc.oid = con.confrelid
         join pg_namespace n on n.oid = c.relnamespace
         cross join lateral unnest(con.conkey, con.confkey) with ordinality k(attnum, refnum, ord)
         join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
         join pg_attribute ra on ra.attrelid = con.confrelid and ra.attnum = k.refnum
         where con.contype = 'f' and n.nspname = 'public' order by c.relname, con.conname, k.ord`,
  );
  const RULES: Record<string, string> = { a: "NO ACTION", r: "RESTRICT", c: "CASCADE", n: "SET NULL", d: "SET DEFAULT" };
  const tables = new Map<string, RelationTable>();
  for (const row of columns) {
    const name = String(row.tbl);
    const table = tables.get(name) ?? { name, columns: [], foreignKeys: [] };
    table.columns.push({ name: String(row.name), type: String(row.type), primary: row.pk === true || Number(row.pk) === 1 });
    tables.set(name, table);
  }
  for (const row of keys) {
    const table = tables.get(String(row.tbl));
    if (!table) continue;
    let key: ForeignKeyInfo | undefined = table.foreignKeys.find((fk) => fk.name === row.name);
    if (!key) {
      const rule = (value: unknown) => RULES[String(value)] ?? String(value);
      key = { name: String(row.name), columns: [], refTable: String(row.ref_tbl), refColumns: [], onUpdate: rule(row.on_update), onDelete: rule(row.on_delete) };
      table.foreignKeys.push(key);
    }
    key.columns.push(String(row.col));
    key.refColumns.push(String(row.ref_col));
  }
  return [...tables.values()];
}

export async function addForeignKey(s: DbSession, table: string, fk: ForeignKeySpec): Promise<void> {
  const cols = (names: string[]) => names.map((n) => ident(s, n)).join(", ");
  const name = fk.name ? `CONSTRAINT ${ident(s, fk.name)} ` : "";
  await s.run(
    `ALTER TABLE ${tableName(s, table)} ADD ${name}FOREIGN KEY (${cols(fk.columns)}) REFERENCES ${tableName(s, fk.refTable)} (${cols(fk.refColumns)}) ON UPDATE ${fk.onUpdate} ON DELETE ${fk.onDelete}`,
  );
}

export async function dropForeignKey(s: DbSession, table: string, name: string): Promise<void> {
  await s.run(`ALTER TABLE ${tableName(s, table)} DROP ${s.engine === "mysql" ? "FOREIGN KEY" : "CONSTRAINT"} ${ident(s, name)}`);
}

/** What a table's own page shows of who may use it. */
export async function tablePrivileges(s: DbSession, table: string): Promise<{ grantee: string; privilege: string; scope: string }[]> {
  if (s.engine === "mysql") {
    const db = str(s, requireDb(s));
    const rows = await s.rows(`SELECT GRANTEE AS grantee, PRIVILEGE_TYPE AS privilege, 'table' AS scope FROM information_schema.TABLE_PRIVILEGES WHERE TABLE_SCHEMA = ${db} AND TABLE_NAME = ${str(s, table)}
      UNION ALL SELECT GRANTEE, PRIVILEGE_TYPE, 'database' FROM information_schema.SCHEMA_PRIVILEGES WHERE TABLE_SCHEMA = ${db}
      UNION ALL SELECT GRANTEE, PRIVILEGE_TYPE, 'server' FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')`);
    return rows.map((r) => ({ grantee: String(r.grantee), privilege: String(r.privilege), scope: String(r.scope) }));
  }
  const rows = await s.rows(`select coalesce(g.rolname, 'PUBLIC') as grantee, a.privilege_type as privilege from pg_class c join pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a left join pg_roles g on g.oid = a.grantee
    where n.nspname = 'public' and c.relname = ${str(s, table)} order by 1, 2`);
  return rows.map((r) => ({ grantee: String(r.grantee), privilege: String(r.privilege), scope: "table" }));
}

/** Grants or takes back privileges on one table. */
export async function changeTablePrivileges(s: DbSession, table: string, action: "grant" | "revoke", account: string, privileges: string[]): Promise<void> {
  await s.run(`${action === "grant" ? "GRANT" : "REVOKE"} ${privileges.join(", ")} ON ${tableName(s, table)} ${action === "grant" ? "TO" : "FROM"} ${account}`);
}

