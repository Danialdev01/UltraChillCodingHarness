import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { maskSecrets } from "./log-redact.js";

/**
 * The services' logs, read back from disk for the live-metrics URL
 * (metrics-url-routes.ts).
 *
 * In the image each service's output passes through `s6-log`
 * (deploy/s6/s6-rc.d/<service>-log), which forwards it to the container's
 * log as before and keeps it in `LOG_DIR/<service>/`: `current`, and older
 * files named `@<time>.s`, each line prefixed with its time. Reading the
 * files rather than keeping lines in memory means a crash's own stack trace,
 * and everything before the restart, is still there.
 */

export const LOG_SERVICES = ["server", "web", "collab", "postgres"] as const;
export type LogService = (typeof LOG_SERVICES)[number];

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
export type LogLevelName = (typeof LOG_LEVELS)[number];

export interface LogEntry {
  /** When it was written; null for a line with no time of its own (development). */
  time: string | null;
  service: LogService;
  level: LogLevelName;
  message: string;
  /** The line's other fields: `err` with its stack, ids, durations. */
  fields?: Record<string, unknown>;
}

export interface LogQuery {
  services: readonly LogService[];
  /** This level and worse. */
  level: LogLevelName;
  /** Text the line must contain, in any case. */
  text?: string;
  since?: number;
  until?: number;
  limit: number;
}

/** Read per service and request, newest first: the most the rotation keeps in one directory. */
const MAX_SCAN_BYTES = 100 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_MESSAGE = 8_000;

/** s6-log's `T` prefix: local time, to the nanosecond, then two spaces. */
const PREFIX = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3})\d* {2}/;
const PINO_LEVELS: Record<number, LogLevelName> = { 10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };

function guessLevel(text: string): LogLevelName {
  if (/\b(FATAL|PANIC)\b/.test(text)) return "fatal";
  if (/\b(ERROR|[A-Za-z]*Error)\b|⨯|\bUnhandled/.test(text)) return "error";
  if (/\b(WARN|WARNING|Warning)\b|⚠/.test(text)) return "warn";
  return "info";
}

/** Whether a line carries on the one before it: a stack frame, or a statement over several lines. */
const continues = (text: string) => /^(\s|\}|Node\.js v)/.test(text);

function parseEntry(service: LogService, lines: string[]): LogEntry {
  const prefix = PREFIX.exec(lines[0]!);
  // Local time, as s6-log wrote it on this same machine.
  let time = prefix ? new Date(`${prefix[1]}T${prefix[2]}`).toISOString() : null;
  const text = lines.map((line) => line.replace(PREFIX, "")).join("\n");
  if (text.startsWith("{")) {
    try {
      const { level, time: at, msg, pid: _pid, hostname: _hostname, ...fields } = JSON.parse(text) as Record<string, unknown>;
      if (typeof at === "number") time = new Date(at).toISOString();
      const err = fields.err as { message?: unknown } | undefined;
      const named = typeof level === "number" ? PINO_LEVELS[level] : LOG_LEVELS.find((l) => l === level);
      return {
        time,
        service,
        // The server's own `console.warn(JSON…)` lines carry no level.
        level: named ?? (fields.error ? "error" : "info"),
        message: maskSecrets(String(msg ?? err?.message ?? "")).slice(0, MAX_MESSAGE),
        ...(Object.keys(fields).length ? { fields } : {}),
      };
    } catch {
      // Not JSON after all; as text.
    }
  }
  return { time, service, level: guessLevel(text), message: maskSecrets(text).slice(0, MAX_MESSAGE) };
}

/** A file's lines, last first. A file over the limit is read from its end. */
async function linesFromEnd(path: string): Promise<{ lines: string[]; bytes: number; cut: boolean }> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, MAX_FILE_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    if (size > length) lines.shift();
    return { lines: lines.reverse(), bytes: length, cut: size > length };
  } finally {
    await file.close();
  }
}

/** `current`, then the rotated files from newest to oldest: their names sort by time. */
async function logFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const rotated = names.filter((name) => name.startsWith("@")).sort().reverse();
  return [...(names.includes("current") ? ["current"] : []), ...rotated].map((name) => join(dir, name));
}

export class ServiceLogs {
  constructor(
    private readonly root: string,
    /** Cleans the fields of a line (`cleanValue`). */
    private readonly clean: (value: unknown) => unknown,
  ) {}

  /** One service's matching entries, newest first; one over the limit says there are more. */
  async #readService(service: LogService, query: LogQuery): Promise<{ entries: LogEntry[]; found: boolean; cut: boolean }> {
    const files = await logFiles(join(this.root, service));
    const floor = LOG_LEVELS.indexOf(query.level);
    const text = query.text?.toLowerCase();
    const entries: LogEntry[] = [];
    let scanned = 0;
    let cut = false;
    // Lines seen from the end that carry on an earlier one not reached yet.
    let tail: string[] = [];
    for (const path of files) {
      if (scanned >= MAX_SCAN_BYTES) {
        cut = true;
        break;
      }
      let read: Awaited<ReturnType<typeof linesFromEnd>>;
      try {
        read = await linesFromEnd(path);
      } catch {
        // Rotated away between the listing and the read.
        continue;
      }
      scanned += read.bytes;
      cut ||= read.cut;
      for (const line of read.lines) {
        if (line === "") continue;
        if (continues(line.replace(PREFIX, ""))) {
          tail.push(line);
          continue;
        }
        const entry = parseEntry(service, [line, ...tail.reverse()]);
        tail = [];
        const at = entry.time ? Date.parse(entry.time) : null;
        if (at !== null && query.until !== undefined && at >= query.until) continue;
        if (at !== null && query.since !== undefined && at < query.since) return { entries, found: true, cut: false };
        if (LOG_LEVELS.indexOf(entry.level) < floor) continue;
        if (entry.fields) entry.fields = this.clean(entry.fields) as Record<string, unknown>;
        // Searched as it is shown, so a search cannot find what was masked.
        if (text && !`${entry.message}\n${entry.fields ? JSON.stringify(entry.fields) : ""}`.toLowerCase().includes(text)) continue;
        entries.push(entry);
        if (entries.length > query.limit) return { entries, found: true, cut: false };
      }
    }
    return { entries, found: files.length > 0, cut };
  }

  /** Entries that match, newest first across the services. */
  async read(query: LogQuery) {
    const results = await Promise.all(query.services.map(async (service) => ({ service, ...(await this.#readService(service, query)) })));
    const merged = results
      .flatMap((result) => result.entries)
      .sort((a, b) => (b.time ? Date.parse(b.time) : 0) - (a.time ? Date.parse(a.time) : 0));
    const entries = merged.slice(0, query.limit);
    const last = entries.at(-1);
    return {
      entries,
      /** Pass as `until` for the page before this one; null when this is all there is. */
      nextUntil: merged.length > entries.length ? (last?.time ?? null) : null,
      /** Services asked for that have no log here. */
      missing: results.filter((result) => !result.found).map((result) => result.service),
      /** Older lines exist that were not read. */
      truncated: results.some((result) => result.cut),
    };
  }
}

/** One failure's shape: ids, numbers and quoted values out, so repeats count as one. */
export function errorShape(message: string): string {
  return message
    .split("\n")[0]!
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<id>")
    .replace(/\d+(\.\d+)?/g, "N")
    .slice(0, 300);
}

export interface ErrorGroup {
  message: string;
  count: number;
  service: LogService;
  level: LogLevelName;
  firstSeen: string | null;
  lastSeen: string | null;
  /** The newest one, whole. */
  latest: LogEntry;
}

/** Entries grouped by shape, most frequent first. Expects them newest first. */
export function groupErrors(entries: LogEntry[]): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  for (const entry of entries) {
    const inner = (entry.fields?.err as { message?: unknown } | undefined)?.message;
    const message = errorShape(inner && inner !== entry.message ? `${entry.message}: ${String(inner)}` : entry.message);
    const key = `${entry.service}\n${message}`;
    const group = groups.get(key);
    if (group) {
      group.count++;
      group.firstSeen = entry.time ?? group.firstSeen;
    } else {
      groups.set(key, { message, count: 1, service: entry.service, level: entry.level, firstSeen: entry.time, lastSeen: entry.time, latest: entry });
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}
