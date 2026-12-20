import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseOomKills, readOomKills, recordBoot } from "./boot-record.js";

describe("boot record (plan15 L3d)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-boot-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads the oom_kill count from cgroup v2 memory.events and v1 memory.oom_control", async () => {
    expect(parseOomKills("low 0\nhigh 0\nmax 12\noom 3\noom_kill 2\noom_group_kill 0\n")).toBe(2);
    expect(parseOomKills("oom_kill_disable 0\nunder_oom 0\noom_kill 5\n")).toBe(5);
    expect(parseOomKills("low 0\n")).toBeNull();
    await writeFile(join(dir, "memory.events"), "oom 1\noom_kill 1\n");
    expect(readOomKills([join(dir, "missing"), join(dir, "memory.events")])).toBe(1);
    expect(readOomKills([join(dir, "missing")])).toBeNull();
  });

  it("says nothing of a first boot, then how the last process exited", async () => {
    const path = join(dir, "server-exit.json");
    const first = recordBoot(path, { oomKills: 0, now: new Date("2026-12-20T01:00:00Z"), pid: 10 });
    expect(first.record).toMatchObject({ type: "server.booted", pid: 10, previous: { known: false }, oomKills: 0, oomKillsSinceLastBoot: null });
    first.exited({ signal: "SIGTERM" });
    first.exited({ code: 0 });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: 10, exit: { signal: "SIGTERM", code: 0 } });

    const second = recordBoot(path, { oomKills: 0, now: new Date("2026-12-20T02:00:00Z"), pid: 11 });
    expect(second.record.previous).toMatchObject({ known: true, pid: 10, signal: "SIGTERM", exitCode: 0, unclean: false });
    expect(second.record.oomKillsSinceLastBoot).toBe(0);
  });

  it("marks a process that never wrote its exit as unclean, and counts the OOM kills since the last boot", async () => {
    const path = join(dir, "server-exit.json");
    recordBoot(path, { oomKills: 4, now: new Date("2026-12-20T01:00:00Z"), pid: 10 });
    // Killed outright: no exit written.
    const next = recordBoot(path, { oomKills: 5, now: new Date("2026-12-20T02:00:00Z"), pid: 11 });
    expect(next.record.previous).toMatchObject({ known: true, pid: 10, signal: null, exitCode: null, exitedAt: null, unclean: true });
    expect(next.record.oomKillsSinceLastBoot).toBe(1);
  });

  it("survives an unreadable marker and a cgroup count that went backwards (a new container)", async () => {
    const path = join(dir, "server-exit.json");
    await writeFile(path, "not json");
    const boot = recordBoot(path, { oomKills: 1, pid: 12 });
    expect(boot.record.previous).toEqual({ known: false });
    const later = recordBoot(path, { oomKills: 0, pid: 13 });
    expect(later.record.oomKillsSinceLastBoot).toBeNull();
  });
});
