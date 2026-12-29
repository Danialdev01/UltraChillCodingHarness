import { readdir, readFile } from "node:fs/promises";

/**
 * Stopping everything a run started (plan17 D3).
 *
 * A signal to a process group is not enough: Claude Code runs each shell
 * command in a session of its own, so a command in the background survives
 * the agent. Every process a run starts carries the run's id and its
 * placement's in the environment, which children inherit; this finds them in
 * `/proc`, with their descendants, and repeats until none is left.
 *
 * Containers give a node no cgroup of its own to write to, so this is the
 * way there is. A program started with an emptied environment by a parent
 * that has since died is not found.
 */

export const RUN_ENV = "UCCH_NODE_RUN";
export const SCOPE_ENV = "UCCH_NODE_SCOPE";

/** A placement on this node: two nodes on one machine may both serve the workspace, and one must not stop the other's work. */
export const scopeMark = (root: string, workspaceId: string) => `${workspaceId}@${root}`;

interface Proc {
  pid: number;
  ppid: number;
  marked: boolean;
}

async function table(name: string, values: ReadonlySet<string>): Promise<Proc[]> {
  const pids = (await readdir("/proc").catch(() => [] as string[])).filter((n) => /^\d+$/.test(n));
  const wanted = [...values].map((v) => `${name}=${v}`);
  const rows = await Promise.all(
    pids.map(async (pid): Promise<Proc | null> => {
      try {
        const stat = await readFile(`/proc/${pid}/stat`, "latin1");
        // `comm` may hold spaces and parentheses: the fields start after the last one.
        const [state, ppid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (state === "Z" || state === "X") return null;
        const env = await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "");
        const vars = env.split("\0");
        return { pid: Number(pid), ppid: Number(ppid), marked: wanted.some((w) => vars.includes(w)) };
      } catch {
        return null;
      }
    }),
  );
  return rows.filter((r): r is Proc => r !== null);
}

/** The live processes marked `name=value` for one of the values, and all below them. */
export async function markedProcesses(name: string, values: Iterable<string>): Promise<number[]> {
  const set = new Set(values);
  if (process.platform !== "linux" || set.size === 0) return [];
  const rows = await table(name, set);
  const children = new Map<number, number[]>();
  for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r.pid]);
  const found = new Set<number>();
  const visit = (pid: number) => {
    if (found.has(pid) || pid === process.pid) return;
    found.add(pid);
    for (const child of children.get(pid) ?? []) visit(child);
  };
  for (const r of rows) if (r.marked) visit(r.pid);
  return [...found];
}

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // It went by itself.
  }
}

/** SIGTERM, then SIGKILL after `graceMs`, until none is left. Resolves with those that would not go. */
export async function killMarked(name: string, values: Iterable<string>, options: { graceMs?: number; giveUpMs?: number } = {}): Promise<number[]> {
  const wanted = [...values];
  const started = performance.now();
  const grace = options.graceMs ?? 2_000;
  const asked = new Set<number>();
  for (;;) {
    const pids = await markedProcesses(name, wanted);
    if (pids.length === 0) return [];
    const elapsed = performance.now() - started;
    if (elapsed > (options.giveUpMs ?? 8_000)) return pids;
    for (const pid of pids) {
      if (elapsed >= grace) send(pid, "SIGKILL");
      else if (!asked.has(pid)) {
        asked.add(pid);
        // One that is frozen cannot act on it.
        send(pid, "SIGCONT");
        send(pid, "SIGTERM");
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
