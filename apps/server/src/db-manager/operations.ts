import type { CopyTableBody, DatabaseOperation, MaintenanceAction, TableOptions, TableOptionsPatch } from "@ucch/protocol";
import { MAINTENANCE } from "@ucch/protocol";
import { DbQueryError, DbRefusal } from "./adapter.js";
import { ident, literal, requireDb, tableName, text, type DbSession } from "./session.js";
import { qualified } from "./sql-ident.js";

/** The Operations tabs: what is done to a whole table, or a whole database. */

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));

export async function tableOptions(s: DbSession, table: string): Promise<TableOptions> {
  if (s.engine === "mysql") {
    const db = literal("mysql", requireDb(s));
    const name = literal("mysql", table);
    const [row] = await s.rows(`SELECT * FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${db} AND TABLE_NAME = ${name}`);
    if (!row) throw new DbQueryError(`table "${table}" does not exist`);
    const engines = await s.rows("SELECT ENGINE AS name FROM information_schema.ENGINES WHERE SUPPORT IN ('YES', 'DEFAULT') ORDER BY ENGINE");
    const collations = await s.rows("SELECT COLLATION_NAME AS name FROM information_schema.COLLATIONS WHERE CHARACTER_SET_NAME IS NOT NULL ORDER BY COLLATION_NAME");
    const partitions = await s.rows(`SELECT PARTITION_NAME AS name, PARTITION_METHOD AS method, PARTITION_EXPRESSION AS expr, PARTITION_DESCRIPTION AS descr, TABLE_ROWS AS n
      FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA = ${db} AND TABLE_NAME = ${name} AND PARTITION_NAME IS NOT NULL ORDER BY PARTITION_ORDINAL_POSITION`);
    return {
      engine: text(row.ENGINE),
      collation: text(row.TABLE_COLLATION),
      comment: String(row.TABLE_COMMENT ?? ""),
      autoIncrement: text(row.AUTO_INCREMENT),
      overheadBytes: num(row.DATA_FREE),
      dataBytes: num(row.DATA_LENGTH),
      indexBytes: num(row.INDEX_LENGTH),
      createdAt: text(row.CREATE_TIME),
      updatedAt: text(row.UPDATE_TIME),
      engines: engines.map((r) => String(r.name)),
      collations: collations.map((r) => String(r.name)),
      partitions: partitions.map((r) => ({ name: String(r.name), expression: [r.method, r.expr && `(${r.expr})`, r.descr].filter(Boolean).join(" "), rows: num(r.n) })),
    };
  }
  const name = literal(s.engine, table);
  const [row] = await s.rows(`select c.oid::text as oid, coalesce(obj_description(c.oid, 'pg_class'), '') as comment, pg_relation_size(c.oid)::text as data, pg_indexes_size(c.oid)::text as idx
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = ${name}`);
  if (!row) throw new DbQueryError(`table "${table}" does not exist`);
  const [sequence] = await s.rows(`select q.oid::regclass::text as name from pg_class q join pg_depend d on d.objid = q.oid and d.deptype in ('a', 'i')
    where q.relkind = 'S' and d.refobjid = ${row.oid} limit 1`);
  // The sequence itself, not pg_sequences: that hides a counter set but not yet used.
  const [next] = sequence ? await s.rows(`select (last_value + case when is_called then 1 else 0 end)::text as n from ${sequence.name}`) : [];
  const partitions = await s.rows(`select c.relname as name, pg_get_expr(c.relpartbound, c.oid) as expr, greatest(c.reltuples, 0)::bigint as n
    from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = ${row.oid} and c.relispartition order by c.relname`);
  return {
    engine: null,
    collation: null,
    comment: String(row.comment),
    autoIncrement: text(next?.n),
    overheadBytes: null,
    dataBytes: num(row.data),
    indexBytes: num(row.idx),
    createdAt: null,
    updatedAt: null,
    engines: [],
    collations: [],
    partitions: partitions.map((r) => ({ name: String(r.name), expression: String(r.expr), rows: num(r.n) })),
  };
}

export async function changeTableOptions(s: DbSession, table: string, patch: TableOptionsPatch): Promise<void> {
  const name = tableName(s, table);
  if (s.engine === "mysql") {
    const parts = [
      ...(patch.engine ? [`ENGINE = ${patch.engine}`] : []),
      // CONVERT rather than COLLATE: the latter leaves every existing column as it was.
      ...(patch.collation ? [`CONVERT TO CHARACTER SET ${patch.collation.split("_")[0]} COLLATE ${patch.collation}`] : []),
      ...(patch.comment !== undefined ? [`COMMENT = ${literal("mysql", patch.comment)}`] : []),
      ...(patch.autoIncrement ? [`AUTO_INCREMENT = ${patch.autoIncrement}`] : []),
    ];
    if (parts.length > 0) await s.run(`ALTER TABLE ${name} ${parts.join(", ")}`);
    return;
  }
  if (patch.engine || patch.collation) throw new DbRefusal("PostgreSQL tables have no engine or collation of their own");
  if (patch.comment !== undefined) await s.run(`comment on table ${name} is ${patch.comment ? literal(s.engine, patch.comment) : "null"}`);
  if (patch.autoIncrement) {
    const column = (await s.describe(table)).columns.find((c) => c.autoincrement);
    if (!column) throw new DbRefusal("this table has no auto-incrementing column");
    await s.rows(`select setval(pg_get_serial_sequence(${literal(s.engine, name)}, ${literal(s.engine, column.name)}), ${patch.autoIncrement}, false)`);
  }
}

export async function maintainTable(s: DbSession, table: string, action: MaintenanceAction): Promise<string[]> {
  if (!(MAINTENANCE[s.engine] as readonly string[]).includes(action)) throw new DbRefusal(`this server has no "${action}"`);
  const name = tableName(s, table);
  if (s.engine === "mysql") {
    const rows = await s.rows(`${action.toUpperCase()} TABLE ${name}`);
    return rows.map((r) => `${r.Msg_type}: ${r.Msg_text}`);
  }
  const sql = { analyze: "analyze", vacuum: "vacuum analyze", vacuum_full: "vacuum full", reindex: "reindex table" }[action as "analyze"];
  await s.run(`${sql} ${name}`);
  return ["status: OK"];
}

export async function copyTable(s: DbSession, table: string, body: CopyTableBody): Promise<void> {
  const db = requireDb(s);
  const target = body.db ?? db;
  const from = tableName(s, table);
  if (target !== db && s.engine !== "mysql") throw new DbRefusal("PostgreSQL cannot copy a table to another database; export it and import it there");
  const to = qualified(s.engine, target, body.name);
  const detail = await s.describe(table);
  if (detail.tableType === "view") throw new DbRefusal("a view cannot be copied as a table");
  if (body.move) {
    if (!body.data) throw new DbRefusal("moving a table keeps its rows");
    await s.run(s.engine === "mysql" ? `RENAME TABLE ${from} TO ${to}` : `alter table ${from} rename to ${ident(s, body.name)}`);
    return;
  }
  const columns = detail.columns.filter((c) => !c.generated).map((c) => ident(s, c.name)).join(", ");
  const overriding = s.engine === "postgresql" ? " overriding system value" : "";
  const fill = `INSERT INTO ${to} (${columns})${overriding} SELECT ${columns} FROM ${from}`;
  if (s.engine === "mysql") {
    await s.run(`CREATE TABLE ${to} LIKE ${from}`);
    if (body.data) await s.run(fill);
    return;
  }
  await s.transaction(async () => {
    await s.run(`create table ${to} (like ${from} including all)`);
    if (!body.data) return;
    await s.run(fill);
    const identity = detail.columns.find((c) => c.autoincrement && !c.default);
    if (identity) {
      const id = ident(s, identity.name);
      await s.rows(`select setval(pg_get_serial_sequence(${literal(s.engine, to)}, ${literal(s.engine, identity.name)}), coalesce(max(${id}), 1), max(${id}) is not null) from ${to}`);
    }
  });
}

/** MySQL only: moves a column without restating it by hand, which would lose what the form does not show. */
export async function moveColumn(s: DbSession, table: string, column: string, after: string | null): Promise<void> {
  if (s.engine !== "mysql") throw new DbRefusal("PostgreSQL cannot reorder columns");
  const [row] = await s.rows(`SHOW CREATE TABLE ${tableName(s, table)}`);
  const quoted = ident(s, column);
  const line = String(row?.["Create Table"] ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith(`${quoted} `));
  if (!line) throw new DbQueryError(`unknown column "${column}"`);
  await s.run(`ALTER TABLE ${tableName(s, table)} MODIFY COLUMN ${line.replace(/,$/, "")} ${after ? `AFTER ${ident(s, after)}` : "FIRST"}`);
}

/**
 * Rename, copy or recollate a database; `s` is on the server, not inside
 * `db`, because PostgreSQL will not rename one that is open.
 */
export async function operateDatabase(s: DbSession, db: string, op: DatabaseOperation): Promise<{ skipped: string[] }> {
  const from = ident(s, db);
  if (s.engine === "postgresql") {
    if (op.action === "collation") throw new DbRefusal("a PostgreSQL database keeps the collation it was made with");
    if (op.action === "copy" && !op.data) throw new DbRefusal("PostgreSQL copies a database with its rows; export the structure instead");
    await s.run(op.action === "rename" ? `alter database ${from} rename to ${ident(s, op.name)}` : `create database ${ident(s, op.name)} template ${from}`);
    return { skipped: [] };
  }
  if (op.action === "collation") {
    await s.run(`ALTER DATABASE ${from} COLLATE ${op.collation}`);
    return { skipped: [] };
  }

  const schema = literal("mysql", db);
  const tables = await s.rows(`SELECT TABLE_NAME AS name, TABLE_TYPE = 'VIEW' AS is_view FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${schema} ORDER BY TABLE_NAME`);
  const [extras] = await s.rows(`SELECT (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${schema}) AS triggers,
    (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${schema}) AS routines,
    (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${schema}) AS events`);
  const views = tables.filter((t) => Number(t.is_view) === 1);
  const base = tables.filter((t) => Number(t.is_view) !== 1).map((t) => String(t.name));
  const others = [
    ...(views.length > 0 ? [`${views.length} view(s)`] : []),
    ...(["triggers", "routines", "events"] as const).flatMap((kind) => (Number(extras?.[kind]) > 0 ? [`${extras![kind]} ${kind}`] : [])),
  ];
  if (op.action === "rename" && others.length > 0) {
    throw new DbRefusal(`MySQL has no way to rename a database, and moving its tables would leave behind ${others.join(", ")}`);
  }

  const [charset] = await s.rows(`SELECT DEFAULT_CHARACTER_SET_NAME AS cs, DEFAULT_COLLATION_NAME AS co FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${schema}`);
  if (!charset) throw new DbQueryError(`database "${db}" does not exist`);
  await s.run(`CREATE DATABASE ${ident(s, op.name)} CHARACTER SET ${charset.cs} COLLATE ${charset.co}`);
  if (op.action === "rename") {
    // One RENAME for all of them: it happens whole or not at all.
    if (base.length > 0) await s.run(`RENAME TABLE ${base.map((t) => `${qualified("mysql", db, t)} TO ${qualified("mysql", op.name, t)}`).join(", ")}`);
    await s.run(`DROP DATABASE ${from}`);
    return { skipped: [] };
  }

  await s.run("SET FOREIGN_KEY_CHECKS = 0");
  // The definitions name no database, so they are made in whichever is open.
  await s.run(`USE ${ident(s, op.name)}`);
  for (const table of base) {
    const source = qualified("mysql", db, table);
    const [row] = await s.rows(`SHOW CREATE TABLE ${source}`);
    await s.run(String(row?.["Create Table"]));
    if (!op.data) continue;
    const columns = await s.rows(`SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${schema} AND TABLE_NAME = ${literal("mysql", table)} AND EXTRA NOT REGEXP '(VIRTUAL|STORED) GENERATED' ORDER BY ORDINAL_POSITION`);
    const names = columns.map((c) => ident(s, String(c.name))).join(", ");
    await s.run(`INSERT INTO ${qualified("mysql", op.name, table)} (${names}) SELECT ${names} FROM ${source}`);
  }
  return { skipped: others };
}
