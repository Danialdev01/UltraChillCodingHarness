import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { Database } from "@ucch/db";
import { findBackgroundLaunches, stopBackgroundLaunch } from "./background-processes.js";
import { listConsumers } from "./resource-consumers.js";
import { aggregate, readProcessTable, type ProcSample } from "./resource-sampler.js";

const MB = 1024 * 1024;
const projectOfPath = (path: string) => /^\/ws\/([^/]+)/.exec(path)?.[1] ?? null;

function proc(pid: number, ppid: number, session: number, comm: string, mb: number, cwd: string | null = null): ProcSample {
  return { stat: { pid, ppid, session, comm, cpuTicks: 0, startTime: pid * 10 }, memory: { resident: mb * MB, shared: 0 }, argv: [comm], cwd };
}

// s6 (1) supervises the web app (20) and this server (30). An agent's `pnpm
// dev` (session 50) lost its shell and is two trees; another is in project b.
const table: ProcSample[] = [
  proc(1, 0, 1, "s6-svscan", 1, "/run"),
  proc(4, 1, 1, "s6-supervise", 1, "/run"),
  proc(5, 1, 1, "s6-supervise", 1, "/run"),
  proc(20, 4, 20, "next-server (v1", 100, "/app/apps/web"),
  proc(30, 5, 30, "node", 400),
  proc(31, 30, 31, "claude", 200),
  proc(32, 31, 32, "next-server (v1", 900), // still the agent's own
  proc(50, 1, 50, "node", 90, "/ws/a"),
  proc(51, 50, 50, "next-server (v1", 5000, "/ws/a/apps/web"),
  proc(52, 1, 50, "node", 60, "/ws/a/apps/server"),
  proc(53, 52, 53, "esbuild", 10, "/ws/a/apps/server"),
  proc(60, 1, 60, "python3", 20, "/ws/b"),
  proc(70, 1, 70, "codebase-memory", 300, "/ws/a"), // the code index's daemon
  proc(80, 1, 80, "bash", 5, "/root"), // not in a project
  proc(81, 80, 80, "next-server (v1", 700, "/root/app"),
];

describe("findBackgroundLaunches", () => {
  it("finds what was left in projects, one launch per kernel session", () => {
    expect(findBackgroundLaunches(table, 30, projectOfPath)).toEqual([
      { id: "50-500", projectId: "a", label: "next-server, node, esbuild", pids: [50, 51, 52, 53], startTime: 500 },
      { id: "60-600", projectId: "b", label: "python3", pids: [60], startTime: 600 },
    ]);
  });

  it("leaves only the application's own Next server in web", () => {
    const pids = new Set(findBackgroundLaunches(table, 30, projectOfPath).flatMap((launch) => launch.pids));
    const { groups } = aggregate(table, 30, pids);
    expect(groups.get("web")).toEqual({ rss: 100 * MB, processes: 1 });
    expect(groups.get("background")).toEqual({ rss: 5180 * MB, processes: 5 });
  });

  it("finds nothing without s6", () => {
    expect(findBackgroundLaunches(table.filter((sample) => sample.stat.comm !== "s6-supervise"), 30, projectOfPath)).toEqual([]);
  });
});

describe("listConsumers", () => {
  it("names the project of what was left running, and does not count it again as a service", async () => {
    const rows = [{ id: "a", name: "Shop", hash: "p1", workspaceHash: "w1", workspaceKind: "project" }];
    const query = { from: () => query, innerJoin: () => query, where: async () => rows };
    const consumers = await listConsumers({
      db: { select: () => query } as unknown as Database,
      running: () => [],
      treeUsage: () => null,
      groupUsage: () => [
        { group: "background", rssBytes: 5, cpuPercentOfCore: 0, processes: 2 },
        { group: "web", rssBytes: 9, cpuPercentOfCore: 0, processes: 1 },
      ],
      background: () => [{ id: "50-500", projectId: "a", label: "next-server", startedAt: null, rssBytes: 5, cpuPercentOfCore: 40, processes: 2 }],
      cores: () => 4,
    });
    expect(consumers.map((row) => [row.kind, row.id, row.project?.name ?? null, row.cpuPercent])).toEqual([
      ["background", "50-500", "Shop", 10],
      ["service", "web", null, 0],
    ]);
  });
});

describe.runIf(process.platform === "linux")("stopBackgroundLaunch", () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });

  function run(script: string): ChildProcess {
    const child = spawn("bash", ["-c", script], { stdio: "ignore", detached: true });
    children.push(child);
    return child;
  }
  const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

  /** The real process table, with each child as if it hung off pid 1 in a project. */
  const read = async () => {
    const pids = new Set(children.map((child) => child.pid));
    const samples = (await readProcessTable("/proc", process.pid)).filter(
      ({ stat }) => pids.has(stat.pid) || pids.has(stat.session),
    );
    for (const sample of samples) {
      if (pids.has(sample.stat.pid)) sample.stat.ppid = 1;
      sample.cwd = "/ws/a";
    }
    return [proc(1, 0, 1, "s6-svscan", 1), proc(5, 1, 1, "s6-supervise", 1), ...samples];
  };
  const idOf = async (child: ChildProcess) =>
    findBackgroundLaunches(await read(), process.pid, projectOfPath).find((launch) => launch.pids.includes(child.pid!))!.id;

  it("stops that launch, even one that ignores SIGTERM, and nothing else", async () => {
    const stubborn = run("trap '' TERM; sleep 60 & while :; do sleep 0.05; done");
    const other = run("sleep 60");
    await new Promise((done) => setTimeout(done, 200));
    const ended = new Promise((done) => stubborn.once("exit", (_code, signal) => done(signal)));
    const stopped = await stopBackgroundLaunch(await idOf(stubborn), projectOfPath, { read, graceMs: 300 });
    expect(stopped?.pids).toContain(stubborn.pid);
    expect(await ended).toBe("SIGKILL");
    expect(running(other)).toBe(true);
  });

  it("refuses an id whose session number was reused, and a supervised service", async () => {
    const child = run("sleep 60");
    await new Promise((done) => setTimeout(done, 100));
    const signals: number[] = [];
    const kill = (pid: number) => void signals.push(pid);
    expect(await stopBackgroundLaunch(`${child.pid}-1`, projectOfPath, { read, kill })).toBeNull();
    expect(await stopBackgroundLaunch("20-200", projectOfPath, { read: async () => table, kill, selfPid: 30 })).toBeNull();
    expect(signals).toEqual([]);
    expect(running(child)).toBe(true);
  });
});
