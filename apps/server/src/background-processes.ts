import { ancestryOf, readProcessTable, SUPERVISOR, type BackgroundLaunch, type ProcSample } from "./resource-sampler.js";

/**
 * What an agent or a terminal left running in a project.
 *
 * A dev server put in the background outlives the CLI that started it (each
 * of Claude Code's shell commands is a kernel session of its own, out of
 * reach of the turn's process group). Its parent gone, it hangs off pid 1,
 * where nothing stops it: a forgotten `next dev` holds gigabytes. Nothing is
 * stopped automatically, since a preview may be using it; Settings → Admin →
 * Usage lists each launch with a Stop button.
 *
 * Only in the container image, where s6 supervises the services: a process
 * under `s6-supervise` is the application's own, so what is under neither it
 * nor this server, and works in a project's folder, was left behind. Without
 * s6 the two cannot be told apart, and nothing is listed.
 */

/** How many programs a label names. */
const LABEL_NAMES = 3;

/** `next-server (v16.4.6)`, cut to 15 bytes by the kernel, as `next-server`. */
const programName = (sample: ProcSample) => sample.stat.comm.replace(/\s*\(.*$/, "") || sample.stat.comm;

/**
 * The launches in one snapshot. One `pnpm dev` whose shell ended is several
 * trees under pid 1, still in the one kernel session they were started in,
 * so trees are joined by the session of their topmost process.
 */
export function findBackgroundLaunches(
  samples: readonly ProcSample[],
  selfPid: number,
  projectOfPath: (path: string) => string | null,
): BackgroundLaunch[] {
  const byPid = new Map(samples.map((sample) => [sample.stat.pid, sample]));
  if (!samples.some((sample) => sample.stat.comm === SUPERVISOR)) return [];
  const own = new Set(ancestryOf(byPid, selfPid));

  const sessions = new Map<number, ProcSample[]>();
  for (const sample of samples) {
    const { pid } = sample.stat;
    if (pid === 1 || own.has(pid)) continue;
    const chain = ancestryOf(byPid, pid);
    if (chain.includes(selfPid) || chain.some((ancestor) => byPid.get(ancestor)!.stat.comm === SUPERVISOR)) continue;
    const top = byPid.get(chain.filter((ancestor) => ancestor !== 1).at(-1)!)!;
    const members = sessions.get(top.stat.session);
    if (members) members.push(sample);
    else sessions.set(top.stat.session, [sample]);
  }

  const launches: BackgroundLaunch[] = [];
  for (const [session, members] of sessions) {
    // The code index's daemon detaches on purpose, and is the application's.
    if (members.some((sample) => sample.stat.comm.toLowerCase().startsWith("codebase-memor"))) continue;
    members.sort((a, b) => a.stat.startTime - b.stat.startTime || a.stat.pid - b.stat.pid);
    let projectId: string | null = null;
    for (const { cwd } of members) projectId ??= cwd ? projectOfPath(cwd) : null;
    if (!projectId) continue;
    const size = ({ memory }: ProcSample) => memory.resident - memory.shared;
    const names = new Set([...members].sort((a, b) => size(b) - size(a)).map(programName));
    launches.push({
      id: `${session}-${members[0]!.stat.startTime}`,
      projectId,
      label: [...names].slice(0, LABEL_NAMES).join(", "),
      pids: members.map((sample) => sample.stat.pid),
      startTime: members[0]!.stat.startTime,
    });
  }
  return launches;
}

export interface StopOptions {
  /** How long it gets to end on SIGTERM before SIGKILL. */
  graceMs?: number;
  selfPid?: number;
  /** The process table and the signal, for a test. */
  read?: () => Promise<ProcSample[]>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

const POLL_MS = 100;

/**
 * Stops one launch, found again in a fresh process table: null when `id` is
 * not (or no longer) something left running. SIGTERM, then SIGKILL for what
 * remains, including what it started meanwhile.
 */
export async function stopBackgroundLaunch(
  id: string,
  projectOfPath: (path: string) => string | null,
  options: StopOptions = {},
): Promise<BackgroundLaunch | null> {
  const selfPid = options.selfPid ?? process.pid;
  const read = options.read ?? (() => readProcessTable("/proc", selfPid));
  const kill = options.kill ?? ((pid, signal) => void process.kill(pid, signal));
  const signalAll = (samples: Iterable<ProcSample>, signal: NodeJS.Signals) => {
    for (const { stat } of samples) {
      try {
        kill(stat.pid, signal);
      } catch {
        /* already gone */
      }
    }
  };

  const first = await read();
  const launch = findBackgroundLaunches(first, selfPid, projectOfPath).find((candidate) => candidate.id === id);
  if (!launch) return null;

  const key = ({ stat }: ProcSample) => `${stat.pid}:${stat.startTime}`;
  const known = new Set(first.filter((sample) => launch.pids.includes(sample.stat.pid)).map(key));
  /** What of it still runs. Known by pid and start time, and by descent from those: its oldest process ends first. */
  const remaining = async () => {
    const table = await read();
    const byPid = new Map(table.map((sample) => [sample.stat.pid, sample]));
    const left = table.filter((sample) => ancestryOf(byPid, sample.stat.pid).some((pid) => known.has(key(byPid.get(pid)!))));
    for (const sample of left) known.add(key(sample));
    // A zombie has ended; only its parent can clear it.
    return left.filter((sample) => sample.memory.resident > 0);
  };

  signalAll(first.filter((sample) => known.has(key(sample))), "SIGTERM");
  const until = Date.now() + (options.graceMs ?? 2_000);
  let left = await remaining();
  while (left.length > 0 && Date.now() < until) {
    await new Promise((done) => setTimeout(done, POLL_MS));
    left = await remaining();
  }
  signalAll(left, "SIGKILL");
  return launch;
}
