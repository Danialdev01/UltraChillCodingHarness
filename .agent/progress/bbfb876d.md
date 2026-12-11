# Spec
Goal: (A) secret live-metrics URL `/{hash}/metric` generated in Admin → Usage, JSON digest + `?format=prom`, windows 5m/1h/24h/boot + since/until, minute snapshots persisted to Postgres (48h minute, 14d hourly), Drizzle query timing `db_query_seconds{statement}`. (B) then 2x perf work measured by `scripts/bench/`, codex gpt6 sol reviews plan+baseline, then final diff.
Decisions: secret = 32B base64url, stored encrypted (SECRET_KEY) + sha256; wrong hash -> 404; rate 30/min; logs scrub; admin API GET/POST rotate/DELETE /api/admin/metrics-url; audit.
Files: packages/db/src/schema.ts, packages/db/migrations/0084_*, packages/db/src/index.ts, apps/server/src/metrics.ts, metrics-history.ts, metrics-url-routes.ts, log-redact.ts, index.ts, apps/web/src/components/usage/metrics-url-card.tsx, usage-dashboard.tsx, documentation/metrics.md, scripts/bench/*, documentation/performance.md

# Todo
- [x] A1 schema + migration 0084
- [x] A2 query observer + db_query_seconds
- [x] A3 Registry.snapshot + metrics-history.ts (+test)
- [x] A4 metrics-url-routes.ts (+test) + wire in index.ts
- [x] A5 log scrub
- [x] A6 admin card in usage dashboard
- [x] A7 docs + .agent/index.md
- [ ] B8 benchmarks + baseline
- [ ] B9 codex review #1
- [ ] B10 build/typecheck/test time
- [ ] B11 server startup
- [ ] B12 API latency
- [ ] B13 web page load
- [ ] B14 chat responsiveness
- [ ] B15 re-run bench, before/after table
- [ ] B16 codex review #2

# Notes
- Part A verified live on dev:nested :4001: create/rotate via API, JSON digest, ?format=prom, db_query_seconds populated, wrong secret falls through to web (307 like any unknown page). 55 unit tests pass, oxlint clean.
- NOT yet verified: the admin card by eye. In dev mode the /admin/usage client never fetched its data (HMR websocket 404s through the nested proxy), so screenshot it on the production build during B8.
- Admin page first compile under `next dev --webpack` took >100 s (baseline data point for B10).
- B9 blocked: ucch_agent model "codex gpt6 sol" failed: "Codex cannot run the requested model within the subscription routing policy, and OMP (OpenRouter) is not set up either". Asked the person how to proceed.
