import { TASK_AUTO_RUN_USAGE_LIMIT, type ProjectTask, type TaskRunSchedule } from "@ucch/protocol";
import type { SessionQuota } from "./quotas.js";
import type { TaskProgress, TasksService } from "./tasks.js";

/** How soon a task held by usage that cannot be read, or by a sign-in, is looked at again. */
export const RECHECK_MS = 5 * 60_000;

export interface TaskSchedulerDeps {
  tasks: Pick<TasksService, "dueAgentTasks" | "progress">;
  /** The account's usage of one provider, as the sidebar meters show it. */
  quotaFor(userId: string, provider: SessionQuota["provider"]): Promise<SessionQuota>;
  enqueue(projectId: string, taskId: string, requestedBy: string): void;
  announce(task: ProjectTask): Promise<void>;
  onError(error: unknown): void;
}

/** The calendar day, weekday and minute it is in a zone. */
export function localClock(now: Date, timezone: string): { date: string; weekday: number; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
  } catch {
    // An unknown zone reads as UTC rather than stopping the board.
    return localClock(now, "UTC");
  }
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(part("weekday"));
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    weekday,
    minutes: Number(part("hour")) * 60 + Number(part("minute")),
  };
}

/** Minutes past midnight of `HH:MM`, or null. */
function minutesOf(time: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * Whether a recurring window is open now: an enabled day, between `from`
 * and `to`. A window whose `to` is at or before its `from` runs past
 * midnight, and belongs to the day it starts on.
 */
export function windowOpen(now: Date, schedule: Extract<TaskRunSchedule, { kind: "window" }>): boolean {
  const from = minutesOf(schedule.from);
  const to = minutesOf(schedule.to);
  if (from === null || to === null) return false;
  const clock = localClock(now, schedule.timezone);
  if (to > from) return schedule.days.includes(clock.weekday) && clock.minutes >= from && clock.minutes < to;
  // Overnight: the evening of an enabled day, or the morning after one.
  if (clock.minutes >= from) return schedule.days.includes(clock.weekday);
  if (clock.minutes < to) return schedule.days.includes((clock.weekday + 6) % 7);
  return false;
}

/**
 * Why the schedule holds a task now, or null when it may start. With the
 * reason, when to look again.
 */
export function scheduleBlock(now: Date, schedule: TaskRunSchedule): { reason: string; next: Date } | null {
  switch (schedule.kind) {
    case "now":
    case "when_available":
      return null;
    case "at": {
      const at = new Date(schedule.at);
      if (Number.isNaN(at.getTime()) || at <= now) return null;
      return { reason: `Scheduled for ${schedule.at}`, next: at };
    }
    case "window":
      if (windowOpen(now, schedule)) return null;
      // Looked at again each minute: cheap, and right across zone changes.
      return {
        reason: `Waits for its window, ${schedule.from}–${schedule.to} (${schedule.timezone})`,
        next: new Date(now.getTime() + 60_000),
      };
  }
}

/**
 * Why usage holds a run, or null when it may start. Every window of the
 * provider counts -- the five-hour one and the weekly one alike -- and a
 * window at or above the limit holds the task until it resets.
 *
 * Usage that cannot be read holds it too -- running blind is how a
 * subscription is used up overnight -- except Claude Code's before its first
 * turn: it reports usage only during one, so holding would wait for ever.
 */
export function usageBlock(quota: SessionQuota, now = new Date()): { reason: string; next: Date } | null {
  const later = new Date(now.getTime() + RECHECK_MS);
  if (quota.status === "no_auth") return { reason: `${quota.provider} is not signed in`, next: later };
  if (quota.status === "unavailable") {
    if (quota.provider === "claude") return null;
    return { reason: `${quota.provider} usage could not be read`, next: later };
  }
  // A limit on one model alone does not hold the others.
  const over = quota.windows.find((w) => !w.model && w.usedPercent >= TASK_AUTO_RUN_USAGE_LIMIT);
  if (!over) return quota.limited ? { reason: `${quota.provider} says its usage limit is reached`, next: later } : null;
  const resets = over.resetsAt ? new Date(over.resetsAt) : null;
  const next = resets && resets > now ? resets : later;
  return {
    reason: `${over.label} usage at ${Math.round(over.usedPercent)}%${over.resetsAt ? `, resets ${over.resetsAt}` : ""}`,
    next,
  };
}

/**
 * Starts agents' planned tasks when their schedule and their harness's
 * usage allow. Looks once a minute, and at once when asked (`poke`).
 */
export class TaskScheduler {
  #timer: NodeJS.Timeout | null = null;
  #ticking = false;
  #again = false;

  constructor(private readonly deps: TaskSchedulerDeps) {}

  start(intervalMs = 60_000): void {
    this.#timer = setInterval(() => void this.tick(), intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** A task was just planned or rescheduled: look now rather than within the minute. */
  poke(): void {
    void this.tick();
  }

  async tick(now = new Date()): Promise<void> {
    if (this.#ticking) {
      this.#again = true;
      return;
    }
    this.#ticking = true;
    try {
      for (const task of await this.deps.tasks.dueAgentTasks(now)) {
        await this.#consider(task, now).catch((error) => this.deps.onError(error));
      }
    } catch (error) {
      this.deps.onError(error);
    } finally {
      this.#ticking = false;
    }
    if (this.#again) {
      this.#again = false;
      await this.tick();
    }
  }

  async #consider(task: ProjectTask, now: Date): Promise<void> {
    if (task.assignee?.kind !== "agent" || !task.runSchedule || !task.project) return;
    const payer = task.assignedBy ?? task.createdBy;
    const block =
      scheduleBlock(now, task.runSchedule) ??
      usageBlock(await this.deps.quotaFor(payer, task.assignee.provider), now);
    if (block) {
      await this.#write(task, { status: "waiting", waitingReason: block.reason, nextCheckAt: block.next }, task);
      return;
    }
    const started = await this.#write(task, {
      stage: "in_progress",
      status: "idle",
      waitingReason: null,
      nextCheckAt: null,
    });
    if (started) this.deps.enqueue(task.project.id, task.id, payer);
  }

  /** Writes, and tells; a wait that says what it said before is left alone. */
  async #write(task: ProjectTask, progress: TaskProgress, unchanged?: ProjectTask): Promise<ProjectTask | null> {
    const quiet = unchanged && unchanged.status === progress.status && unchanged.waitingReason === progress.waitingReason;
    const saved = await this.deps.tasks.progress(task.id, progress);
    if (saved && !quiet) await this.deps.announce(saved);
    return saved;
  }
}
