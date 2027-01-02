import { and, asc, eq, gte, lt } from "drizzle-orm";
import { metricSnapshots, type Database } from "@ucch/db";
import type { HistogramSeries, Registry, RegistrySnapshot } from "./metrics.js";

/**
 * The server's metrics over time, for the live-metrics URL
 * (metrics-url-routes.ts).
 *
 * `/metrics` answers "since this process started", which blurs everything
 * together and starts again at every deploy. So once a minute the registry is
 * snapshotted and what each counter and histogram gained since the last one
 * is written to `metric_snapshots`, with the gauges as they stood. Minute
 * rows are rolled up into hour rows; minutes are kept two days, hours two
 * weeks. A window is then the sum of its rows -- hours where whole hours fit,
 * minutes at the edges -- plus, when it ends now, the minute in progress.
 */

/** One period's worth: counter and histogram gains, gauges at its end. Same shape as a registry snapshot. */
export type SnapshotData = RegistrySnapshot;

export type Resolution = "minute" | "hour";

export interface SnapshotRow {
  /** The start of the period. */
  takenAt: Date;
  resolution: Resolution;
  bootId: string;
  data: SnapshotData;
}

/** Where rows live: Postgres in the server, memory in tests. */
export interface SnapshotStore {
  insert(row: SnapshotRow): Promise<void>;
  /** Rows of one resolution with `takenAt` in [from, to), oldest first. */
  list(resolution: Resolution, from: Date, to: Date): Promise<SnapshotRow[]>;
  /** Just the period starts, for the roll-up to see what exists without loading data. */
  times(resolution: Resolution, from: Date, to: Date): Promise<Date[]>;
  /** Deletes rows of one resolution older than `before`. */
  prune(resolution: Resolution, before: Date): Promise<void>;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
/** How long minute rows are kept. */
export const MINUTE_RETENTION_MS = 48 * HOUR_MS;
/** How long hour rows are kept. */
export const HOUR_RETENTION_MS = 14 * 24 * HOUR_MS;

const emptyData = (): SnapshotData => ({ counters: {}, gauges: {}, histograms: {} });

// -- Arithmetic on snapshots -----------------------------------------------------

/**
 * What `current` gained since `previous` (null: since the process started).
 * Series that did not move are left out, so a quiet minute is a small row;
 * gauges are kept whole, as they stand.
 */
export function diffSnapshots(previous: SnapshotData | null, current: SnapshotData): SnapshotData {
  const out = emptyData();
  for (const [name, family] of Object.entries(current.counters)) {
    const before = previous?.counters[name]?.values ?? {};
    const values: Record<string, number> = {};
    for (const [key, value] of Object.entries(family.values)) {
      const gained = value - (before[key] ?? 0);
      if (gained > 0) values[key] = gained;
    }
    if (Object.keys(values).length > 0) out.counters[name] = { labels: family.labels, values };
  }
  for (const [name, family] of Object.entries(current.histograms)) {
    const prior = previous?.histograms[name];
    const sameBuckets = prior && sameNumbers(prior.buckets, family.buckets);
    const series: Record<string, HistogramSeries> = {};
    for (const [key, now] of Object.entries(family.series)) {
      const was = sameBuckets ? prior.series[key] : undefined;
      const count = now.count - (was?.count ?? 0);
      if (count <= 0) continue;
      series[key] = {
        counts: now.counts.map((n, i) => n - (was?.counts[i] ?? 0)),
        sum: now.sum - (was?.sum ?? 0),
        count,
      };
    }
    if (Object.keys(series).length > 0) out.histograms[name] = { labels: family.labels, buckets: family.buckets, series };
  }
  for (const [name, family] of Object.entries(current.gauges)) {
    out.gauges[name] = { labels: family.labels, values: { ...family.values } };
  }
  return out;
}

/**
 * Adds `next` into `into`, in place: counters and histograms summed, gauges
 * replaced by the later reading. Rows must come oldest first. A histogram
 * whose buckets changed between deploys keeps only the newer layout.
 */
export function mergeInto(into: SnapshotData, next: SnapshotData): SnapshotData {
  for (const [name, family] of Object.entries(next.counters ?? {})) {
    const target = (into.counters[name] ??= { labels: family.labels, values: {} });
    for (const [key, value] of Object.entries(family.values)) target.values[key] = (target.values[key] ?? 0) + value;
  }
  for (const [name, family] of Object.entries(next.histograms ?? {})) {
    let target = into.histograms[name];
    if (!target || !sameNumbers(target.buckets, family.buckets)) {
      target = into.histograms[name] = { labels: family.labels, buckets: family.buckets, series: {} };
    }
    for (const [key, series] of Object.entries(family.series)) {
      const was = target.series[key];
      target.series[key] = was
        ? { counts: was.counts.map((n, i) => n + (series.counts[i] ?? 0)), sum: was.sum + series.sum, count: was.count + series.count }
        : { counts: [...series.counts], sum: series.sum, count: series.count };
    }
  }
  for (const [name, family] of Object.entries(next.gauges ?? {})) {
    into.gauges[name] = { labels: family.labels, values: { ...family.values } };
  }
  return into;
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

/**
 * The q-quantile of a histogram, as Prometheus's `histogram_quantile`
 * estimates it: the bucket the rank falls in, interpolated linearly within
 * it. Past the highest bound it is that bound. Null with no observations.
 */
export function quantile(buckets: readonly number[], series: HistogramSeries, q: number): number | null {
  if (series.count <= 0) return null;
  const rank = q * series.count;
  let cumulative = 0;
  for (let i = 0; i < buckets.length; i++) {
    const inBucket = series.counts[i] ?? 0;
    if (cumulative + inBucket >= rank && inBucket > 0) {
      const lower = i === 0 ? 0 : buckets[i - 1]!;
      return lower + (buckets[i]! - lower) * ((rank - cumulative) / inBucket);
    }
    cumulative += inBucket;
  }
  return buckets.at(-1) ?? null;
}

/** Several series of one histogram added together. */
export function sumSeries(all: Iterable<HistogramSeries>, width: number): HistogramSeries {
  const out: HistogramSeries = { counts: new Array<number>(width).fill(0), sum: 0, count: 0 };
  for (const series of all) {
    series.counts.forEach((n, i) => (out.counts[i]! += n));
    out.sum += series.sum;
    out.count += series.count;
  }
  return out;
}

// -- The digest ------------------------------------------------------------------

const ms = (seconds: number | null): number | null => (seconds === null ? null : Math.round(seconds * 10_000) / 10);

interface Timing {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  meanMs: number | null;
  totalSeconds: number;
}

function timing(buckets: readonly number[], series: HistogramSeries): Timing {
  return {
    count: series.count,
    p50Ms: ms(quantile(buckets, series, 0.5)),
    p95Ms: ms(quantile(buckets, series, 0.95)),
    p99Ms: ms(quantile(buckets, series, 0.99)),
    meanMs: series.count > 0 ? ms(series.sum / series.count) : null,
    totalSeconds: Math.round(series.sum * 1000) / 1000,
  };
}

/** Series of one histogram grouped by some of their labels. */
function groupBy(
  family: SnapshotData["histograms"][string] | undefined,
  keyOf: (labels: Record<string, string>) => string | null,
): Map<string, { labels: Record<string, string>; series: HistogramSeries[] }> {
  const groups = new Map<string, { labels: Record<string, string>; series: HistogramSeries[] }>();
  if (!family) return groups;
  for (const [key, series] of Object.entries(family.series)) {
    const values = key.split("\u0001");
    const labels = Object.fromEntries(family.labels.map((name, i) => [name, values[i] ?? ""]));
    const group = keyOf(labels);
    if (group === null) continue;
    let entry = groups.get(group);
    if (!entry) groups.set(group, (entry = { labels, series: [] }));
    entry.series.push(series);
  }
  return groups;
}

export interface WindowDigest {
  window: { name: string; since: string | null; until: string; periods: number };
  http: {
    requests: number;
    errors5xx: number;
    errorRate: number | null;
    latency: Timing;
    /** Where the server's time went: routes by total time. */
    byTotalTime: (Timing & { route: string; errors5xx: number })[];
    /** The slowest routes at p95, among those with at least five requests. */
    slowest: (Timing & { route: string; errors5xx: number })[];
  };
  database: {
    queries: number;
    failed: number;
    latency: Timing;
    /** Statements by total time. */
    topStatements: (Timing & { statement: string; failed: number })[];
  };
  webVitals: {
    /** p75 per vital across every page, in milliseconds (CLS unitless). */
    overall: Record<string, { samples: number; p75: number | null }>;
    byRoute: { name: string; route: string; samples: number; p75: number | null }[];
  };
  /**
   * Agent turns (plan15 Phase 0): where their wall time went, per turn, by
   * part; the done gate's check runs by kind and how long checks queued for
   * the server's check queue; the load per core when a turn was admitted
   * and when a check started; and where comparisons came from.
   */
  turns: TurnsDigest;
  /** Every other histogram, all labels together. */
  histograms: Record<string, Timing>;
  /** Every counter's gain, all labels together. */
  counters: Record<string, number>;
}

/** Seconds rather than milliseconds: turns and checks take minutes. */
interface Spread {
  count: number;
  p50Seconds: number | null;
  p90Seconds: number | null;
  meanSeconds: number | null;
  totalSeconds: number;
}

export interface TurnsDigest {
  time: Record<"model" | "tools" | "gate", Spread>;
  /** From a message to its agent's first event, which says it has the prompt: held to 2 s (plan19). */
  agentStart: Record<"warm" | "cold", Spread>;
  /** From a message to the first thinking and first word of its reply, by whether the agent was waiting for it. */
  firstOutput: Record<"thinking" | "text", Record<"warm" | "cold", Spread>>;
  /** Agents started while a message was typed, by outcome: `used`, `mismatch`, `expired`… */
  warmRuns: Record<string, number>;
  gateChecks: (Spread & { run: string; scope: string })[];
  gateQueue: Spread;
  /** 1-minute load average per core: 1 is every core busy. */
  cpuLoad: Record<"admit" | "gate_check", { samples: number; p50: number | null; p90: number | null }>;
  /** Comparisons by source: `run`, `disk`, `shared` (another turn's run) and `shared_copy` (another turn's laid-out tree). */
  baselines: Record<string, number>;
}

const round3 = (value: number | null): number | null => (value === null ? null : Math.round(value * 1000) / 1000);

function spread(buckets: readonly number[], series: HistogramSeries): Spread {
  return {
    count: series.count,
    p50Seconds: round3(quantile(buckets, series, 0.5)),
    p90Seconds: round3(quantile(buckets, series, 0.9)),
    meanSeconds: series.count > 0 ? round3(series.sum / series.count) : null,
    totalSeconds: Math.round(series.sum * 1000) / 1000,
  };
}

export function turnsDigest(data: SnapshotData): TurnsDigest {
  const part = (family: SnapshotData["histograms"][string] | undefined, keyOf: (labels: Record<string, string>) => string | null, key: string) => {
    const group = groupBy(family, keyOf).get(key);
    return spread(family?.buckets ?? [], sumSeries(group?.series ?? [], family?.buckets.length ?? 0));
  };
  const time = data.histograms.turn_time_seconds;
  const checks = data.histograms.done_gate_check_seconds;
  const queue = data.histograms.done_gate_queue_seconds;
  const load = data.histograms.cpu_load_per_core;
  const loadAt = (moment: string) => {
    const group = groupBy(load, (l) => l.moment ?? "").get(moment);
    const total = sumSeries(group?.series ?? [], load?.buckets.length ?? 0);
    return {
      samples: total.count,
      p50: round3(quantile(load?.buckets ?? [], total, 0.5)),
      p90: round3(quantile(load?.buckets ?? [], total, 0.9)),
    };
  };
  const baselines = data.counters.done_gate_baselines_total;
  const first = (what: "thinking" | "text") => {
    const at = (start: "warm" | "cold") => part(data.histograms.turn_first_output_seconds, (l) => `${l.first}/${l.start}`, `${what}/${start}`);
    return { warm: at("warm"), cold: at("cold") };
  };
  const started = (start: "warm" | "cold") => part(data.histograms.turn_start_seconds, (l) => l.start ?? "", start);
  return {
    time: {
      model: part(time, (l) => l.part ?? "", "model"),
      tools: part(time, (l) => l.part ?? "", "tools"),
      gate: part(time, (l) => l.part ?? "", "gate"),
    },
    agentStart: { warm: started("warm"), cold: started("cold") },
    firstOutput: { thinking: first("thinking"), text: first("text") },
    warmRuns: { ...data.counters.warm_runs_total?.values },
    gateChecks: [...groupBy(checks, (l) => `${l.run}\u0001${l.scope}`)]
      .map(([, group]) => ({ run: group.labels.run ?? "", scope: group.labels.scope ?? "", ...spread(checks!.buckets, sumSeries(group.series, checks!.buckets.length)) }))
      .sort((a, b) => b.totalSeconds - a.totalSeconds),
    gateQueue: spread(queue?.buckets ?? [], sumSeries(Object.values(queue?.series ?? {}), queue?.buckets.length ?? 0)),
    cpuLoad: { admit: loadAt("admit"), gate_check: loadAt("gate_check") },
    baselines: { ...baselines?.values },
  };
}

const TOP_ROUTES = 15;
const TOP_STATEMENTS = 20;
const SPECIAL = new Set(["http_request_seconds", "db_query_seconds", "web_vital_seconds", "web_vital_cls"]);

export function digestWindow(
  data: SnapshotData,
  window: { name: string; since: Date | null; until: Date; periods: number },
): WindowDigest {
  // HTTP, by route and method.
  const http = data.histograms.http_request_seconds;
  const width = http?.buckets.length ?? 0;
  const routes = [...groupBy(http, (l) => `${l.method} ${l.route}`)].map(([route, group]) => {
    return { route, ...timing(http!.buckets, sumSeries(group.series, width)), errors5xx: 0 };
  });
  let errors = 0;
  for (const [route, group] of groupBy(http, (l) => (l.status?.startsWith("5") ? `${l.method} ${l.route}` : null))) {
    const count = group.series.reduce((n, s) => n + s.count, 0);
    errors += count;
    const entry = routes.find((r) => r.route === route);
    if (entry) entry.errors5xx = count;
  }
  const allHttp = sumSeries(Object.values(http?.series ?? {}), width);

  // Database statements.
  const db = data.histograms.db_query_seconds;
  const dbWidth = db?.buckets.length ?? 0;
  const statements = [...groupBy(db, (l) => l.statement ?? "")].map(([statement, group]) => ({
    statement,
    ...timing(db!.buckets, sumSeries(group.series, dbWidth)),
    failed: 0,
  }));
  let failedQueries = 0;
  for (const [statement, group] of groupBy(db, (l) => (l.ok === "false" ? (l.statement ?? "") : null))) {
    const count = group.series.reduce((n, s) => n + s.count, 0);
    failedQueries += count;
    const entry = statements.find((s) => s.statement === statement);
    if (entry) entry.failed = count;
  }
  const allDb = sumSeries(Object.values(db?.series ?? {}), dbWidth);

  // Real-user timings.
  const overall: WindowDigest["webVitals"]["overall"] = {};
  const byRoute: WindowDigest["webVitals"]["byRoute"] = [];
  const vitals = data.histograms.web_vital_seconds;
  if (vitals) {
    for (const [name, group] of groupBy(vitals, (l) => l.name ?? "")) {
      const total = sumSeries(group.series, vitals.buckets.length);
      overall[name] = { samples: total.count, p75: ms(quantile(vitals.buckets, total, 0.75)) };
    }
    for (const [, group] of groupBy(vitals, (l) => `${l.name}\u0001${l.route}`)) {
      const total = sumSeries(group.series, vitals.buckets.length);
      byRoute.push({ name: group.labels.name!, route: group.labels.route!, samples: total.count, p75: ms(quantile(vitals.buckets, total, 0.75)) });
    }
  }
  const cls = data.histograms.web_vital_cls;
  if (cls) {
    const total = sumSeries(Object.values(cls.series), cls.buckets.length);
    const p = quantile(cls.buckets, total, 0.75);
    overall.CLS = { samples: total.count, p75: p === null ? null : Math.round(p * 1000) / 1000 };
    for (const [route, group] of groupBy(cls, (l) => l.route ?? "")) {
      const t = sumSeries(group.series, cls.buckets.length);
      const q = quantile(cls.buckets, t, 0.75);
      byRoute.push({ name: "CLS", route, samples: t.count, p75: q === null ? null : Math.round(q * 1000) / 1000 });
    }
  }
  byRoute.sort((a, b) => b.samples - a.samples);

  const histograms: Record<string, Timing> = {};
  for (const [name, family] of Object.entries(data.histograms)) {
    if (SPECIAL.has(name)) continue;
    histograms[name] = timing(family.buckets, sumSeries(Object.values(family.series), family.buckets.length));
  }
  const counters: Record<string, number> = {};
  for (const [name, family] of Object.entries(data.counters)) {
    counters[name] = Object.values(family.values).reduce((a, b) => a + b, 0);
  }

  return {
    window: { name: window.name, since: window.since?.toISOString() ?? null, until: window.until.toISOString(), periods: window.periods },
    http: {
      requests: allHttp.count,
      errors5xx: errors,
      errorRate: allHttp.count > 0 ? Math.round((errors / allHttp.count) * 10_000) / 10_000 : null,
      latency: timing(http?.buckets ?? [], allHttp),
      byTotalTime: [...routes].sort((a, b) => b.totalSeconds - a.totalSeconds).slice(0, TOP_ROUTES),
      slowest: routes
        .filter((r) => r.count >= 5)
        .sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0))
        .slice(0, TOP_ROUTES),
    },
    database: {
      queries: allDb.count,
      failed: failedQueries,
      latency: timing(db?.buckets ?? [], allDb),
      topStatements: statements.sort((a, b) => b.totalSeconds - a.totalSeconds).slice(0, TOP_STATEMENTS),
    },
    webVitals: { overall, byRoute: byRoute.slice(0, 40) },
    turns: turnsDigest(data),
    histograms,
    counters,
  };
}

/** Gauges as they stand, one value per family or a map by label values (at most 20). */
export function currentGauges(data: SnapshotData): Record<string, number | Record<string, number>> {
  const out: Record<string, number | Record<string, number>> = {};
  for (const [name, family] of Object.entries(data.gauges)) {
    const entries = Object.entries(family.values);
    if (family.labels.length === 0) {
      if (entries[0]) out[name] = round(entries[0][1]);
      continue;
    }
    out[name] = Object.fromEntries(
      entries.slice(0, 20).map(([key, value]) => [
        key
          .split("\u0001")
          .map((v, i) => `${family.labels[i]}=${v}`)
          .join(","),
        round(value),
      ]),
    );
  }
  return out;
}

const round = (value: number): number => (Number.isInteger(value) ? value : Math.round(value * 1e6) / 1e6);

// -- Windows -----------------------------------------------------------------------

export const NAMED_WINDOWS = { "5m": 5 * MINUTE_MS, "1h": HOUR_MS, "24h": 24 * HOUR_MS } as const;
export type WindowName = keyof typeof NAMED_WINDOWS | "boot";

const floorHour = (t: number): number => Math.floor(t / HOUR_MS) * HOUR_MS;
const ceilHour = (t: number): number => Math.ceil(t / HOUR_MS) * HOUR_MS;

/**
 * Which rows a range is read from: hour rows for the whole hours inside it,
 * minute rows for the ragged edges. Few rows either way -- at most two
 * hours of minutes plus the hours between.
 */
export function planRange(since: number, until: number): { hours: [number, number] | null; minutes: [number, number][] } {
  const hourStart = ceilHour(since);
  const hourEnd = floorHour(until);
  if (hourStart >= hourEnd) return { hours: null, minutes: [[since, until]] };
  const minutes: [number, number][] = [];
  if (since < hourStart) minutes.push([since, hourStart]);
  if (hourEnd < until) minutes.push([hourEnd, until]);
  return { hours: [hourStart, hourEnd], minutes };
}

// -- The recorder -------------------------------------------------------------------

export interface MetricsHistoryOptions {
  store: SnapshotStore;
  registry: Registry;
  bootId: string;
  /** When this process started, in ms since the epoch: the first period's start. */
  startedAt: number;
  now?: () => number;
  log?: { warn(obj: object, msg: string): void };
}

export class MetricsHistory {
  readonly #store: SnapshotStore;
  readonly #registry: Registry;
  readonly #bootId: string;
  readonly #now: () => number;
  readonly #log: MetricsHistoryOptions["log"];
  #last: SnapshotData | null = null;
  #lastAt: number;
  #timers: NodeJS.Timeout[] = [];
  #rolling: Promise<void> | null = null;
  #ticking: Promise<void> | null = null;

  constructor(options: MetricsHistoryOptions) {
    this.#store = options.store;
    this.#registry = options.registry;
    this.#bootId = options.bootId;
    this.#now = options.now ?? Date.now;
    this.#log = options.log;
    this.#lastAt = options.startedAt;
  }

  start(): void {
    const every = (ms: number, run: () => Promise<void>, what: string) => {
      const timer = setInterval(() => {
        run().catch((error: unknown) => this.#log?.warn({ err: error }, `metrics history: could not ${what}`));
      }, ms);
      timer.unref();
      this.#timers.push(timer);
    };
    every(MINUTE_MS, () => this.tick(), "save a snapshot");
    every(10 * MINUTE_MS, () => this.maintain(), "roll up or prune");
  }

  /** Stops the timers and saves the minute in progress. */
  async stop(): Promise<void> {
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    await this.tick().catch(() => {});
  }

  /** Saves what changed since the last tick as one minute row. */
  tick(): Promise<void> {
    // One at a time: two overlapping ticks would save the same gain twice.
    this.#ticking ??= this.#tick().finally(() => (this.#ticking = null));
    return this.#ticking;
  }

  async #tick(): Promise<void> {
    const current = await this.#registry.snapshot();
    const at = this.#now();
    await this.#store.insert({
      takenAt: new Date(this.#lastAt),
      resolution: "minute",
      bootId: this.#bootId,
      data: diffSnapshots(this.#last, current),
    });
    // Only once saved: a failed write leaves the gain for the next tick.
    this.#last = current;
    this.#lastAt = at;
  }

  /** Rolls whole hours up and prunes what is past keeping. */
  async maintain(): Promise<void> {
    await this.rollUp();
    const now = this.#now();
    await this.#store.prune("minute", new Date(now - MINUTE_RETENTION_MS));
    await this.#store.prune("hour", new Date(now - HOUR_RETENTION_MS));
  }

  /** Writes an hour row for every complete hour of minute rows that has none. */
  rollUp(): Promise<void> {
    this.#rolling ??= this.#rollUp().finally(() => (this.#rolling = null));
    return this.#rolling;
  }

  async #rollUp(): Promise<void> {
    const now = this.#now();
    const from = new Date(floorHour(now - MINUTE_RETENTION_MS));
    const to = new Date(floorHour(now));
    const done = new Set((await this.#store.times("hour", from, to)).map((t) => t.getTime()));
    const pending = new Set<number>();
    for (const t of await this.#store.times("minute", from, to)) {
      const hour = floorHour(t.getTime());
      if (!done.has(hour)) pending.add(hour);
    }
    for (const hour of [...pending].sort((a, b) => a - b)) {
      const rows = await this.#store.list("minute", new Date(hour), new Date(hour + HOUR_MS));
      const data = emptyData();
      for (const row of rows) mergeInto(data, row.data);
      await this.#store.insert({ takenAt: new Date(hour), resolution: "hour", bootId: rows.at(-1)?.bootId ?? this.#bootId, data });
    }
  }

  /**
   * The sum of [since, until), plus `pending` -- the minute in progress,
   * from `pending()` -- when the range ends now.
   */
  async range(since: number, until: number, pending?: SnapshotData): Promise<{ data: SnapshotData; periods: number }> {
    await this.rollUp();
    const plan = planRange(since, until);
    const rows: SnapshotRow[] = [];
    if (plan.hours) rows.push(...(await this.#store.list("hour", new Date(plan.hours[0]), new Date(plan.hours[1]))));
    for (const [from, to] of plan.minutes) rows.push(...(await this.#store.list("minute", new Date(from), new Date(to))));
    rows.sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime());
    const data = emptyData();
    for (const row of rows) mergeInto(data, row.data);
    if (pending && until >= this.#now() - 1000) mergeInto(data, pending);
    return { data, periods: rows.length };
  }

  /** What a live registry snapshot gained since the last saved minute. */
  pending(current: SnapshotData): SnapshotData {
    return diffSnapshots(this.#last, current);
  }
}

// -- Postgres --------------------------------------------------------------------------

export class DbSnapshotStore implements SnapshotStore {
  constructor(private readonly db: Database) {}

  async insert(row: SnapshotRow): Promise<void> {
    await this.db.insert(metricSnapshots).values(row);
  }

  async list(resolution: Resolution, from: Date, to: Date): Promise<SnapshotRow[]> {
    const rows = await this.db
      .select()
      .from(metricSnapshots)
      .where(and(eq(metricSnapshots.resolution, resolution), gte(metricSnapshots.takenAt, from), lt(metricSnapshots.takenAt, to)))
      .orderBy(asc(metricSnapshots.takenAt));
    return rows.map((row) => ({
      takenAt: row.takenAt,
      resolution: row.resolution as Resolution,
      bootId: row.bootId,
      data: row.data as SnapshotData,
    }));
  }

  async times(resolution: Resolution, from: Date, to: Date): Promise<Date[]> {
    const rows = await this.db
      .select({ takenAt: metricSnapshots.takenAt })
      .from(metricSnapshots)
      .where(and(eq(metricSnapshots.resolution, resolution), gte(metricSnapshots.takenAt, from), lt(metricSnapshots.takenAt, to)));
    return rows.map((row) => row.takenAt);
  }

  async prune(resolution: Resolution, before: Date): Promise<void> {
    await this.db.delete(metricSnapshots).where(and(eq(metricSnapshots.resolution, resolution), lt(metricSnapshots.takenAt, before)));
  }
}

/** Rows in memory, for tests. */
export class MemorySnapshotStore implements SnapshotStore {
  readonly rows: SnapshotRow[] = [];

  async insert(row: SnapshotRow): Promise<void> {
    this.rows.push(structuredClone(row));
  }

  async list(resolution: Resolution, from: Date, to: Date): Promise<SnapshotRow[]> {
    return this.#within(resolution, from, to).map((row) => structuredClone(row));
  }

  async times(resolution: Resolution, from: Date, to: Date): Promise<Date[]> {
    return this.#within(resolution, from, to).map((row) => row.takenAt);
  }

  async prune(resolution: Resolution, before: Date): Promise<void> {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const row = this.rows[i]!;
      if (row.resolution === resolution && row.takenAt < before) this.rows.splice(i, 1);
    }
  }

  #within(resolution: Resolution, from: Date, to: Date): SnapshotRow[] {
    return this.rows
      .filter((row) => row.resolution === resolution && row.takenAt >= from && row.takenAt < to)
      .sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime());
  }
}
