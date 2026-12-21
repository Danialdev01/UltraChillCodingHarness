import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanValue } from "./metrics-data.js";
import { groupErrors, LOG_SERVICES, ServiceLogs, type LogQuery } from "./metrics-logs.js";

/** s6-log's `T` prefix, which is local time. */
const stamp = (at: Date) => {
  const pad = (n: number, size = 2) => String(n).padStart(size, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}.${pad(at.getMilliseconds(), 3)}000000  `;
};
const T0 = Date.parse("2026-12-20T10:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000);
const pino = (seconds: number, level: number, msg: string, more: object = {}) =>
  `${stamp(at(seconds))}${JSON.stringify({ level, time: T0 + seconds * 1000, pid: 1, hostname: "h", msg, ...more })}`;

describe("the services' logs", () => {
  let root: string;
  let logs: ServiceLogs;
  const read = (query: Partial<LogQuery> = {}) => logs.read({ services: LOG_SERVICES, level: "trace", limit: 100, ...query });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "service-logs-"));
    for (const service of ["server", "web", "postgres"]) await mkdir(join(root, service));
    await writeFile(join(root, "server", "@400000006766.s"), `${pino(0, 30, "oldest")}\n${pino(10, 50, "turn 12 failed", { err: { message: "boom", token: "abc" } })}\n`);
    await writeFile(join(root, "server", "current"), `${pino(20, 40, "slow request")}\n${pino(40, 50, "turn 99 failed", { err: { message: "boom" } })}\n`);
    await writeFile(
      join(root, "web", "current"),
      ["TypeError: x is not a function", "    at render (page.js:1)", "Ready"].map((line, i) => stamp(at(30 + i * 0.01)) + line).join("\n") + "\n",
    );
    await writeFile(join(root, "postgres", "current"), `${stamp(at(35))}LOG:  duration: 900 ms  execute: select\n${stamp(at(35))}\tfrom turns\n`);
    logs = new ServiceLogs(root, (value) => cleanValue(value));
    return () => rm(root, { recursive: true, force: true });
  });

  it("merges services and rotated files, newest first", async () => {
    const { entries, missing, nextUntil } = await read();
    expect(entries.map((e) => e.message.split("\n")[0])).toEqual([
      "turn 99 failed",
      "LOG:  duration: 900 ms  execute: select",
      "Ready",
      "TypeError: x is not a function",
      "slow request",
      "turn 12 failed",
      "oldest",
    ]);
    expect(entries[0]!.time).toBe(at(40).toISOString());
    expect(missing).toEqual(["collab"]);
    expect(nextUntil).toBeNull();
  });

  it("keeps a stack trace and a long statement as one entry", async () => {
    const { entries } = await read({ services: ["web", "postgres"] });
    expect(entries.find((e) => e.level === "error")!.message).toBe("TypeError: x is not a function\n    at render (page.js:1)");
    expect(entries.find((e) => e.service === "postgres")!.message).toContain("\n\tfrom turns");
  });

  it("filters by level, text and time, and pages back", async () => {
    expect((await read({ level: "warn", services: ["server"] })).entries).toHaveLength(3);
    expect((await read({ text: "SLOW" })).entries.map((e) => e.message)).toEqual(["slow request"]);
    expect((await read({ since: +at(15), until: +at(36), services: ["server"] })).entries.map((e) => e.message)).toEqual(["slow request"]);
    const first = await read({ services: ["server"], limit: 2 });
    expect(first.nextUntil).toBe(at(20).toISOString());
    expect((await read({ services: ["server"], limit: 2, until: Date.parse(first.nextUntil!) })).entries.map((e) => e.message)).toEqual(["turn 12 failed", "oldest"]);
  });

  it("masks credentials, and does not find them by searching", async () => {
    const [entry] = (await read({ text: "turn 12" })).entries;
    expect(entry!.fields).toEqual({ err: { message: "boom", token: "<redacted>" } });
    expect((await read({ text: "abc" })).entries).toEqual([]);
  });

  it("counts repeats of one failure together", async () => {
    const groups = groupErrors((await read({ level: "error" })).entries);
    expect(groups[0]).toMatchObject({ message: "turn N failed: boom", count: 2, firstSeen: at(10).toISOString(), lastSeen: at(40).toISOString() });
  });

  it("says so when nothing is kept", async () => {
    expect(await new ServiceLogs(join(root, "none"), (v) => v).read({ services: ["server"], level: "info", limit: 5 })).toEqual({
      entries: [],
      nextUntil: null,
      missing: ["server"],
      truncated: false,
    });
  });
});
