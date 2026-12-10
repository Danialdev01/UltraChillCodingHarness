import type { AgentProfile } from "@ucch/db";

/**
 * The session timer: a cron schedule on a Claude Code or Codex account that
 * starts the plan's rolling session window when the person wants it to.
 *
 * A subscription's short limit (five hours) starts counting at the first
 * message after the last window ran out. Someone who starts work at 09:00
 * and sends a small prompt at 06:00 gets a window that resets at 11:00, in
 * the middle of the morning, instead of one that runs out at 14:00. At each
 * match the harness sends one small prompt on the account, with no tools and
 * nothing saved (`askClaude`, `askCodex`), and records how it went.
 *
 * The schedule is one or more five-field cron expressions (minute hour
 * day-of-month month day-of-week) joined by `;`, read in the account's own
 * timezone. Several let each weekday have its own time: `0 6 * * 1-5; 30 8 * * 0,6`.
 */

export const WARMUP_PROVIDERS = ["claude", "codex"] as const;
export type WarmupProvider = (typeof WARMUP_PROVIDERS)[number];

export function isWarmupProvider(value: unknown): value is WarmupProvider {
  return value === "claude" || value === "codex";
}

/** The prompt the timer sends: a single dot, as small as a turn gets. */
export const WARMUP_PROMPT = ".";

/** At most this many expressions in one account's schedule (one per weekday, and some room). */
export const MAX_SCHEDULES = 14;

/** A run may take this long before it counts as failed. */
export const WARMUP_TIMEOUT_MS = 2 * 60_000;

/** How often the schedules are looked at: twice a minute, so none is missed. */
export const WARMUP_TICK_MS = 30_000;

/** At most this many runs at once, so a busy minute does not start every CLI. */
const WARMUP_CONCURRENCY = 3;

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

export interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** Whether day-of-month and day-of-week were each restricted (not `*`). */
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

export class CronError extends Error {}

function parseField(text: string, index: number): Set<number> {
  const { name, min, max } = FIELDS[index]!;
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new CronError(`The ${name} field "${text}" is not understood.`);
    const [, range, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw new CronError(`The ${name} step must be at least 1.`);
    let from: number = min;
    let to: number = max;
    if (range !== "*") {
      const [a, b] = range!.split("-").map(Number);
      from = a!;
      to = b ?? (stepText === undefined ? a! : max);
    }
    if (from < min || to > max || from > to) throw new CronError(`The ${name} field must be between ${min} and ${max}.`);
    for (let value = from; value <= to; value += step) out.add(index === 4 && value === 7 ? 0 : value);
  }
  return out;
}

/** Parses a five-field cron expression, or throws a `CronError` saying what is wrong. */
export function parseCron(expression: string): CronSchedule {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === "") {
    throw new CronError("A schedule has five fields: minute hour day-of-month month day-of-week.");
  }
  const sets = parts.map((part, i) => parseField(part, i));
  return {
    minutes: sets[0]!,
    hours: sets[1]!,
    days: sets[2]!,
    months: sets[3]!,
    weekdays: sets[4]!,
    daysRestricted: parts[2] !== "*",
    weekdaysRestricted: parts[4] !== "*",
  };
}

/** Parses `;`-separated cron expressions; throws a `CronError` naming the one that is wrong. */
export function parseCronList(text: string): CronSchedule[] {
  const parts = text.split(";").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) throw new CronError("The schedule is empty.");
  if (parts.length > MAX_SCHEDULES) throw new CronError(`A schedule has at most ${MAX_SCHEDULES} times.`);
  return parts.map((part, i) => {
    try {
      return parseCron(part);
    } catch (error) {
      if (error instanceof CronError && parts.length > 1) throw new CronError(`Time ${i + 1} ("${part}"): ${error.message}`);
      throw error;
    }
  });
}

/** Whether a timezone name is one this runtime knows. */
export function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The wall clock in `timezone`, to the minute. */
export function zonedParts(now: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: validTimezone(timezone) ? timezone : "UTC",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(part("year")),
    month: Number(part("month")),
    day: Number(part("day")),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(part("weekday")),
    hour: Number(part("hour")),
    minute: Number(part("minute")),
  };
}

/** Whether the schedule matches the minute `now` falls in, in `timezone`. */
export function cronMatches(schedule: CronSchedule, now: Date, timezone: string): boolean {
  const t = zonedParts(now, timezone);
  if (!schedule.minutes.has(t.minute) || !schedule.hours.has(t.hour) || !schedule.months.has(t.month)) return false;
  const dayOk = schedule.days.has(t.day);
  const weekdayOk = schedule.weekdays.has(t.weekday);
  // Cron's own rule: when both day fields are restricted, either one will do.
  if (schedule.daysRestricted && schedule.weekdaysRestricted) return dayOk || weekdayOk;
  return dayOk && weekdayOk;
}

/** Whether any of the schedules matches `now`'s minute. */
export function anyMatches(schedules: CronSchedule[], now: Date, timezone: string): boolean {
  return schedules.some((schedule) => cronMatches(schedule, now, timezone));
}

/** The next minute after `after` the schedule (or any of several) matches, within eight days, or null. */
export function nextRun(schedule: CronSchedule | CronSchedule[], timezone: string, after: Date): Date | null {
  const list = Array.isArray(schedule) ? schedule : [schedule];
  let at = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  // Eight days of minutes is enough for any schedule that runs weekly or more
  // often; a monthly one past that shows as "no run this week".
  for (let i = 0; i < 8 * 24 * 60; i++, at += 60_000) {
    const date = new Date(at);
    if (anyMatches(list, date, timezone)) return date;
  }
  return null;
}

/** A schedule as the API takes it: checked, trimmed, or an error to show. */
export function cleanWarmup(input: unknown): { cron: string; timezone: string } | null {
  if (input === null) return null;
  if (typeof input !== "object") throw new CronError("A schedule is { cron, timezone }, or { cron: null } to turn it off.");
  const { cron, timezone } = input as { cron?: unknown; timezone?: unknown };
  if (cron === null) return null;
  if (typeof cron !== "string" || cron.length > 100 * MAX_SCHEDULES) throw new CronError("The schedule must be a cron expression.");
  const tz = typeof timezone === "string" && timezone.trim() ? timezone.trim() : "UTC";
  if (!validTimezone(tz)) throw new CronError(`"${tz}" is not a timezone this server knows.`);
  const parts = cron
    .split(";")
    .map((part) => part.trim().split(/\s+/).join(" "))
    .filter(Boolean);
  const clean = parts.join("; ");
  const schedules = parseCronList(clean);
  // More than one run an hour cannot move a five-hour window any earlier and
  // only spends the plan.
  for (const schedule of schedules) {
    if (schedule.minutes.size * schedule.hours.size > 24) {
      throw new CronError("The session timer runs at most once an hour.");
    }
  }
  return { cron: clean, timezone: tz };
}

export interface WarmupDeps {
  /** Every account with a schedule. */
  scheduled(): Promise<AgentProfile[]>;
  /** Sends the prompt on the account; throws with the reason when it fails. */
  fire(row: AgentProfile, signal: AbortSignal): Promise<void>;
  record(id: string, result: { at: Date; ok: boolean; error: string | null }): Promise<void>;
  onError(error: unknown): void;
}

/** Fires each account's session timer at the minutes its schedule names. */
export class SessionWarmups {
  #timer: NodeJS.Timeout | null = null;
  /** Accounts with a run under way. */
  readonly #running = new Set<string>();
  /** The minute each account last fired in, so two ticks in one minute fire once. */
  readonly #firedMinute = new Map<string, number>();

  constructor(private readonly deps: WarmupDeps) {}

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick().catch((error: unknown) => this.deps.onError(error)), WARMUP_TICK_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Fires every schedule that matches `now`'s minute and has not fired in it. */
  async tick(now = new Date()): Promise<string[]> {
    const minute = Math.floor(now.getTime() / 60_000);
    const due: AgentProfile[] = [];
    for (const row of await this.deps.scheduled()) {
      if (!row.warmupCron || !isWarmupProvider(row.provider)) continue;
      if (this.#firedMinute.get(row.id) === minute || this.#running.has(row.id)) continue;
      // A restart inside the minute it already fired in does not fire again.
      if (row.warmupLastAt && Math.floor(row.warmupLastAt.getTime() / 60_000) === minute) continue;
      let schedules: CronSchedule[];
      try {
        schedules = parseCronList(row.warmupCron);
      } catch {
        continue;
      }
      if (anyMatches(schedules, now, row.warmupTimezone ?? "UTC")) due.push(row);
    }
    for (const row of due) this.#firedMinute.set(row.id, minute);
    for (let i = 0; i < due.length; i += WARMUP_CONCURRENCY) {
      await Promise.all(due.slice(i, i + WARMUP_CONCURRENCY).map((row) => this.run(row, now)));
    }
    return due.map((row) => row.id);
  }

  /** Runs one account's timer now: on schedule, or from "Start now". */
  async run(row: AgentProfile, at = new Date()): Promise<{ ok: boolean; error: string | null }> {
    if (this.#running.has(row.id)) return { ok: false, error: "A run is already under way." };
    this.#running.add(row.id);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), WARMUP_TIMEOUT_MS);
    let result: { ok: boolean; error: string | null };
    try {
      if (row.authStatus === "signed_out") throw new Error("The account is signed out.");
      await this.deps.fire(row, controller.signal);
      result = { ok: true, error: null };
    } catch (error) {
      const message = controller.signal.aborted ? "The CLI did not answer in time." : error instanceof Error ? error.message : String(error);
      result = { ok: false, error: message.slice(0, 500) };
    } finally {
      clearTimeout(timeout);
      this.#running.delete(row.id);
    }
    try {
      await this.deps.record(row.id, { at, ...result });
    } catch (error) {
      this.deps.onError(error);
    }
    return result;
  }
}
