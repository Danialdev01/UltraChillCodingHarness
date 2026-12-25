import { readlink } from "node:fs/promises";
import { readdir, readFile } from "@ucch/workspace-fs/fs";
import { availableParallelism } from "node:os";
import { basename } from "node:path";
import { registry as defaultRegistry, type Registry } from "./metrics.js";

/**
 * Where the container's CPU and memory go, by service and by kind of child.
 *
 * Every 15 s this reads `/proc/<pid>/stat`, `statm` and `cmdline` for every
 * process it can see (all world-readable, so the unprivileged `node` user
 * can), and the container's cgroup files. `/metrics` then shows, per group,
 * resident memory, live process count and CPU seconds used.
 *
 * Groups are found through the parent chain. The roots are the container's
 * services: this server (its own pid), the web app (`node server.js`), the
 * postmaster and MariaDB. Everything under this server -- terminals, agent
 * CLIs, git, users' dev servers -- is grouped by what the process itself is
 * (`claude`, `shell`, `git`, ...), since that is what decides its cost. Any
 * process under no root (s6, the shell running a service script) is
 * `system`.
 *
 * What an agent or terminal left running once it ended is `background`: its
 * parent is gone, so it hangs off pid 1 instead of this server
 * (background-processes.ts).
 *
 * Memory is each process's private pages: resident minus shared. The
 * shared part is mostly the program and its libraries -- the same `node`
 * binary in the server, the web app and every dev server -- which plain RSS
 * counts once per process, and which is page cache the container's own
 * figure (`docker stats`) leaves out. Postgres adds one thing back: every
 * backend maps `shared_buffers`, so its figure also carries the largest
 * shared size any one backend has -- the buffers once, as the kernel holds
 * them. Added up, the groups land within a few percent of `docker stats`.
 */

/** Seconds between samples. */
const INTERVAL_MS = 15_000;
/** A runaway fork bomb must not turn one sample into a minute of reads. */
const MAX_PIDS = 2_000;
/**
 * `/proc` reports CPU time in clock ticks. `USER_HZ` is 100 on every Linux
 * architecture Node is built for; it is not the kernel's `HZ`.
 */
const TICKS_PER_SECOND = 100;
const PAGE_SIZE = 4096;

export type Service = "server" | "web" | "postgres" | "mysqld";
export type ChildClass = "claude" | "codex" | "shell" | "git" | "rg" | "python" | "soffice" | "chromium" | "code-index" | "other";
export type Group = Service | ChildClass | "background" | "system";

export interface ProcStat {
  pid: number;
  ppid: number;
  /** The kernel session it is in (setsid), which outlives its parents. */
  session: number;
  /** The kernel's short name for the process (`comm`), at most 15 bytes. */
  comm: string;
  /** User plus system CPU time, in clock ticks. */
  cpuTicks: number;
  /** Ticks after boot the process started: with the pid, its identity. */
  startTime: number;
}

export interface ProcMemory {
  /** Resident pages, in bytes. */
  resident: number;
  /** Resident pages shared with other processes (file-backed or shmem), in bytes. */
  shared: number;
}

/**
 * One line of `/proc/<pid>/stat`. The second field is the name in
 * parentheses, which may itself hold spaces and parentheses, so the fields
 * after it are counted from the last `)`.
 */
export function parseStat(text: string): ProcStat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  // `rest[0]` is field 3 (state); field n is `rest[n - 3]`.
  const ppid = Number(rest[1]);
  const session = Number(rest[3]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const startTime = Number(rest[19]);
  if (![pid, ppid, session, utime, stime, startTime].every(Number.isFinite)) return null;
  return { pid, ppid, session, comm: text.slice(open + 1, close), cpuTicks: utime + stime, startTime };
}

/** `/proc/<pid>/statm`: sizes in pages; the second field is resident, the third shared. */
export function parseStatm(text: string, pageSize = PAGE_SIZE): ProcMemory | null {
  const fields = text.trim().split(/\s+/).map(Number);
  if (fields.length < 3 || !fields.slice(0, 3).every(Number.isFinite)) return null;
  return { resident: fields[1]! * pageSize, shared: fields[2]! * pageSize };
}

/** A NUL-separated `/proc/<pid>/cmdline` as its arguments. */
export function parseCmdline(text: string): string[] {
  return text.split("\0").filter((arg) => arg.length > 0);
}

/** `key value` lines, as `memory.stat` and `memory.events` write them. */
export function parseKeyValues(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (key && value !== undefined && Number.isFinite(Number(value))) out.set(key, Number(value));
  }
  return out;
}

/**
 * A PSI file (`memory.pressure`, `/proc/pressure/memory`): the share of the
 * last 10 s that some task spent stalled waiting for memory, as a percent.
 * Null without a `some` line.
 */
export function parsePressure(text: string): number | null {
  const match = /^some\b.*?\bavg10=([\d.]+)/m.exec(text);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

/** `memory.max` is a byte count or the word `max` (no limit). */
export function parseMemoryMax(text: string): number | null {
  const value = text.trim();
  if (value === "max" || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** s6's process above each of the container's services. */
export const SUPERVISOR = "s6-supervise";

const SHELLS = new Set(["bash", "sh", "dash", "zsh", "fish", "ksh", "tcsh", "csh"]);

/**
 * What kind of child a process is, from its kernel name and its first two
 * arguments: a CLI shipped as a Node script runs as `node .../claude`, and
 * one that sets its title shows the title as `comm`.
 */
export function classify(comm: string, argv: readonly string[]): ChildClass {
  const names = [comm, ...argv.slice(0, 2).map((arg) => basename(arg))].map((name) => name.toLowerCase());
  for (const name of names) {
    if (name.startsWith("claude")) return "claude";
    if (name.startsWith("codex")) return "codex";
  }
  const own = names[0]!;
  const program = names[1] ?? own;
  if (isCodeIndex(own, argv)) return "code-index";
  for (const name of [own, program]) {
    if (SHELLS.has(name.replace(/^-/, ""))) return "shell";
    if (name === "git" || name.startsWith("git-")) return "git";
    if (name === "rg") return "rg";
    if (/^python\d*(\.\d+)?$/.test(name)) return "python";
    if (name.startsWith("soffice") || name.startsWith("libreoffice") || name === "oosplash") return "soffice";
    if (name.startsWith("chrom") || name === "headless_shell") return "chromium";
  }
  return "other";
}

/** codebase-memory-mcp, its daemon or a worker: `comm` is cut to 15 bytes. */
function isCodeIndex(comm: string, argv: readonly string[]): boolean {
  return comm.toLowerCase().startsWith("codebase-memor") || (argv[0] !== undefined && basename(argv[0]) === "codebase-memory-mcp");
}

/**
 * Which service a process outside the server's tree roots, if any. The
 * server is found by its pid, not here: a user's dev server may well be a
 * `node server.js` too.
 */
export function serviceOf(proc: ProcStat, argv: readonly string[]): Exclude<Service, "server"> | "code-index" | null {
  // The code index's daemon detaches from the server's tree (plan7 §4):
  // it and its workers are found by their executable wherever they run.
  if (isCodeIndex(proc.comm, argv)) return "code-index";
  if (proc.comm === "mysqld" || proc.comm === "mariadbd") return "mysqld";
  if (proc.comm === "postgres") return "postgres";
  if (proc.comm.startsWith("next-server")) return "web";
  if (proc.comm === "node" && argv[1] && basename(argv[1]) === "server.js") return "web";
  return null;
}

/** The pids from `pid` up to the top of what is visible, nearest first. */
export function ancestryOf(byPid: ReadonlyMap<number, { stat: ProcStat }>, pid: number): number[] {
  // With a seen set: a pid reused between two reads could, in principle,
  // point a process at its own child.
  const chain: number[] = [];
  const seen = new Set<number>();
  for (let current = pid; byPid.has(current) && !seen.has(current); current = byPid.get(current)!.stat.ppid) {
    seen.add(current);
    chain.push(current);
  }
  return chain;
}

export interface ProcSample {
  stat: ProcStat;
  memory: ProcMemory;
  argv: string[];
  /** Its working folder; read only for what is outside this server's tree, null where it cannot be. */
  cwd?: string | null;
}

export interface GroupTotals {
  /** Private resident bytes (postgres: plus its shared buffers once). */
  rss: number;
  processes: number;
}

/**
 * Totals per group for one snapshot of the process table, and each
 * process's group (the CPU accounting needs it).
 *
 * A process under this server is labelled by what it is itself, so a shell's
 * `git` is `git` and an agent's `rg` is `rg`. Anything else takes the
 * service at the top of its chain -- the first ancestor that is one, so a
 * postgres backend climbs to the postmaster -- or `system`, unless it is
 * among `background`, the pids left running.
 */
export function aggregate(
  samples: readonly ProcSample[],
  selfPid: number,
  background: ReadonlySet<number> = new Set(),
): { groups: Map<Group, GroupTotals>; groupOf: Map<number, Group> } {
  const byPid = new Map(samples.map((sample) => [sample.stat.pid, sample]));

  // Under s6 the web app is the `next-server` it supervises, not any other.
  const isSupervisor = (pid: number) => byPid.get(pid)!.stat.comm === SUPERVISOR;
  const s6 = samples.some((sample) => isSupervisor(sample.stat.pid));
  const groupOf = new Map<number, Group>();
  for (const sample of samples) {
    const { pid } = sample.stat;
    const chain = ancestryOf(byPid, pid);
    let group: Group;
    if (pid === selfPid) group = "server";
    else if (chain.includes(selfPid)) group = classify(sample.stat.comm, sample.argv);
    else if (background.has(pid)) group = "background";
    else {
      // The outermost service wins, so a postgres backend counts as the
      // postmaster's and a child of the web app as the web app's.
      group = "system";
      for (const ancestor of chain) {
        const at = byPid.get(ancestor)!;
        group = serviceOf(at.stat, at.argv) ?? group;
      }
      if (group === "web" && s6 && !chain.some(isSupervisor)) group = "system";
    }
    groupOf.set(pid, group);
  }

  const groups = new Map<Group, GroupTotals>();
  let postgresSharedMax = 0;
  for (const sample of samples) {
    const group = groupOf.get(sample.stat.pid)!;
    const totals = groups.get(group) ?? { rss: 0, processes: 0 };
    totals.processes++;
    totals.rss += Math.max(0, sample.memory.resident - sample.memory.shared);
    if (group === "postgres") postgresSharedMax = Math.max(postgresSharedMax, sample.memory.shared);
    groups.set(group, totals);
  }
  const postgres = groups.get("postgres");
  if (postgres) postgres.rss += postgresSharedMax;
  return { groups, groupOf };
}

const CHILD_CLASSES: readonly ChildClass[] = [
  "claude",
  "codex",
  "shell",
  "git",
  "rg",
  "python",
  "soffice",
  "chromium",
  "code-index",
  "other",
];
export const GROUPS: readonly Group[] = ["server", "web", "postgres", "mysqld", ...CHILD_CLASSES, "background", "system"];

export interface CgroupSample {
  current: number | null;
  max: number | null;
  stat: Map<string, number>;
  events: Map<string, number>;
  swap: number | null;
  /** `memory.pressure`'s `some avg10`, percent; absent without PSI. */
  pressureSome?: number | null;
}

export interface ResourceSamplerOptions {
  /** Where `/proc` is; a test points it at fixtures. */
  procRoot?: string;
  cgroupRoot?: string;
  intervalMs?: number;
  selfPid?: number;
  registry?: Registry;
  /** Finds what was left running (background-processes.ts). Without it nothing is `background`. */
  findBackground?: (samples: readonly ProcSample[]) => BackgroundLaunch[];
  /** Called with each sample when `LOG_RESOURCE_SAMPLES` is on. */
  log?: (sample: { groups: Record<string, GroupTotals>; cgroup: CgroupSample }) => void;
  /** Called after every sample: the turn scheduler looks at its queue again. */
  onSample?: () => void;
  now?: () => number;
}

/** `/proc/meminfo`'s `MemTotal` and `MemAvailable`, in bytes; null without them. */
export function parseMeminfo(text: string): { total: number; available: number } | null {
  const kb = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return match ? Number(match[1]) * 1024 : null;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  return total !== null && available !== null ? { total, available } : null;
}

/**
 * Memory in use against what there is, for admission: whichever of the
 * cgroup (its limit, use less reclaimable `inactive_file`, as `docker stats`
 * counts it) and the host (total less `MemAvailable`) is nearer full. The
 * host counts because a container without a limit, or with one above the
 * machine's RAM, runs out when the machine does.
 */
export function memoryInUse(
  cgroup: CgroupSample | null,
  host: { total: number; available: number } | null,
): { usedBytes: number; limitBytes: number } | null {
  const candidates: { usedBytes: number; limitBytes: number }[] = [];
  if (cgroup?.current != null && cgroup.max != null && cgroup.max > 0) {
    const used = Math.max(0, cgroup.current - (cgroup.stat.get("inactive_file") ?? 0));
    candidates.push({ usedBytes: used, limitBytes: cgroup.max });
  }
  if (host && host.total > 0) candidates.push({ usedBytes: Math.max(0, host.total - host.available), limitBytes: host.total });
  if (candidates.length === 0) return null;
  return candidates.reduce((a, b) => (b.usedBytes / b.limitBytes > a.usedBytes / a.limitBytes ? b : a));
}

/**
 * `cpu.max` is `<quota> <period>` in microseconds, or `max <period>` for no
 * quota: the cores the cgroup may use, or null when it is not capped.
 */
export function parseCpuMax(text: string): number | null {
  const [quota, period] = text.trim().split(/\s+/);
  if (!quota || quota === "max") return null;
  const q = Number(quota);
  const p = Number(period ?? 100_000);
  return Number.isFinite(q) && Number.isFinite(p) && q > 0 && p > 0 ? q / p : null;
}

/**
 * The first line of `/proc/stat`, the whole machine's CPU time in ticks:
 * `total` is every field through `steal`, `busy` that less idle and iowait.
 */
export function parseProcStatCpu(text: string): { busy: number; total: number } | null {
  const line = text.split("\n").find((candidate) => candidate.startsWith("cpu "));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (fields.length < 4 || !fields.every(Number.isFinite)) return null;
  const total = fields.reduce((a, b) => a + b, 0);
  const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
  return { busy: total - idle, total };
}

/** How much the smoothed CPU figure moves toward each new one: about three samples' memory. */
const CPU_SMOOTHING = 0.5;

/** One CPU reading: percent of what the server may use, smoothed and as sampled. */
export interface CpuReading {
  /** Smoothed over the last few samples: what decisions use, so one spike decides nothing. */
  percent: number;
  /** This sample's own figure: what a meter shows. */
  rawPercent: number;
  /** Cores the server may use: the cgroup's quota, or the machine's. */
  cores: number;
  at: number;
}

/** What one agent or terminal command left running (background-processes.ts). */
export interface BackgroundLaunch {
  /** The kernel session and the start time of its oldest process: never a reused pid's. */
  id: string;
  projectId: string;
  /** Its programs by name, heaviest first. Never arguments: they can hold secrets. */
  label: string;
  pids: number[];
  /** Its oldest process's, in ticks after boot. */
  startTime: number;
}

/** One launch's share, from the last sample: a row of Settings → Admin → Usage. */
export interface BackgroundUsage extends TreeUsage {
  id: string;
  projectId: string;
  label: string;
  startedAt: string | null;
}

/** A process tree's share, from the last sample (plan6 §2): which agent to pause. */
export interface TreeUsage {
  /** Private resident bytes of the root and everything under it. */
  rssBytes: number;
  /** CPU over the last interval, percent of one core. */
  cpuPercentOfCore: number;
  processes: number;
}

/** Every process that can be read, with the working folder of those outside `selfPid`'s tree. */
export async function readProcessTable(procRoot: string, selfPid: number): Promise<ProcSample[]> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return [];
  }
  const pids = entries.filter((name) => /^\d+$/.test(name)).slice(0, MAX_PIDS);
  const read = await Promise.all(
    pids.map(async (pid): Promise<ProcSample | null> => {
      try {
        const [statText, statmText, cmdline] = await Promise.all([
          readFile(`${procRoot}/${pid}/stat`, "utf8"),
          readFile(`${procRoot}/${pid}/statm`, "utf8"),
          readFile(`${procRoot}/${pid}/cmdline`, "utf8"),
        ]);
        const stat = parseStat(statText);
        const memory = parseStatm(statmText);
        if (!stat || !memory) return null;
        return { stat, memory, argv: parseCmdline(cmdline) };
      } catch {
        // Gone between the listing and the read, or not ours to read.
        return null;
      }
    }),
  );
  const samples = read.filter((sample): sample is ProcSample => sample !== null);
  const byPid = new Map(samples.map((sample) => [sample.stat.pid, sample]));
  await Promise.all(
    samples.map(async (sample) => {
      if (ancestryOf(byPid, sample.stat.pid).includes(selfPid)) return;
      sample.cwd = await readlink(`${procRoot}/${sample.stat.pid}/cwd`).catch(() => null);
    }),
  );
  return samples;
}

export class ResourceSampler {
  readonly #procRoot: string;
  readonly #cgroupRoot: string;
  readonly #intervalMs: number;
  readonly #selfPid: number;
  readonly #log: ResourceSamplerOptions["log"];
  readonly #onSample: ResourceSamplerOptions["onSample"];
  readonly #now: () => number;
  readonly #findBackground: ResourceSamplerOptions["findBackground"];
  #lastBackground: BackgroundLaunch[] = [];
  #lastHost: { total: number; available: number } | null = null;
  #lastPressure: number | null = null;
  #lastSampleAt: number | null = null;
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  /** CPU ticks last seen per process, keyed by pid and start time so a reused pid starts afresh. */
  #lastTicks = new Map<string, number>();
  #lastOomKills: number | null = null;
  #lastCgroup: CgroupSample | null = null;
  /** The last CPU counters, cgroup (microseconds) or host (ticks), and when they were read. */
  #lastCpu: { kind: "cgroup"; usageUsec: number; at: number } | { kind: "host"; busy: number; total: number } | null = null;
  #cpuReading: CpuReading | null = null;
  /** The last sample's processes, for `treeUsage`. */
  #lastProcs: { pid: number; ppid: number; rss: number; ticks: number }[] = [];
  #lastIntervalMs = 0;
  /** When the machine booted, in ms: what a process's start time counts from. */
  #lastBootMs: number | null = null;
  #currentIntervalMs: number;
  /** The last sample's totals per group, with the CPU ticks each used since the one before. */
  #lastGroups: { group: Group; rss: number; processes: number; ticks: number }[] = [];

  readonly #rss;
  readonly #processes;
  readonly #cpu;
  readonly #cgroupMemory;
  readonly #oomKills;

  constructor(options: ResourceSamplerOptions = {}) {
    this.#procRoot = options.procRoot ?? "/proc";
    this.#cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
    this.#intervalMs = options.intervalMs ?? INTERVAL_MS;
    this.#currentIntervalMs = this.#intervalMs;
    this.#selfPid = options.selfPid ?? process.pid;
    this.#log = options.log;
    this.#onSample = options.onSample;
    this.#now = options.now ?? Date.now;
    this.#findBackground = options.findBackground;
    const registry = options.registry ?? defaultRegistry;
    this.#rss = registry.gauge("resource_rss_bytes", "Private resident memory by service or kind of child process; postgres includes its shared buffers once", ["group"]);
    this.#processes = registry.gauge("resource_processes", "Live processes by service or kind of child process", [
      "group",
    ]);
    this.#cpu = registry.counter(
      "resource_cpu_seconds_total",
      "CPU time used by service or kind of child process, sampled every 15 s",
      ["group"],
    );
    this.#cgroupMemory = registry.gauge(
      "cgroup_memory_bytes",
      "The container's memory as its cgroup accounts it: current, max, anon, file, shmem, swap",
      ["type"],
    );
    this.#oomKills = registry.counter("cgroup_oom_kills_total", "Processes the kernel OOM-killed in this cgroup");
  }

  /** Samples now and then every interval. False when there is no `/proc` to read. */
  async start(): Promise<boolean> {
    try {
      await readFile(`${this.#procRoot}/self/stat`, "utf8");
    } catch {
      return false;
    }
    await this.sample();
    this.#arm();
    return true;
  }

  #arm(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = setInterval(() => void this.sample(), this.#currentIntervalMs);
    this.#timer.unref();
  }

  /**
   * Samples this often from now on; the default again with null. The
   * resource governor asks for every 5 s while limits are on, since a
   * limit decided on figures 15 s old is decided late.
   */
  setInterval(ms: number | null): void {
    const next = ms ?? this.#intervalMs;
    if (next === this.#currentIntervalMs) return;
    this.#currentIntervalMs = next;
    if (this.#timer) this.#arm();
  }

  /** CPU use from the last two samples; null until there have been two. */
  get cpuReading(): CpuReading | null {
    return this.#cpuReading;
  }

  /**
   * The share of `rootPid` and everything under it, from the last sample.
   * Null when the process was not in it.
   */
  treeUsage(rootPid: number): TreeUsage | null {
    if (!this.#lastProcs.some((proc) => proc.pid === rootPid)) return null;
    const children = new Map<number, number[]>();
    for (const proc of this.#lastProcs) {
      const list = children.get(proc.ppid);
      if (list) list.push(proc.pid);
      else children.set(proc.ppid, [proc.pid]);
    }
    const byPid = new Map(this.#lastProcs.map((proc) => [proc.pid, proc]));
    let rssBytes = 0;
    let ticks = 0;
    let processes = 0;
    const seen = new Set<number>();
    const stack = [rootPid];
    while (stack.length > 0) {
      const pid = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const proc = byPid.get(pid);
      if (!proc) continue;
      rssBytes += proc.rss;
      ticks += proc.ticks;
      processes++;
      stack.push(...(children.get(pid) ?? []));
    }
    const seconds = this.#lastIntervalMs / 1000;
    return { rssBytes, cpuPercentOfCore: seconds > 0 ? (ticks / TICKS_PER_SECOND / seconds) * 100 : 0, processes };
  }

  /** Each service and kind of child from the last sample: Settings → Admin → Usage's top consumers. */
  groupUsage(): { group: Group; rssBytes: number; cpuPercentOfCore: number; processes: number }[] {
    const seconds = this.#lastIntervalMs / 1000;
    return this.#lastGroups.map((entry) => ({
      group: entry.group,
      rssBytes: entry.rss,
      cpuPercentOfCore: seconds > 0 ? (entry.ticks / TICKS_PER_SECOND / seconds) * 100 : 0,
      processes: entry.processes,
    }));
  }

  /** What agents and terminals left running, from the last sample. */
  backgroundUsage(): BackgroundUsage[] {
    const seconds = this.#lastIntervalMs / 1000;
    const byPid = new Map(this.#lastProcs.map((proc) => [proc.pid, proc]));
    return this.#lastBackground.map((launch) => {
      const procs = launch.pids.flatMap((pid) => byPid.get(pid) ?? []);
      const ticks = procs.reduce((sum, proc) => sum + proc.ticks, 0);
      return {
        id: launch.id,
        projectId: launch.projectId,
        label: launch.label,
        startedAt: this.#lastBootMs === null ? null : new Date(this.#lastBootMs + (launch.startTime / TICKS_PER_SECOND) * 1000).toISOString(),
        rssBytes: procs.reduce((sum, proc) => sum + proc.rss, 0),
        cpuPercentOfCore: seconds > 0 ? (ticks / TICKS_PER_SECOND / seconds) * 100 : 0,
        processes: procs.length,
      };
    });
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** The container's figures from the last sample, or null before the first. */
  get cgroup(): CgroupSample | null {
    return this.#lastCgroup;
  }

  /**
   * Memory in use from the last sample, stamped with when that sample began
   * (so a turn started while it was being read counts as not yet in it).
   * Null before the first sample or with neither figure available.
   */
  get memoryReading(): { usedBytes: number; limitBytes: number; pressureSome: number | null; at: number } | null {
    if (this.#lastSampleAt === null) return null;
    const inUse = memoryInUse(this.#lastCgroup, this.#lastHost);
    return inUse ? { ...inUse, pressureSome: this.#lastPressure, at: this.#lastSampleAt } : null;
  }

  /** One sample into the gauges. Never throws: a missing file is a missing figure. */
  async sample(): Promise<void> {
    // A slow disk must not stack samples on top of each other.
    if (this.#running) return;
    this.#running = true;
    const startedAt = this.#now();
    try {
      const procs = await readProcessTable(this.#procRoot, this.#selfPid);
      const launches = this.#findBackground?.(procs) ?? [];
      const { groups, groupOf } = aggregate(procs, this.#selfPid, new Set(launches.flatMap((launch) => launch.pids)));
      this.#lastBackground = launches;
      const bootSeconds = Number(/^btime (\d+)/m.exec(await readFile(`${this.#procRoot}/stat`, "utf8").catch(() => ""))?.[1]);
      this.#lastBootMs = bootSeconds > 0 ? bootSeconds * 1000 : null;

      this.#rss.reset();
      this.#processes.reset();
      for (const group of GROUPS) {
        const totals = groups.get(group);
        this.#rss.set({ group }, totals?.rss ?? 0);
        this.#processes.set({ group }, totals?.processes ?? 0);
      }

      const seen = new Map<string, number>();
      const firstSample = this.#lastSampleAt === null;
      const lastProcs: { pid: number; ppid: number; rss: number; ticks: number }[] = [];
      const groupTicks = new Map<Group, number>();
      for (const { stat, memory } of procs) {
        const key = `${stat.pid}:${stat.startTime}`;
        const previous = this.#lastTicks.get(key) ?? 0;
        seen.set(key, stat.cpuTicks);
        const delta = stat.cpuTicks - previous;
        if (delta > 0) this.#cpu.inc({ group: groupOf.get(stat.pid) ?? "system" }, delta / TICKS_PER_SECOND);
        if (delta > 0 && !firstSample) {
          const group = groupOf.get(stat.pid) ?? "system";
          groupTicks.set(group, (groupTicks.get(group) ?? 0) + delta);
        }
        // A process new since the last sample counts from its start, which
        // is close enough for picking which tree is heavy.
        lastProcs.push({
          pid: stat.pid,
          ppid: stat.ppid,
          rss: Math.max(0, memory.resident - memory.shared),
          ticks: firstSample ? 0 : Math.max(0, delta),
        });
      }
      this.#lastTicks = seen;
      this.#lastIntervalMs = this.#lastSampleAt === null ? 0 : startedAt - this.#lastSampleAt;
      this.#lastProcs = lastProcs;
      this.#lastGroups = [...groups].map(([group, totals]) => ({ group, ...totals, ticks: groupTicks.get(group) ?? 0 }));
      await this.#sampleCpu(startedAt);

      const cgroup = await this.#readCgroup();
      this.#lastCgroup = cgroup;
      this.#cgroupMemory.reset();
      if (cgroup.current !== null) this.#cgroupMemory.set({ type: "current" }, cgroup.current);
      if (cgroup.max !== null) this.#cgroupMemory.set({ type: "max" }, cgroup.max);
      for (const type of ["anon", "file", "shmem"]) {
        const value = cgroup.stat.get(type);
        if (value !== undefined) this.#cgroupMemory.set({ type }, value);
      }
      if (cgroup.swap !== null) this.#cgroupMemory.set({ type: "swap" }, cgroup.swap);
      const oomKills = cgroup.events.get("oom_kill");
      if (oomKills !== undefined) {
        // The file's count runs from the cgroup's creation; the counter from
        // the first sample, with that count as its starting point.
        const delta = oomKills - (this.#lastOomKills ?? 0);
        if (delta > 0) this.#oomKills.inc(undefined, delta);
        this.#lastOomKills = oomKills;
      }

      this.#lastHost = await readFile(`${this.#procRoot}/meminfo`, "utf8").then(parseMeminfo, () => null);
      // The container's own stall figure, else the machine's.
      this.#lastPressure =
        cgroup.pressureSome ?? (await readFile(`${this.#procRoot}/pressure/memory`, "utf8").then(parsePressure, () => null));
      this.#lastSampleAt = startedAt;

      this.#log?.({ groups: Object.fromEntries(groups), cgroup });
    } finally {
      this.#running = false;
    }
    try {
      this.#onSample?.();
    } catch {
      // The scheduler's problem, not the sampler's: the next sample tries again.
    }
  }

  /**
   * CPU use since the last sample, as a percent of what the server may use.
   * The cgroup's own counter (`cpu.stat` `usage_usec`) over the cores its
   * quota allows, when there is one; otherwise the machine's `/proc/stat`,
   * which is already a share of every core.
   */
  async #sampleCpu(at: number): Promise<void> {
    const read = (path: string) => readFile(path, "utf8").catch(() => null);
    const [statText, maxText] = await Promise.all([read(`${this.#cgroupRoot}/cpu.stat`), read(`${this.#cgroupRoot}/cpu.max`)]);
    const usageUsec = statText === null ? undefined : parseKeyValues(statText).get("usage_usec");
    let raw: number | null = null;
    let cores = availableParallelism();
    if (usageUsec !== undefined) {
      cores = (maxText === null ? null : parseCpuMax(maxText)) ?? cores;
      const last = this.#lastCpu;
      if (last?.kind === "cgroup" && at > last.at) {
        raw = ((usageUsec - last.usageUsec) / ((at - last.at) * 1000 * cores)) * 100;
      }
      this.#lastCpu = { kind: "cgroup", usageUsec, at };
    } else {
      const host = await read(`${this.#procRoot}/stat`).then((text) => (text === null ? null : parseProcStatCpu(text)));
      if (!host) return;
      const last = this.#lastCpu;
      if (last?.kind === "host" && host.total > last.total) raw = ((host.busy - last.busy) / (host.total - last.total)) * 100;
      this.#lastCpu = { kind: "host", ...host };
    }
    if (raw === null || !Number.isFinite(raw)) return;
    const rawPercent = Math.min(100, Math.max(0, raw));
    const previous = this.#cpuReading;
    const percent = previous ? previous.percent + CPU_SMOOTHING * (rawPercent - previous.percent) : rawPercent;
    this.#cpuReading = { percent, rawPercent, cores, at };
  }

  async #readCgroup(): Promise<CgroupSample> {
    const read = (name: string) => readFile(`${this.#cgroupRoot}/${name}`, "utf8").catch(() => null);
    const [current, max, stat, events, swap, pressure] = await Promise.all([
      read("memory.current"),
      read("memory.max"),
      read("memory.stat"),
      read("memory.events"),
      read("memory.swap.current"),
      read("memory.pressure"),
    ]);
    const number = (text: string | null) => {
      const n = text === null ? NaN : Number(text.trim());
      return Number.isFinite(n) ? n : null;
    };
    return {
      current: number(current),
      max: max === null ? null : parseMemoryMax(max),
      stat: stat === null ? new Map() : parseKeyValues(stat),
      events: events === null ? new Map() : parseKeyValues(events),
      swap: number(swap),
      pressureSome: pressure === null ? null : parsePressure(pressure),
    };
  }
}
