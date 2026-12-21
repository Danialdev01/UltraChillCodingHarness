import { statfs } from "node:fs/promises";
import { freemem, hostname, loadavg, release, totalmem, uptime } from "node:os";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@ucch/db";
import type { BootRecord } from "./boot-record.js";
import type { Config } from "./config.js";
import type { DockerMonitor } from "./docker/monitor.js";
import { maskSecrets } from "./log-redact.js";
import { cleanValue, readOnly } from "./metrics-data.js";

/** Settings whose text is safe to show. Any other text setting is only said to be set. */
const SHOWN_TEXT = new Set<string>([
  "NODE_ENV",
  "LOG_LEVEL",
  "PUBLIC_SCHEME",
  "ROOT_DOMAIN",
  "DEFAULT_MODEL",
  "SEARCH_MODEL",
  "TRANSCRIBE_MODEL",
  "IMAGE_MODEL",
  "RESEARCH_SEARCH_MODEL",
  "DOC_VISION_MODEL",
  "WORKSPACE_ROOT",
  "CONNECT_MODE",
]);

/** The configuration: numbers and switches as they are, text only when it is known to be harmless. */
export function describeConfig(config: Config): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(config)) {
    if (value === undefined) continue;
    out[name] = typeof value === "number" || typeof value === "boolean" || SHOWN_TEXT.has(name) ? value : "<set>";
  }
  return out;
}

/** A part of the report, or why it could not be read: one missing view must not cost the rest. */
async function part<T>(read: () => Promise<T>): Promise<T | { unavailable: string }> {
  try {
    return await read();
  } catch (error) {
    return { unavailable: maskSecrets(error instanceof Error ? error.message : String(error)) };
  }
}

export interface SystemReportDeps {
  db: Database;
  config: Config;
  boot: BootRecord;
  /** Null when Docker is not configured. */
  docker: Pick<DockerMonitor, "list"> | null;
}

/** The machine, the configuration, the containers and the database's own statistics, as they stand now. */
export async function systemReport({ db, config, boot, docker }: SystemReportDeps) {
  const query = (text: SQL) => part(async () => cleanValue(await readOnly<Record<string, unknown>>(db, text)));
  const [disk, containers, size, tables, unusedIndexes, activity, blocked, statements] = await Promise.all([
    part(async () => {
      const fs = await statfs(config.WORKSPACE_ROOT);
      return { path: config.WORKSPACE_ROOT, totalBytes: fs.blocks * fs.bsize, freeBytes: fs.bavail * fs.bsize };
    }),
    part(async () => (docker ? cleanValue(await docker.list()) : { connected: false, reason: "Docker is not configured" })),
    query(sql`select pg_database_size(current_database())::float8 as bytes, version() as version`),
    query(sql`
      select relname as table, n_live_tup::float8 as live_rows, n_dead_tup::float8 as dead_rows,
        pg_total_relation_size(relid)::float8 as bytes, seq_scan::float8 as seq_scans, seq_tup_read::float8 as seq_rows_read,
        idx_scan::float8 as index_scans, last_autovacuum, last_autoanalyze
      from pg_stat_user_tables order by pg_total_relation_size(relid) desc limit 40`),
    query(sql`
      select s.relname as table, s.indexrelname as index, pg_relation_size(s.indexrelid)::float8 as bytes
      from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid
      where s.idx_scan = 0 and not i.indisunique order by pg_relation_size(s.indexrelid) desc limit 20`),
    query(sql`
      select pid, state, wait_event_type, wait_event, extract(epoch from now() - query_start)::float8 as seconds, left(query, 1000) as query
      from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle' order by query_start limit 50`),
    query(sql`
      select pid, pg_blocking_pids(pid) as blocked_by, left(query, 1000) as query from pg_stat_activity
      where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0 limit 50`),
    // Needs the extension (deploy/s6/s6-rc.d/postgres/run creates it); its texts carry no parameters.
    query(sql`
      select left(query, 1000) as query, calls::float8 as calls, total_exec_time as total_ms, mean_exec_time as mean_ms, max_exec_time as max_ms,
        rows::float8 as rows, shared_blks_read::float8 as blocks_read
      from pg_stat_statements
      where dbid = (select oid from pg_database where datname = current_database())
      order by total_exec_time desc limit 30`),
  ]);
  const [load1, load5, load15] = loadavg();
  const memory = process.memoryUsage();
  return {
    host: {
      hostname: hostname(),
      kernel: release(),
      node: process.version,
      uptimeSeconds: Math.round(uptime()),
      loadAverage: { "1m": load1, "5m": load5, "15m": load15 },
      memory: { totalBytes: totalmem(), freeBytes: freemem() },
      disk,
    },
    process: { pid: process.pid, uptimeSeconds: Math.round(process.uptime()), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal },
    /** Why the previous process ended, and OOM kills since. */
    boot,
    config: describeConfig(config),
    containers,
    database: { size, tables, unusedIndexes, activity, blocked, statements },
  };
}
