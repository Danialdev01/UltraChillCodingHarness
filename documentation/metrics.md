# The live-metrics URL

`/{secret}/metric` serves the server's own numbers (request latencies, database
query timings, real-user Web Vitals, the runtime) as a JSON digest written for
an agent to read. It's meant to be pasted into a chat: "here are the live
metrics, find what is slow".

- **Made in** Settings → Admin → Servers → *Live metrics URL*, by a server
  admin: Create, Copy, Rotate, Turn off. Rotating retires the old URL at once.
  Each action goes to the activity log (`metrics_url.rotate`, `metrics_url.disable`).
- **The secret** is 32 random bytes (43 base64url characters). The server keeps its SHA-256 to
  check requests in constant time. If `SECRET_KEY` is set, it also keeps the secret
  encrypted so the page can show it again; without `SECRET_KEY` the URL is shown once.
- **A wrong secret** gets the same 404 as any missing page. Requests are limited
  to 30 a minute per address, and log lines mask the secret (`log-redact.ts`).
- **What it reveals:** route patterns (`/api/projects/:hash/...`), SQL text without its
  parameters, gauge values. It doesn't reveal names, workspaces, projects or content.

Code: `apps/server/src/metrics-url-routes.ts` (store and routes),
`apps/server/src/metrics-history.ts` (snapshots, roll-up, digest),
`apps/web/src/components/usage/metrics-url-card.tsx` (the card).

## Query

| Query | Returns |
| --- | --- |
| none | `windows`: `5m`, `1h`, `24h` (ending now) and `boot` (since this process started) |
| `?window=5m\|1h\|24h\|boot` | that window only |
| `?since=<ISO>&until=<ISO>` | `windows.custom` for that range (up to 14 days back; `until` defaults to now) |
| `?format=prom` | the Prometheus text, as `/metrics` gives it (since boot) |

## The digest

```jsonc
{
  "about": "…how to read it…",
  "generatedAt": "2026-12-11T00:00:00.000Z",
  "server": { "bootId": "…", "startedAt": "…", "uptimeSeconds": 3600, "build": "…" },
  "current": { "process_rss_bytes": 1.2e8, "ws_connections": 4, "engine_queue_depth": 0, … },
  "windows": {
    "1h": {
      "window": { "name": "1h", "since": "…", "until": "…", "periods": 61 },
      "http": {
        "requests": 1234, "errors5xx": 2, "errorRate": 0.0016,
        "latency": { "count": 1234, "p50Ms": 4.1, "p95Ms": 80, "p99Ms": 240, "meanMs": 12, "totalSeconds": 14.8 },
        "byTotalTime": [{ "route": "GET /api/projects/:hash/files", … }],  // where the server's time went
        "slowest":     [{ "route": "POST /api/…", "p95Ms": 900, … }]         // p95, routes with 5+ requests
      },
      "database": {
        "queries": 5000, "failed": 0, "latency": { … },
        "topStatements": [{ "statement": "select … where \"id\" = $1", "count": 900, "p95Ms": 12, "totalSeconds": 3.2, "failed": 0 }]
      },
      "webVitals": {
        "overall": { "LCP": { "samples": 40, "p75": 1800 }, "INP": { … }, "CLS": { "samples": 40, "p75": 0.02 } },
        "byRoute": [{ "name": "LCP", "route": "/[workspace]/p/[project]/[session]", "samples": 20, "p75": 2100 }]
      },
      "turns": {                                                               // agent turns (plan15 Phase 0)
        "time": { "model": { "count": 12, "p50Seconds": 40, "p90Seconds": 160, "meanSeconds": 61, "totalSeconds": 732 }, "tools": { … }, "gate": { … } },
        "gateChecks": [{ "run": "baseline", "scope": "typecheck", "count": 3, "p50Seconds": 14, … }],  // run: now | every_package | setup | baseline
        "gateQueue": { "count": 20, "p50Seconds": 0, "p90Seconds": 12, … },  // waits for GATE_MAX_PARALLEL
        "cpuLoad": { "admit": { "samples": 12, "p50": 0.8, "p90": 1.4 }, "gate_check": { … } },
        "baselines": { "run": 2, "disk": 5, "shared": 1, "shared_copy": 1 }
      },
      "histograms": { "engine_wait_seconds": { … }, "gc_pause_seconds": { … }, … },
      "counters": { "ws_bytes_out_total": 1.2e7, … }
    }
  }
}
```

Times are milliseconds unless a field ends in `Seconds`. CLS has no unit.
Percentiles are estimated from histogram buckets, as Prometheus's
`histogram_quantile` does, so they're only as precise as the buckets.

## Agent turn time

`turns` shows where agent turns spend their time (plan15 Phase 0). Settings → Admin → Servers →
*Agent turn time* shows the same figures for the last hour and the last 24 hours
(`GET /api/admin/turn-timing`, server admins only).

- `time`: each turn's wall time from `turn.started` to its end, split into waiting on
  the model, running tools and the done gate (`turn_time_seconds{provider,part}`).
  A moment when the gate and a tool both run counts as gate time. A moment when
  several tools run counts once.
- `gateChecks`: each done-gate check run (`done_gate_check_seconds{scope,run}`). `now` is
  the tree as the turn left it, `every_package` is the rerun without pnpm's bail,
  `setup` lays out the turn's starting tree, and `baseline` is the check run in that tree.
- `gateQueue`: time checks waited for the server-wide check queue (`done_gate_queue_seconds`).
  The gauge `done_gate_checks{state}` shows how many checks are running and waiting now.
- `cpuLoad`: the 1-minute load average per core when a turn got its slot (`admit`)
  and when a check started (`gate_check`). A value of 1 means every core is busy.
- `baselines`: where comparisons came from (`done_gate_baselines_total{source}`).
  `run` means the check ran in the copy, `disk` means the on-disk result cache answered,
  `shared` means another turn was running the same comparison, and `shared_copy` means
  another turn's copy was reused.

Each turn's own split is also stored on its `agent.turn_completed` event as `timing`:
`modelSeconds`, `toolSeconds`, `gateSeconds`, `admitLoad`, and `checks`, which lists
each check run's seconds, queue wait and load.

## How history is kept

Once a minute the server snapshots its registry and stores what each counter and
histogram gained since the last snapshot, along with the gauges, as one row in
`metric_snapshots` (`resolution = 'minute'`). Every ten minutes it rolls complete
hours up into `hour` rows, keeps minute rows for 48 hours and hour rows for
14 days. A window is read as whole hours from hour rows and the edges from
minute rows. A window that ends now also includes the minute in progress.
Shutdown saves the minute in progress, so a deploy only loses what happened
between that save and the new process starting.

Database timings cover every query made through Drizzle (`setQueryObserver` in
`packages/db`), labelled by SQL text with whitespace collapsed. Statements longer
than 200 characters are cut, with a short digest added. Only the first 300
distinct statements get their own label; anything after that is grouped as `other`.

## Navigation timings

`webVitals` includes the app's own marks, in milliseconds from the click:

| Name | Ends when |
|---|---|
| `nav-skeleton` | the new page, or its skeleton, is painted |
| `nav-content` | no skeleton is on screen in the page |
| `nav-return` | as `nav-content`, only for a session kept from an earlier visit |
| `panel-open` | the file tree's rows are painted |
| `editor-open` | the opened file's contents are painted |

Since December 2026 skeletons in hidden sessions are ignored, and navigations
made by a handler (the workspace switcher) are timed as well as links.
