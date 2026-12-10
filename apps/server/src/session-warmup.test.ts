import type { AgentProfile } from "@ucch/db";
import { describe, expect, test, vi } from "vitest";
import { CronError, WARMUP_PROMPT, anyMatches, cleanWarmup, cronMatches, nextRun, parseCron, parseCronList, SessionWarmups } from "./session-warmup.js";

function profile(patch: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "p1",
    subject: "u1",
    provider: "claude",
    label: "Default",
    context: "personal",
    dirName: "claude",
    authStatus: "signed_in",
    limitResetsAt: null,
    limitEstimated: false,
    lastUsedAt: null,
    warmupCron: "0 6 * * 1-5",
    warmupTimezone: "UTC",
    warmupLastAt: null,
    warmupLastOk: null,
    warmupLastError: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...patch,
  };
}

describe("parseCron", () => {
  test("reads lists, ranges and steps", () => {
    const s = parseCron("*/15 6,18 * * 1-5");
    expect([...s.minutes]).toEqual([0, 15, 30, 45]);
    expect([...s.hours]).toEqual([6, 18]);
    expect([...s.weekdays]).toEqual([1, 2, 3, 4, 5]);
  });

  test("treats day-of-week 7 as Sunday", () => {
    expect([...parseCron("0 0 * * 7").weekdays]).toEqual([0]);
  });

  test.each(["", "0 6 * *", "60 6 * * *", "0 24 * * *", "0 6 * * mon", "0 6 5-1 * *", "0 6 * * */0"])(
    "refuses %j",
    (expression) => {
      expect(() => parseCron(expression)).toThrow(CronError);
    },
  );
});

describe("cronMatches", () => {
  test("reads the clock in the schedule's timezone", () => {
    const s = parseCron("0 6 * * *");
    // 06:00 in Kuala Lumpur (UTC+8) is 22:00 UTC the day before.
    expect(cronMatches(s, new Date("2026-12-09T22:00:00Z"), "Asia/Kuala_Lumpur")).toBe(true);
    expect(cronMatches(s, new Date("2026-12-10T06:00:00Z"), "Asia/Kuala_Lumpur")).toBe(false);
    expect(cronMatches(s, new Date("2026-12-10T06:00:00Z"), "UTC")).toBe(true);
  });

  test("weekdays only", () => {
    const s = parseCron("0 6 * * 1-5");
    expect(cronMatches(s, new Date("2026-12-12T06:00:00Z"), "UTC")).toBe(false); // Saturday
    expect(cronMatches(s, new Date("2026-12-14T06:00:00Z"), "UTC")).toBe(true); // Monday
  });

  test("either day field matches when both are restricted", () => {
    const s = parseCron("0 6 1 * 1");
    expect(cronMatches(s, new Date("2026-12-01T06:00:00Z"), "UTC")).toBe(true); // the 1st, a Tuesday
    expect(cronMatches(s, new Date("2026-12-14T06:00:00Z"), "UTC")).toBe(true); // a Monday
    expect(cronMatches(s, new Date("2026-12-15T06:00:00Z"), "UTC")).toBe(false);
  });
});

test("nextRun finds the next matching minute", () => {
  const next = nextRun(parseCron("30 6 * * 1-5"), "UTC", new Date("2026-12-11T07:00:00Z")); // Friday
  expect(next?.toISOString()).toBe("2026-12-14T06:30:00.000Z");
});

describe("cleanWarmup", () => {
  test("normalises spacing and defaults the timezone", () => {
    expect(cleanWarmup({ cron: "  0   6 * * * " })).toEqual({ cron: "0 6 * * *", timezone: "UTC" });
    expect(cleanWarmup(null)).toBeNull();
  });

  test("refuses an unknown timezone and more than one run an hour", () => {
    expect(() => cleanWarmup({ cron: "0 6 * * *", timezone: "Mars/Olympus" })).toThrow(CronError);
    expect(() => cleanWarmup({ cron: "*/30 * * * *", timezone: "UTC" })).toThrow(/once an hour/);
    expect(cleanWarmup({ cron: "0 * * * *", timezone: "UTC" })).toEqual({ cron: "0 * * * *", timezone: "UTC" });
  });
});

describe("a different time each day", () => {
  const list = "0 6 * * 1-5; 30 8 * * 0,6";

  test("matches each day at its own time", () => {
    const s = parseCronList(list);
    expect(anyMatches(s, new Date("2026-12-14T06:00:00Z"), "UTC")).toBe(true); // Monday 06:00
    expect(anyMatches(s, new Date("2026-12-14T08:30:00Z"), "UTC")).toBe(false); // Monday 08:30
    expect(anyMatches(s, new Date("2026-12-12T08:30:00Z"), "UTC")).toBe(true); // Saturday 08:30
    expect(anyMatches(s, new Date("2026-12-12T06:00:00Z"), "UTC")).toBe(false); // Saturday 06:00
  });

  test("nextRun takes the earliest of the times", () => {
    const next = nextRun(parseCronList(list), "UTC", new Date("2026-12-11T07:00:00Z")); // Friday, after 06:00
    expect(next?.toISOString()).toBe("2026-12-12T08:30:00.000Z");
  });

  test("cleanWarmup normalises the list and names a bad entry", () => {
    expect(cleanWarmup({ cron: " 0 6 * * 1-5 ;30  8 * * 0,6; ", timezone: "UTC" })).toEqual({ cron: list, timezone: "UTC" });
    expect(() => cleanWarmup({ cron: "0 6 * * 1; 99 8 * * 2" })).toThrow(/Time 2/);
    expect(() => cleanWarmup({ cron: "0 6 * * 1; */20 * * * 2" })).toThrow(/once an hour/);
    expect(() => cleanWarmup({ cron: " ; " })).toThrow(CronError);
  });

  test("the prompt is a single dot", () => {
    expect(WARMUP_PROMPT).toBe(".");
  });
});

describe("SessionWarmups", () => {
  function setup(rows: AgentProfile[], fire = vi.fn(async () => {})) {
    const record = vi.fn(async () => {});
    const warmups = new SessionWarmups({ scheduled: async () => rows, fire, record, onError: () => {} });
    return { warmups, fire, record };
  }

  test("fires a matching schedule once per minute", async () => {
    const { warmups, fire, record } = setup([profile()]);
    const at = new Date("2026-12-14T06:00:10Z");
    expect(await warmups.tick(at)).toEqual(["p1"]);
    expect(await warmups.tick(new Date("2026-12-14T06:00:40Z"))).toEqual([]);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith("p1", { at, ok: true, error: null });
  });

  test("does not fire off schedule, for Antigravity, or without a schedule", async () => {
    const { warmups, fire } = setup([
      profile({ id: "a", provider: "antigravity" }),
      profile({ id: "b", warmupCron: null }),
      profile({ id: "c" }),
    ]);
    expect(await warmups.tick(new Date("2026-12-14T07:00:00Z"))).toEqual([]);
    expect(await warmups.tick(new Date("2026-12-14T06:00:00Z"))).toEqual(["c"]);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  test("does not fire again after a restart in the same minute", async () => {
    const { warmups } = setup([profile({ warmupLastAt: new Date("2026-12-14T06:00:01Z") })]);
    expect(await warmups.tick(new Date("2026-12-14T06:00:30Z"))).toEqual([]);
  });

  test("records a failure and a signed-out account", async () => {
    const fire = vi.fn(async () => {
      throw new Error("rate limited");
    });
    const { warmups, record } = setup([], fire);
    expect(await warmups.run(profile())).toEqual({ ok: false, error: "rate limited" });
    expect(await warmups.run(profile({ authStatus: "signed_out" }))).toEqual({ ok: false, error: "The account is signed out." });
    expect(fire).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(2);
  });
});
