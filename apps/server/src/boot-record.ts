import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Why the previous server process ended (plan15 L3d): each process writes a
 * marker when it starts and again as it exits, beside the credential
 * directories. A marker with no exit means the process never got to write
 * one -- SIGKILL, an OOM kill, a power cut. The cgroup's `oom_kill` count,
 * compared with the one the last boot saw, tells the OOM kill apart.
 */
export interface ExitMarker {
  pid: number;
  startedAt: string;
  /** The cgroup's `oom_kill` count when this process started; null without one. */
  oomKills: number | null;
  exit?: { code?: number; signal?: string; /** The error it shut down for (`process-guard.ts`). */ crash?: string; at: string };
}

export interface BootRecord {
  type: "server.booted";
  pid: number;
  at: string;
  previous:
    | { known: false }
    | {
        known: true;
        pid: number;
        startedAt: string;
        /** How it ended: `signal` or `code` from its own marker; neither when it never wrote one. */
        exitCode: number | null;
        signal: string | null;
        /** The uncaught error it shut down for; null when it ended for anything else. */
        crash: string | null;
        exitedAt: string | null;
        /** It ended without writing its exit: killed outright, or crashed hard. */
        unclean: boolean;
      };
  /** The cgroup's `oom_kill` count now, and how many since the last boot; null without a cgroup reading. */
  oomKills: number | null;
  oomKillsSinceLastBoot: number | null;
}

/** The `oom_kill` line of a cgroup v2 `memory.events` (or v1 `memory.oom_control`). */
export function parseOomKills(text: string): number | null {
  const match = /^oom_kill\s+(\d+)\s*$/m.exec(text);
  return match ? Number(match[1]) : null;
}

/** The server's cgroup `oom_kill` count, when it has one to read. */
export function readOomKills(paths: readonly string[] = ["/sys/fs/cgroup/memory.events", "/sys/fs/cgroup/memory/memory.oom_control"]): number | null {
  for (const path of paths) {
    try {
      const count = parseOomKills(readFileSync(path, "utf8"));
      if (count !== null) return count;
    } catch {
      // Not this cgroup version, or not in a cgroup.
    }
  }
  return null;
}

/** What the boot records of the process before it, from its marker. */
export function bootRecord(previous: ExitMarker | null, oomKills: number | null, now: Date, pid: number): BootRecord {
  const since = previous?.oomKills != null && oomKills !== null && oomKills >= previous.oomKills ? oomKills - previous.oomKills : null;
  return {
    type: "server.booted",
    pid,
    at: now.toISOString(),
    previous: previous
      ? {
          known: true,
          pid: previous.pid,
          startedAt: previous.startedAt,
          exitCode: previous.exit?.code ?? null,
          signal: previous.exit?.signal ?? null,
          crash: previous.exit?.crash ?? null,
          exitedAt: previous.exit?.at ?? null,
          unclean: !previous.exit,
        }
      : { known: false },
    oomKills,
    oomKillsSinceLastBoot: since,
  };
}

function readMarker(path: string): ExitMarker | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<ExitMarker>;
    return typeof value.pid === "number" && typeof value.startedAt === "string" ? (value as ExitMarker) : null;
  } catch {
    return null;
  }
}

/** One start of the server, and whether the process before it ended without being told to. */
export interface BootHistoryEntry {
  at: string;
  crashed: boolean;
}

const BOOTS_KEPT = 500;

/** The starts kept in `path`, oldest first. */
export function readBootHistory(path: string): BootHistoryEntry[] {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(value) ? value.filter((row): row is BootHistoryEntry => typeof row?.at === "string" && typeof row.crashed === "boolean") : [];
  } catch {
    return [];
  }
}

/** Whether the process before this one crashed or was killed, rather than being stopped. */
export function endedByCrash(record: BootRecord): boolean {
  const { previous } = record;
  return previous.known && (previous.unclean || previous.crash !== null || (previous.signal === null && (previous.exitCode ?? 0) !== 0));
}

/** Adds this start to the history the reliability figures count crashes from. */
export function keepBoot(path: string, record: BootRecord): BootHistoryEntry[] {
  const kept = [...readBootHistory(path), { at: record.at, crashed: endedByCrash(record) }].slice(-BOOTS_KEPT);
  try {
    writeFile(path, kept);
  } catch {
    // A read-only data directory: counted for this process only.
  }
  return kept;
}

function writeMarker(path: string, marker: ExitMarker): void {
  writeFile(path, marker);
}

function writeFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

/**
 * Reads the last process's marker, writes this one's, and returns the boot
 * record. `exited` records how this process ends: a signal from the shutdown
 * handler, then the exit code from `process.on("exit")` (synchronous, so it
 * runs even on `process.exit`).
 */
export function recordBoot(path: string, options: { oomKills?: number | null; now?: Date; pid?: number } = {}): {
  record: BootRecord;
  exited(exit: { code?: number; signal?: string; crash?: string }): void;
} {
  const now = options.now ?? new Date();
  const pid = options.pid ?? process.pid;
  const oomKills = options.oomKills === undefined ? readOomKills() : options.oomKills;
  const record = bootRecord(readMarker(path), oomKills, now, pid);
  const marker: ExitMarker = { pid, startedAt: now.toISOString(), oomKills };
  try {
    writeMarker(path, marker);
  } catch {
    // A read-only data directory: the next boot just cannot say.
  }
  return {
    record,
    exited: (exit) => {
      // A signal first (the shutdown handler), then the code it exits with: keep both.
      marker.exit = { ...marker.exit, ...exit, at: new Date().toISOString() };
      try {
        writeMarker(path, marker);
      } catch {
        // As above.
      }
    },
  };
}
