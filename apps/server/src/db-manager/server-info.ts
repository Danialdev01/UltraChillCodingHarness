import {
  SERVER_PRIVILEGES,
  type AccountPatch,
  type DatabaseSummary,
  type ServerList,
  type ServerListing,
  type ServerOverview,
  type ServerStatus,
  type ServerVariable,
} from "@ucch/protocol";
import { DbQueryError, DbRefusal } from "./adapter.js";
import { ident, literal, text, type DbSession } from "./session.js";
import { mysqlAccount } from "./sql-ident.js";

/** What the server says about itself: the tabs phpMyAdmin shows before a database is chosen. */

const MYSQL_SYSTEM = new Set(["information_schema", "performance_schema", "mysql", "sys"]);
/** PostgreSQL counts tables on a connection per database; past this many the sum is a floor. */
const COUNTED_DATABASES = 20;
const COUNT_AT_ONCE = 4;

export const isSystemDatabase = (engine: DbSession["engine"], name: string) => (engine === "mysql" ? MYSQL_SYSTEM.has(name.toLowerCase()) : name === "postgres");

export async function serverOverview(
  s: DbSession,
  databases: DatabaseSummary[],
  /** Opens another database on the same server, to count its tables. */
  countTables: (db: string) => Promise<number>,
): Promise<ServerOverview> {
  const started = performance.now();
  await s.rows("SELECT 1 AS one");
  const latencyMs = Math.max(1, Math.round(performance.now() - started));

  if (s.engine === "mysql") {
    const [info] = await s.rows("SELECT VERSION() AS version, CURRENT_USER() AS user, @@character_set_server AS charset, @@collation_server AS collation, @@version_comment AS comment");
    const status = new Map((await s.rows("SHOW STATUS WHERE Variable_name IN ('Uptime', 'Ssl_cipher')")).map((r) => [String(r.Variable_name).toLowerCase(), String(r.Value)]));
    const collations = new Map((await s.rows("SELECT SCHEMA_NAME AS name, DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA")).map((r) => [String(r.name), text(r.collation)]));
    const version = String(info?.version ?? "");
    return {
      engine: s.engine,
      product: /mariadb/i.test(`${version} ${info?.comment}`) ? "MariaDB" : "MySQL",
      version,
      user: String(info?.user ?? ""),
      charset: String(info?.charset ?? ""),
      collation: String(info?.collation ?? ""),
      encrypted: Boolean(status.get("ssl_cipher")),
      uptimeSeconds: status.has("uptime") ? Number(status.get("uptime")) : null,
      latencyMs,
      databases: databases.map((d) => ({ ...d, system: isSystemDatabase(s.engine, d.name), collation: collations.get(d.name) ?? null })),
      tablesPartial: false,
    };
  }

  const [info] = await s.rows(`select current_setting('server_version') as version, current_user as "user", current_setting('server_encoding') as charset,
    (select datcollate from pg_database where datname = current_database()) as collation,
    extract(epoch from now() - pg_postmaster_start_time())::bigint as uptime,
    coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false) as encrypted`);
  const meta = new Map((await s.rows("select datname as name, datcollate as collation from pg_database")).map((r) => [String(r.name), text(r.collation)]));
  const counted = databases.slice(0, COUNTED_DATABASES);
  const counts = new Map<string, number>();
  for (let i = 0; i < counted.length; i += COUNT_AT_ONCE) {
    await Promise.all(
      counted.slice(i, i + COUNT_AT_ONCE).map(async ({ name }) => {
        // A database this role may not open keeps its unknown count.
        const n = await countTables(name).catch(() => null);
        if (n !== null) counts.set(name, n);
      }),
    );
  }
  return {
    engine: s.engine,
    product: "PostgreSQL",
    version: String(info?.version ?? ""),
    user: String(info?.user ?? ""),
    charset: String(info?.charset ?? ""),
    collation: String(info?.collation ?? ""),
    encrypted: Boolean(info?.encrypted),
    uptimeSeconds: info?.uptime === undefined ? null : Number(info.uptime),
    latencyMs,
    databases: databases.map((d) => ({ ...d, tables: counts.get(d.name) ?? null, system: isSystemDatabase(s.engine, d.name), collation: meta.get(d.name) ?? null })),
    tablesPartial: counts.size < databases.length,
  };
}

const MYSQL_COUNTERS = [
  "Uptime", "Queries", "Questions", "Slow_queries", "Connections", "Threads_connected", "Threads_running", "Max_used_connections",
  "Aborted_connects", "Bytes_received", "Bytes_sent", "Com_select", "Com_insert", "Com_update", "Com_delete", "Open_tables",
  "Created_tmp_disk_tables", "Innodb_buffer_pool_reads", "Innodb_buffer_pool_read_requests", "Innodb_row_lock_waits",
];

export async function serverStatus(s: DbSession): Promise<ServerStatus> {
  if (s.engine === "mysql") {
    const counters = await s.rows(`SHOW GLOBAL STATUS WHERE Variable_name IN (${MYSQL_COUNTERS.map((n) => literal("mysql", n)).join(", ")})`);
    const [me] = await s.rows("SELECT CONNECTION_ID() AS id");
    const processes = await s.rows("SHOW FULL PROCESSLIST");
    return {
      counters: counters.map((r) => ({ name: String(r.Variable_name), value: String(r.Value) })),
      processes: processes.map((r) => ({
        id: String(r.Id),
        user: String(r.User),
        host: text(r.Host),
        db: text(r.db),
        state: [text(r.Command), text(r.State)].filter(Boolean).join(" · ") || null,
        seconds: r.Time === null ? null : Number(r.Time),
        query: text(r.Info),
        self: String(r.Id) === String(me?.id),
      })),
    };
  }
  const [row] = await s.rows(`select sum(numbackends)::text as connections, sum(xact_commit)::text as commits, sum(xact_rollback)::text as rollbacks,
    sum(blks_read)::text as blocks_read, sum(blks_hit)::text as blocks_hit, sum(tup_returned)::text as rows_returned, sum(tup_fetched)::text as rows_fetched,
    sum(tup_inserted)::text as rows_inserted, sum(tup_updated)::text as rows_updated, sum(tup_deleted)::text as rows_deleted,
    sum(deadlocks)::text as deadlocks, sum(temp_files)::text as temp_files from pg_stat_database`);
  const processes = await s.rows(`select pid::text as id, coalesce(usename, backend_type) as "user", client_addr::text as host, datname as db,
    concat_ws(' · ', state, wait_event) as state, extract(epoch from now() - query_start)::bigint as seconds, nullif(query, '') as query,
    pid = pg_backend_pid() as self from pg_stat_activity order by (state = 'active') desc nulls last, query_start desc nulls last limit 500`);
  return {
    counters: Object.entries(row ?? {}).map(([name, value]) => ({ name, value: text(value) ?? "—" })),
    processes: processes.map((r) => ({
      id: String(r.id),
      user: String(r.user ?? ""),
      host: text(r.host),
      db: text(r.db),
      state: text(r.state) || null,
      seconds: r.seconds === null ? null : Number(r.seconds),
      query: text(r.query),
      self: Boolean(r.self),
    })),
  };
}

export async function stopProcess(s: DbSession, id: string): Promise<void> {
  if (!/^\d{1,20}$/.test(id)) throw new DbQueryError("not a process id");
  if (s.engine === "mysql") {
    await s.run(`KILL ${id}`);
    return;
  }
  const [row] = await s.rows(`select pg_terminate_backend(${id}) as done`);
  if (!row?.done) throw new DbQueryError("that process is already gone");
}

export async function serverVariables(s: DbSession): Promise<ServerVariable[]> {
  if (s.engine === "mysql") {
    const rows = await s.rows("SHOW GLOBAL VARIABLES");
    return rows.map((r) => ({ name: String(r.Variable_name), value: String(r.Value ?? ""), description: null, editable: true }));
  }
  const rows = await s.rows("select name, current_setting(name, true) as value, short_desc, context from pg_settings order by name");
  return rows.map((r) => ({
    name: String(r.name),
    value: String(r.value ?? ""),
    description: text(r.short_desc),
    // `internal` is compiled in; `postmaster` would need a restart nobody here can do.
    editable: !["internal", "postmaster"].includes(String(r.context)),
  }));
}

export async function setVariable(s: DbSession, name: string, value: string): Promise<void> {
  if (s.engine === "mysql") {
    // A number in quotes is refused for a numeric variable, so it goes bare.
    await s.run(`SET GLOBAL ${ident(s, name)} = ${/^-?\d+(\.\d+)?$/.test(value) ? value : literal("mysql", value)}`);
    return;
  }
  const path = name.split(".").map((part) => ident(s, part)).join(".");
  await s.run(`alter system set ${path} = ${literal(s.engine, value)}`);
  await s.rows("select pg_reload_conf()");
}

function listing(rows: Record<string, unknown>[], columns: string[], note?: string): ServerListing {
  return { columns, rows: rows.map((r) => columns.map((c) => text(r[c]))), ...(note ? { note } : {}) };
}

export async function serverList(s: DbSession, list: ServerList): Promise<ServerListing> {
  if (s.engine === "mysql") {
    switch (list) {
      case "charsets":
        return listing(
          await s.rows(`SELECT COLLATION_NAME AS Collation, CHARACTER_SET_NAME AS Charset, IF(IS_DEFAULT = 'Yes', 'yes', '') AS 'Default' FROM information_schema.COLLATIONS
            WHERE CHARACTER_SET_NAME IS NOT NULL ORDER BY CHARACTER_SET_NAME, COLLATION_NAME`),
          ["Collation", "Charset", "Default"],
        );
      case "engines":
        return listing(await s.rows("SHOW ENGINES"), ["Engine", "Support", "Comment", "Transactions"]);
      case "plugins":
        return listing(await s.rows("SHOW PLUGINS"), ["Name", "Status", "Type", "Library", "License"]);
      case "replication": {
        const replica = await s.rows("SHOW SLAVE STATUS").catch(() => s.rows("SHOW REPLICA STATUS"));
        const primary = await s.rows("SHOW MASTER STATUS").catch(() => s.rows("SHOW BINARY LOG STATUS"));
        const facts = (role: string, row: Record<string, unknown> | undefined) => Object.entries(row ?? {}).map(([name, value]) => ({ Role: role, Name: name, Value: value }));
        const rows = [...facts("Primary", primary[0]), ...facts("Replica", replica[0])];
        return listing(rows, ["Role", "Name", "Value"], rows.length === 0 ? "This server is neither a replication primary nor a replica." : undefined);
      }
    }
  }
  switch (list) {
    case "charsets":
      return listing(
        await s.rows(`select collname as "Collation", coalesce(nullif(pg_encoding_to_char(collencoding), ''), 'any') as "Encoding", collcollate as "Locale"
          from pg_collation order by collname limit 2000`),
        ["Collation", "Encoding", "Locale"],
      );
    case "engines":
      throw new DbRefusal("PostgreSQL has no storage engines");
    case "plugins":
      return listing(
        await s.rows(`select name as "Extension", coalesce(installed_version, '') as "Installed", default_version as "Available", comment as "Description"
          from pg_available_extensions order by installed_version is null, name`),
        ["Extension", "Installed", "Available", "Description"],
      );
    case "replication": {
      const rows = await s.rows(`select application_name as "Replica", client_addr::text as "Address", state as "State", sync_state as "Sync", replay_lag::text as "Lag" from pg_stat_replication`);
      const [self] = await s.rows("select pg_is_in_recovery() as standby");
      return listing(rows, ["Replica", "Address", "State", "Sync", "Lag"], self?.standby ? "This server is a standby." : rows.length === 0 ? "No replica is connected to this server." : undefined);
    }
  }
}

/** Server-wide privileges an account can be given: real ones on MySQL, role attributes on PostgreSQL. */

export async function patchAccount(s: DbSession, name: string, patch: AccountPatch): Promise<void> {
  const grant = (patch.grant ?? []).map((p) => p.toUpperCase().trim());
  const revoke = (patch.revoke ?? []).map((p) => p.toUpperCase().trim());
  const known: readonly string[] = SERVER_PRIVILEGES[s.engine];
  for (const p of [...grant, ...revoke]) if (!known.includes(p)) throw new DbQueryError(`unknown privilege "${p}"`);

  if (s.engine === "mysql") {
    const account = mysqlAccount(name, patch.host ?? "%");
    const list = (names: string[]) => (names.includes("ALL") ? "ALL PRIVILEGES" : names.join(", "));
    if (patch.password !== undefined) await s.run(`ALTER USER ${account} IDENTIFIED BY ${literal("mysql", patch.password)}`);
    if (patch.locked !== undefined) await s.run(`ALTER USER ${account} ACCOUNT ${patch.locked ? "LOCK" : "UNLOCK"}`);
    if (grant.length > 0) await s.run(`GRANT ${list(grant)} ON *.* TO ${account}`);
    if (revoke.length > 0) await s.run(`REVOKE ${list(revoke)} ON *.* FROM ${account}`);
    return;
  }
  const options = [
    ...(patch.locked === undefined ? [] : [patch.locked ? "NOLOGIN" : "LOGIN"]),
    ...grant,
    ...revoke.map((p) => `NO${p}`),
    ...(patch.password === undefined ? [] : [`PASSWORD ${literal(s.engine, patch.password)}`]),
  ];
  if (options.length > 0) await s.run(`alter role ${ident(s, name)} with ${options.join(" ")}`);
}

/** Refuses what would lock this connection, or the engine itself, out. */
export async function requireDroppable(s: DbSession, name: string, host: string | undefined): Promise<void> {
  if (s.engine === "mysql") {
    const [me] = await s.rows("SELECT CURRENT_USER() AS account");
    if (me?.account === `${name}@${host ?? "%"}`) throw new DbRefusal("that is the account this connection signs in with");
    if (/^(mysql\.|mariadb\.sys$)/.test(name)) throw new DbRefusal("that is a system account");
    return;
  }
  const [me] = await s.rows(`select current_user = ${literal(s.engine, name)} as self, (select oid = 10 from pg_roles where rolname = ${literal(s.engine, name)}) as bootstrap`);
  if (me?.self) throw new DbRefusal("that is the role this connection signs in with");
  if (me?.bootstrap) throw new DbRefusal("that is the server's own superuser");
}
