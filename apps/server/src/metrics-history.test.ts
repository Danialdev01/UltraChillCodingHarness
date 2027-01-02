import { describe, expect, it } from "vitest";
import { Registry, StatementLabels } from "./metrics.js";
import {
  currentGauges,
  diffSnapshots,
  digestWindow,
  HOUR_MS,
  MemorySnapshotStore,
  mergeInto,
  MetricsHistory,
  MINUTE_MS,
  planRange,
  quantile,
} from "./metrics-history.js";

describe("quantile", () => {
  it("interpolates within the bucket the rank falls in, as histogram_quantile does", () => {
    // 10 observations: 4 in (0, 0.1], 6 in (0.1, 1].
    const series = { counts: [4, 6], sum: 3, count: 10 };
    expect(quantile([0.1, 1], series, 0.4)).toBeCloseTo(0.1);
    expect(quantile([0.1, 1], series, 0.7)).toBeCloseTo(0.1 + 0.9 * 0.5);
    expect(quantile([0.1, 1], series, 0.2)).toBeCloseTo(0.05);
  });

  it("answers the highest bound past it, and null with nothing observed", () => {
    expect(quantile([0.1, 1], { counts: [0, 0], sum: 50, count: 2 }, 0.99)).toBe(1);
    expect(quantile([0.1, 1], { counts: [0, 0], sum: 0, count: 0 }, 0.5)).toBeNull();
  });
});

describe("diffSnapshots and mergeInto", () => {
  it("keeps only what moved, and adds periods back up to the whole", async () => {
    const registry = new Registry();
    const hits = registry.counter("hits_total", "Hits", ["route"]);
    const wait = registry.histogram("wait_seconds", "Wait", [0.1, 1], ["route"]);
    const open = registry.gauge("open", "Open");

    hits.inc({ route: "/a" }, 3);
    wait.observe({ route: "/a" }, 0.05);
    open.set(undefined, 2);
    const first = await registry.snapshot();
    const d1 = diffSnapshots(null, first);

    hits.inc({ route: "/b" });
    wait.observe({ route: "/a" }, 0.5);
    open.set(undefined, 5);
    const second = await registry.snapshot();
    const d2 = diffSnapshots(first, second);

    expect(d2.counters.hits_total!.values).toEqual({ "/b": 1 });
    expect(d2.histograms.wait_seconds!.series["/a"]).toEqual({ counts: [0, 1], sum: 0.5, count: 1 });
    expect(d2.gauges.open!.values).toEqual({ "": 5 });

    const merged = mergeInto(mergeInto({ counters: {}, gauges: {}, histograms: {} }, d1), d2);
    expect(merged).toEqual(diffSnapshots(null, second));
  });

  it("leaves a family out entirely when nothing in it moved", async () => {
    const registry = new Registry();
    registry.counter("quiet_total", "Quiet").inc();
    const a = await registry.snapshot();
    expect(diffSnapshots(a, await registry.snapshot()).counters).toEqual({});
  });
});

describe("digestWindow", () => {
  it("summarises routes, errors, statements and vitals", async () => {
    const registry = new Registry();
    const http = registry.histogram("http_request_seconds", "HTTP", [0.01, 0.1, 1], ["route", "method", "status"]);
    for (let i = 0; i < 9; i++) http.observe({ route: "/api/a", method: "GET", status: "200" }, 0.005);
    http.observe({ route: "/api/a", method: "GET", status: "500" }, 0.5);
    for (let i = 0; i < 5; i++) http.observe({ route: "/api/slow", method: "POST", status: "200" }, 0.9);
    const db = registry.histogram("db_query_seconds", "DB", [0.01, 0.1, 1], ["statement", "ok"]);
    db.observe({ statement: "select 1", ok: "true" }, 0.05);
    db.observe({ statement: "select 1", ok: "false" }, 0.05);
    registry.histogram("web_vital_seconds", "Vitals", [0.5, 1, 2], ["name", "route"]).observe({ name: "LCP", route: "/" }, 0.8);

    const digest = digestWindow(diffSnapshots(null, await registry.snapshot()), {
      name: "boot",
      since: null,
      until: new Date(0),
      periods: 0,
    });
    expect(digest.http.requests).toBe(15);
    expect(digest.http.errors5xx).toBe(1);
    expect(digest.http.byTotalTime[0]!.route).toBe("POST /api/slow");
    expect(digest.http.slowest.map((r) => r.route)).toEqual(["POST /api/slow", "GET /api/a"]);
    expect(digest.http.slowest[1]!.errors5xx).toBe(1);
    expect(digest.database).toMatchObject({ queries: 2, failed: 1 });
    expect(digest.database.topStatements[0]).toMatchObject({ statement: "select 1", count: 2, failed: 1 });
    expect(digest.webVitals.overall.LCP!.samples).toBe(1);
  });

  it("splits agent turns' time by part, gate checks by run, and the load by moment (plan15)", async () => {
    const registry = new Registry();
    const buckets = [1, 10, 100];
    const time = registry.histogram("turn_time_seconds", "Turns", buckets, ["provider", "part"]);
    time.observe({ provider: "claude", part: "model" }, 50);
    time.observe({ provider: "codex", part: "model" }, 70);
    time.observe({ provider: "claude", part: "gate" }, 5);
    const checks = registry.histogram("done_gate_check_seconds", "Checks", buckets, ["scope", "run"]);
    checks.observe({ scope: "lint", run: "now" }, 3);
    checks.observe({ scope: "lint", run: "baseline" }, 40);
    registry.histogram("done_gate_queue_seconds", "Queue", buckets).observe(undefined, 2);
    registry.histogram("cpu_load_per_core", "Load", [0.5, 1, 2], ["moment"]).observe({ moment: "admit" }, 0.8);
    registry.counter("done_gate_baselines_total", "Baselines", ["source"]).inc({ source: "disk" }, 3);
    const first = registry.histogram("turn_first_output_seconds", "First", buckets, ["provider", "start", "first"]);
    first.observe({ provider: "claude", start: "warm", first: "text" }, 5);
    first.observe({ provider: "claude", start: "cold", first: "text" }, 8);
    registry.histogram("turn_start_seconds", "Start", buckets, ["provider", "start"]).observe({ provider: "claude", start: "warm" }, 2);
    registry.counter("warm_runs_total", "Warm", ["outcome"]).inc({ outcome: "used" }, 2);
    const digest = digestWindow(diffSnapshots(null, await registry.snapshot()), { name: "boot", since: null, until: new Date(0), periods: 0 });
    expect(digest.turns.time.model).toMatchObject({ count: 2, totalSeconds: 120, meanSeconds: 60 });
    expect(digest.turns.time.gate).toMatchObject({ count: 1, totalSeconds: 5 });
    expect(digest.turns.time.tools).toMatchObject({ count: 0, p50Seconds: null });
    expect(digest.turns.gateChecks.map((c) => [c.run, c.scope, c.totalSeconds])).toEqual([["baseline", "lint", 40], ["now", "lint", 3]]);
    expect(digest.turns.gateQueue).toMatchObject({ count: 1, totalSeconds: 2 });
    expect(digest.turns.cpuLoad.admit.samples).toBe(1);
    expect(digest.turns.cpuLoad.gate_check).toEqual({ samples: 0, p50: null, p90: null });
    expect(digest.turns.baselines).toEqual({ disk: 3 });
    expect(digest.turns.firstOutput.text.warm).toMatchObject({ count: 1, meanSeconds: 5 });
    expect(digest.turns.firstOutput.text.cold).toMatchObject({ count: 1, meanSeconds: 8 });
    expect(digest.turns.firstOutput.thinking.warm.count).toBe(0);
    expect(digest.turns.agentStart.warm).toMatchObject({ count: 1, meanSeconds: 2 });
    expect(digest.turns.agentStart.cold.count).toBe(0);
    expect(digest.turns.warmRuns).toEqual({ used: 2 });
  });

  it("names gauge series by their labels", async () => {
    const registry = new Registry();
    registry.gauge("depth", "Depth", ["queue"]).set({ queue: "clone" }, 3);
    registry.gauge("rss", "RSS").set(undefined, 7);
    expect(currentGauges(await registry.snapshot())).toEqual({ depth: { "queue=clone": 3 }, rss: 7 });
  });
});

describe("planRange", () => {
  it("reads whole hours from hour rows and the edges from minutes", () => {
    const since = 10 * HOUR_MS + 37 * MINUTE_MS;
    const until = 34 * HOUR_MS + 12 * MINUTE_MS;
    expect(planRange(since, until)).toEqual({
      hours: [11 * HOUR_MS, 34 * HOUR_MS],
      minutes: [
        [since, 11 * HOUR_MS],
        [34 * HOUR_MS, until],
      ],
    });
  });

  it("reads only minutes inside one hour", () => {
    expect(planRange(5 * MINUTE_MS, 50 * MINUTE_MS)).toEqual({ hours: null, minutes: [[5 * MINUTE_MS, 50 * MINUTE_MS]] });
  });
});

describe("MetricsHistory", () => {
  async function setup() {
    let now = 100 * HOUR_MS;
    const registry = new Registry();
    const hits = registry.counter("hits_total", "Hits");
    const store = new MemorySnapshotStore();
    const history = new MetricsHistory({ store, registry, bootId: "b1", startedAt: now, now: () => now });
    return { registry, hits, store, history, advance: (ms: number) => (now += ms), now: () => now };
  }

  it("saves one minute row per tick with that minute's gain, and sums a window", async () => {
    const { hits, store, history, advance, now, registry } = await setup();
    for (let i = 1; i <= 3; i++) {
      hits.inc(undefined, i);
      advance(MINUTE_MS);
      await history.tick();
    }
    expect(store.rows.map((r) => r.data.counters.hits_total?.values[""])).toEqual([1, 2, 3]);

    hits.inc(undefined, 10); // in progress, not saved yet
    const pending = history.pending(await registry.snapshot());
    const window = await history.range(now() - 2 * MINUTE_MS, now(), pending);
    expect(window.data.counters.hits_total!.values[""]).toBe(2 + 3 + 10);
    expect(window.periods).toBe(2);
  });

  it("rolls whole hours up, then reads them in place of their minutes", async () => {
    const { hits, store, history, advance, now } = await setup();
    for (let i = 0; i < 90; i++) {
      hits.inc();
      advance(MINUTE_MS);
      await history.tick();
    }
    await history.rollUp();
    const hours = store.rows.filter((r) => r.resolution === "hour");
    expect(hours).toHaveLength(1);
    expect(hours[0]!.data.counters.hits_total!.values[""]).toBe(60);

    // A second roll-up writes nothing new.
    await history.rollUp();
    expect(store.rows.filter((r) => r.resolution === "hour")).toHaveLength(1);

    const all = await history.range(now() - 2 * HOUR_MS, now());
    expect(all.data.counters.hits_total!.values[""]).toBe(90);
    // The hour row, plus the 30 minutes after it -- not the 60 minutes it replaced.
    expect(all.periods).toBe(31);
  });

  it("prunes minutes after two days and hours after two weeks", async () => {
    const { hits, store, history, advance } = await setup();
    hits.inc();
    advance(MINUTE_MS);
    await history.tick();
    advance(HOUR_MS);
    await history.maintain();
    expect(store.rows.map((r) => r.resolution).sort()).toEqual(["hour", "minute"]);
    advance(49 * HOUR_MS);
    await history.maintain();
    expect(store.rows.map((r) => r.resolution)).toEqual(["hour"]);
    advance(15 * 24 * HOUR_MS);
    await history.maintain();
    expect(store.rows).toEqual([]);
  });

  it("keeps the gain for the next tick when a write fails", async () => {
    const { hits, store, history, advance } = await setup();
    hits.inc(undefined, 4);
    const insert = store.insert.bind(store);
    store.insert = async () => {
      throw new Error("down");
    };
    advance(MINUTE_MS);
    await expect(history.tick()).rejects.toThrow("down");
    store.insert = insert;
    advance(MINUTE_MS);
    await history.tick();
    expect(store.rows[0]!.data.counters.hits_total!.values[""]).toBe(4);
  });
});

describe("StatementLabels", () => {
  it("collapses whitespace, cuts long statements with a digest, and caps how many it keeps", () => {
    const labels = new StatementLabels(2);
    expect(labels.label("select  *\n from x where id = $1")).toBe("select * from x where id = $1");
    const long = `select ${"a, ".repeat(200)} from y`;
    const cut = labels.label(long);
    expect(cut.length).toBeLessThan(230);
    expect(cut).toMatch(/… #[0-9a-f]{8}$/);
    expect(labels.label(`${long} where z`)).toBe("other");
    expect(labels.label(long)).toBe(cut);
  });
});
